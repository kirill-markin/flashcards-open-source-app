import { buildStudyAnsweredEventsFilterSql, excludedActorIdsSqlLines } from "../reviewMetricsSql";
import { buildTrustedActorRowsFilterSql } from "./filterSql";
import { buildIncludedChargesCtesSql } from "./payingAccounts";
import {
  buildDurablePayerSql, buildPaymentCoverageCtesSql, buildPaymentFactActorSql, buildPaymentHistoryCtesSql,
  paymentFactActorIdsSql,
} from "./paymentHistorySql";
import type { AnalyticsDateRange } from "./reportFilters";
import { assertValidDateRange } from "./reportValues";
import { escapeSqlStringLiteral } from "./sql";

function excludeActors(ids: string): string {
  return `  AND NOT EXISTS (
    SELECT 1 FROM unnest(${ids}) AS candidate(actor) JOIN exclusions USING (actor)
  )`;
}

// Use a dedicated campaign per experiment. Delivery days and first opens are different clocks.
// The range covers spend. Allow the full tap attribution window for downloads after the last day.
export function buildAppleAdsAcquisitionSql(range: AnalyticsDateRange): string {
  assertValidDateRange(range, "Apple Ads");
  return `WITH bounds AS (
  SELECT ${escapeSqlStringLiteral(range.from)}::date AS start_day,
    ${escapeSqlStringLiteral(range.to)}::date AS end_day
), imports AS (
  SELECT ad_account_id, app_id, max(imported_at) AS latest_daily_import,
    -- The current UTC day has provisional delivery even after a successful import.
    range_agg(daterange(date_from, least(date_to + 1, (imported_at AT TIME ZONE 'UTC')::date), '[)'))
      @> daterange(start_day, end_day, '[]') AS spend_window_imported
  FROM store_analytics.apple_ads_imports CROSS JOIN bounds
  WHERE report_kind = 'daily' AND date_from <= end_day AND date_to >= start_day
  GROUP BY ad_account_id, app_id, start_day, end_day
), delivery AS (
  SELECT ad_account_id, app_id, campaign_id, max(metadata->>'name') AS campaign,
    sum((metrics#>>'{localSpend,amount}')::numeric) AS spend_usd,
    sum((metrics->>'impressions')::bigint) AS impressions,
    sum((metrics->>'taps')::bigint) AS taps,
    sum((metrics->>'tapInstalls')::bigint) AS tap_installs,
    CASE WHEN bool_and(metrics->>'tapNewDownloads' IS NOT NULL)
      THEN sum((metrics->>'tapNewDownloads')::bigint) END AS tap_new_downloads,
    CASE WHEN bool_and(metrics->>'tapRedownloads' IS NOT NULL)
      THEN sum((metrics->>'tapRedownloads')::bigint) END AS tap_redownloads,
    CASE WHEN bool_and(metrics->>'totalInstalls' IS NOT NULL)
      THEN sum((metrics->>'totalInstalls')::bigint) END AS installs
  FROM store_analytics.apple_ads_reports CROSS JOIN bounds
  WHERE report_kind = 'campaigns' AND report_date BETWEEN start_day AND end_day
  GROUP BY ad_account_id, app_id, campaign_id
), merged_guests AS MATERIALIZED (
  SELECT DISTINCT ON (lower(source_guest_user_id)) lower(source_guest_user_id) AS guest,
    lower(target_user_id) AS account
  FROM auth.guest_upgrade_history
  ORDER BY lower(source_guest_user_id), merged_at DESC, upgrade_id DESC
), exclusions AS MATERIALIZED (
  SELECT DISTINCT coalesce(account, id) AS actor
  FROM (${excludedActorIdsSqlLines.join("\n    ")}) AS excluded(id)
  LEFT JOIN merged_guests ON guest = id
), candidates AS (
  SELECT DISTINCT coalesce(account, e.actor_id::text) AS actor FROM analytics.product_events_resolved e
  JOIN delivery ON e.event_properties->>'campaign_id' = delivery.campaign_id::text
  LEFT JOIN merged_guests ON guest = e.actor_id::text
  WHERE event_name = 'apple_ads_attribution' AND event_properties->>'result' = 'matched'
    AND ${buildTrustedActorRowsFilterSql("e.trust_level")} AND e.actor_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM exclusions WHERE actor = coalesce(account, e.actor_id::text))
), events AS MATERIALIZED (
  SELECT candidates.actor, e.anonymous_id, e.occurred_at AS at_time,
    e.event_id, e.event_name, e.event_properties AS props, e.platform
  FROM analytics.product_events_resolved e
  LEFT JOIN merged_guests ON guest = e.actor_id::text
  JOIN candidates ON candidates.actor = coalesce(account, e.actor_id::text)
  WHERE e.actor_id IS NOT NULL AND ${buildTrustedActorRowsFilterSql("e.trust_level")}
    AND e.occurred_at <= now()
    AND (e.event_name IN ('app_opened', 'apple_ads_attribution', 'card_created', 'paywall_shown', 'purchase_started', 'purchase_finished')
      OR ${buildStudyAnsweredEventsFilterSql("e")})
), opens AS (
  SELECT actor, anonymous_id, min(at_time) AS opened
  FROM events WHERE event_name = 'app_opened' AND platform = 'ios' AND anonymous_id IS NOT NULL
  GROUP BY actor, anonymous_id
), matches AS (
  SELECT DISTINCT ON (actor, anonymous_id) actor, (props->>'campaign_id')::bigint AS campaign_id,
    opened, at_time AS matched_at, event_id, props ? 'click_date' AS has_click_date,
    CASE WHEN pg_input_is_valid(props->>'click_date', 'timestamptz') THEN (props->>'click_date')::timestamptz END AS clicked,
    props->>'conversion_type' AS conversion, props->>'claim_type' AS claim
  FROM events JOIN opens USING (actor, anonymous_id)
  WHERE event_name = 'apple_ads_attribution' AND props->>'result' = 'matched'
  ORDER BY actor, anonymous_id, at_time, event_id
), partial_campaigns AS (
  SELECT campaign_id FROM store_analytics.apple_ads_reports CROSS JOIN bounds
  WHERE report_kind = 'campaigns' AND report_date NOT BETWEEN start_day AND end_day
    AND (metrics->>'taps')::bigint > 0
  UNION
  SELECT campaign_id FROM matches CROSS JOIN bounds
  WHERE (clicked AT TIME ZONE 'UTC')::date NOT BETWEEN start_day AND end_day
), first_open AS (
  SELECT actor, min(at_time) AS first_seen FROM events WHERE event_name = 'app_opened' GROUP BY actor
), scoped_matches AS (
  SELECT matches.*,
    claim = 'Click' AND CASE WHEN clicked IS NOT NULL THEN clicked > opened
      ELSE has_click_date OR campaign_id IN (SELECT campaign_id FROM partial_campaigns) END AS uncertain_tap,
    first_seen = opened AND matched_at >= opened AND matched_at < opened + interval '24 hours'
      AND row_number() OVER (PARTITION BY actor ORDER BY opened, matched_at, event_id) = 1
      AND conversion = 'Download' AND claim = 'Click' AS new_tap
  FROM matches JOIN first_open USING (actor) CROSS JOIN bounds
  WHERE opened >= (start_day::timestamp AT TIME ZONE 'UTC')
    AND opened < ((end_day + 31)::timestamp AT TIME ZONE 'UTC')
), matched AS (
  SELECT DISTINCT ON (actor, campaign_id) scoped_matches.*, new_tap AND NOT uncertain_tap AS acquired
  FROM scoped_matches CROSS JOIN bounds
  WHERE claim IS DISTINCT FROM 'Click' OR clicked IS NULL OR (clicked AT TIME ZONE 'UTC')::date BETWEEN start_day AND end_day
  ORDER BY actor, campaign_id, opened, matched_at, event_id
), engagement AS (
  SELECT m.actor,
    bool_or(e.event_name IN ('review_answered', 'practice_answered')) AS studied,
    bool_or(e.event_name = 'card_created' AND e.props->>'source' = 'ai_chat') AS ai_card,
    count(DISTINCT (e.at_time AT TIME ZONE 'UTC')::date) FILTER (WHERE e.event_name IN ('review_answered', 'practice_answered')) >= 2 AS repeat_study,
    bool_or(e.event_name = 'paywall_shown') AS paywall,
    bool_or(e.event_name = 'purchase_started') AS checkout,
    bool_or(e.event_name = 'app_opened' AND e.at_time >= m.opened + interval '24 hours') AS returned
  FROM matched m JOIN events e ON e.actor = m.actor
    AND e.at_time >= m.opened AND e.at_time < m.opened + interval '168 hours'
  WHERE m.acquired
  GROUP BY m.actor
), ${buildPaymentHistoryCtesSql()}, ${buildPaymentCoverageCtesSql()},
${buildIncludedChargesCtesSql(excludeActors)}, ${buildAcquisitionSalesSql()}, ${buildBuyerCtesSql()}, cohort AS (
  SELECT campaign_id, count(*) AS matched_people,
    count(*) FILTER (WHERE conversion = 'Redownload') AS redownload_people,
    count(*) FILTER (WHERE claim = 'Impression') AS impression_people,
    bool_or(uncertain_tap) AS tap_window_ambiguous,
    count(*) FILTER (WHERE uncertain_tap OR conversion IS NULL OR claim IS NULL OR conversion = 'PreOrder') AS ambiguous_people,
    count(*) FILTER (WHERE conversion = 'Download' AND claim = 'Click' AND NOT uncertain_tap AND NOT acquired) AS returning_tap_people,
    count(*) FILTER (WHERE acquired) AS new_tap_people,
    count(*) FILTER (WHERE acquired AND opened <= now() - interval '168 hours') AS mature_7d,
    count(*) FILTER (WHERE acquired AND ai_card) AS ai_card_7d,
    count(*) FILTER (WHERE acquired AND studied) AS studied_7d,
    count(*) FILTER (WHERE acquired AND repeat_study) AS repeat_study_7d,
    count(*) FILTER (WHERE acquired AND returned) AS returned_24h_to_7d,
    count(*) FILTER (WHERE acquired AND paywall) AS paywall_7d,
    count(*) FILTER (WHERE acquired AND checkout) AS checkout_7d,
    -- Native inventories and best-effort sale facts cannot establish a merchant-wide zero.
    nullif(count(*) FILTER (WHERE acquired AND trial), 0) AS trials_35d,
    nullif(count(*) FILTER (WHERE acquired AND premium), 0) AS first_premium_buyers_35d,
    nullif(count(*) FILTER (WHERE acquired AND styles), 0) AS first_styles_buyers_35d,
    nullif(count(*) FILTER (WHERE acquired AND paid), 0) AS first_payers_35d,
    nullif(count(*) FILTER (WHERE acquired AND unclassified), 0) AS unclassified_payers_35d,
    nullif(count(*) FILTER (WHERE acquired AND renewed), 0) AS renewed_35d,
    nullif(count(*) FILTER (WHERE acquired AND premium_revoked), 0) AS premium_revoked_35d,
    nullif(count(*) FILTER (WHERE acquired AND styles_revoked), 0) AS styles_revoked_35d,
    nullif(count(*) FILTER (WHERE acquired AND (premium_revoked OR styles_revoked)), 0) AS revoked_35d,
    count(*) FILTER (WHERE acquired AND opened <= now() - interval '840 hours') AS mature_35d,
    sum(premium_usd) FILTER (WHERE acquired) AS first_premium_gross_usd_35d,
    sum(styles_usd) FILTER (WHERE acquired) AS first_styles_gross_usd_35d,
    sum(first_usd) FILTER (WHERE acquired AND paid) AS first_gross_usd_35d,
    sum(unclassified_usd) FILTER (WHERE acquired) AS unclassified_gross_usd_35d,
    sum(renewal_usd) FILTER (WHERE acquired) AS renewal_gross_usd_35d
  FROM matched LEFT JOIN engagement USING (actor) LEFT JOIN buyers USING (actor) LEFT JOIN trial_people USING (actor)
  GROUP BY campaign_id
)
SELECT ad_account_id, app_id, delivery.campaign_id, campaign, spend_usd, impressions, taps, tap_installs,
  tap_new_downloads, tap_redownloads, installs, latest_daily_import, coalesce(spend_window_imported, false) AS spend_window_imported,
  matched_people, tap_window_ambiguous, redownload_people, impression_people, ambiguous_people, returning_tap_people, new_tap_people, mature_7d,
  ai_card_7d, studied_7d, repeat_study_7d, returned_24h_to_7d, paywall_7d, checkout_7d, trials_35d, first_payers_35d,
  first_premium_buyers_35d, first_styles_buyers_35d, first_premium_gross_usd_35d, first_styles_gross_usd_35d,
  first_gross_usd_35d, unclassified_payers_35d, unclassified_gross_usd_35d, renewed_35d, renewal_gross_usd_35d,
  premium_revoked_35d, styles_revoked_35d, revoked_35d, mature_35d,
  coalesce(history.status, 'missing') AS apple_history_status,
  history.covered_from AS apple_history_from, history.covered_to AS apple_history_to,
  (SELECT jsonb_object_agg(source, jsonb_build_object('status', coalesce(status, 'missing'),
      'from', covered_from, 'to', covered_to)) FROM billing_sources) AS billing_coverage,
  CASE WHEN spend_window_imported AND NOT tap_window_ambiguous THEN round(spend_usd / first_premium_buyers_35d, 2) END AS premium_cac_usd,
  CASE WHEN spend_window_imported AND NOT tap_window_ambiguous THEN round(spend_usd / first_styles_buyers_35d, 2) END AS styles_cac_usd,
  CASE WHEN spend_window_imported AND NOT tap_window_ambiguous THEN round(spend_usd / first_payers_35d, 2) END AS observed_cac_usd
FROM delivery FULL JOIN imports USING (ad_account_id, app_id)
LEFT JOIN cohort USING (campaign_id)
CROSS JOIN latest_sources AS history
WHERE history.source = 'apple_transactions'
ORDER BY spend_usd DESC NULLS LAST`;
}

