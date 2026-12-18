import type { AdminQueryRow, AdminQueryValue } from "../admin/queryContract";
import type { ReportQueryResponse } from "./reportQuery";
import type { AnalyticsDateRange, ReviewEventPlatform } from "./reportFilters";
import {
  buildEventPlatformsFilterSql,
  buildEventPlatformsNarrowingSql,
  isEventPlatformsNarrowed,
} from "./filterSql";
import {
  buildReportBucketColumnsSql,
  buildReportBucketsCteSql,
  parseReportBucket,
  type ReportBucket,
  type ReportPeriod,
} from "./reportPeriod";
import { assertIsString, assertValidDateRange, isObjectValue, parseActivityCount, parseActivityDate } from "./reportValues";
import { buildCancellationsSql } from "./cancellationsSql";
import {
  buildPaymentCoverageCtesSql,
  buildPaymentHistoryCtesSql,
  buildPaymentProviderPlatformSql,
  paymentProviderPlatforms,
} from "./paymentHistorySql";

const reportLabel = "Who paid us report";
export const paymentSourceProviders = {
  apple_transactions: "apple", google_orders: "google", stripe_subscriptions: "stripe",
  stripe_invoices: "stripe", stripe_payments: "stripe",
} as const;
type PaymentSource = keyof typeof paymentSourceProviders;
export const paymentProviders = ["apple", "google", "stripe"] as const;
// Public dashboard v1 and v3 publish subscription series only.
export const paymentSeries = ["trial", "first", "recurring"] as const;
export const positiveEventSeries = [...paymentSeries, "one_time"] as const;
export const paymentEventSeries = [...positiveEventSeries, "refund"] as const;
export type PaymentProvider = (typeof paymentProviders)[number];
export type PaymentSeries = (typeof paymentSeries)[number];
export type PaymentEventSeries = (typeof paymentEventSeries)[number];
export const paymentProviderLabels = { apple: "Apple", google: "Google", stripe: "Stripe" } as const;
export const paymentSeriesLabels = {
  trial: "Trial starts", first: "First subscription payments", recurring: "Recurring payments",
  one_time: "One-time purchases", refund: "One-time refunds",
} as const;
// The provider survey codes of `autorenew_disabled` in apps/backend/src/productAnalytics/catalog.ts.
export const cancellationSurveyReasonLabels = {
  unused: "Not using it", too_expensive: "Too expensive", switched_service: "Switched service",
  technical_issues: "Technical issues", missing_features: "Missing features", too_complex: "Too complex",
  low_quality: "Low quality", customer_service: "Customer service", other: "Other",
} as const;
type CancellationSurveyReason = keyof typeof cancellationSurveyReasonLabels;

export type OneTimeAmounts = Readonly<{
  currency: string | null;
  charged: string | null;
  refunded: string | null;
  purchases: number;
  refundedPurchases: number;
  refunds: number;
  unpriced: number;
  refundedUnpriced?: number;
  revokedWithoutRefund: number;
}>;
export type ProviderPaymentBucket = Readonly<{
  counts: Readonly<Record<PaymentSeries, number | null> & Partial<Record<"one_time" | "refund", number | null>>>;
  oneTime?: ReadonlyArray<OneTimeAmounts>;
  complete: boolean;
  unclassified: number;
  nativeRepurchases: number;
}>;
export type CancellationsBucket = Readonly<{
  total: number;
  trial: number;
  paid: number;
  surveyReasons: ReadonlyArray<Readonly<{ reason: CancellationSurveyReason; count: number }>>;
}>;
export type WhoPaidUsBucket = Readonly<{
  bucket: ReportBucket;
  providers: Readonly<Record<PaymentProvider, ProviderPaymentBucket>>;
  /** Null before cancellations were tracked. */
  cancellations: CancellationsBucket | null;
}>;
export type PaymentSourceCoverage = Readonly<{
  provider: PaymentProvider;
  source: PaymentSource;
  status: "missing" | "running" | "succeeded" | "partial" | "failed";
  startedAt: string | null;
  finishedAt: string | null;
  requestedTo: string | null;
  coveredFrom: string | null;
  coveredTo: string | null;
  failureCode: string | null;
}>;
export type WhoPaidUsReport = Readonly<{
  generatedAtUtc: string;
  period: ReportPeriod;
  today: string;
  /** The providers of the selected platforms; every other one counts nothing. */
  providers: ReadonlyArray<PaymentProvider>;
  buckets: ReadonlyArray<WhoPaidUsBucket>;
  sources: ReadonlyArray<PaymentSourceCoverage>;
}>;

