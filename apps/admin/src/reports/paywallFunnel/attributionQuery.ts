import { buildIncludedChargesCtesSql } from "../../../../backend/src/levelOneReports/payingAccounts";
import { excludedActorIdsSqlLines } from "../../../../backend/src/reviewMetricsSql";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildAppUiLanguagesActorIdsSqlLines,
  buildConnectionCountriesActorIdsSqlLines,
  buildEventPlatformsFilterSql,
  buildTrustedActorRowsFilterSql,
} from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { assertValidDateRange } from "../reportValues";
import { buildPaymentHistoryCtesSql, buildPaymentProviderPlatformSql } from "../whoPaidUs/paymentHistorySql";

export const paywallFunnelStartDate = "2026-10-04";
export const paywallContentVersion = "premium-styles-v1";
export const paywallStepWindowDays = 7;

// Allow the seven-day trial to bill and another week for provider retries.
const paywallBillingWindowDays = 14;
export const paywallFirstPaymentWindowDays = paywallStepWindowDays + paywallBillingWindowDays;

function buildActorMembershipCte(name: string, ids: ReadonlyArray<string>): string {
  return `${name} AS MATERIALIZED (
  SELECT DISTINCT COALESCE(merged.account_id, member.actor_id) AS actor_id
  FROM (${ids.join("\n")}) AS member(actor_id)
  LEFT JOIN merged_guests AS merged ON merged.guest_id = member.actor_id
), `;
}

export function buildPaywallActorFiltersSql(filters: AnalyticsFilterState, alias: string): string {
  return [
    filters.connectionCountries.length === 0 ? "" : `AND ${alias}.actor_id IN (SELECT actor_id FROM paywall_countries)`,
    filters.appUiLanguages.length === 0 ? "" : `AND ${alias}.actor_id IN (SELECT actor_id FROM paywall_languages)`,
  ].join("\n");
}

// Keep membership uncorrelated even when the planner expects a single actor. Null IDs are not exclusions.
function buildChargeExclusionSql(actorIds: string): string {
  return `  AND NOT EXISTS (
    SELECT 1 FROM unnest(${actorIds}) AS candidate(actor_id)
    WHERE (candidate.actor_id IN (SELECT actor_id FROM paywall_exclusions)) IS TRUE
  )`;
}

export function buildMergedGuestExclusionSql(actor: string): string {
  return `AND (${actor} IN (SELECT account_id FROM merged_guests WHERE NOT included)) IS NOT TRUE`;
}

export function buildPaywallExclusionSql(actor: string): string {
  return `AND (${actor} IN (SELECT actor_id FROM paywall_exclusions)) IS NOT TRUE
    ${buildMergedGuestExclusionSql(actor)}`;
}