function buildAcquisitionSalesSql(): string {
  return `billing_sources AS (
  SELECT source, status, covered_from, covered_to FROM latest_sources
  UNION ALL SELECT 'styles_server_facts', 'no_watermark', NULL, NULL
  UNION ALL
  SELECT 'stripe_refunds', run.status, run.covered_from, run.covered_to
  FROM (VALUES (1)) AS seed(n) LEFT JOIN LATERAL (
    SELECT status, covered_from, covered_to FROM history_runs
    WHERE source = 'stripe_refunds' AND scope_kind = 'provider'
    ORDER BY started_at DESC, run_id DESC LIMIT 1
  ) AS run ON true
), subscription_facts AS (
  SELECT fact_actor.id AS actor, fact.event_name, purchase.purchase_id, purchase.provider, purchase.provider_purchase_id,
    fact.occurred_at AS event_at, fact.server_received_at AS observed_at, fact.event_properties AS props,
    CASE WHEN fact.event_properties->>'price_currency' = 'USD'
      THEN (fact.event_properties->>'price_amount_micros')::numeric / 1000000 END AS usd
  FROM billing.purchases AS purchase
  CROSS JOIN (VALUES ('trial_started'), ('purchase_completed')) AS attachment(event_name)
  JOIN analytics.product_events_resolved AS fact
    ON fact.event_id = analytics.derive_server_event_id(attachment.event_name, ARRAY[purchase.purchase_id::text])
    AND fact.event_name = attachment.event_name AND (fact.event_name = 'trial_started' OR fact.event_properties->>'kind' = 'subscription')
    AND fact.origin = 'server' AND fact.trust_level = 'server_derived'
    AND fact.event_properties->>'provider' = purchase.provider AND fact.event_properties->>'tier' = 'premium'
  ${buildPaymentFactActorSql()}
  WHERE purchase.kind = 'subscription' AND purchase.tier = 'premium' AND purchase.environment = 'production'
    AND fact.identity_state = 'active' AND fact.user_id IS NOT NULL AND ${buildDurablePayerSql("fact_actor.id")}
${excludeActors(paymentFactActorIdsSql)}
), trials AS (
  SELECT * FROM subscription_facts WHERE event_name = 'trial_started'
), trial_people AS (
  SELECT DISTINCT m.actor, true AS trial
  FROM matched m JOIN (
    SELECT actor, event_at FROM trials
    UNION ALL
    SELECT user_id, event_at FROM payment_events WHERE provider = 'stripe' AND series = 'trial'
  ) t ON t.actor = m.actor
  WHERE m.acquired AND t.event_at >= m.opened AND t.event_at < m.opened + interval '840 hours' AND t.event_at <= now()
), ${buildSubscriptionPeriodsSql()}, ${buildNativeSalesSql()}, ${buildStripeSalesSql()}, ${buildStylesSalesSql()}`;
}