export function buildWhoPaidUsAvailableRangeSql(): string {
  return `WITH ${buildPaymentHistoryCtesSql()}
SELECT (LEAST((SELECT MIN(event_at) FROM payment_events),
  (SELECT MIN(event_at) FROM one_time_events)) AT TIME ZONE 'UTC')::date AS history_from`;
}

/** Shared time boundary for classified payment events in a report bucket. */
export function buildPaymentBucketEventTimeSql(): string {
  return `AND event.event_at >= buckets.selected_from::timestamp AT TIME ZONE 'UTC'
    AND event.event_at < (buckets.selected_to + 1)::timestamp AT TIME ZONE 'UTC'`;
}

// Refunds belong to their own UTC date. The purchase cohort also shows its known outcome at the report cutoff.
function buildOneTimeTotalsSql(eventPlatforms: ReadonlyArray<ReviewEventPlatform>): string {
  return `one_time_totals AS (
  SELECT buckets.bucket_date, event.provider, event.currency,
    COUNT(*) FILTER (WHERE event.event_name = 'purchase_completed' AND event.amount_micros > 0) AS purchases,
    COUNT(*) FILTER (WHERE event.event_name = 'purchase_completed' AND event.amount_micros > 0
      AND returned.amount_micros > 0) AS refunded_purchases,
    COUNT(*) FILTER (WHERE event.event_name = 'purchase_revoked' AND event.amount_micros > 0) AS refunds,
    COUNT(*) FILTER (WHERE event.event_name = 'purchase_completed' AND event.amount_micros IS NULL) AS unpriced,
    COUNT(*) FILTER (WHERE event.event_name = 'purchase_completed' AND event.amount_micros IS NULL
      AND returned.amount_micros > 0) AS refunded_unpriced,
    COUNT(*) FILTER (WHERE event.event_name = 'purchase_revoked'
      AND COALESCE(event.amount_micros, 0) = 0) AS revoked_without_refund,
    trim_scale(SUM(event.amount_micros) FILTER (WHERE event.event_name = 'purchase_completed') * 0.000001)::text AS charged,
    trim_scale(SUM(event.amount_micros) FILTER (WHERE event.event_name = 'purchase_revoked') * 0.000001)::text AS refunded
  FROM report_buckets AS buckets
  JOIN one_time_events AS event ON true
    ${buildPaymentBucketEventTimeSql()}
    ${buildEventPlatformsNarrowingSql(buildPaymentProviderPlatformSql("event.provider"), eventPlatforms)}
  LEFT JOIN one_time_events AS returned ON event.event_name = 'purchase_completed'
    AND returned.event_name = 'purchase_revoked' AND returned.purchase_id = event.purchase_id
    AND returned.provider = event.provider
    AND returned.event_at < (SELECT MAX(selected_to) + 1 FROM report_buckets)::timestamp AT TIME ZONE 'UTC'
  GROUP BY buckets.bucket_date, event.provider, event.currency
)`;
}

