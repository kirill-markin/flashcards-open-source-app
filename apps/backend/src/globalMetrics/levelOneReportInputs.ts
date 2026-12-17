import type pg from "pg";
import type { AdminQueryRow } from "../admin/queryContract";
import { readReportingTransactionTimestamp, withReportingReadOnlyTransaction } from "../admin/reportingDb";
import { appOpenActivitySource } from "../levelOneReports/appOpenActivitySql";
import { cancellationsTrackedFrom } from "../levelOneReports/cancellationsSql";
import {
  buildDailyNewReturningSql,
  parseDailyNewReturningReport,
  type DailyActivitySource,
} from "../levelOneReports/dailyNewReturning";
import {
  buildDefaultFirstLaunchFunnelSql,
  firstLaunchFunnelStartDate,
  parseFirstLaunchFunnelReport,
} from "../levelOneReports/firstLaunch";
import { reviewActivitySource } from "../levelOneReports/meaningfulActivitySql";
import { buildPayingAccountsSql, parsePayingAccountsBuckets, type PayingAccountsBucket } from "../levelOneReports/payingAccounts";
import {
  defaultSiteVisitorFilterState,
  productEventDeviceTypes,
  reviewEventPlatforms,
  type AnalyticsDateRange,
} from "../levelOneReports/reportFilters";
import { parseReportBucket, parseReportPeriod, type ReportBucket, type ReportPeriod } from "../levelOneReports/reportPeriod";
import type { ReportQueryResponse, ReportQueryResultSet } from "../levelOneReports/reportQuery";
import { assertValidDateRange, parseActivityCount } from "../levelOneReports/reportValues";
import { getStoreBarFreshness } from "../levelOneReports/storeDataFreshness";
import {
  buildWhoPaidUsStatements,
  getPaymentSeriesTotal,
  parseWhoPaidUsReport,
  type PaymentSeries,
  type WhoPaidUsReport,
} from "../levelOneReports/whoPaidUs";
import {
  buildPublicStoreCoverageSql,
  buildStoreDeliverySql,
  buildWhoSawUsSql,
  parseStoreDelivery,
  parseWhoSawUsReport,
  webDataStartedAtUtc,
  type WhoSawUsStoreSeriesKey,
} from "../levelOneReports/whoSawUs";
import { firstLaunchSteps } from "./levelOneFunnelSteps";
import { buildLevelOneSnapshotRange } from "./levelOneDashboardSnapshot";
import { buildLevelOnePaymentSupportSql, type PaymentInputSeries } from "./levelOnePaymentSupport";

const firstLaunchLowerBoundStepIndex = firstLaunchSteps.findIndex(([id]) => id === "review-and-card-added");

type FirstLaunchStepId = (typeof firstLaunchSteps)[number][0];
type PeopleInputSeries = "new" | "returning";
const webCoverageDate = webDataStartedAtUtc.slice(0, 10);

type ReportInputCount =
  | Readonly<{ value: number; status: "final" | "provisional" }>
  | Readonly<{ value: null; status: "unavailable" }>;

type StoreInputCount = ReportInputCount & Readonly<{
  storeFreshness: ReturnType<typeof getStoreBarFreshness>;
}>;

type LegacyStoreInputCount = StoreInputCount & Readonly<{ wholeBucketDelivered: boolean }>;

type PaymentInputCount = ReportInputCount & Readonly<{
  sourceCovered: boolean;
  distinctParticipantLowerBound: number | null;
}>;

type ReportInputBucket<Series extends string, Count extends ReportInputCount> = Readonly<{
  /** Calendar period start in `key`, with the inclusive selected days in `from` and `to`. */
  bucket: ReportBucket;
  counts: Readonly<Record<Series, Count>>;
}>;

