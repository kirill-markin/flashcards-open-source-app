import type pg from "pg";
import type { AdminQueryRow } from "../admin/queryContract";
import { withReportingReadOnlyTransaction } from "../admin/reportingDb";
import { appOpenActivitySource } from "../levelOneReports/appOpenActivitySql";
import { cancellationsTrackedFrom } from "../levelOneReports/cancellationsSql";
import {
  buildDailyNewReturningSql,
  parseDailyNewReturningReport,
  type DailyActivitySource,
} from "../levelOneReports/dailyNewReturning";
import {
  buildFirstLaunchFunnelSql,
  firstLaunchFunnelStartDate,
  parseFirstLaunchFunnelReport,
  type FirstLaunchFunnelCounts,
} from "../levelOneReports/firstLaunch";
import { reviewActivitySource } from "../levelOneReports/meaningfulActivitySql";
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
} from "../levelOneReports/whoPaidUs";
import {
  buildStoreDeliverySql,
  buildWhoSawUsSql,
  parseStoreDelivery,
  parseWhoSawUsReport,
  webDataStartedAtUtc,
} from "../levelOneReports/whoSawUs";
import { buildLevelOnePaymentSupportSql, type PaymentInputSeries } from "./levelOnePaymentSupport";

const firstLaunchSteps = [
  ["first-launch", "firstLaunchCount"],
  ["review-screen", "reviewScreenCount"],
  ["revealed", "revealedCount"],
  ["one-review", "oneReviewCount"],
  ["review-and-card-added", "reviewAndCardAddedCount"],
  ["two-reviews", "twoReviewsCount"],
  ["two-review-days", "twoReviewDaysCount"],
  ["engaged-returning", "engagedReturningCount"],
] as const satisfies ReadonlyArray<readonly [string, Exclude<keyof FirstLaunchFunnelCounts, "maturingCount">]>;

const firstLaunchLowerBoundStepIndex = firstLaunchSteps.findIndex(([id]) => id === "review-and-card-added");

type FirstLaunchStepId = (typeof firstLaunchSteps)[number][0];
type PeopleInputSeries = "new" | "returning";
type VisitorInputSeries = "web-engaged" | "app-store" | "google-play";

type ReportInputCount =
  | Readonly<{ value: number; status: "final" | "provisional" }>
  | Readonly<{ value: null; status: "unavailable" }>;

type VisitorInputCount = ReportInputCount & Readonly<{
  storeFreshness: ReturnType<typeof getStoreBarFreshness> | null;
}>;

type PaymentInputCount = ReportInputCount & Readonly<{
  /** Null if none of the recorded events establish a distinct registered participant. */
  distinctParticipantLowerBound: number | null;
}>;

type ReportInputBucket<Series extends string, Count extends ReportInputCount> = Readonly<{
  /** Calendar period start in `key`, with the inclusive selected days in `from` and `to`. */
  bucket: ReportBucket;
  counts: Readonly<Record<Series, Count>>;
}>;

/** Exact internal inputs to the snapshot. A separate publication step must apply disclosure rules. */
export type LevelOneDashboardReportInputs = Readonly<{
  generatedAtUtc: string;
  today: string;
  range: AnalyticsDateRange;
  period: ReportPeriod;
  firstLaunch: Readonly<{
    coverageFrom: string;
    isProvisional: boolean;
    steps: ReadonlyArray<Readonly<{ id: FirstLaunchStepId; count: ReportInputCount; isLowerBound: boolean }>>;
  }>;
  whoPaidUs: ReadonlyArray<ReportInputBucket<PaymentInputSeries, PaymentInputCount>>;
  whoStudied: ReadonlyArray<ReportInputBucket<PeopleInputSeries, ReportInputCount>>;
  whoOpenedTheApp: ReadonlyArray<ReportInputBucket<PeopleInputSeries, ReportInputCount>>;
  whoSawUs: ReadonlyArray<ReportInputBucket<VisitorInputSeries, VisitorInputCount>>;
}>;

function buildInputCount(value: number | null, provisional: boolean): ReportInputCount {
  return value === null
    ? { value, status: "unavailable" }
    : { value, status: provisional ? "provisional" : "final" };
}

