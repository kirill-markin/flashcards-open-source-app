import { buildExcludedActorSqlLines } from "../reviewMetricsSql";
import {
  buildGoogleSubscriptionOrdersCteSql,
  buildPaymentCoverageCtesSql,
  buildStripePositiveInvoicePaymentsCteSql,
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
import { escapeSqlStringLiteral } from "./sql";

const reportLabel = "Paying accounts report";

export type PayingAccountsBucket = Readonly<{ bucket: ReportBucket }> & Readonly<
  | { payers: number; coverage: "complete" | "partial" }
  | { payers: null; coverage: "unavailable" }
>;

function buildDurablePayerSql(actorIdSql: string): string {
  // A proved account union moves identities and memberships out of its retained source profile.
  // Erasure also removes account exclusions, so historical pseudonyms cannot establish eligibility.
  return `(EXISTS (
      SELECT 1 FROM auth.user_identities AS identity WHERE lower(identity.user_id) = ${actorIdSql}
    ) OR EXISTS (
      SELECT 1 FROM org.workspace_memberships AS membership WHERE lower(membership.user_id) = ${actorIdSql}
    ))`;
}

function buildApplePayingAccountsSql(range: AnalyticsDateRange): string {
  // Only the transaction-keyed Apple facts require the same attached owner on both sides of
  // a transition. A generic first-payment fact can be emitted by an initial restore or reattach.
  return `SELECT transaction.purchased_at AS event_at, actor.id AS actor_id, true AS attributed
  FROM billing.apple_transactions AS transaction
  JOIN billing.purchases AS purchase ON purchase.provider = 'apple' AND purchase.environment = transaction.environment
    AND purchase.provider_purchase_id = transaction.original_transaction_id
  CROSS JOIN LATERAL (
    VALUES (CASE transaction.native_fields->>'transactionReason'
      WHEN 'RENEWAL' THEN 'subscription_renewed'
      WHEN 'PURCHASE' THEN 'purchase_completed' END)
  ) AS expected(event_name)
  JOIN analytics.product_events_resolved AS fact
    ON fact.event_id = analytics.derive_server_event_id(expected.event_name,
      ARRAY[purchase.purchase_id::text, transaction.transaction_id])
    AND fact.event_name = expected.event_name AND fact.occurred_at = transaction.purchased_at
  LEFT JOIN LATERAL (
    SELECT target_user_id FROM auth.guest_upgrade_history
    WHERE source_guest_user_id = fact.actor_id::text ORDER BY merged_at DESC LIMIT 1
  ) AS upgrade ON true
  CROSS JOIN LATERAL (VALUES (lower(COALESCE(upgrade.target_user_id, fact.actor_id::text)))) AS actor(id)
  WHERE transaction.environment = 'production'
    AND transaction.purchased_at >= ${escapeSqlStringLiteral(range.from)}::timestamp AT TIME ZONE 'UTC'
    AND transaction.purchased_at < (${escapeSqlStringLiteral(range.to)}::date + 1)::timestamp AT TIME ZONE 'UTC'
    AND transaction.native_fields->>'type' = 'Auto-Renewable Subscription'
    AND transaction.native_fields->>'inAppOwnershipType' = 'PURCHASED'
    AND transaction.native_fields->>'offerDiscountType' IS DISTINCT FROM 'FREE_TRIAL'
    AND (transaction.native_fields->>'price')::numeric > 0
    AND fact.origin = 'server' AND fact.trust_level = 'server_derived'
    AND fact.event_properties->>'provider' = 'apple'
    AND fact.user_id IS NOT NULL AND fact.actor_id IS NOT NULL AND fact.identity_state = 'active'
    AND ${buildDurablePayerSql("actor.id")}`;
}

function buildGooglePayingAccountsSql(range: AnalyticsDateRange): string {
  // Restore can publish a renewal under the new owner. Require a recorded attachment before the
  // charge and use the matching owner records only to rule out ownership changes.
  return `SELECT orders.paid_at AS event_at, fact.actor_id::text AS actor_id, true AS attributed
  FROM google_subscription_orders AS orders
  JOIN billing.history_subjects AS subject
    ON subject.subject_id = orders.subject_id AND subject.provider = 'google'
    AND subject.environment = 'production' AND subject.account_deleted_at IS NULL
  JOIN billing.purchases AS purchase
    ON purchase.user_id = subject.user_id AND purchase.provider = 'google'
    AND purchase.environment = 'production' AND purchase.kind = 'subscription'
    AND purchase.previous_user_id IS NULL AND purchase.account_deleted_at IS NULL
  JOIN analytics.product_events_resolved AS fact
    ON fact.event_id = analytics.derive_server_event_id('subscription_renewed',
      ARRAY[purchase.purchase_id::text, orders.order_id])
    AND fact.event_name = 'subscription_renewed' AND fact.origin = 'server'
    AND fact.trust_level = 'server_derived' AND fact.event_properties->>'provider' = 'google'
    AND fact.user_id IS NOT NULL AND fact.identity_state = 'active'
    AND fact.actor_id::text = lower(purchase.user_id)
  WHERE orders.amount > 0
    AND orders.paid_at >= ${escapeSqlStringLiteral(range.from)}::timestamp AT TIME ZONE 'UTC'
    AND orders.paid_at < (${escapeSqlStringLiteral(range.to)}::date + 1)::timestamp AT TIME ZONE 'UTC'
    AND ${buildDurablePayerSql("fact.actor_id::text")}
    AND EXISTS (
      SELECT 1
      FROM (VALUES ('trial_started'), ('purchase_completed')) AS attachment(event_name)
      JOIN analytics.product_events_resolved AS proof
        ON proof.event_id = analytics.derive_server_event_id(attachment.event_name, ARRAY[purchase.purchase_id::text])
        AND proof.event_name = attachment.event_name AND proof.origin = 'server'
        AND proof.trust_level = 'server_derived' AND proof.event_properties->>'provider' = 'google'
      HAVING bool_or(proof.server_received_at <= orders.paid_at AND proof.ingested_at <= orders.paid_at)
        AND bool_and(proof.user_id IS NOT NULL AND proof.identity_state = 'active'
          AND proof.actor_id IS NOT DISTINCT FROM fact.actor_id)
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
  const paidSources = [
    ...(apple ? [buildApplePayingAccountsSql(range)] : []),
    ...(google ? [buildGooglePayingAccountsSql(range)] : []),
    ...(stripe ? [`SELECT payment.paid_at AS event_at,
    lower(subject.user_id) AS actor_id,
    subject.account_deleted_at IS NULL AND payment.invoice_known
      AND payment.payment_type IN ('charge', 'payment_intent') AS attributed
  FROM stripe_positive_invoice_payments AS payment
  JOIN billing.history_subjects AS subject ON subject.subject_id = payment.subject_id
  WHERE subject.provider = 'stripe' AND subject.environment = 'production'`] : []),
  ];
  const completeSql = apple || google ? "false" : stripe ? `unattributed = 0 AND NOT EXISTS (
    SELECT 1 FROM latest_sources AS source WHERE source.provider = 'stripe'
      AND (source.status IS DISTINCT FROM 'succeeded' OR source.covered_from IS NULL OR source.covered_to IS NULL
        OR source.covered_from > counts.selected_from::timestamp AT TIME ZONE 'UTC'
        OR source.covered_to < (counts.selected_to + 1)::timestamp AT TIME ZONE 'UTC')
  )` : "true";
  return `WITH ${buildReportBucketsCteSql(period, range)},
${google ? `${buildGoogleSubscriptionOrdersCteSql()},` : ""}
${stripe ? `${buildStripePositiveInvoicePaymentsCteSql()}, ${buildPaymentCoverageCtesSql()},` : ""}
paid_charges AS (
  ${paidSources.length === 0
    ? "SELECT NULL::timestamptz AS event_at, NULL::text AS actor_id, false AS attributed WHERE false"
    : paidSources.join("\n  UNION ALL\n  ")}
), included_charges AS (
  SELECT event_at, actor_id, attributed FROM paid_charges
  WHERE true
${buildExcludedActorSqlLines("actor_id").join("\n")}
), counts AS (
  SELECT buckets.*, COUNT(DISTINCT charge.actor_id) FILTER (WHERE charge.attributed) AS payers,
    COUNT(charge.event_at) FILTER (WHERE charge.actor_id IS NULL OR charge.attributed IS NOT TRUE) AS unattributed
  FROM report_buckets AS buckets
  LEFT JOIN included_charges AS charge
    ON charge.event_at >= buckets.selected_from::timestamp AT TIME ZONE 'UTC'
    AND charge.event_at < (buckets.selected_to + 1)::timestamp AT TIME ZONE 'UTC'
  GROUP BY buckets.bucket_date, buckets.selected_from, buckets.selected_to
), covered AS (
  SELECT counts.*, ${completeSql} AS complete FROM counts
)
SELECT ${buildReportBucketColumnsSql("covered")},
  CASE WHEN complete OR payers > 0 THEN payers END AS payers,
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
      return { bucket, payers, coverage };
    }
    throw new Error(`${reportLabel} returned inconsistent payer count and coverage for ${bucket.key}.`);
  });
}
