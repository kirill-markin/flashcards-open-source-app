import type { ReportBucket } from "../levelOneReports/reportPeriod";
import { webDataStartedAtUtc } from "../levelOneReports/whoSawUs";
import { isPublicFirstLaunchProvisional } from "./levelOneFunnelSteps";
import type { LevelOneDashboardReportInputsV1 } from "./levelOneReportInputs";
import {
  levelOneFunnelCountIncrement,
  levelOneWeeklyCountIncrement,
  levelOneWeekMeetsPaymentAge,
  type LevelOneDashboardSnapshot,
  type LevelOnePublishedCount,
} from "./levelOneDashboardSnapshot";

const minimumDistinctPaymentParticipants = 20;
const webCoverageDate = webDataStartedAtUtc.slice(0, 10);
const withheld = { status: "withheld", value: null } as const;
const unavailable = { status: "unavailable", value: null } as const;

type ExactCount = LevelOneDashboardReportInputsV1["firstLaunch"]["steps"][number]["count"];
type PaymentCount = LevelOneDashboardReportInputsV1["whoPaidUs"][number]["counts"]["trial"];
type StoreCount = LevelOneDashboardReportInputsV1["whoSawUs"][number]["counts"]["app-store"];

type PublicWeek<Counts> = { from: string; to: string; counts: Counts };

function publishCount(count: ExactCount, increment: number): LevelOnePublishedCount {
  if (count.value === null) return unavailable;
  if (count.value < increment) return withheld;
  return { status: count.status, value: Math.floor(count.value / increment) * increment };
}

function publishPayment(count: PaymentCount, ageEligible: boolean): LevelOnePublishedCount {
  if (!count.sourceCovered) return unavailable;
  if (!ageEligible || (count.distinctParticipantLowerBound ?? 0) < minimumDistinctPaymentParticipants) {
    return withheld;
  }
  return publishCount(count, levelOneWeeklyCountIncrement);
}

function publishStoreCount(count: StoreCount): LevelOnePublishedCount {
  // Partial deliveries can otherwise reveal a single new day's traffic across refreshes.
  return count.storeFreshness === "final" && count.wholeBucketDelivered
    ? publishCount(count, levelOneWeeklyCountIncrement)
    : unavailable;
}

function projectWeeks<ExactCounts, Series extends string>(
  rows: ReadonlyArray<Readonly<{ bucket: ReportBucket; counts: ExactCounts }>>,
  lastWeeks: ReadonlyArray<PublicWeek<Record<Series, LevelOnePublishedCount>>>,
  projectCounts: (row: ExactCounts, weekEnd: string) => Record<Series, LevelOnePublishedCount>,
  keepPreviousCount: (count: LevelOnePublishedCount, weekEnd: string) => boolean,
): PublicWeek<Record<Series, LevelOnePublishedCount>>[] {
  const lastWeeksByStart = new Map(lastWeeks.map((row) => [row.from, row]));
  return rows.map(({ bucket: { key, from, to }, counts }) => {
    const previous = lastWeeksByStart.get(from);
    const published = projectCounts(counts, to);
    // Keep a release immutable for the same complete week, including a withheld result.
    // The clipped oldest week can never contribute a second view of a previously released week.
    for (const series in published) {
      const current = previous?.counts[series];
      if (from !== key) {
        published[series] = withheld;
      } else if (current !== undefined && previous?.to === to && keepPreviousCount(current, to)) {
        published[series] = current;
      }
    }
    return { from, to, counts: published };
  });
}

export function projectLevelOneDashboardSnapshot(
  report: LevelOneDashboardReportInputsV1,
  previous: LevelOneDashboardSnapshot | null,
): LevelOneDashboardSnapshot {
  const { range, generatedAtUtc } = report;
  if (previous !== null && (previous.generatedAtUtc >= generatedAtUtc || previous.to > range.to)) {
    return previous;
  }
  if (report.period !== "week") throw new Error("Public Level 1 dashboard requires weekly report inputs.");

  const isProvisional = isPublicFirstLaunchProvisional(range.to, generatedAtUtc);
  const status = isProvisional || range.from < report.firstLaunch.coverageFrom ? "provisional" : "final";
  const firstLaunch = previous?.to === range.to ? previous.firstLaunch : {
    from: range.from,
    to: range.to,
    isProvisional,
    steps: report.firstLaunch.steps.map(({ id, count }) => ({
      id,
      count: count.value === null ? unavailable : publishCount({ value: count.value, status }, levelOneFunnelCountIncrement),
    })),
  };
  const keepReleased = (count: LevelOnePublishedCount): boolean => count.status !== "unavailable";
  const publishPeople = (counts: LevelOneDashboardReportInputsV1["whoStudied"][number]["counts"]) => ({
    new: publishCount(counts.new, levelOneWeeklyCountIncrement),
    returning: publishCount(counts.returning, levelOneWeeklyCountIncrement),
  });

  return {
    schemaVersion: 1,
    generatedAtUtc,
    from: range.from,
    to: range.to,
    period: "week",
    firstLaunch,
    whoPaidUs: projectWeeks(report.whoPaidUs, previous?.whoPaidUs ?? [], (counts, weekEnd) => {
      const ageEligible = levelOneWeekMeetsPaymentAge(weekEnd, generatedAtUtc);
      return {
        trial: publishPayment(counts.trial, ageEligible),
        first: publishPayment(counts.first, ageEligible),
        recurring: publishPayment(counts.recurring, ageEligible),
        cancellations: publishPayment(counts.cancellations, ageEligible),
      };
    }, (count, weekEnd) => previous !== null && keepReleased(count)
      && levelOneWeekMeetsPaymentAge(weekEnd, previous.generatedAtUtc)),
    whoStudied: projectWeeks(report.whoStudied, previous?.whoStudied ?? [], publishPeople, keepReleased),
    whoOpenedTheApp: projectWeeks(report.whoOpenedTheApp, previous?.whoOpenedTheApp ?? [], publishPeople, keepReleased),
    whoSawUs: projectWeeks(report.whoSawUs, previous?.whoSawUs ?? [], (counts, weekEnd) => ({
      // V1 freezes a covered week without measured traffic as a withheld count.
      "web-engaged": weekEnd < webCoverageDate ? unavailable : counts["web-engaged"].value === null
        ? withheld : publishCount(counts["web-engaged"], levelOneWeeklyCountIncrement),
      "app-store": publishStoreCount(counts["app-store"]),
      "google-play": publishStoreCount(counts["google-play"]),
    }), keepReleased),
  };
}
