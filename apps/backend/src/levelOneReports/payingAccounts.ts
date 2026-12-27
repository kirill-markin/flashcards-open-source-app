import { buildExcludedActorSqlLines } from "../reviewMetricsSql";
import { buildEventPlatformsNarrowingSql } from "./filterSql";
import {
  buildDurablePayerSql,
  buildPaymentCoverageCtesSql,
  buildPaymentFactActorSql,
  buildPaymentHistoryCtesSql,
  buildPaymentProviderPlatformSql,
  oneTimeSalesPossibleFrom,
  paymentFactActorIdsSql,
  paymentProviderPlatforms,
} from "./paymentHistorySql";
import type { AnalyticsDateRange, ReviewEventPlatform } from "./reportFilters";
import {
  buildReportBucketColumnsSql,
  buildReportBucketsCteSql,
  parseReportBucket,
  type ReportBucket,
  type ReportPeriod,
} from "./reportPeriod";
import type { ReportQueryResultSet } from "./reportQuery";
import { assertValidDateRange, parseActivityCount } from "./reportValues";

const reportLabel = "Paying accounts report";

export type PayingAccountsBucket = Readonly<{
  bucket: ReportBucket;
  firstPayments?: Readonly<{ subscription: number; oneTime: number }>;
}> & Readonly<
  | { payers: number; coverage: "complete" | "partial" }
  | { payers: null; coverage: "unavailable" }
>;

function buildApplePayingAccountsSql(): string {
  // Only the transaction-keyed Apple facts require the same attached owner on both sides of
  // a transition. A generic first-payment fact can be emitted by an initial restore or reattach.
  return `SELECT 'apple' AS provider, transaction.transaction_id AS payment_id,
    transaction.purchased_at AS event_at, fact_actor.id AS actor_id, true AS attributed,
    fact_actor.recorded_id, ${paymentFactActorIdsSql} AS actor_ids
  FROM billing.apple_transactions AS transaction
  JOIN billing.purchases AS purchase ON purchase.provider = 'apple' AND purchase.environment = transaction.environment
    AND purchase.provider_purchase_id = transaction.original_transaction_id AND purchase.kind = 'subscription'
  CROSS JOIN LATERAL (
    VALUES (CASE transaction.native_fields->>'transactionReason'
      WHEN 'RENEWAL' THEN 'subscription_renewed'
      WHEN 'PURCHASE' THEN 'purchase_completed' END)
  ) AS expected(event_name)
  JOIN analytics.product_events_resolved AS fact
    ON fact.event_id = analytics.derive_server_event_id(expected.event_name,
      ARRAY[purchase.purchase_id::text, transaction.transaction_id])
    AND fact.event_name = expected.event_name AND fact.occurred_at = transaction.purchased_at
  ${buildPaymentFactActorSql()}
  WHERE transaction.environment = 'production'
    AND transaction.native_fields->>'type' = 'Auto-Renewable Subscription'
    AND transaction.native_fields->>'inAppOwnershipType' = 'PURCHASED'
    AND transaction.native_fields->>'offerDiscountType' IS DISTINCT FROM 'FREE_TRIAL'
    AND (transaction.native_fields->>'price')::numeric > 0
    AND fact.origin = 'server' AND fact.trust_level = 'server_derived'
    AND fact.event_properties->>'provider' = 'apple'
    AND fact.user_id IS NOT NULL AND fact.actor_id IS NOT NULL AND fact.identity_state = 'active'
    AND ${buildDurablePayerSql("fact_actor.id")}`;
}

type BuildChargeExclusionSql = (actorIds: string) => string;