export function buildPaywallEventCtes(filters: AnalyticsFilterState, endExclusive: string): string {
  const countries = filters.connectionCountries.length === 0 ? "" : buildActorMembershipCte(
    "paywall_countries", buildConnectionCountriesActorIdsSqlLines(filters.connectionCountries, filters.dateRange),
  );
  const languages = filters.appUiLanguages.length === 0 ? "" : buildActorMembershipCte(
    "paywall_languages", buildAppUiLanguagesActorIdsSqlLines(filters.appUiLanguages, filters.dateRange),
  );

  // A committed guest merge can survive a failed best-effort analytics identity link.
  return `paywall_exclusions AS MATERIALIZED (
  SELECT DISTINCT actor_id FROM (
    ${excludedActorIdsSqlLines.join("\n    ")}
  ) AS excluded(actor_id)
), merged_guests AS MATERIALIZED (
  SELECT DISTINCT ON (lower(source_guest_user_id)) lower(source_guest_user_id) AS guest_id,
    lower(target_user_id) AS account_id, excluded.actor_id IS NULL AS included
  FROM auth.guest_upgrade_history AS upgrade
  LEFT JOIN paywall_exclusions AS excluded ON excluded.actor_id = lower(upgrade.source_guest_user_id)
  ORDER BY lower(source_guest_user_id), merged_at DESC, upgrade_id DESC
), ${countries}${languages}event_rows AS MATERIALIZED (
  SELECT event.event_id, COALESCE(merged.account_id, event.actor_id::text) AS actor_id,
    event.event_name, event.occurred_at, event.origin, event.platform, event.app_version, event.trust_level, event.screen,
    event.session_id, event.request_id, event.user_id, event.client_occurred_at,
    lower(event.event_properties ->> 'presentation_id') AS presentation_id,
    lower(event.event_properties ->> 'preview_id') AS preview_id,
    event.event_properties ->> 'entry_point' AS entry_point,
    event.event_properties ->> 'review_trigger' AS review_stage,
    event.event_properties ->> 'content_version' AS content_version,
    event.event_properties ->> 'outcome' AS outcome,
    event.event_properties ->> 'offer_type' AS offer_type,
    event.event_properties ->> 'provider' AS provider,
    event.event_properties ->> 'to_status' AS to_status,
    event.event_properties ->> 'tier' AS tier,
    event.event_properties ->> 'created_card_count' AS created_card_count,
    CASE WHEN event.event_properties ? 'kind' THEN event.event_properties ->> 'kind'
      WHEN event.event_properties ->> 'outcome' = 'premium' THEN 'subscription'
      WHEN event.event_properties ->> 'content_version' IS DISTINCT FROM '${paywallContentVersion}'
        THEN 'subscription' END AS kind
  FROM analytics.product_events_resolved AS event
  LEFT JOIN merged_guests AS merged ON merged.guest_id = event.actor_id::text
  WHERE event.user_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("event.trust_level")}
    ${buildPaywallExclusionSql("COALESCE(merged.account_id, event.actor_id::text)")}
    AND event.event_name IN ('premium_settings_tapped', 'paywall_opened', 'paywall_hint_tapped', 'checkout_launched',
      'paywall_shown', 'paywall_choice', 'purchase_started', 'purchase_finished',
      'trial_started', 'entitlement_changed', 'style_settings_opened', 'style_preview_started',
      'style_preview_keep_requested', 'style_preview_expired', 'paywall_hint_shown', 'purchase_restore_finished')
    AND event.occurred_at < ${endExclusive}
    AND event.occurred_at <= now()
), impressions AS MATERIALIZED (
  SELECT DISTINCT ON (actor_id, COALESCE(presentation_id, 'legacy:' || event_id::text))
    event_id, actor_id, occurred_at AS shown_at, client_occurred_at, presentation_id,
    platform, app_version, trust_level, entry_point, review_stage, content_version, offer_type,
    origin = 'client' AND presentation_id IS NOT NULL AND content_version = '${paywallContentVersion}' AS price_visible
  FROM event_rows
  WHERE event_name = 'paywall_shown'
    AND occurred_at >= ${escapeSqlStringLiteral(paywallFunnelStartDate)}::timestamp AT TIME ZONE 'UTC'
  ORDER BY actor_id, COALESCE(presentation_id, 'legacy:' || event_id::text), occurred_at, event_id
), flow_candidates AS (
  SELECT flow.*, shown.event_id AS shown_event_id, shown.shown_at, shown.offer_type AS shown_offer,
    count(*) OVER (PARTITION BY flow.event_id) AS matches
  FROM event_rows AS flow
  JOIN impressions AS shown ON shown.actor_id = flow.actor_id
    AND shown.presentation_id IS NOT DISTINCT FROM flow.presentation_id
    AND flow.platform IS NOT DISTINCT FROM shown.platform
    AND (flow.entry_point = shown.entry_point OR (flow.entry_point IS NULL AND shown.presentation_id IS NULL))
    -- Released clients can stamp the content version on the showing alone.
    AND (flow.content_version IS NOT DISTINCT FROM shown.content_version
      OR flow.content_version IS NULL AND shown.content_version IS DISTINCT FROM '${paywallContentVersion}')
    AND flow.occurred_at BETWEEN shown.shown_at AND shown.shown_at + INTERVAL '${paywallStepWindowDays} days'
  WHERE flow.event_name IN ('paywall_choice', 'purchase_started', 'purchase_finished')
), ordered_flow AS (
  SELECT flow.*,
    min(occurred_at) FILTER (WHERE event_name = 'paywall_choice' AND outcome IN ('styles', 'premium'))
      OVER product AS choice_at,
    min(occurred_at) FILTER (WHERE event_name = 'paywall_choice' AND offer_type = 'free_trial')
      OVER product AS trial_choice_at,
    min(occurred_at) FILTER (WHERE event_name = 'purchase_started') OVER product AS checkout_at
  FROM flow_candidates AS flow WHERE matches = 1
  WINDOW product AS (PARTITION BY shown_event_id, kind)
), linked_flow AS MATERIALIZED (
  -- A unique legacy checkout is also the only evidence of its Premium choice.
  SELECT flow.*,
    (event_name = 'paywall_choice' AND outcome IN ('premium', 'styles')
      OR event_name = 'purchase_started' AND presentation_id IS NULL AND kind = 'subscription') AS chose_product,
    event_name = 'purchase_started' AND (choice_at <= occurred_at
      OR presentation_id IS NULL AND kind = 'subscription') AS checkout
  FROM ordered_flow AS flow
  WHERE event_name <> 'purchase_finished' OR checkout_at <= occurred_at
)`;
}

