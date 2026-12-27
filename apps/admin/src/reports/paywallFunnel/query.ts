import { buildReviewAnsweredEventFilterSql } from "../../../../backend/src/reviewMetricsSql";
import { runAdminQuery, type AdminQueryRow } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { buildEventPlatformsFilterSql, buildTrustedActorRowsFilterSql } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { firstLaunchDemoCardAllowanceSeconds, firstLaunchFunnelStartDate } from "../../../../backend/src/levelOneReports/firstLaunch";
import { isObjectValue } from "../../../../backend/src/levelOneReports/reportValues";
import {
  platformFunnelGroupByDimensionId,
  unresolvedFunnelGroupKey,
  type FunnelGroupByDimension,
} from "../funnels/funnelGroupBy";
import { assertIsString, assertValidDateRange, toInteger } from "../reportValues";
import { buildPaymentCoverageCtesSql, buildPaymentProviderPlatformSql, oneTimeSalesPossibleFrom } from "../whoPaidUs/paymentHistorySql";
import {
  buildMergedGuestExclusionSql,
  buildPaywallActorFiltersSql,
  buildPaywallAttributionCtes,
  buildPaywallExclusionSql,
  paywallFirstPaymentWindowDays,
  paywallStepWindowDays,
} from "./attributionQuery";

export { paywallContentVersion, paywallFirstPaymentWindowDays, paywallFunnelStartDate } from "./attributionQuery";

export const paywallFunnelReportLabel = "Paywall funnel";
export const styleEntryPoints = "('theme', 'accent_color', 'accent_text_color', 'review_animations', 'ai_chat_suggestions', 'app_icon')";
const stepWindow = `INTERVAL '${paywallStepWindowDays} days'`;
const paymentWindow = `INTERVAL '${paywallFirstPaymentWindowDays} days'`;

export const paywallFunnelGroupByDimensions: ReadonlyArray<FunnelGroupByDimension> = [
  { id: platformFunnelGroupByDimensionId, label: "Platform", buildGroupKeySql: () => "cohort.platform" },
  { id: "entry-point", label: "First paywall entry point", buildGroupKeySql: () => "cohort.entry_point" },
];

function buildPaymentQualityCtes(): string {
  return `${buildPaymentCoverageCtesSql()}, provider_coverage AS (
  SELECT provider, provider = 'stripe' AND bool_and(status IS NOT DISTINCT FROM 'succeeded') AS complete,
    CASE WHEN bool_and(available) THEN max(covered_from) END AS covered_from,
    CASE WHEN bool_and(available) THEN min(covered_to) END AS covered_to
  FROM (SELECT *, status IN ('succeeded', 'partial') AND covered_from IS NOT NULL AND covered_to IS NOT NULL AS available
    FROM latest_sources) AS imports GROUP BY provider
), charge_gaps AS MATERIALIZED (
  SELECT event.provider, event.event_at, event.series, proof.identified IS NOT TRUE AS missing_owner
  FROM payment_events AS event
  LEFT JOIN (
    SELECT provider, payment_id, event_at, bool_or(attributed IS TRUE AND actor_id IS NOT NULL) AS identified
    FROM included_charges GROUP BY provider, payment_id, event_at
  ) AS proof USING (provider, payment_id, event_at)
  WHERE event.series <> 'trial' AND event.event_at <= now()
    AND (event.series = 'unclassified' OR proof.identified IS NOT TRUE)
    AND (proof.identified IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM subscription_charges AS original WHERE original.provider = event.provider
        AND original.payment_id = event.payment_id AND original.event_at = event.event_at
    ))
    ${buildMergedGuestExclusionSql("event.user_id")}
  UNION ALL
  SELECT provider, event_at, 'unpriced', false FROM one_time_events AS sale
  WHERE event_name = 'purchase_completed' AND amount_micros IS NULL AND event_at <= now()
    ${buildMergedGuestExclusionSql("sale.user_id")}
    ${buildMergedGuestExclusionSql("sale.recorded_id")}
)`;
}