// A purchase-level fact can arrive on Restore. Only an observation already recorded at the
// time of a later payment makes that payment's first-ever status uncertain.
function buildNativeAttachmentsCteSql(excludeActors: BuildChargeExclusionSql): string {
  // Keep excluded attachments in the ownership check so another attachment cannot qualify the order alone.
  return `native_attachments AS (
  SELECT purchase.purchase_id, fact_actor.id AS actor_id, fact_actor.no_transfer,
    fact.event_name = 'purchase_completed' AND fact.event_properties->>'kind' = 'subscription'
      AND COALESCE((fact.event_properties->>'price_amount_micros')::numeric > 0,
        purchase.provider = 'apple' AND EXISTS (
          SELECT 1 FROM billing.apple_transactions AS transaction
          WHERE transaction.environment = purchase.environment
            AND transaction.original_transaction_id = purchase.provider_purchase_id
            AND transaction.product_id = fact.event_properties->>'product_id'
            AND transaction.purchased_at = fact.occurred_at
            AND transaction.native_fields->>'type' = 'Auto-Renewable Subscription'
            AND transaction.native_fields->>'inAppOwnershipType' = 'PURCHASED'
            AND transaction.native_fields->>'offerDiscountType' IS DISTINCT FROM 'FREE_TRIAL'
            AND (transaction.native_fields->>'price')::numeric > 0
        )) AS positive_purchase,
    fact.user_id IS NOT NULL AND fact.identity_state = 'active'
${excludeActors(paymentFactActorIdsSql)} AS identified,
    GREATEST(fact.server_received_at, fact.ingested_at) AS observed_at
  FROM billing.purchases AS purchase
  CROSS JOIN (VALUES ('trial_started'), ('purchase_completed')) AS attachment(event_name)
  JOIN analytics.product_events_resolved AS fact
    ON fact.event_id = analytics.derive_server_event_id(attachment.event_name, ARRAY[purchase.purchase_id::text])
    AND fact.event_name = attachment.event_name AND fact.origin = 'server'
    AND fact.trust_level = 'server_derived' AND fact.event_properties->>'provider' = purchase.provider
  ${buildPaymentFactActorSql()}
  WHERE purchase.provider IN ('apple', 'google') AND purchase.environment = 'production'
    AND purchase.kind = 'subscription'
)`;
}

function buildGoogleRenewalsCteSql(excludeActors: BuildChargeExclusionSql): string {
  return `google_renewals AS (
  SELECT orders.order_id, orders.subject_id, orders.root_id, orders.paid_at, purchase.purchase_id,
    purchase.linked_from_purchase_id IS NOT NULL AS linked, lower(purchase.user_id) AS owner_id,
    fact_actor.id AS actor_id, fact_actor.no_transfer, fact_actor.recorded_id, ${paymentFactActorIdsSql} AS actor_ids,
    fact.user_id IS NOT NULL AND fact.identity_state = 'active'
${excludeActors(paymentFactActorIdsSql)} AS identified,
    GREATEST(fact.server_received_at, fact.ingested_at) AS observed_at
  FROM google_periods AS orders
  JOIN billing.history_subjects AS subject
    ON subject.subject_id = orders.subject_id AND subject.provider = 'google'
    AND subject.environment = 'production' AND subject.account_deleted_at IS NULL
  JOIN billing.purchases AS purchase
    ON purchase.user_id = subject.user_id AND purchase.provider = 'google'
    AND purchase.environment = 'production' AND purchase.kind = 'subscription'
    AND purchase.account_deleted_at IS NULL
  JOIN analytics.product_events_resolved AS fact
    ON fact.event_id = analytics.derive_server_event_id('subscription_renewed',
      ARRAY[purchase.purchase_id::text, orders.order_id])
    AND fact.event_name = 'subscription_renewed' AND fact.origin = 'server'
    AND fact.trust_level = 'server_derived' AND fact.event_properties->>'provider' = 'google'
  ${buildPaymentFactActorSql()}
  WHERE orders.amount > 0 AND orders.paid_at IS NOT NULL
)`;
}