function buildSubscriptionPeriodsSql(): string {
  return `google_links AS (
  -- A renewal key links the Play order chain to the purchase without access to private token hashes.
  SELECT orders.subject_id, min(p.purchase_id::text)::uuid AS purchase_id
  FROM google_periods orders
  JOIN billing.history_subjects subject USING (subject_id)
  JOIN billing.purchases p ON p.provider = 'google' AND p.environment = 'production'
    AND p.kind = 'subscription' AND p.user_id = subject.user_id
  JOIN analytics.product_events_resolved renewal
    ON renewal.event_id = analytics.derive_server_event_id('subscription_renewed', ARRAY[p.purchase_id::text, orders.order_id])
    AND renewal.event_name = 'subscription_renewed' AND renewal.origin = 'server' AND renewal.trust_level = 'server_derived'
    AND renewal.event_properties->>'provider' = 'google'
  GROUP BY orders.subject_id HAVING count(DISTINCT p.purchase_id) = 1
), periods AS (
  SELECT event.*, invoice.subscription_id, p.purchase_id, p.status, revoked.occurred_at AS revoked_at,
    lead(event.event_at) OVER (PARTITION BY event.provider, event.subject_id, invoice.subscription_id
      ORDER BY event.event_at, event.payment_id) AS next_at
  FROM subscription_events event
  LEFT JOIN stripe_paid_periods invoice ON event.provider = 'stripe' AND invoice.invoice_id = event.payment_id
    AND invoice.subject_id = event.subject_id
  LEFT JOIN billing.apple_transactions t ON event.provider = 'apple' AND t.environment = 'production'
    AND t.transaction_id = event.payment_id
  LEFT JOIN google_links play ON event.provider = 'google' AND play.subject_id = event.subject_id
  LEFT JOIN billing.purchases p ON p.provider = event.provider AND p.kind = 'subscription'
    AND p.environment = 'production' AND p.tier = 'premium'
    AND (p.provider_purchase_id = coalesce(invoice.subscription_id, t.original_transaction_id) OR p.purchase_id = play.purchase_id)
  LEFT JOIN analytics.product_events_resolved revoked
    ON revoked.event_id = analytics.derive_server_event_id('subscription_revoked', ARRAY[p.purchase_id::text])
    AND revoked.event_name = 'subscription_revoked' AND revoked.origin = 'server' AND revoked.trust_level = 'server_derived'
    AND revoked.event_properties->>'provider' = p.provider AND revoked.event_properties->>'tier' = 'premium'
  WHERE event.series <> 'trial'
), payment_periods AS (
  -- Purchase-level revocations lack a charge ID. A conflicting period cannot establish net eligibility.
  SELECT *, (status = 'revoked' AND next_at IS NULL)
    OR (revoked_at >= event_at AND (next_at IS NULL OR revoked_at < next_at)) AS disputed
  FROM periods
)`;
}

