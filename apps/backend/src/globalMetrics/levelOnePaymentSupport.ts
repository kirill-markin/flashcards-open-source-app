import { buildCancellationEventsCteSql } from "../levelOneReports/cancellationsSql";
import { buildPaymentHistoryCtesSql, paymentProviderPlatforms } from "../levelOneReports/paymentHistorySql";
import type { AnalyticsDateRange } from "../levelOneReports/reportFilters";
import {
  buildReportBucketColumnsSql,
  buildReportBucketsCteSql,
  type ReportPeriod,
} from "../levelOneReports/reportPeriod";
import { escapeSqlStringLiteral } from "../levelOneReports/sql";
import { buildPaymentBucketEventTimeSql, paymentSeries, type PaymentSeries } from "../levelOneReports/whoPaidUs";

export type PaymentInputSeries = PaymentSeries | "cancellations";

// Stripe Checkout binds each customer to a reserved identity (billing/stripe/identityStore.ts).
// Only guest upgrades, proved unions and erasure change its owner (billing/identity.ts and
// 0206_account_billing_union.sql). Upgrades and unions move the binding to the surviving actor.
// Apple and Google restores can reattach history and can emit cancellation facts during a restore.
export function buildLevelOnePaymentSupportSql(range: AnalyticsDateRange, period: ReportPeriod): string {
  // The cancellation fact carries its original actor. The resolved view handles guest links.
  // A retired account from a proved union has no login identity and reporting cannot read its alias.
  return `WITH ${buildPaymentHistoryCtesSql()},
${buildCancellationEventsCteSql(range, [paymentProviderPlatforms.stripe])},
${buildReportBucketsCteSql(period, range)},
participant_events AS (
  SELECT buckets.bucket_date, event.series, event.user_id
  FROM report_buckets AS buckets
  JOIN payment_events AS event ON buckets.bucket_date = ANY($1::date[])
    AND event.provider = 'stripe'
    AND event.series IN (${paymentSeries.map(escapeSqlStringLiteral).join(", ")})
    ${buildPaymentBucketEventTimeSql()}
  UNION ALL
  SELECT buckets.bucket_date, 'cancellations', cancellations.actor_id
  FROM report_buckets AS buckets
  JOIN cancellations ON buckets.bucket_date = ANY($2::date[])
    AND cancellations.cancelled_on BETWEEN buckets.selected_from AND buckets.selected_to
), supported AS (
  SELECT event.bucket_date, event.series, COUNT(DISTINCT event.user_id) AS participants
  FROM participant_events AS event
  WHERE EXISTS (
    SELECT 1 FROM auth.user_identities AS identity
    WHERE pg_catalog.lower(identity.user_id) = event.user_id
  )
  GROUP BY event.bucket_date, event.series
)
SELECT ${buildReportBucketColumnsSql("buckets")},
  MAX(supported.participants) FILTER (WHERE supported.series = 'trial') AS trial,
  MAX(supported.participants) FILTER (WHERE supported.series = 'first') AS first,
  MAX(supported.participants) FILTER (WHERE supported.series = 'recurring') AS recurring,
  MAX(supported.participants) FILTER (WHERE supported.series = 'cancellations') AS cancellations
FROM report_buckets AS buckets
LEFT JOIN supported USING (bucket_date)
GROUP BY buckets.bucket_date, buckets.selected_from, buckets.selected_to
ORDER BY buckets.bucket_date`;
}