function buildGooglePayingAccountsSql(): string {
  // A paid replacement can have only renewal facts. Restore can change the owner, so require
  // independent evidence observed by charge time and agreement across all attachments.
  return `SELECT 'google' AS provider, renewal.order_id AS payment_id,
    renewal.paid_at AS event_at, renewal.actor_id,
    attachment.no_transfer AND renewal.actor_id = renewal.owner_id AS attributed,
    renewal.recorded_id, renewal.actor_ids
  FROM google_renewals AS renewal
  JOIN LATERAL (
    SELECT bool_or(proof.no_transfer AND proof.observed_at <= renewal.paid_at) AS no_transfer
    FROM (
      SELECT actor_id, no_transfer, identified, observed_at FROM native_attachments
      WHERE purchase_id = renewal.purchase_id
      UNION ALL
      SELECT actor_id, no_transfer, identified, observed_at FROM google_renewals AS prior
      WHERE renewal.linked AND prior.purchase_id = renewal.purchase_id
        AND prior.subject_id = renewal.subject_id AND prior.root_id = renewal.root_id
        AND prior.paid_at < renewal.paid_at
    ) AS proof
    HAVING bool_or(proof.observed_at <= renewal.paid_at)
      AND bool_and(proof.identified AND proof.actor_id IS NOT DISTINCT FROM renewal.actor_id)
  ) AS attachment ON true
  WHERE renewal.identified AND ${buildDurablePayerSql("renewal.actor_id")}`;
}

// Rank all retained charges before filtering. A renewal or an unclassified charge can rule out a
// later first payment, but neither establishes one. Native history ownership alone is not proof.
export function buildIncludedChargesCtesSql(excludeActors: BuildChargeExclusionSql): string {
  return `${buildNativeAttachmentsCteSql(excludeActors)}, ${buildGoogleRenewalsCteSql(excludeActors)}, subscription_charges AS (
  ${buildApplePayingAccountsSql()}
  UNION ALL
  ${buildGooglePayingAccountsSql()}
  UNION ALL
  SELECT 'stripe', payment.invoice_id, payment.paid_at, lower(subject.user_id),
    subject.account_deleted_at IS NULL AND payment.invoice_known
      AND payment.payment_type IN ('charge', 'payment_intent'),
    NULL::text, ARRAY[lower(subject.user_id)]
  FROM stripe_positive_invoice_payments AS payment
  JOIN billing.history_subjects AS subject ON subject.subject_id = payment.subject_id
  WHERE subject.provider = 'stripe' AND subject.environment = 'production'
), paid_charges AS (
  SELECT charge.provider, charge.payment_id, charge.event_at, charge.actor_id, charge.attributed,
    charge.recorded_id, event.series
  FROM subscription_charges AS charge
  LEFT JOIN subscription_events AS event USING (provider, payment_id, event_at)
  WHERE true
${excludeActors("charge.actor_ids")}
  UNION ALL
  SELECT provider, event_id::text, event_at, user_id, identified, recorded_id, 'one_time'
  FROM one_time_events WHERE event_name = 'purchase_completed' AND amount_micros > 0
), included_charges AS (
  SELECT paid_charges.*,
    row_number() OVER (PARTITION BY actor_id ORDER BY event_at, provider, payment_id, attributed DESC NULLS LAST) = 1
      AND NOT EXISTS (SELECT 1 FROM native_attachments AS prior
        WHERE prior.identified AND prior.positive_purchase
          AND prior.actor_id IN (paid_charges.actor_id, paid_charges.recorded_id)
          AND prior.observed_at < paid_charges.event_at) AS first_candidate
  FROM paid_charges
)`;
}