function buildNativeSalesSql(): string {
  return `conversions AS (
  -- A first completion may be a Restore. Require an attachment before payment and agreement across both facts.
  SELECT trial.*, completion.occurred_at AS completed_at, completion.event_properties->>'product_id' AS product_id
  FROM trials trial
  JOIN analytics.product_events_resolved completion
    ON completion.event_id = analytics.derive_server_event_id('purchase_completed', ARRAY[trial.purchase_id::text])
    AND completion.event_name = 'purchase_completed' AND completion.origin = 'server' AND completion.trust_level = 'server_derived'
    AND completion.event_properties->>'provider' = trial.provider AND completion.event_properties->>'kind' = 'subscription'
  WHERE (SELECT bool_and(a.identified AND a.no_transfer AND a.actor_id IS NOT DISTINCT FROM trial.actor)
      AND bool_or(a.positive_purchase)
    FROM native_attachments a WHERE a.purchase_id = trial.purchase_id)
), apple_subscription_checkouts AS (
  -- The same presentation can host retries. Pair a result only with the immediately preceding attempt.
  SELECT actor, event_id, at_time, event_name, props->>'outcome' AS outcome,
    lag(CASE WHEN event_name = 'purchase_started' AND props->>'offer_type' IS DISTINCT FROM 'free_trial'
      THEN at_time END) OVER attempts AS started_at
  FROM events
  WHERE platform = 'ios' AND anonymous_id IS NOT NULL AND props->>'presentation_id' IS NOT NULL
    AND event_name IN ('purchase_started', 'purchase_finished') AND props->>'kind' = 'subscription'
  WINDOW attempts AS (PARTITION BY actor, anonymous_id, props->>'presentation_id' ORDER BY at_time, event_id)
), native_proofs AS (
  SELECT provider, payment_id, actor_id, attributed FROM paid_charges
  WHERE provider IN ('apple', 'google') AND series <> 'one_time'
  UNION
  -- Direct sales and Restores share a purchase-keyed completion. Only a checkout spanning the original charge corroborates it.
  SELECT 'apple', min(t.transaction_id), fact.actor, true
  FROM subscription_facts fact
  JOIN billing.apple_transactions t ON t.environment = 'production' AND t.transaction_id = t.original_transaction_id
    AND t.original_transaction_id = fact.provider_purchase_id AND t.purchased_at = fact.event_at
    AND t.product_id = fact.props->>'product_id' AND t.native_fields->>'inAppOwnershipType' = 'PURCHASED'
    AND t.native_fields->>'offerDiscountType' IS DISTINCT FROM 'FREE_TRIAL'
  JOIN apple_events event ON event.payment_id = t.transaction_id AND event.series = 'first' AND event.native_purchase
  JOIN billing.history_subjects subject ON subject.subject_id = t.subject_id AND subject.account_deleted_at IS NULL
  LEFT JOIN merged_guests owner ON owner.guest = lower(subject.user_id)
  JOIN apple_subscription_checkouts checkout
    ON checkout.actor = fact.actor AND checkout.event_name = 'purchase_finished' AND checkout.outcome = 'completed'
    AND t.purchased_at BETWEEN checkout.started_at AND checkout.at_time
  WHERE fact.provider = 'apple' AND fact.event_name = 'purchase_completed'
    AND coalesce(owner.account, lower(subject.user_id)) = fact.actor
    AND (fact.props->>'price_amount_micros' IS NULL
      OR (fact.props->>'price_amount_micros')::numeric = (t.native_fields->>'price')::numeric * 1000)
    AND (fact.props->>'price_currency' IS NULL OR fact.props->>'price_currency' = t.native_fields->>'currency')
    AND (SELECT bool_and(a.identified AND a.no_transfer AND a.actor_id IS NOT DISTINCT FROM fact.actor
        AND a.positive_purchase IS TRUE)
      FROM native_attachments a WHERE a.purchase_id = fact.purchase_id)
  GROUP BY checkout.event_id, fact.actor
  HAVING count(DISTINCT t.transaction_id) = 1
  UNION
  SELECT 'apple', t.transaction_id, trial.actor, true
  FROM conversions trial
  JOIN billing.apple_transactions t ON t.environment = 'production' AND trial.provider = 'apple'
    AND t.original_transaction_id = trial.provider_purchase_id AND t.native_fields->>'transactionReason' = 'RENEWAL'
    AND t.native_fields->>'inAppOwnershipType' = 'PURCHASED'
    AND t.native_fields->>'offerDiscountType' IS DISTINCT FROM 'FREE_TRIAL'
    AND trial.observed_at < t.purchased_at AND trial.event_at < t.purchased_at
  JOIN apple_events event ON event.payment_id = t.transaction_id AND event.series = 'first'
  JOIN apple_events root ON root.subject_id = t.subject_id AND root.series = 'trial' AND root.event_at = trial.event_at
  WHERE trial.completed_at = t.purchased_at AND trial.product_id = t.product_id
  UNION
  -- Play records verification time on completion. Only a later order-keyed renewal links the purchase to the chain.
  SELECT 'google', first_order.order_id, trial.actor, true
  FROM conversions trial
  JOIN google_periods root ON trial.provider = 'google' AND root.trial_at = trial.event_at
    AND root.period_index = -1 AND root.amount = 0
  JOIN google_periods first_order ON first_order.subject_id = root.subject_id AND first_order.root_id = root.root_id
    AND first_order.paid_at > trial.observed_at AND first_order.paid_at <= trial.completed_at
  JOIN google_events event ON event.payment_id = first_order.order_id AND event.series = 'first'
  JOIN google_periods later ON later.subject_id = root.subject_id AND later.root_id = root.root_id
    AND later.paid_at > trial.completed_at
  JOIN paid_charges proof ON proof.provider = 'google' AND proof.payment_id = later.order_id
    AND proof.attributed AND proof.actor_id = trial.actor AND proof.series = 'recurring'
  JOIN analytics.product_events_resolved renewal
    ON renewal.event_id = analytics.derive_server_event_id('subscription_renewed', ARRAY[trial.purchase_id::text, later.order_id])
    AND renewal.event_name = 'subscription_renewed' AND renewal.origin = 'server' AND renewal.trust_level = 'server_derived'
), native_sales AS (
  SELECT coalesce(proof.actor_id, lower(subject.user_id)) AS actor, event.provider, event.payment_id,
    event.purchase_id, event.event_at AS period_at, event.event_at, CASE WHEN event.series = 'recurring' AND event.native_purchase
      THEN 'resubscribe' ELSE event.series END AS series, proof.attributed AS owned,
    CASE WHEN t.revoked_at IS NOT NULL THEN true
      WHEN g.state IN ('REFUNDED', 'PARTIALLY_REFUNDED', 'CANCELED')
        OR g.native_fields->'orderHistory' ?| ARRAY['refundEvent', 'cancellationEvent'] THEN true
      WHEN event.disputed OR event.purchase_id IS NULL THEN NULL
      WHEN event.provider = 'apple' THEN false
      WHEN g.state = 'PROCESSED' AND coalesce(jsonb_array_length(g.native_fields#>'{orderHistory,partialRefundEvents}'), 0) = 0
        THEN false END AS revoked,
    CASE WHEN t.native_fields->>'currency' = 'USD' THEN (t.native_fields->>'price')::numeric / 1000
      WHEN g.native_fields#>>'{total,currencyCode}' = 'USD' THEN orders.amount END AS usd
  FROM payment_periods event
  JOIN billing.history_subjects subject ON subject.subject_id = event.subject_id
    AND subject.provider = event.provider AND subject.environment = 'production'
  LEFT JOIN (
    SELECT provider, payment_id, min(actor_id) AS actor_id, bool_and(attributed) AS attributed
    FROM native_proofs GROUP BY provider, payment_id HAVING count(DISTINCT actor_id) = 1
  ) proof ON proof.provider = event.provider AND proof.payment_id = event.payment_id
  LEFT JOIN billing.apple_transactions t ON event.provider = 'apple' AND t.environment = 'production'
    AND t.transaction_id = event.payment_id
  LEFT JOIN billing.google_orders g ON event.provider = 'google' AND g.environment = 'production'
    AND g.order_id = event.payment_id
  LEFT JOIN google_subscription_orders orders ON orders.order_id = g.order_id
  WHERE event.provider IN ('apple', 'google')
)`;
}