export function buildFreeChatCtes(endExclusive: string): string {
  return `free_turns AS MATERIALIZED (
  SELECT COALESCE(merged.account_id, lower(usage.user_id)) AS actor_id, usage.request_id, usage.workspace_id,
    min(usage.occurred_at) AS occurred_at
  FROM ai.usage_events AS usage LEFT JOIN merged_guests AS merged ON merged.guest_id = lower(usage.user_id)
  WHERE usage.surface = 'chat' AND NOT usage.user_supplied_key AND usage.tier_at_call = 'free'
    AND usage.occurred_at < ${endExclusive} AND usage.occurred_at <= now()
  -- Erasure clears request IDs. Keep each such observation in its own time window.
  GROUP BY 1, usage.request_id, usage.workspace_id, CASE WHEN usage.request_id IS NULL THEN usage.usage_event_id END
), run_candidates AS (
  -- A request ID is unique within one session only. Count every matching run before checking its result.
  SELECT COALESCE(merged.account_id, lower(session.user_id)) AS actor_id, session.workspace_id,
    run.request_id, run.run_id, run.session_id, run.assistant_item_id, run.client_platform, run.status,
    run.cancel_requested_at, run.finished_at,
    count(*) OVER (PARTITION BY COALESCE(merged.account_id, lower(session.user_id)), session.workspace_id, run.request_id) AS matches
  FROM ai.chat_runs AS run JOIN ai.chat_sessions AS session USING (session_id)
  LEFT JOIN merged_guests AS merged ON merged.guest_id = lower(session.user_id)
), free_chat_results AS MATERIALIZED (
  SELECT turn.*, run.client_platform AS platform, run.finished_at, run.run_id,
    CASE WHEN run.status = 'completed' AND item.state = 'completed' AND run.cancel_requested_at IS NULL
      THEN item.payload->'runResult' END AS run_result
  FROM free_turns AS turn
  LEFT JOIN run_candidates AS run ON run.actor_id = turn.actor_id AND run.workspace_id = turn.workspace_id
    AND run.request_id = turn.request_id AND run.matches = 1
  LEFT JOIN ai.chat_items AS item ON item.item_id = run.assistant_item_id AND item.session_id = run.session_id
), free_chats AS MATERIALIZED (
  SELECT actor_id, request_id, workspace_id, occurred_at, platform, finished_at,
    CASE WHEN run_result->>'runId' = run_id::text
      AND run_result->>'workspaceId' = workspace_id::text
      AND jsonb_typeof(run_result->'createdCardCount') = 'number'
      THEN (run_result->>'createdCardCount')::bigint END AS cards
  FROM free_chat_results
)`;
}