export function buildPayingAccountsSql(
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
): string {
  const range = assertValidDateRange(dateRange, reportLabel);
  const apple = eventPlatforms.includes(paymentProviderPlatforms.apple);
  const google = eventPlatforms.includes(paymentProviderPlatforms.google);
  const stripe = eventPlatforms.includes(paymentProviderPlatforms.stripe);
  const subscriptionsCompleteSql = apple || google ? "false" : stripe ? `NOT EXISTS (
    SELECT 1 FROM latest_sources AS source WHERE source.provider = 'stripe'
      AND (source.status IS DISTINCT FROM 'succeeded' OR source.covered_from IS NULL OR source.covered_to IS NULL
        OR source.covered_from > counts.selected_from::timestamp AT TIME ZONE 'UTC'
        OR source.covered_to < (counts.selected_to + 1)::timestamp AT TIME ZONE 'UTC')
  )` : "true";
  const oneTimeCompleteSql = apple || google || stripe ? `counts.selected_to < DATE '${oneTimeSalesPossibleFrom}'
    AND NOT EXISTS (
      SELECT 1 FROM one_time_events AS event
      WHERE event.event_at >= counts.selected_from::timestamp AT TIME ZONE 'UTC'
        AND event.event_at < (counts.selected_to + 1)::timestamp AT TIME ZONE 'UTC'
        ${buildEventPlatformsNarrowingSql(buildPaymentProviderPlatformSql("event.provider"), eventPlatforms)}
    )` : "true";
  return `WITH ${buildReportBucketsCteSql(period, range)}, ${buildPaymentHistoryCtesSql()}, ${buildPaymentCoverageCtesSql()},
${buildIncludedChargesCtesSql((actorIds) => buildExcludedActorSqlLines(`ANY(${actorIds})`).join("\n"))}, counts AS (
  SELECT buckets.*, COUNT(DISTINCT charge.actor_id) FILTER (WHERE charge.attributed) AS payers,
    COUNT(charge.actor_id) FILTER (WHERE charge.attributed AND charge.first_candidate AND charge.series = 'first') AS first_subscriptions,
    COUNT(charge.actor_id) FILTER (WHERE charge.attributed AND charge.first_candidate AND charge.series = 'one_time') AS first_one_time,
    COUNT(charge.event_at) FILTER (WHERE charge.actor_id IS NULL OR charge.attributed IS NOT TRUE) AS unattributed
  FROM report_buckets AS buckets
  LEFT JOIN included_charges AS charge
    ON charge.event_at >= buckets.selected_from::timestamp AT TIME ZONE 'UTC'
    AND charge.event_at < (buckets.selected_to + 1)::timestamp AT TIME ZONE 'UTC'
    ${buildEventPlatformsNarrowingSql(buildPaymentProviderPlatformSql("charge.provider"), eventPlatforms)}
  GROUP BY buckets.bucket_date, buckets.selected_from, buckets.selected_to
), covered AS (
  SELECT counts.*, unattributed = 0 AND ${subscriptionsCompleteSql} AND ${oneTimeCompleteSql} AS complete FROM counts
)
SELECT ${buildReportBucketColumnsSql("covered")},
  CASE WHEN complete OR payers > 0 THEN payers END AS payers,
  CASE WHEN payers > 0 THEN first_subscriptions END AS first_subscriptions,
  CASE WHEN payers > 0 THEN first_one_time END AS first_one_time,
  CASE WHEN complete THEN 'complete' WHEN payers > 0 THEN 'partial' ELSE 'unavailable' END AS coverage
FROM covered ORDER BY bucket_date`;
}

export function parsePayingAccountsBuckets(result: ReportQueryResultSet): ReadonlyArray<PayingAccountsBucket> {
  if (result.rows.length === 0) throw new Error(`${reportLabel} must return at least one bucket.`);
  const keys = new Set<string>();
  return result.rows.map((row) => {
    const bucket = parseReportBucket(row, reportLabel);
    if (keys.has(bucket.key) || bucket.key > bucket.from || bucket.from > bucket.to) {
      throw new Error(`${reportLabel} returned invalid or duplicate bucket bounds for ${bucket.key}.`);
    }
    keys.add(bucket.key);
    if (row.payers === undefined) throw new Error(`${reportLabel} requires payers.`);
    const payers = parseActivityCount(row.payers, reportLabel, "payers");
    const coverage = row.coverage;
    if (payers === null && coverage === "unavailable") return { bucket, payers, coverage };
    if (payers !== null && (coverage === "complete" || (coverage === "partial" && payers > 0))) {
      const subscription = parseActivityCount(row.first_subscriptions ?? null, reportLabel, "first_subscriptions");
      const oneTime = parseActivityCount(row.first_one_time ?? null, reportLabel, "first_one_time");
      if (subscription === null && oneTime === null) return { bucket, payers, coverage };
      if (subscription === null || oneTime === null || subscription + oneTime > payers) {
        throw new Error(`${reportLabel} returned inconsistent first payment counts for ${bucket.key}.`);
      }
      return { bucket, payers, coverage, firstPayments: { subscription, oneTime } };
    }
    throw new Error(`${reportLabel} returned inconsistent payer count and coverage for ${bucket.key}.`);
  });
}