function buildStripeSalesSql(): string {
  return `stripe_sales AS (
  SELECT lower(subject.user_id) AS actor, 'stripe' AS provider, event.payment_id,
    event.purchase_id, event.event_at AS period_at, paid.at AS event_at, event.series,
    subject.account_deleted_at IS NULL AND subscription.subject_id = subject.subject_id
      AND ${buildDurablePayerSql("lower(subject.user_id)")}
      AND payment.native_fields->'payment'->>'type' IN ('charge', 'payment_intent') AS owned,
    CASE WHEN refunds.refunded OR (event.status = 'revoked'
        AND subscription.native_fields->>'latest_invoice' = event.payment_id) THEN true
      WHEN event.disputed THEN NULL
      WHEN coverage.status = 'succeeded' AND coverage.covered_from <= paid.at AND coverage.covered_to > paid.at
        AND payment.native_fields->'payment'->>(payment.native_fields->'payment'->>'type') IS NOT NULL
        AND refunds.pending IS NOT TRUE THEN false END AS revoked,
    CASE WHEN lower(payment.native_fields->>'currency') = 'usd'
      THEN (payment.native_fields->>'amount_paid')::numeric / 100 END AS usd
  FROM payment_periods event
  JOIN billing.history_subjects subject ON subject.subject_id = event.subject_id AND subject.provider = 'stripe'
    AND subject.environment = 'production'
  JOIN billing.stripe_payments payment ON payment.environment = 'production' AND payment.subject_id = event.subject_id
    AND payment.invoice_id = event.payment_id AND payment.status = 'paid' AND (payment.native_fields->>'amount_paid')::numeric > 0
  LEFT JOIN billing.stripe_subscriptions subscription ON subscription.environment = payment.environment
    AND subscription.subscription_id = event.subscription_id
  CROSS JOIN LATERAL (VALUES (to_timestamp((payment.native_fields#>>'{status_transitions,paid_at}')::double precision))) paid(at)
  JOIN billing_sources coverage ON coverage.source = 'stripe_refunds'
  CROSS JOIN LATERAL (
    SELECT bool_or(status = 'succeeded') AS refunded, bool_or(coalesce(status, '') NOT IN ('failed', 'canceled')) AS pending
    FROM billing.stripe_refunds r WHERE r.environment = 'production'
      AND (r.charge_id = payment.native_fields#>>'{payment,charge}'
        OR r.payment_intent_id = payment.native_fields#>>'{payment,payment_intent}')
  ) refunds
  WHERE event.provider = 'stripe' AND paid.at IS NOT NULL
)`;
}