function buildPersonCtes(filters: AnalyticsFilterState, rangeStart: string, rangeEnd: string): string {
  const platform = (key: string): string => buildEventPlatformsFilterSql(`COALESCE(${key}, 'unattributed')`, filters.eventPlatforms);
  const isReview = `(event.event_name = 'review_card_revealed' OR ${buildReviewAnsweredEventFilterSql("event")})`;
  const returnWindow = `activity.occurred_at BETWEEN person.occurred_at + INTERVAL '1 day' AND person.occurred_at + ${stepWindow}`;
  const launch = `event.event_name IN ('app_opened', 'screen_viewed') AND event.origin <> 'backfill'
      AND event.occurred_at >= ${rangeStart}
      AND event.occurred_at >= TIMESTAMP '${firstLaunchFunnelStartDate}' AT TIME ZONE 'UTC'`;
  return `first_previews AS MATERIALIZED (
  SELECT DISTINCT ON (actor_id) actor_id, platform, preview_id, occurred_at
  FROM event_rows WHERE event_name = 'style_preview_started' ORDER BY actor_id, occurred_at, event_id
), launch_history AS (
  SELECT COALESCE(merged.account_id, event.actor_id::text) AS actor_id,
    min(event.occurred_at) FILTER (WHERE event.event_name = 'card_created') AS first_card_at,
    min(event.occurred_at) FILTER (WHERE event.event_name <> 'card_created') AS first_other_at,
    min(event.occurred_at) FILTER (WHERE ${launch}) AS launch_at,
    min(event.occurred_at) FILTER (WHERE ${launch}
      AND event.platform IN ('ios', 'android', 'web') AND ${platform("event.platform")}) AS selected_launch_at
  FROM analytics.product_events_resolved AS event
  LEFT JOIN merged_guests AS merged ON merged.guest_id = event.actor_id::text
  WHERE event.actor_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("event.trust_level")}
    AND (event.origin <> 'client' OR event.platform IS DISTINCT FROM 'web' OR event.app_version IS NOT NULL)
    AND event.event_name NOT IN ('card_addition_committed', 'card_addition_recovered')
    AND event.occurred_at < ${rangeEnd} AND event.occurred_at <= now()
  GROUP BY 1
), ${buildFreeChatCtes(`${rangeEnd} + ${paymentWindow}`)}, first_chats AS (
  SELECT DISTINCT ON (actor_id) actor_id, platform, occurred_at FROM free_chats
  ORDER BY actor_id, occurred_at, request_id
), anchors AS (
  SELECT CASE WHEN first_other_at >= launch_at AND (first_card_at IS NULL
      OR first_card_at >= launch_at - INTERVAL '${firstLaunchDemoCardAllowanceSeconds} seconds')
    THEN 'New' ELSE 'Returning' END AS segment, actor_id, launch_at AS occurred_at
  FROM launch_history WHERE selected_launch_at = launch_at
  UNION ALL SELECT 'First preview', actor_id, occurred_at FROM first_previews WHERE ${platform("platform")}
  UNION ALL SELECT 'First free chat', actor_id, occurred_at FROM first_chats WHERE ${platform("platform")}
), access_timeline AS (
  -- A single ordered pass includes grants at the anchor instant, even with overlapping grants.
  SELECT segment, actor_id, occurred_at,
    max(grant_end) OVER (PARTITION BY actor_id ORDER BY occurred_at RANGE UNBOUNDED PRECEDING) AS granted_until
  FROM (
    SELECT segment, actor_id, occurred_at, NULL::timestamptz AS grant_end FROM anchors
    UNION ALL
    SELECT NULL, lower(user_id), granted_at, COALESCE(LEAST(revoked_at, expires_at), 'infinity'::timestamptz)
    FROM billing.grants WHERE granted_at < ${rangeEnd}
  ) AS points
), stripe_periods AS MATERIALIZED (
  SELECT subscription_id, to_timestamp((native_fields->>'trial_start')::double precision) AS trial_start,
    to_timestamp((native_fields->>'trial_end')::double precision) AS trial_end,
    to_timestamp((native_fields->>'ended_at')::double precision) AS ended_at
  FROM billing.stripe_subscriptions WHERE environment = 'production'
), trial_periods AS MATERIALIZED (
  SELECT trial.actor_id, trial.occurred_at, trial.provider, trial.purchase_id,
    GREATEST(trial.until, trial.grace_until) AS last_period_end,
    CASE WHEN trial.is_trial AND trial.status = 'in_grace' THEN trial.grace_until
      WHEN trial.status = 'revoked' AND apple.revoked_at IS NULL THEN NULL
      ELSE LEAST(trial.invalidated_at, apple.revoked_at, stripe.ended_at,
        COALESCE(apple.expires_at, stripe.trial_end, CASE WHEN trial.is_trial THEN trial.until END))
    END AS ends_at
  FROM trial_starts AS trial
  LEFT JOIN billing.apple_transactions AS apple ON trial.provider = 'apple' AND apple.environment = 'production'
    AND apple.original_transaction_id = trial.provider_purchase_id AND apple.purchased_at = trial.occurred_at
    AND apple.native_fields->>'offerDiscountType' = 'FREE_TRIAL'
  LEFT JOIN stripe_periods AS stripe ON trial.provider = 'stripe'
    AND stripe.subscription_id = trial.provider_purchase_id AND stripe.trial_start = trial.occurred_at
), attached_purchases AS MATERIALIZED (
  -- After a failed trial conversion, the Stripe billing period can extend past the verified subscription end.
  SELECT lower(purchase.user_id) AS actor_id, purchase.purchase_id, purchase.is_trial, purchase.created_at,
    LEAST(purchase.invalidated_at, stripe.ended_at, GREATEST(purchase.until, purchase.grace_until)) AS ends_at
  FROM billing.purchases AS purchase
  LEFT JOIN stripe_periods AS stripe ON purchase.provider = 'stripe' AND purchase.kind = 'subscription'
    AND stripe.subscription_id = purchase.provider_purchase_id
  WHERE purchase.environment = 'production' AND (purchase.kind = 'subscription' AND (
    (purchase.provider = 'google' AND purchase.provider_status_raw IN (
      'SUBSCRIPTION_STATE_PENDING', 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED'))
    OR (purchase.provider = 'stripe' AND purchase.provider_status_raw IN ('incomplete', 'incomplete_expired'))
  )) IS NOT TRUE
), access_hints AS MATERIALIZED (
  -- A snapshot can signal uncertainty until superseded. Only effective periods establish access.
  SELECT actor_id, provider, to_status, occurred_at,
    lead(occurred_at) OVER (PARTITION BY actor_id ORDER BY occurred_at, event_id) AS superseded_at
  FROM event_rows WHERE event_name = 'entitlement_changed' AND origin = 'server'
), starts AS MATERIALIZED (
  SELECT anchor.segment, anchor.actor_id, anchor.occurred_at, anchor.occurred_at + ${paymentWindow} AS closes_at,
    charge.event_at < anchor.occurred_at + ${paymentWindow} AS paid,
    EXISTS (SELECT 1 FROM included_charges AS prior WHERE prior.attributed IS NOT TRUE
      AND prior.actor_id = anchor.actor_id AND prior.event_at < anchor.occurred_at)
    OR EXISTS (SELECT 1 FROM trial_periods AS trial WHERE trial.actor_id = anchor.actor_id
      AND trial.occurred_at <= anchor.occurred_at AND trial.ends_at IS NULL
      AND (trial.last_period_end IS NULL OR trial.last_period_end > anchor.occurred_at))
    OR EXISTS (SELECT 1 FROM attached_purchases AS attached
      WHERE attached.actor_id = anchor.actor_id AND attached.created_at < anchor.occurred_at
        AND (attached.ends_at IS NULL OR attached.ends_at > anchor.occurred_at)
        AND NOT EXISTS (SELECT 1 FROM trial_periods AS trial WHERE trial.purchase_id = attached.purchase_id
          AND trial.actor_id = anchor.actor_id AND trial.ends_at <= anchor.occurred_at AND attached.is_trial))
    OR EXISTS (SELECT 1 FROM billing.user_billing_state AS state
      WHERE lower(state.user_id) = anchor.actor_id AND (state.ever_purchased_at < anchor.occurred_at
        OR (state.trial_consumed_at <= anchor.occurred_at AND NOT EXISTS (
          SELECT 1 FROM trial_periods AS trial WHERE trial.actor_id = anchor.actor_id
            AND trial.provider = state.trial_provider AND trial.occurred_at = state.trial_consumed_at))))
    OR EXISTS (SELECT 1 FROM access_hints AS access WHERE access.actor_id = anchor.actor_id
      AND access.provider IS NOT NULL AND access.to_status IN ('active', 'in_grace')
      AND access.occurred_at <= anchor.occurred_at AND (access.superseded_at IS NULL OR access.superseded_at > anchor.occurred_at)
      AND NOT EXISTS (SELECT 1 FROM trial_periods AS trial
        WHERE trial.actor_id = anchor.actor_id AND trial.provider = access.provider
          AND access.occurred_at BETWEEN trial.occurred_at AND COALESCE(trial.ends_at, trial.last_period_end))) AS unknown_access
  FROM access_timeline AS anchor
  LEFT JOIN first_charges AS charge USING (actor_id)
  WHERE anchor.segment IS NOT NULL AND (anchor.granted_until IS NULL OR anchor.granted_until <= anchor.occurred_at)
    AND anchor.occurred_at >= ${rangeStart} AND anchor.occurred_at < ${rangeEnd}
    ${buildPaywallActorFiltersSql(filters, "anchor")}
    ${buildPaywallExclusionSql("anchor.actor_id")}
    AND NOT EXISTS (SELECT 1 FROM included_charges AS prior
      WHERE prior.attributed AND prior.actor_id = anchor.actor_id AND prior.event_at < anchor.occurred_at)
    AND NOT EXISTS (SELECT 1 FROM trial_periods AS trial WHERE trial.actor_id = anchor.actor_id
      AND trial.occurred_at <= anchor.occurred_at AND anchor.occurred_at < trial.ends_at)
), eligible AS MATERIALIZED (
  SELECT * FROM starts WHERE NOT unknown_access
), generation AS (
  SELECT person.actor_id, person.segment, bool_and(chat.cards IS NOT NULL AND chat.finished_at IS NOT NULL) AS all_counted,
    min(chat.finished_at) FILTER (WHERE chat.cards >= 5) AS five_at
  FROM eligible AS person JOIN free_chats AS chat ON chat.actor_id = person.actor_id
    AND chat.occurred_at >= person.occurred_at AND chat.occurred_at < person.closes_at
    AND (chat.finished_at IS NULL OR chat.finished_at < person.closes_at)
  GROUP BY person.actor_id, person.segment
), app_activity AS MATERIALIZED (
  SELECT COALESCE(merged.account_id, event.actor_id::text) AS actor_id, event.occurred_at, event.event_name,
    ${isReview} AS is_review
  FROM analytics.product_events_resolved AS event
  LEFT JOIN merged_guests AS merged ON merged.guest_id = event.actor_id::text
  WHERE event.actor_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("event.trust_level")}
    AND (${isReview} OR (event.origin = 'client' AND event.event_name IN ('app_opened', 'screen_viewed')))
    AND (event.origin <> 'client' OR event.platform IS DISTINCT FROM 'web' OR event.app_version IS NOT NULL)
    AND event.occurred_at >= ${rangeStart} AND event.occurred_at < ${rangeEnd} + ${paymentWindow} + INTERVAL '1 hour'
    AND event.occurred_at <= now()
), observations AS (
  SELECT person.actor_id, person.segment, person.paid, person.closes_at, result.five_at,
    -- NULL means no free chat in this window. False means a result is missing.
    result.all_counted OR result.five_at IS NOT NULL AS measured,
    person.occurred_at + ${stepWindow} <= now() AS return_closed,
    bool_or(activity.is_review) AS reviewed,
    bool_or(NOT activity.is_review) AS return_observed,
    bool_or(activity.event_name = 'app_opened') AS returned,
    NOT EXISTS (SELECT 1 FROM provider_coverage AS source WHERE source.covered_from IS NULL
      OR source.covered_from > person.occurred_at OR source.covered_to < person.closes_at) AS within_imports,
    EXISTS (SELECT 1 FROM charge_gaps AS gap
      WHERE gap.event_at >= person.occurred_at AND gap.event_at < person.closes_at) AS uncertain
  FROM eligible AS person LEFT JOIN generation AS result USING (actor_id, segment)
  LEFT JOIN app_activity AS activity ON activity.actor_id = person.actor_id
    AND ((activity.is_review AND activity.occurred_at >= person.occurred_at
      AND activity.occurred_at BETWEEN result.five_at AND result.five_at + INTERVAL '1 hour')
      OR (NOT activity.is_review AND ${returnWindow}))
  GROUP BY person.actor_id, person.segment, person.paid, person.closes_at, person.occurred_at, result.all_counted, result.five_at
), first_price AS (
  SELECT DISTINCT ON (person.actor_id) person.actor_id, shown.content_version AS version
  FROM eligible AS person JOIN impressions AS shown USING (actor_id)
  LEFT JOIN first_charges AS charge USING (actor_id)
  WHERE person.segment = 'New' AND shown.price_visible AND shown.shown_at >= person.occurred_at
    AND shown.shown_at < person.closes_at AND (charge.event_at IS NULL OR shown.shown_at <= charge.event_at)
  ORDER BY person.actor_id, shown.shown_at, shown.event_id
), cohort_counts AS (
  SELECT segment, CASE WHEN grouping(version) = 0 THEN COALESCE(version, 'No confirmed price view') END AS version,
    count(*) AS people, count(*) FILTER (WHERE closes_at <= now()) AS mature,
    count(*) FILTER (WHERE closes_at <= now() AND within_imports) AS imported,
    count(*) FILTER (WHERE closes_at <= now() AND uncertain) AS uncertain,
    -- Cohort payments span all stores. The native inventories can never establish an all-store zero.
    nullif(count(*) FILTER (WHERE paid), 0) AS paid,
    nullif(count(*) FILTER (WHERE paid AND closes_at <= now()), 0) AS mature_paid,
    count(*) FILTER (WHERE measured) AS measured, count(*) FILTER (WHERE NOT measured) AS cards_unknown,
    count(five_at) AS five,
    count(*) FILTER (WHERE five_at + INTERVAL '1 hour' <= now()) AS review_closed,
    count(*) FILTER (WHERE reviewed AND five_at + INTERVAL '1 hour' <= now()) AS reviewed,
    count(*) FILTER (WHERE return_closed) AS return_closed,
    count(*) FILTER (WHERE return_closed AND return_observed) AS return_observed,
    count(*) FILTER (WHERE returned AND return_closed) AS returned
  FROM observations LEFT JOIN first_price USING (actor_id)
  GROUP BY GROUPING SETS ((segment), (segment, version)) HAVING grouping(version) = 1 OR segment = 'New'
)`;
}

