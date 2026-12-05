import { ungroupedFirstLaunchGroupKey, type FirstLaunchFunnelReport } from "./firstLaunch";
import type { AnalyticsDateRange } from "./reportFilters";
import { buildLookbackReportRangeEndingOn, defaultReportLookbackDays } from "./reportValues";

export const adminFirstLaunchSnapshotSchemaVersion = 1;
export const adminFirstLaunchSnapshotNotReadyCode = "ADMIN_FIRST_LAUNCH_SNAPSHOT_NOT_READY";

export type AdminFirstLaunchSnapshot = Readonly<{
  schemaVersion: typeof adminFirstLaunchSnapshotSchemaVersion;
  from: string;
  to: string;
  report: FirstLaunchFunnelReport;
}>;

const label = "Admin First launch snapshot";

export function buildAdminFirstLaunchSnapshotRange(generatedAtUtc: string): AnalyticsDateRange {
  return buildLookbackReportRangeEndingOn(generatedAtUtc.slice(0, 10), defaultReportLookbackDays, label);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSnapshotCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseAdminFirstLaunchSnapshot(value: unknown): AdminFirstLaunchSnapshot {
  if (
    !isRecord(value) || Object.keys(value).length !== 4
    || value.schemaVersion !== adminFirstLaunchSnapshotSchemaVersion
    || typeof value.from !== "string" || typeof value.to !== "string"
    || !isRecord(value.report) || Object.keys(value.report).length !== 2
  ) {
    throw new Error(`${label} has an invalid envelope.`);
  }

  const { generatedAtUtc, groups } = value.report;
  if (typeof generatedAtUtc !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(generatedAtUtc)) {
    throw new Error(`${label} must have a UTC generation timestamp with milliseconds.`);
  }
  const generatedAt = new Date(generatedAtUtc);
  if (!Number.isFinite(generatedAt.getTime()) || generatedAt.toISOString() !== generatedAtUtc) {
    throw new Error(`${label} has an invalid generation timestamp.`);
  }
  const range = buildAdminFirstLaunchSnapshotRange(generatedAtUtc);
  if (value.from !== range.from || value.to !== range.to) {
    throw new Error(`${label} dates must match the default range at generation time.`);
  }

  if (!Array.isArray(groups) || groups.length > 1) {
    throw new Error(`${label} must contain at most one ungrouped result.`);
  }
  if (groups.length === 0) {
    return { schemaVersion: value.schemaVersion, ...range, report: { generatedAtUtc, groups: [] } };
  }

  const group: unknown = groups[0];
  if (
    !isRecord(group) || Object.keys(group).length !== 10 || group.key !== ungroupedFirstLaunchGroupKey
    || !isSnapshotCount(group.firstLaunchCount) || !isSnapshotCount(group.reviewScreenCount)
    || !isSnapshotCount(group.revealedCount) || !isSnapshotCount(group.oneReviewCount)
    || !isSnapshotCount(group.reviewAndCardAddedCount) || !isSnapshotCount(group.twoReviewsCount)
    || !isSnapshotCount(group.twoReviewDaysCount) || !isSnapshotCount(group.engagedReturningCount)
    || !isSnapshotCount(group.maturingCount)
  ) {
    throw new Error(`${label} has an invalid ungrouped result or count.`);
  }

  return {
    schemaVersion: value.schemaVersion,
    ...range,
    report: {
      generatedAtUtc,
      groups: [{
        key: group.key,
        firstLaunchCount: group.firstLaunchCount,
        reviewScreenCount: group.reviewScreenCount,
        revealedCount: group.revealedCount,
        oneReviewCount: group.oneReviewCount,
        reviewAndCardAddedCount: group.reviewAndCardAddedCount,
        twoReviewsCount: group.twoReviewsCount,
        twoReviewDaysCount: group.twoReviewDaysCount,
        engagedReturningCount: group.engagedReturningCount,
        maturingCount: group.maturingCount,
      }],
    },
  };
}