export function buildWhoPaidUsStatements(
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
): ReadonlyArray<string> {
  const range = assertValidDateRange(dateRange, reportLabel);
  const providerPlatformSql = buildPaymentProviderPlatformSql("providers.provider");
  const deselectedProviderSql = isEventPlatformsNarrowed(eventPlatforms)
    ? `NOT (${buildEventPlatformsFilterSql(buildPaymentProviderPlatformSql("bucketed.provider"), eventPlatforms)}) OR `
    : "";
  return [`WITH ${buildPaymentHistoryCtesSql()}, ${buildPaymentCoverageCtesSql()}, ${buildReportBucketsCteSql(period, range)},
${buildOneTimeTotalsSql(eventPlatforms)},
providers(provider) AS (VALUES ('apple'), ('google'), ('stripe')),
bucketed AS (
  SELECT buckets.bucket_date, buckets.selected_from, buckets.selected_to, providers.provider,
    COUNT(*) FILTER (WHERE event.series = 'trial') AS trial,
    COUNT(*) FILTER (WHERE event.series = 'first') AS first,
    COUNT(*) FILTER (WHERE event.series = 'recurring') AS recurring,
    COUNT(*) FILTER (WHERE event.series = 'unclassified') AS unclassified,
    COUNT(*) FILTER (WHERE event.series = 'recurring' AND event.native_purchase) AS native_repurchases
  FROM report_buckets AS buckets CROSS JOIN providers
  LEFT JOIN payment_events AS event ON event.provider = providers.provider
    ${buildPaymentBucketEventTimeSql()}
    ${buildEventPlatformsNarrowingSql(providerPlatformSql, eventPlatforms)}
  GROUP BY buckets.bucket_date, buckets.selected_from, buckets.selected_to, providers.provider
), covered AS (
  SELECT bucketed.*,
    ${deselectedProviderSql}bucketed.provider = 'stripe' AND NOT EXISTS (
      SELECT 1 FROM latest_sources AS source WHERE source.provider = bucketed.provider
        AND (source.status IS DISTINCT FROM 'succeeded'
          OR source.covered_from > bucketed.selected_from::timestamp AT TIME ZONE 'UTC'
          OR source.covered_to < (bucketed.selected_to + 1)::timestamp AT TIME ZONE 'UTC')
    ) AS complete
  FROM bucketed
)
SELECT ${buildReportBucketColumnsSql("covered")}, provider, complete,
  to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS today,
  CASE WHEN trial > 0 OR complete THEN trial END AS trial,
  CASE WHEN first > 0 OR (complete AND unclassified = 0) THEN first END AS first,
  CASE WHEN recurring > 0 OR (complete AND unclassified = 0) THEN recurring END AS recurring,
  unclassified, native_repurchases,
  (SELECT jsonb_agg(to_jsonb(totals) - 'bucket_date' - 'provider' ORDER BY totals.currency)
    FROM one_time_totals AS totals
    WHERE totals.bucket_date = covered.bucket_date AND totals.provider = covered.provider) AS one_time
FROM covered ORDER BY covered.bucket_date, provider`,
`WITH ${buildPaymentCoverageCtesSql()}
SELECT provider, source, COALESCE(status, 'missing') AS status,
  to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
  to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS finished_at,
  to_char(requested_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS requested_to,
  to_char(covered_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS covered_from,
  to_char(covered_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS covered_to,
  failure_code
FROM latest_sources ORDER BY provider, source`,
    buildCancellationsSql(period, range, eventPlatforms),
  ];
}

function parseProvider(value: AdminQueryValue): PaymentProvider {
  const provider = assertIsString(value, reportLabel, "provider");
  const matched = paymentProviders.find((entry) => entry === provider);
  if (matched === undefined) throw new Error(`${reportLabel} returned an unsupported provider.`);
  return matched;
}

function parseNullableString(row: AdminQueryRow, field: string): string | null {
  return row[field] === null ? null : assertIsString(row[field] ?? null, reportLabel, field);
}

function parseRequiredCount(row: AdminQueryRow, field: string): number {
  const value = parseActivityCount(row[field] ?? null, reportLabel, field);
  if (value === null) throw new Error(`${reportLabel} requires ${field}.`);
  return value;
}