export function buildPaywallFunnelSql(
  filters: AnalyticsFilterState,
  groupByDimension: FunnelGroupByDimension | null,
): string {
  const { from, to } = assertValidDateRange(filters.dateRange, paywallFunnelReportLabel);
  const rangeStart = `(${escapeSqlStringLiteral(from)}::date)::timestamp AT TIME ZONE 'UTC'`;
  const rangeEnd = `(${escapeSqlStringLiteral(to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'`;
  const groupKeySql = groupByDimension === null
    ? "'all'::text"
    : `COALESCE(${groupByDimension.buildGroupKeySql(filters)}, ${escapeSqlStringLiteral(unresolvedFunnelGroupKey)})::text`;
  const platform = (key: string): string => buildEventPlatformsFilterSql(key, filters.eventPlatforms);

  return `${buildPaywallAttributionCtes(filters)}, ${buildPaymentQualityCtes()},
${buildPersonCtes(filters, rangeStart, rangeEnd)}, first_paywalls AS (
  SELECT DISTINCT ON (shown.actor_id) shown.*
  FROM impressions AS shown
  WHERE shown.shown_at >= ${rangeStart} AND shown.shown_at < ${rangeEnd}
  ORDER BY shown.actor_id, shown.shown_at, shown.event_id
), cohort AS (
  SELECT candidate.* FROM first_paywalls AS candidate
  WHERE ${platform("COALESCE(candidate.platform, 'unattributed')")}
    ${buildPaywallActorFiltersSql(filters, "candidate")}
), person_steps AS (
  SELECT ${groupKeySql} AS group_key, cohort.actor_id, cohort.shown_at,
    bool_or(flow.chose_product) AS chose_product,
    bool_or(flow.chose_product AND flow.kind = 'subscription') AS premium,
    bool_or(flow.checkout) AS checkout,
    bool_or(flow.event_name = 'paywall_choice' AND flow.outcome = 'free') AS chose_free,
    bool_or(flow.event_name = 'paywall_choice' AND flow.outcome = 'dismissed') AS dismissed,
    bool_or(billing.event_name = 'trial_started') AS trial,
    bool_or(billing.event_name = 'purchase_completed') AS paid
  FROM cohort
  LEFT JOIN linked_flow AS flow ON flow.actor_id = cohort.actor_id AND flow.shown_at >= cohort.shown_at
    AND flow.occurred_at <= cohort.shown_at + ${stepWindow}
  LEFT JOIN credited_billing AS billing ON billing.started_event_id = flow.event_id
  GROUP BY 1, cohort.actor_id, cohort.shown_at
), funnel_counts AS (
  SELECT group_key, count(*) AS paywall_shown_count,
    count(*) FILTER (WHERE chose_product) AS product_count, count(*) FILTER (WHERE premium) AS premium_count,
    count(*) FILTER (WHERE checkout) AS purchase_started_count,
    count(*) FILTER (WHERE trial OR paid) AS converted_count,
    count(*) FILTER (WHERE trial) AS trial_count, count(*) FILTER (WHERE paid) AS paid_count,
    count(*) FILTER (WHERE chose_free) AS free_count, count(*) FILTER (WHERE dismissed) AS dismissed_count,
    count(*) FILTER (WHERE (chose_product OR chose_free OR dismissed) IS NOT TRUE) AS unknown_choice_count,
    count(*) FILTER (WHERE shown_at + ${stepWindow} > now()) AS maturing_count,
    count(*) FILTER (WHERE shown_at + ${paymentWindow} > now()) AS first_payment_pending_count
  FROM person_steps GROUP BY group_key
), by_source AS (
  SELECT shown.entry_point, COALESCE(shown.content_version, 'Unknown') AS version, count(*) AS shown,
    nullif(count(*) FILTER (WHERE shown.price_visible), 0) AS prices,
    count(*) FILTER (WHERE flow.chose_premium) AS premium, count(*) FILTER (WHERE flow.chose_styles) AS styles,
    count(*) FILTER (WHERE flow.checkout) AS checkout, count(*) FILTER (WHERE billing.paid) AS paid,
    count(*) FILTER (WHERE flow.chose_free) AS free_count, count(*) FILTER (WHERE flow.dismissed) AS dismissed,
    count(*) FILTER (WHERE flow.has_choice IS NOT TRUE) AS no_choice,
    count(*) FILTER (WHERE flow.cancelled) AS cancelled, count(*) FILTER (WHERE flow.failed) AS failed,
    count(*) FILTER (WHERE flow.pending) AS pending
  FROM selected_impressions AS shown
  LEFT JOIN flow_outcomes AS flow ON flow.shown_event_id = shown.event_id
  LEFT JOIN billing_outcomes AS billing ON billing.shown_event_id = shown.event_id
  GROUP BY 1, 2
), preview_path AS (
  SELECT count(DISTINCT preview.actor_id) AS previews, count(DISTINCT kept.actor_id) AS kept,
    count(DISTINCT expired.actor_id) AS expired, count(DISTINCT shown.actor_id) AS visible,
    count(DISTINCT flow.actor_id) FILTER (WHERE flow.chose_product) AS chosen,
    count(DISTINCT flow.actor_id) FILTER (WHERE flow.checkout) AS started,
    count(DISTINCT billing.actor_id) AS paid
  FROM first_previews AS preview
  LEFT JOIN event_rows AS expired ON expired.actor_id = preview.actor_id AND expired.preview_id = preview.preview_id
    AND expired.event_name = 'style_preview_expired' AND expired.platform = preview.platform
    AND expired.occurred_at BETWEEN preview.occurred_at AND preview.occurred_at + ${stepWindow}
  LEFT JOIN event_rows AS kept ON kept.actor_id = preview.actor_id AND kept.preview_id = preview.preview_id
    AND kept.event_name = 'style_preview_keep_requested' AND kept.platform = preview.platform
    AND kept.occurred_at BETWEEN preview.occurred_at AND preview.occurred_at + ${stepWindow}
  LEFT JOIN impressions AS shown ON shown.actor_id = kept.actor_id AND shown.presentation_id = kept.presentation_id
    AND shown.price_visible AND shown.platform = kept.platform AND shown.shown_at BETWEEN kept.occurred_at AND preview.occurred_at + ${stepWindow}
    AND shown.entry_point IN ${styleEntryPoints}
  LEFT JOIN linked_flow AS flow ON flow.shown_event_id = shown.event_id AND flow.occurred_at <= preview.occurred_at + ${stepWindow}
  LEFT JOIN credited_billing AS billing ON billing.started_event_id = flow.event_id AND billing.event_name = 'purchase_completed'
  WHERE preview.occurred_at >= ${rangeStart} AND preview.occurred_at < ${rangeEnd}
    AND ${platform("preview.platform")} ${buildPaywallActorFiltersSql(filters, "preview")}
), hint_path AS (
  SELECT count(DISTINCT hint.actor_id) AS hints, count(DISTINCT shown.actor_id) AS opened
  FROM event_rows AS hint LEFT JOIN impressions AS shown ON shown.actor_id = hint.actor_id
    AND shown.price_visible AND shown.platform = hint.platform AND shown.entry_point = 'chat_result'
    AND shown.presentation_id = hint.presentation_id AND shown.content_version = hint.content_version
    AND shown.shown_at BETWEEN hint.occurred_at AND hint.occurred_at + ${stepWindow}
  WHERE hint.event_name = 'paywall_hint_shown' AND hint.occurred_at >= ${rangeStart} AND hint.occurred_at < ${rangeEnd}
    AND ${platform("hint.platform")} ${buildPaywallActorFiltersSql(filters, "hint")}
), payment_links AS (
  SELECT count(DISTINCT fact.actor_id) AS payers,
    count(DISTINCT fact.actor_id) FILTER (WHERE fact.attempts > 1 OR fact.simultaneous > 1) AS ambiguous,
    count(DISTINCT fact.actor_id) FILTER (WHERE fact.attempts <= 1 AND fact.simultaneous = 1 AND linked.actor_id IS NULL) AS unlinked
  FROM billing_candidates AS fact
  LEFT JOIN credited_billing AS linked ON linked.actor_id = fact.actor_id AND linked.event_name = fact.event_name
  WHERE fact.event_name = 'purchase_completed' AND fact.billing_at >= ${rangeStart} AND fact.billing_at < ${rangeEnd}
    AND ${platform(buildPaymentProviderPlatformSql("fact.provider"))} ${buildPaywallActorFiltersSql(filters, "fact")}
), selected_gaps AS (
  SELECT count(*) FILTER (WHERE gap.missing_owner) AS missing_owner,
    count(*) FILTER (WHERE gap.series = 'unclassified') AS unclassified,
    count(*) FILTER (WHERE gap.series = 'unpriced') AS unpriced
  FROM charge_gaps AS gap
  WHERE gap.event_at >= ${rangeStart} AND gap.event_at < ${rangeEnd}
    AND ${platform(buildPaymentProviderPlatformSql("gap.provider"))}
), selected_coverage AS (
  SELECT bool_and(complete AND covered_from <= ${rangeStart} AND covered_to >= ${rangeEnd})
      FILTER (WHERE ${platform(buildPaymentProviderPlatformSql("provider"))})
      AND ${rangeEnd} <= TIMESTAMP '${oneTimeSalesPossibleFrom}' AT TIME ZONE 'UTC'
      AND NOT EXISTS (SELECT 1 FROM one_time_events AS sale
        WHERE sale.event_at >= ${rangeStart} AND sale.event_at < ${rangeEnd}
          AND ${platform(buildPaymentProviderPlatformSql("sale.provider"))}) AS complete,
    max(to_char(covered_from AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') || ' – ' ||
      to_char(covered_to AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI'))
      FILTER (WHERE provider = 'stripe' AND complete AND covered_from < covered_to) AS covered
  FROM provider_coverage
)
SELECT preview_path.*, payment_links.*, hint_path.*, selected_gaps.*, selected_coverage.covered,
  CASE WHEN selected_coverage.complete AND missing_owner = 0 AND unclassified = 0 AND unpriced = 0 THEN 'complete'
    WHEN payers > 0 THEN 'partial' ELSE 'unavailable' END AS payment_coverage,
  (SELECT count(DISTINCT actor_id) FROM starts WHERE unknown_access) AS unknown_access,
  (SELECT jsonb_agg(funnel_counts) FROM funnel_counts) AS groups,
  (SELECT jsonb_agg(by_source ORDER BY version, entry_point) FROM by_source) AS sources,
  (SELECT jsonb_agg(cohort_counts ORDER BY CASE segment WHEN 'New' THEN 1 WHEN 'Returning' THEN 2
    WHEN 'First preview' THEN 3 ELSE 4 END, version NULLS FIRST) FROM cohort_counts) AS cohorts
FROM preview_path CROSS JOIN hint_path CROSS JOIN payment_links CROSS JOIN selected_gaps CROSS JOIN selected_coverage`;
}