function buildStylesSalesSql(): string {
  return `styles_purchases AS (
  SELECT p.purchase_id, p.provider, p.provider_purchase_id, p.status, p.provider_status_raw, p.one_time_evidence,
    coalesce(current_owner.account, lower(p.user_id)) AS holder,
    coalesce(prior_owner.account, lower(p.previous_user_id)) AS prior_holder,
    p.account_deleted_at IS NULL AND p.invalidated_at IS NULL AS live,
    (p.one_time_evidence->>'purchasedAt')::timestamptz AS purchased_at,
    (p.one_time_evidence#>>'{price,amountMicros}')::numeric AS micros,
    p.one_time_evidence#>>'{price,currency}' AS currency
  FROM billing.purchases p
  LEFT JOIN merged_guests current_owner ON current_owner.guest = lower(p.user_id)
  LEFT JOIN merged_guests prior_owner ON prior_owner.guest = lower(p.previous_user_id)
  WHERE p.kind = 'one_time' AND p.tier = 'styles' AND p.environment = 'production'
), styles_observations AS (
  SELECT sale.user_id AS actor, sale.provider, sale.purchase_id, sale.event_at, sale.amount_micros, sale.currency, sale.identified
  FROM one_time_events sale WHERE sale.event_name = 'purchase_completed'
  UNION ALL
  -- Publishing can fail after commit. Only Stripe locks the buyer to the Checkout account.
  SELECT candidate.actor, p.provider, p.purchase_id::text, p.purchased_at, p.micros,
    CASE WHEN row_number() OVER (PARTITION BY p.purchase_id ORDER BY candidate.actor = p.holder DESC) = 1 THEN p.currency END,
    p.provider = 'stripe' AND ${buildDurablePayerSql("candidate.actor")}
  FROM styles_purchases p
  CROSS JOIN LATERAL (SELECT p.holder AS actor UNION SELECT p.prior_holder) candidate
  JOIN matched m ON m.actor = candidate.actor AND m.acquired
  WHERE p.purchased_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM one_time_facts fact
      WHERE fact.purchase_id = p.purchase_id::text AND fact.event_name = 'purchase_completed')
), styles_sales AS (
  SELECT sale.actor, sale.provider, sale.purchase_id AS payment_id, p.purchase_id,
    sale.event_at AS period_at, sale.event_at, 'one_time' AS series,
    sale.identified AND sale.amount_micros > 0
      AND p.purchased_at = sale.event_at AND p.micros = sale.amount_micros AND p.currency = sale.currency
      AND CASE WHEN p.provider = 'stripe' THEN p.live AND p.holder = sale.actor
          AND (p.prior_holder IS NULL OR p.prior_holder = sale.actor)
          AND p.one_time_evidence->>'productId' ~ '^prod_[A-Za-z0-9]+$'
        ELSE p.one_time_evidence->>'productId' = 'styles_lifetime' AND EXISTS (
          -- A Restore presenter can receive the first server fact. Corroborate it with a completed native checkout.
          SELECT 1 FROM events started JOIN events finished USING (actor, anonymous_id, platform)
          WHERE started.actor = sale.actor AND started.platform = CASE p.provider WHEN 'apple' THEN 'ios' WHEN 'google' THEN 'android' END
            AND started.event_name = 'purchase_started' AND started.props->>'kind' = 'one_time'
            AND finished.event_name = 'purchase_finished' AND finished.props->>'kind' = 'one_time'
            AND finished.props->>'outcome' = 'completed'
            AND started.props->>'presentation_id' = finished.props->>'presentation_id'
            AND sale.event_at BETWEEN started.at_time AND finished.at_time
        ) END AS owned,
    CASE WHEN refund.event_id IS NOT NULL OR p.status = 'revoked' OR p.one_time_evidence->>'revocation' IS NOT NULL THEN true
      WHEN p.status = 'active'
        AND p.provider_status_raw IS DISTINCT FROM 'REFUND_PRORATED' AND NOT EXISTS (
          SELECT 1 FROM billing.stripe_refunds r WHERE p.provider = 'stripe' AND r.environment = 'production'
            AND r.payment_intent_id = p.provider_purchase_id AND coalesce(r.status, '') NOT IN ('failed', 'canceled')
        ) THEN false END AS revoked,
    CASE WHEN sale.currency = 'USD' THEN sale.amount_micros / 1000000 END AS usd
  FROM styles_observations sale
  LEFT JOIN styles_purchases p ON p.purchase_id::text = sale.purchase_id AND p.provider = sale.provider
  LEFT JOIN one_time_events refund ON refund.provider = sale.provider AND refund.purchase_id = sale.purchase_id
    AND refund.event_name = 'purchase_revoked'
  WHERE sale.amount_micros IS DISTINCT FROM 0
)`;
}