/** Exact internal inputs to the snapshot. A separate publication step must apply disclosure rules. */
type LevelOneDashboardReportInputs<StoreCount extends StoreInputCount> = Readonly<{
  generatedAtUtc: string;
  today: string;
  range: AnalyticsDateRange;
  period: ReportPeriod;
  firstLaunch: Readonly<{
    coverageFrom: string;
    isProvisional: boolean;
    steps: ReadonlyArray<Readonly<{ id: FirstLaunchStepId; count: ReportInputCount; isLowerBound: boolean }>>;
  }>;
  whoStudied: ReadonlyArray<ReportInputBucket<PeopleInputSeries, ReportInputCount>>;
  whoOpenedTheApp: ReadonlyArray<ReportInputBucket<PeopleInputSeries, ReportInputCount>>;
  whoSawUs: ReadonlyArray<Readonly<{
    bucket: ReportBucket;
    counts: Readonly<Record<WhoSawUsStoreSeriesKey, StoreCount> & { "web-engaged": ReportInputCount }>;
  }>>;
}>;

export type LevelOneDashboardReportInputsV1 = LevelOneDashboardReportInputs<LegacyStoreInputCount> & Readonly<{
  whoPaidUs: ReadonlyArray<ReportInputBucket<PaymentInputSeries, PaymentInputCount>>;
}>;

export type LevelOneDashboardReportInputsV2 = LevelOneDashboardReportInputs<StoreInputCount> & Readonly<{
  whoPaidUs: ReadonlyArray<PayingAccountsBucket>;
}>;

export type LevelOneDashboardReportInputsV3 = LevelOneDashboardReportInputs<StoreInputCount> & Readonly<{
  whoPaidUs: WhoPaidUsReport["buckets"];
}>;

type VersionReportResult<Report> =
  | Readonly<{ status: "loaded"; report: Report }>
  | Readonly<{ status: "failed"; error: unknown }>;

type LevelOneDashboardReports = Readonly<{
  v1: VersionReportResult<LevelOneDashboardReportInputsV1>;
  v2: VersionReportResult<LevelOneDashboardReportInputsV2>;
  v3: VersionReportResult<LevelOneDashboardReportInputsV3>;
}>;

const reportSavepoints = {
  "subscription-events": "level_one_subscription_events",
  v1: "level_one_legacy",
  v2: "level_one_payers",
} as const;

export class LevelOneDashboardSavepointError extends AggregateError {
  constructor(
    readonly report: keyof typeof reportSavepoints,
    readonly command: "rollback" | "release",
    queryError: unknown,
    cleanupError: unknown,
  ) {
    super([queryError, cleanupError], `Level 1 dashboard ${report} savepoint ${command} failed.`);
  }
}

async function readVersionReport<Report>(
  executor: Pick<pg.PoolClient, "query">,
  report: keyof typeof reportSavepoints,
  read: () => Promise<Report>,
): Promise<VersionReportResult<Report>> {
  const savepoint = reportSavepoints[report];
  await executor.query(`SAVEPOINT ${savepoint}`);
  let result: VersionReportResult<Report>;
  try {
    result = { status: "loaded", report: await read() };
  } catch (error) {
    try {
      await executor.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    } catch (rollbackError) {
      throw new LevelOneDashboardSavepointError(report, "rollback", error, rollbackError);
    }
    result = { status: "failed", error };
  }
  try {
    await executor.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    if (result.status === "loaded") throw error;
    throw new LevelOneDashboardSavepointError(report, "release", result.error, error);
  }
  return result;
}

function buildInputCount(value: number | null, provisional: boolean): ReportInputCount {
  return value === null
    ? { value, status: "unavailable" }
    : { value, status: provisional ? "provisional" : "final" };
}