export async function loadLevelOneDashboardReportInputsInExecutor(
  executor: Pick<pg.PoolClient, "query">,
  range: AnalyticsDateRange,
  requestedPeriod: ReportPeriod,
): Promise<LevelOneDashboardReportInputs> {
  const validatedRange = assertValidDateRange(range, "Level 1 dashboard");
  const period = parseReportPeriod(requestedPeriod);
  const clock = await executor.query<Readonly<{ generated_at_utc: string }>>(
    `SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS generated_at_utc`,
  );
  const generatedAtUtc = clock.rows[0]?.generated_at_utc;
  if (generatedAtUtc === undefined) throw new Error("Level 1 dashboard could not read the transaction time.");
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
    buildFirstLaunchFunnelSql({
      dateRange: validatedRange,
      eventPlatforms: reviewEventPlatforms,
      connectionCountries: [],
      appUiLanguages: [],
    }, null),
  ]));
  const launch = firstLaunch.groups[0];
  const launchIsProvisional = launch !== undefined && launch.maturingCount > 0;
  if (firstLaunch.groups.length > 1) throw new Error("Level 1 dashboard received grouped First launch counts.");

  const payments = parseWhoPaidUsReport(
    await runStatements(buildWhoPaidUsStatements(validatedRange, period, reviewEventPlatforms)), period, reviewEventPlatforms,
  );
  const support = await executor.query<AdminQueryRow>(buildLevelOnePaymentSupportSql(validatedRange, period));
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
    const paymentCount = (series: PaymentSeries): PaymentInputCount => ({
      ...buildInputCount(getPaymentSeriesTotal(entry, series), incomplete || (series !== "trial" && unclassified)),
      distinctParticipantLowerBound: parseActivityCount(supportRow[series], "Level 1 payment support", series),
    });
    return {
      bucket,
      counts: {
        trial: paymentCount("trial"),
        first: paymentCount("first"),
        recurring: paymentCount("recurring"),
        cancellations: {
          ...buildInputCount(cancellations?.total ?? null, bucket.to === today || bucket.from < cancellationsTrackedFrom),
          distinctParticipantLowerBound: parseActivityCount(supportRow.cancellations, "Level 1 payment support", "cancellations"),
        },
      },
    };
  });

  const whoStudied = await loadPeople(reviewActivitySource, "Who studied report");
  const whoOpenedTheApp = await loadPeople(appOpenActivitySource, "Who opened the app report");
  const storeDelivery = parseStoreDelivery(await runStatements([buildStoreDeliverySql()]));
  const visitors = parseWhoSawUsReport(
    await runStatements([buildWhoSawUsSql(validatedRange, period, defaultSiteVisitorFilterState)]),
    validatedRange, period, storeDelivery,
  );

  return {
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
    whoPaidUs,
    whoStudied,
    whoOpenedTheApp,
    whoSawUs: visitors.buckets.map(({ bucket, visitorsBySeries }) => {
      const appStoreFreshness = getStoreBarFreshness("app-store", storeDelivery, bucket);
      const googlePlayFreshness = getStoreBarFreshness("google-play", storeDelivery, bucket);
      return {
        bucket,
        counts: {
          "web-engaged": {
            ...buildInputCount(visitorsBySeries.web, bucket.to === today || bucket.from <= webDataStartedAtUtc.slice(0, 10)),
            storeFreshness: null,
          },
          "app-store": {
            ...buildInputCount(visitorsBySeries["app-store"], bucket.to === today || appStoreFreshness !== "final"),
            storeFreshness: appStoreFreshness,
          },
          "google-play": {
            ...buildInputCount(visitorsBySeries["google-play"], bucket.to === today || googlePlayFreshness !== "final"),
            storeFreshness: googlePlayFreshness,
          },
        },
      };
    }),
  };
}

export async function loadLevelOneDashboardReportInputs(
  range: AnalyticsDateRange,
  period: ReportPeriod,
): Promise<LevelOneDashboardReportInputs> {
  return withReportingReadOnlyTransaction((executor) => loadLevelOneDashboardReportInputsInExecutor(executor, range, period));
}