export function buildPaywallAttributionCtes(filters: AnalyticsFilterState): string {
  const { from, to } = assertValidDateRange(filters.dateRange, "Paywall attribution");
  const rangeStart = `(${escapeSqlStringLiteral(from)}::date)::timestamp AT TIME ZONE 'UTC'`;
  const rangeEnd = `(${escapeSqlStringLiteral(to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'`;

  const events = buildPaywallEventCtes(filters, `${rangeEnd} + INTERVAL '${paywallFirstPaymentWindowDays} days'`);
  return `WITH ${buildPaymentHistoryCtesSql()}, ${events}, ${buildIncludedChargesCtesSql(buildChargeExclusionSql)},
selected_impressions AS MATERIALIZED (
  SELECT shown.* FROM impressions AS shown
  WHERE shown.shown_at >= ${rangeStart} AND shown.shown_at < ${rangeEnd}
    AND ${buildEventPlatformsFilterSql("COALESCE(shown.platform, 'unattributed')", filters.eventPlatforms)}
    ${buildPaywallActorFiltersSql(filters, "shown")}
), first_charges AS MATERIALIZED (
  SELECT charge.*, CASE WHEN series = 'one_time' THEN 'one_time' ELSE 'subscription' END AS kind
  FROM (
    SELECT included.*, count(*) OVER (PARTITION BY actor_id, event_at) AS simultaneous
    FROM included_charges AS included WHERE actor_id IS NOT NULL AND event_at <= now()
  ) AS charge
  WHERE attributed AND first_candidate AND series IN ('first', 'one_time')
    ${buildMergedGuestExclusionSql("charge.actor_id")}
    ${buildMergedGuestExclusionSql("charge.recorded_id")}
), trial_starts AS MATERIALIZED (
  SELECT fact.event_id, fact.actor_id, fact.provider, fact.occurred_at, purchase.purchase_id,
    purchase.provider_purchase_id, purchase.status, purchase.is_trial, purchase.until, purchase.grace_until, purchase.invalidated_at
  FROM event_rows AS fact
  LEFT JOIN billing.purchases AS purchase ON purchase.provider = fact.provider
    AND purchase.environment = 'production' AND purchase.kind = 'subscription'
    AND fact.event_id = analytics.derive_server_event_id('trial_started', ARRAY[purchase.purchase_id::text])
  WHERE fact.event_name = 'trial_started' AND fact.origin = 'server' AND fact.trust_level = 'server_derived'
), billing_facts AS (
  SELECT actor_id, provider, kind, event_at AS billing_at, 'purchase_completed' AS event_name, simultaneous, payment_id
  FROM first_charges
  UNION ALL
  SELECT actor_id, provider, 'subscription', occurred_at, 'trial_started', 1, event_id::text FROM trial_starts
), billing_candidates AS MATERIALIZED (
  -- Include unlinked requests before testing uniqueness. A range or platform filter cannot decide attribution.
  SELECT fact.*, started.event_id AS started_event_id,
    count(started.event_id) OVER (PARTITION BY fact.actor_id, fact.event_name, fact.payment_id, fact.provider) AS attempts,
    count(started.event_id) OVER (PARTITION BY started.event_id, fact.event_name) AS matching_facts
  FROM billing_facts AS fact
  LEFT JOIN event_rows AS started ON started.actor_id = fact.actor_id AND started.event_name = 'purchase_started'
    AND started.platform = ${buildPaymentProviderPlatformSql("fact.provider")} AND (started.kind = fact.kind OR started.kind IS NULL)
    AND fact.billing_at BETWEEN started.occurred_at AND started.occurred_at + INTERVAL '${paywallBillingWindowDays} days'
    AND (fact.event_name <> 'trial_started' OR started.offer_type IS DISTINCT FROM 'standard')
), matched_billing AS MATERIALIZED (
  SELECT fact.*, started.shown_event_id, started.occurred_at AS started_at,
    COALESCE(started.offer_type = 'free_trial',
      started.trial_choice_at <= started.occurred_at OR started.shown_offer = 'free_trial', false) AS requested_trial
  FROM billing_candidates AS fact
  JOIN linked_flow AS started ON started.event_id = fact.started_event_id AND started.checkout
  WHERE fact.attempts = 1 AND fact.matching_facts = 1 AND fact.simultaneous = 1 AND started.presentation_id IS NOT NULL
    AND started.kind = fact.kind AND NOT EXISTS (
      SELECT 1 FROM linked_flow AS finish WHERE finish.shown_event_id = started.shown_event_id
        AND finish.kind = started.kind AND finish.event_name = 'purchase_finished'
        AND finish.outcome IN ('cancelled', 'failed') AND finish.occurred_at >= started.occurred_at
    )
), direct_subscriptions AS (
  SELECT 'apple' AS provider, transaction_id AS payment_id FROM apple_periods WHERE native_reason = 'PURCHASE'
  UNION ALL SELECT 'google', order_id FROM google_periods WHERE period_index = -1
  UNION ALL SELECT 'stripe', paid.invoice_id FROM stripe_paid_periods AS paid
  JOIN billing.stripe_subscriptions AS subscription ON subscription.environment = 'production'
    AND subscription.subscription_id = paid.subscription_id AND subscription.native_fields->>'trial_start' IS NULL
), credited_billing AS MATERIALIZED (
  SELECT fact.* FROM matched_billing AS fact
  WHERE fact.event_name = 'trial_started' OR fact.kind = 'one_time'
    OR (NOT fact.requested_trial AND EXISTS (
      SELECT 1 FROM direct_subscriptions AS direct
      WHERE direct.provider = fact.provider AND direct.payment_id = fact.payment_id
    ) AND NOT EXISTS (
      SELECT 1 FROM trial_starts AS trial WHERE trial.actor_id = fact.actor_id AND trial.provider = fact.provider
        AND trial.occurred_at BETWEEN fact.started_at AND fact.billing_at
    ))
    OR EXISTS (
      SELECT 1 FROM matched_billing AS signup
      JOIN trial_starts AS trial ON signup.payment_id = trial.event_id::text
      WHERE signup.event_name = 'trial_started' AND signup.started_event_id = fact.started_event_id AND trial.purchase_id IS NOT NULL
        AND signup.billing_at < fact.billing_at AND (
          (fact.provider = 'apple' AND EXISTS (
            SELECT 1 FROM apple_periods AS paid WHERE paid.transaction_id = fact.payment_id
              AND paid.original_transaction_id = trial.provider_purchase_id AND paid.native_reason = 'RENEWAL'
          )) OR (fact.provider = 'stripe' AND EXISTS (
            SELECT 1 FROM stripe_paid_periods AS paid WHERE paid.invoice_id = fact.payment_id
              AND paid.subscription_id = trial.provider_purchase_id
          )) OR (fact.provider = 'google' AND EXISTS (
            SELECT 1 FROM analytics.product_events_resolved AS renewal
            WHERE renewal.event_id = analytics.derive_server_event_id('subscription_renewed',
              ARRAY[trial.purchase_id::text, fact.payment_id])
              AND renewal.event_name = 'subscription_renewed' AND renewal.origin = 'server'
              AND renewal.trust_level = 'server_derived' AND renewal.event_properties->>'provider' = 'google'
          ))
        )
    )
), flow_outcomes AS (
  SELECT shown_event_id,
    bool_or(event_name = 'paywall_choice' AND outcome = 'free') AS chose_free,
    bool_or(event_name = 'paywall_choice' AND outcome = 'premium') AS chose_premium,
    bool_or(event_name = 'paywall_choice' AND outcome = 'styles') AS chose_styles,
    bool_or(event_name = 'paywall_choice' AND outcome = 'dismissed') AS dismissed,
    bool_or(event_name = 'paywall_choice') AS has_choice,
    bool_or(checkout) AS checkout,
    bool_or(event_name = 'purchase_finished' AND outcome = 'cancelled') AS cancelled,
    bool_or(event_name = 'purchase_finished' AND outcome = 'failed') AS failed,
    bool_or(event_name = 'purchase_finished' AND outcome = 'pending') AS pending
  FROM linked_flow GROUP BY shown_event_id
), billing_outcomes AS (
  SELECT shown_event_id,
    bool_or(event_name = 'trial_started') AS trial,
    bool_or(event_name = 'purchase_completed') AS paid
  FROM credited_billing GROUP BY shown_event_id
)`;
}