async function loadLegacyReport(
  executor: Pick<pg.PoolClient, "query">,
  payments: WhoPaidUsReport,
  report: LevelOneDashboardReportInputs<StoreInputCount>,
): Promise<LevelOneDashboardReportInputsV1> {
  const { range, period, today } = report;
  const stripeCoveredBuckets = new Set(payments.buckets
    .filter(({ bucket, providers }) => bucket.to < today && providers.stripe.complete)
    .map(({ bucket }) => bucket.key));
  // Cancellation facts come from the server renewal writer, outside the Stripe catalog scans.
  const cancellationCoveredBuckets = new Set(payments.buckets
    .filter(({ bucket }) => bucket.to < today && bucket.from >= cancellationsTrackedFrom)
    .map(({ bucket }) => bucket.key));
  const support = await executor.query<AdminQueryRow>(
    buildLevelOnePaymentSupportSql(range, period),
    [[...stripeCoveredBuckets], [...cancellationCoveredBuckets]],
  );
  const participantSupportByBucket = new Map(
    support.rows.map((row) => [parseReportBucket(row, "Level 1 payment support").key, row]),
  );
  const whoPaidUs = payments.buckets.map((entry) => {
    const { bucket, cancellations, providers } = entry;
    const supportRow = participantSupportByBucket.get(bucket.key);
    if (supportRow === undefined) throw new Error(`Level 1 payment support is missing bucket ${bucket.key}.`);
    const providerBuckets = Object.values(providers);
    const incomplete = bucket.to === today || providerBuckets.some((provider) => !provider.complete);
    const unclassified = providerBuckets.some((provider) => provider.unclassified > 0);
    const paymentCount = (
      series: PaymentInputSeries, value: number | null, provisional: boolean, sourceCovered: boolean,
    ): PaymentInputCount => ({
      ...buildInputCount(value, provisional),
      sourceCovered,
      distinctParticipantLowerBound: sourceCovered
        ? parseActivityCount(supportRow[series], "Level 1 payment support", series)
        : null,
    });
    const purchaseCount = (series: PaymentSeries): PaymentInputCount => paymentCount(
      series, getPaymentSeriesTotal(entry, series), incomplete || (series !== "trial" && unclassified),
      stripeCoveredBuckets.has(bucket.key),
    );
    const cancellationCovered = cancellationCoveredBuckets.has(bucket.key);
    return {
      bucket,
      counts: {
        trial: purchaseCount("trial"),
        first: purchaseCount("first"),
        recurring: purchaseCount("recurring"),
        cancellations: paymentCount("cancellations", cancellations?.total ?? null, !cancellationCovered, cancellationCovered),
      },
    };
  });

  const storeCoverage = await executor.query<AdminQueryRow>(buildPublicStoreCoverageSql(range, period));
  const storeCoverageByBucket = new Map(storeCoverage.rows.map((row) => {
    const bucket = parseReportBucket(row, "Level 1 store coverage");
    if (typeof row.app_store_covered !== "boolean" || typeof row.google_play_covered !== "boolean") {
      throw new Error(`Level 1 store coverage is invalid for bucket ${bucket.key}.`);
    }
    return [bucket.key, { "app-store": row.app_store_covered, "google-play": row.google_play_covered }] as const;
  }));

  const whoSawUs = report.whoSawUs.map(({ bucket, counts }) => {
    const coverage = storeCoverageByBucket.get(bucket.key);
    if (coverage === undefined) throw new Error(`Level 1 store coverage is missing bucket ${bucket.key}.`);
    return {
      bucket,
      counts: {
        ...counts,
        "app-store": { ...counts["app-store"], wholeBucketDelivered: coverage["app-store"] },
        "google-play": { ...counts["google-play"], wholeBucketDelivered: coverage["google-play"] },
      },
    };
  });

  return { ...report, whoPaidUs, whoSawUs };
}