function count(row: AdminQueryRow, field: string): number {
  return toInteger(row[field] ?? null, paywallFunnelReportLabel, field);
}

function nullableCount(row: AdminQueryRow, field: string): number | null {
  return row[field] === null ? null : count(row, field);
}

function rows(row: AdminQueryRow, field: string): ReadonlyArray<AdminQueryRow> {
  const values = row[field];
  if (values === null) return [];
  if (!Array.isArray(values) || !values.every(isObjectValue)) {
    throw new Error(`${paywallFunnelReportLabel} requires a list of ${field}.`);
  }
  return values;
}

function readGroup(row: AdminQueryRow) {
  return {
    key: assertIsString(row.group_key, paywallFunnelReportLabel, "group_key"),
    paywallShownCount: count(row, "paywall_shown_count"), productCount: count(row, "product_count"),
    premiumCount: count(row, "premium_count"), purchaseStartedCount: count(row, "purchase_started_count"),
    convertedCount: count(row, "converted_count"), trialCount: count(row, "trial_count"), paidCount: count(row, "paid_count"),
    freeCount: count(row, "free_count"), dismissedCount: count(row, "dismissed_count"),
    unknownChoiceCount: count(row, "unknown_choice_count"), maturingCount: count(row, "maturing_count"),
    firstPaymentPendingCount: count(row, "first_payment_pending_count"),
  };
}