function parseCancellations(row: AdminQueryRow): CancellationsBucket | null {
  const total = parseActivityCount(row.total ?? null, reportLabel, "total");
  const trial = parseActivityCount(row.trial ?? null, reportLabel, "trial");
  const paid = parseActivityCount(row.paid ?? null, reportLabel, "paid");
  const surveyed = row.survey_reasons ?? null;
  if (total === null && trial === null && paid === null && surveyed === null) return null;
  if (total === null || trial === null || paid === null || !isObjectValue(surveyed)) {
    throw new Error(`${reportLabel} returned partial cancellation counts or non-object survey reasons.`);
  }
  if (trial + paid !== total) {
    throw new Error(`${reportLabel} returned ${total} cancellations but ${trial} trial and ${paid} paid; every counted autorenew_disabled needs period_type trial or paid.`);
  }
  const reasons = Object.keys(cancellationSurveyReasonLabels) as ReadonlyArray<CancellationSurveyReason>;
  const unsupported = Object.keys(surveyed).filter((key) => !reasons.some((reason) => reason === key));
  if (unsupported.length > 0) {
    throw new Error(`${reportLabel} returned unsupported cancellation survey reasons: ${unsupported.join(", ")}.`);
  }
  return {
    total, trial, paid,
    surveyReasons: reasons.filter((reason) => surveyed[reason] !== undefined).map((reason) => {
      const count = parseActivityCount(surveyed[reason] ?? null, reportLabel, `survey_reasons.${reason}`);
      if (count === null) throw new Error(`${reportLabel} requires a count for survey reason ${reason}.`);
      return { reason, count };
    }),
  };
}