export async function loadLevelOneDashboardReportInputsInExecutor(
  executor: Pick<pg.PoolClient, "query">,
  requestedRange: AnalyticsDateRange | null,
  requestedPeriod: ReportPeriod,
): Promise<LevelOneDashboardReports> {
  const period = parseReportPeriod(requestedPeriod);
  const generatedAtUtc = await readReportingTransactionTimestamp(executor);
  const range = requestedRange ?? buildLevelOneSnapshotRange(new Date(generatedAtUtc));
  const validatedRange = assertValidDateRange(range, "Level 1 dashboard");
  const today = generatedAtUtc.slice(0, 10);
  if (range.to > today) throw new Error(`Level 1 dashboard range ends after today: ${range.to} > ${today}.`);

  async function runStatements(statements: ReadonlyArray<string>): Promise<ReportQueryResponse> {
    const resultSets: ReportQueryResultSet[] = [];
    for (const sql of statements) {
      const result = await executor.query<AdminQueryRow>(sql);
      resultSets.push({ rows: result.rows });
    }
    return { executedAtUtc: generatedAtUtc, resultSets };
  }

  async function loadPeople(
    source: DailyActivitySource,
    label: string,
  ): Promise<ReadonlyArray<ReportInputBucket<PeopleInputSeries, ReportInputCount>>> {
    const sql = buildDailyNewReturningSql(source, validatedRange, period, reviewEventPlatforms, productEventDeviceTypes, [], label);
    const report = parseDailyNewReturningReport(
      await runStatements([sql]), period, label, { newUsers: "new_users", returningUsers: "returning_users" },
    );
    return report.buckets.map(({ bucket, newUsers, returningUsers }) => ({
      bucket,
      counts: {
        new: buildInputCount(newUsers, bucket.to === today),
        returning: buildInputCount(returningUsers, bucket.to === today),
      },
    }));
  }

  const firstLaunch = parseFirstLaunchFunnelReport(await runStatements([
    buildDefaultFirstLaunchFunnelSql(validatedRange, "scheduled-review"),
  ]));
  const launch = firstLaunch.groups[0];
  const launchIsProvisional = launch !== undefined && launch.maturingCount > 0;
  if (firstLaunch.groups.length > 1) throw new Error("Level 1 dashboard received grouped First launch counts.");

  const whoStudied = await loadPeople(reviewActivitySource, "Who studied report");
  const whoOpenedTheApp = await loadPeople(appOpenActivitySource, "Who opened the app report");
  const storeDelivery = parseStoreDelivery(await runStatements([buildStoreDeliverySql()]));
  const visitors = parseWhoSawUsReport(
    await runStatements([buildWhoSawUsSql(validatedRange, period, defaultSiteVisitorFilterState)]),
    validatedRange, period, storeDelivery,
  );
  const report: LevelOneDashboardReportInputs<StoreInputCount> = {
    generatedAtUtc,
    today,
    range: validatedRange,
    period,
    firstLaunch: {
      coverageFrom: firstLaunchFunnelStartDate,
      isProvisional: launchIsProvisional,
      steps: firstLaunchSteps.map(([id, field], index) => ({
        id,
        isLowerBound: index >= firstLaunchLowerBoundStepIndex,
        count: buildInputCount(
          range.to < firstLaunchFunnelStartDate ? null : launch?.[field] ?? 0,
          launchIsProvisional || range.from < firstLaunchFunnelStartDate,
        ),
      })),
    },
    whoStudied,
    whoOpenedTheApp,
    whoSawUs: visitors.buckets.map(({ bucket, visitorsBySeries }) => {
      const storeCount = (store: WhoSawUsStoreSeriesKey): StoreInputCount => {
        const storeFreshness = getStoreBarFreshness(store, storeDelivery, bucket);
        return {
          ...buildInputCount(visitorsBySeries[store], bucket.to === today || storeFreshness !== "final"),
          storeFreshness,
        };
      };
      return {
        bucket,
        counts: {
          "web-engaged": buildInputCount(
            visitorsBySeries.web,
            bucket.to === today || bucket.from <= webCoverageDate,
          ),
          "app-store": storeCount("app-store"),
          "google-play": storeCount("google-play"),
        },
      };
    }),
  };
  const payments = await readVersionReport(executor, "subscription-events", async () => parseWhoPaidUsReport(
    await runStatements(buildWhoPaidUsStatements(validatedRange, period, reviewEventPlatforms)), period, reviewEventPlatforms,
  ));
  const v1 = payments.status === "failed"
    ? payments
    : await readVersionReport(executor, "v1", () => loadLegacyReport(executor, payments.report, report));
  const v2 = await readVersionReport(executor, "v2", async (): Promise<LevelOneDashboardReportInputsV2> => {
    const { rows } = await executor.query<AdminQueryRow>(buildPayingAccountsSql(validatedRange, period, reviewEventPlatforms));
    return { ...report, whoPaidUs: parsePayingAccountsBuckets({ rows }) };
  });
  const v3: VersionReportResult<LevelOneDashboardReportInputsV3> = payments.status === "failed"
    ? payments
    : { status: "loaded", report: { ...report, whoPaidUs: payments.report.buckets } };
  return { v1, v2, v3 };
}

export async function loadLevelOneDashboardReportInputs(
  range: AnalyticsDateRange | null,
  period: ReportPeriod,
): Promise<LevelOneDashboardReports> {
  return withReportingReadOnlyTransaction((executor) => loadLevelOneDashboardReportInputsInExecutor(executor, range, period));
}