function buildBuyerCtesSql(): string {
  // Retain earlier, disputed and revoked payments in the chronology. None can turn a later buyer into a new one.
  return `subscription_sales AS (
  SELECT * FROM native_sales
  UNION ALL SELECT * FROM stripe_sales
), sales AS (
  SELECT * FROM subscription_sales
  UNION ALL SELECT * FROM styles_sales
  UNION ALL
  SELECT fact.actor, fact.provider, fact.purchase_id::text, fact.purchase_id, fact.event_at, fact.event_at,
    'unclassified', false, NULL, CASE WHEN fact.provider <> 'google' AND NOT history.priced THEN fact.usd END
  FROM subscription_facts fact
  CROSS JOIN LATERAL (
    -- An unlinked order may already carry this amount. Retain the attachment without adding its price twice.
    SELECT count(sale.usd) > 0 AS priced,
      bool_or(sale.purchase_id = fact.purchase_id AND coalesce(account, sale.actor) = fact.actor) AS linked
    FROM subscription_sales sale LEFT JOIN merged_guests ON guest = sale.actor
    WHERE sale.provider = fact.provider AND sale.period_at <= fact.event_at
      AND (sale.purchase_id = fact.purchase_id OR (sale.purchase_id IS NULL AND coalesce(account, sale.actor) = fact.actor))
  ) history
  WHERE fact.event_name = 'purchase_completed' AND history.linked IS NOT TRUE
), ranked_sales AS (
  SELECT m.actor, m.opened, sale.event_at, sale.period_at, sale.series, sale.owned, sale.revoked, sale.usd,
    sale.series = 'one_time' AS is_styles,
    -- One Stripe invoice can have multiple successful payments.
    (sale.provider, sale.payment_id) = first_value((sale.provider, sale.payment_id)) OVER (
      PARTITION BY m.actor, sale.series = 'one_time' ORDER BY sale.period_at, sale.provider, sale.payment_id
    ) AS first_period,
    min(sale.period_at) OVER (PARTITION BY m.actor) AS first_observed
  FROM sales sale LEFT JOIN merged_guests ON guest = sale.actor
  JOIN matched m ON m.actor = coalesce(account, sale.actor) AND m.acquired
  WHERE sale.event_at <= now() AND sale.event_at < m.opened + interval '840 hours'
), classified AS (
  SELECT *, owned AND NOT revoked AND first_period AND period_at >= opened
      AND (is_styles OR series = 'first') AS first_product,
    first_observed >= opened AS new_buyer,
    owned IS NOT TRUE OR revoked IS NULL OR series = 'unclassified' AS uncertain,
    owned AND NOT revoked AND series = 'recurring' AS renewal
  FROM ranked_sales WHERE event_at >= opened
), buyers AS (
  SELECT actor,
    bool_or(first_product AND NOT is_styles) AS premium,
    bool_or(first_product AND is_styles) AS styles,
    bool_or(first_product AND new_buyer) AS paid,
    bool_or(uncertain) AS unclassified,
    sum(usd) FILTER (WHERE uncertain) AS unclassified_usd,
    bool_or(renewal) AS renewed,
    bool_or(owned AND revoked AND NOT is_styles) AS premium_revoked,
    bool_or(owned AND revoked AND is_styles) AS styles_revoked,
    sum(usd) FILTER (WHERE first_product AND NOT is_styles) AS premium_usd,
    sum(usd) FILTER (WHERE first_product AND is_styles) AS styles_usd,
    sum(usd) FILTER (WHERE first_product) AS first_usd,
    sum(usd) FILTER (WHERE renewal) AS renewal_usd
  FROM classified GROUP BY actor
)`;
}