export type PaywallFunnelGroup = Readonly<ReturnType<typeof readGroup>>;
export type PaywallFunnelCounts = Omit<PaywallFunnelGroup, "key">;
export type PaywallFunnelReport = Awaited<ReturnType<typeof loadPaywallFunnelReport>>;

export async function loadPaywallFunnelReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  groupByDimension: FunnelGroupByDimension | null,
  signal: AbortSignal,
) {
  const response = await runAdminQuery(config, buildPaywallFunnelSql(filters, groupByDimension), signal);
  const row = response.resultSets[0]?.rows[0];
  if (response.resultSets.length !== 1 || response.resultSets[0]?.rows.length !== 1 || row === undefined) {
    throw new Error(`${paywallFunnelReportLabel} must return exactly one summary row.`);
  }

  const coverage = row.payment_coverage;
  if (coverage !== "complete" && coverage !== "partial" && coverage !== "unavailable") {
    throw new Error(`${paywallFunnelReportLabel} returned invalid payment coverage.`);
  }
  return {
    generatedAtUtc: response.executedAtUtc,
    groups: rows(row, "groups").map(readGroup),
    sources: rows(row, "sources").map((source) => ({
      entry: assertIsString(source.entry_point, paywallFunnelReportLabel, "entry_point"),
      version: assertIsString(source.version, paywallFunnelReportLabel, "version"),
      shown: count(source, "shown"), prices: nullableCount(source, "prices"),
      premium: count(source, "premium"), styles: count(source, "styles"),
      checkout: count(source, "checkout"), paid: count(source, "paid"), free: count(source, "free_count"),
      dismissed: count(source, "dismissed"), noChoice: count(source, "no_choice"),
      cancelled: count(source, "cancelled"), failed: count(source, "failed"), pending: count(source, "pending"),
    })),
    cohorts: rows(row, "cohorts").map((group) => ({
      segment: assertIsString(group.segment, paywallFunnelReportLabel, "segment"),
      version: group.version === null ? null : assertIsString(group.version, paywallFunnelReportLabel, "version"),
      people: count(group, "people"), mature: count(group, "mature"),
      imported: count(group, "imported"), uncertain: count(group, "uncertain"),
      paid: nullableCount(group, "paid"), maturePaid: nullableCount(group, "mature_paid"),
      measured: count(group, "measured"), cardsUnknown: count(group, "cards_unknown"), five: count(group, "five"),
      reviewed: count(group, "reviewed"), reviewClosed: count(group, "review_closed"),
      returned: count(group, "returned"), returnClosed: count(group, "return_closed"),
      returnObserved: count(group, "return_observed"),
    })),
    previews: count(row, "previews"), expired: count(row, "expired"), kept: count(row, "kept"), visible: count(row, "visible"),
    chosen: count(row, "chosen"), started: count(row, "started"), paid: count(row, "paid"),
    hints: count(row, "hints"), opened: count(row, "opened"),
    payers: count(row, "payers"), ambiguous: count(row, "ambiguous"), unlinked: count(row, "unlinked"),
    coverage, missingOwner: count(row, "missing_owner"), unclassified: count(row, "unclassified"),
    unpriced: count(row, "unpriced"), unknownAccess: count(row, "unknown_access"),
    covered: row.covered === null ? null : assertIsString(row.covered, paywallFunnelReportLabel, "covered"),
  };
}