function parseOneTimeAmounts(value: AdminQueryValue | undefined): ReadonlyArray<OneTimeAmounts> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${reportLabel} requires one-time amounts by currency.`);
  return value.map((row: AdminQueryValue) => {
    if (!isObjectValue(row)) throw new Error(`${reportLabel} returned an invalid one-time payment group.`);
    const currency = parseNullableString(row, "currency");
    const charged = parseNullableString(row, "charged");
    const refunded = parseNullableString(row, "refunded");
    if ((currency !== null && !/^[A-Z]{3}$/u.test(currency))
      || [charged, refunded].some((amount) => amount !== null && (currency === null || !/^\d+(?:\.\d{1,6})?$/u.test(amount)))) {
      throw new Error(`${reportLabel} returned an invalid one-time amount or currency.`);
    }
    const unpriced = parseRequiredCount(row, "unpriced");
    const refundedUnpriced = row.refunded_unpriced === undefined ? undefined : parseRequiredCount(row, "refunded_unpriced");
    if (refundedUnpriced !== undefined && refundedUnpriced > unpriced) {
      throw new Error(`${reportLabel} returned more refunded unpriced orders than unpriced orders.`);
    }
    return {
      currency, charged, refunded, purchases: parseRequiredCount(row, "purchases"),
      refundedPurchases: parseRequiredCount(row, "refunded_purchases"), refunds: parseRequiredCount(row, "refunds"),
      unpriced, refundedUnpriced, revokedWithoutRefund: parseRequiredCount(row, "revoked_without_refund"),
    };
  });
}

export function getPaymentSeriesTotal(entry: WhoPaidUsBucket, series: PaymentEventSeries): number | null {
  const counts = paymentProviders.map((provider) => entry.providers[provider].counts[series] ?? null);
  const recorded = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
  if (series === "one_time" || series === "refund") return counts.some((count) => count !== null) ? recorded : null;
  return recorded > 0 || counts.every((count) => count !== null) ? recorded : null;
}

export function parseWhoPaidUsReport(
  response: ReportQueryResponse,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
): WhoPaidUsReport {
  const bucketed = response.resultSets[0];
  const coverage = response.resultSets[1];
  const cancelled = response.resultSets[2];
  const firstRow = bucketed?.rows[0];
  if (response.resultSets.length !== 3 || bucketed === undefined || coverage === undefined || cancelled === undefined
    || firstRow === undefined || bucketed.rows.length % paymentProviders.length !== 0 || coverage.rows.length !== 5
    || cancelled.rows.length * paymentProviders.length !== bucketed.rows.length) {
    throw new Error(`${reportLabel} must return each bucket/provider, five source coverage rows and each bucket's cancellations.`);
  }
  const bucketsByKey = new Map<string, ReportBucket>();
  const rowsByKey = new Map<string, ProviderPaymentBucket>();
  for (const row of bucketed.rows) {
    const bucket = parseReportBucket(row, reportLabel);
    const provider = parseProvider(row.provider ?? null);
    if (typeof row.complete !== "boolean" || rowsByKey.has(`${bucket.key}:${provider}`)) {
      throw new Error(`${reportLabel} returned invalid bucket coverage or a duplicate bucket/provider.`);
    }
    bucketsByKey.set(bucket.key, bucket);
    const oneTime = parseOneTimeAmounts(row.one_time);
    rowsByKey.set(`${bucket.key}:${provider}`, {
      counts: {
        trial: parseActivityCount(row.trial ?? null, reportLabel, "trial"),
        first: parseActivityCount(row.first ?? null, reportLabel, "first"),
        recurring: parseActivityCount(row.recurring ?? null, reportLabel, "recurring"),
        one_time: oneTime.some((item) => item.charged !== null) ? oneTime.reduce((sum, item) => sum + item.purchases, 0) : null,
        refund: oneTime.some((item) => item.refunded !== null) ? oneTime.reduce((sum, item) => sum + item.refunds, 0) : null,
      },
      oneTime,
      complete: row.complete,
      unclassified: parseRequiredCount(row, "unclassified"),
      nativeRepurchases: parseRequiredCount(row, "native_repurchases"),
    });
  }
  const cancellationsByKey = new Map<string, CancellationsBucket | null>();
  for (const row of cancelled.rows) {
    const bucket = parseReportBucket(row, reportLabel);
    if (!bucketsByKey.has(bucket.key) || cancellationsByKey.has(bucket.key)) {
      throw new Error(`${reportLabel} returned cancellations for an unknown or duplicate bucket ${bucket.key}.`);
    }
    cancellationsByKey.set(bucket.key, parseCancellations(row));
  }
  const getProviderBucket = (key: string, provider: PaymentProvider): ProviderPaymentBucket => {
    const entry = rowsByKey.get(`${key}:${provider}`);
    if (entry === undefined) throw new Error(`${reportLabel} is missing a bucket/provider.`);
    return entry;
  };
  const getCancellations = (key: string): CancellationsBucket | null => {
    const entry = cancellationsByKey.get(key);
    if (entry === undefined) throw new Error(`${reportLabel} is missing cancellations for bucket ${key}.`);
    return entry;
  };
  const seenSources = new Set<string>();
  return {
    generatedAtUtc: response.executedAtUtc,
    period,
    today: parseActivityDate(firstRow.today ?? null, reportLabel, "today"),
    providers: paymentProviders.filter((provider) => eventPlatforms.includes(paymentProviderPlatforms[provider])),
    buckets: [...bucketsByKey.values()].map((bucket) => ({ bucket, providers: {
      apple: getProviderBucket(bucket.key, "apple"), google: getProviderBucket(bucket.key, "google"), stripe: getProviderBucket(bucket.key, "stripe"),
    }, cancellations: getCancellations(bucket.key) })),
    sources: coverage.rows.map((row) => {
      const provider = parseProvider(row.provider ?? null);
      const sourceName = assertIsString(row.source ?? null, reportLabel, "source");
      const source = (Object.keys(paymentSourceProviders) as ReadonlyArray<PaymentSource>)
        .find((entry) => entry === sourceName);
      if (source === undefined || paymentSourceProviders[source] !== provider || seenSources.has(source)) {
        throw new Error(`${reportLabel} returned an unsupported or duplicate source/provider.`);
      }
      seenSources.add(source);
      const status = assertIsString(row.status ?? null, reportLabel, "status");
      if (status !== "missing" && status !== "running" && status !== "succeeded" && status !== "partial" && status !== "failed") {
        throw new Error(`${reportLabel} returned an unsupported import status.`);
      }
      return {
        provider, source, status,
        startedAt: parseNullableString(row, "started_at"), finishedAt: parseNullableString(row, "finished_at"),
        requestedTo: parseNullableString(row, "requested_to"), coveredFrom: parseNullableString(row, "covered_from"),
        coveredTo: parseNullableString(row, "covered_to"), failureCode: parseNullableString(row, "failure_code"),
      };
    }),
  };
}
