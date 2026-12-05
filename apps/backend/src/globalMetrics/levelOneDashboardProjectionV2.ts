import type { ReportBucket } from "../levelOneReports/reportPeriod";
import type { LevelOneDashboardSnapshotV2, LevelOnePublishedExactCount } from "./levelOneDashboardSnapshot";
import { isPublicFirstLaunchProvisional } from "./levelOneFunnelSteps";
import type { LevelOneDashboardReportInputs } from "./levelOneReportInputs";

export type LevelOneDashboardPayerBucket = Readonly<{
  bucket: ReportBucket;
  payers: number | null;
  coverage: "complete" | "partial" | "unavailable";
}>;

type ReportCount = LevelOneDashboardReportInputs["firstLaunch"]["steps"][number]["count"];

function projectCount(count: ReportCount): LevelOnePublishedExactCount {
  return count.value === null
    ? { status: "unavailable", value: null }
    : { status: count.status, value: count.value };
}

function projectPayerCount({ bucket, payers, coverage }: LevelOneDashboardPayerBucket): LevelOnePublishedExactCount {
  if ((payers === null) !== (coverage === "unavailable")) {
    throw new Error(`Level 1 payer count and coverage disagree for bucket ${bucket.key}.`);
  }
  return payers === null
    ? { status: "unavailable", value: null }
    : { status: coverage === "complete" ? "final" : "provisional", value: payers };
}

function projectPeopleWeeks(rows: LevelOneDashboardReportInputs["whoStudied"]): LevelOneDashboardSnapshotV2["whoStudied"] {
  return rows.map(({ bucket: { from, to }, counts }) => ({
    from,
    to,
    counts: { new: projectCount(counts.new), returning: projectCount(counts.returning) },
  }));
}

export function projectLevelOneDashboardSnapshotV2(
  report: LevelOneDashboardReportInputs,
  payerBuckets: ReadonlyArray<LevelOneDashboardPayerBucket>,
): LevelOneDashboardSnapshotV2 {
  if (report.period !== "week") throw new Error("Public Level 1 dashboard requires weekly report inputs.");
  const { from, to } = report.range;
  const isProvisional = isPublicFirstLaunchProvisional(to, report.generatedAtUtc);
  const stepStatus = isProvisional || from < report.firstLaunch.coverageFrom ? "provisional" : "final";

  return {
    schemaVersion: 2,
    generatedAtUtc: report.generatedAtUtc,
    from,
    to,
    period: "week",
    firstLaunch: {
      from,
      to,
      isProvisional,
      steps: report.firstLaunch.steps.map(({ id, count }) => ({
        id,
        count: count.value === null ? projectCount(count) : { status: stepStatus, value: count.value },
      })),
    },
    whoPaidUs: payerBuckets.map((row) => ({
      from: row.bucket.from,
      to: row.bucket.to,
      counts: { payers: projectPayerCount(row) },
    })),
    whoStudied: projectPeopleWeeks(report.whoStudied),
    whoOpenedTheApp: projectPeopleWeeks(report.whoOpenedTheApp),
    whoSawUs: report.whoSawUs.map(({ bucket: { from, to }, counts }) => ({
      from,
      to,
      counts: {
        "web-engaged": projectCount(counts["web-engaged"]),
        "app-store": projectCount(counts["app-store"]),
        "google-play": projectCount(counts["google-play"]),
      },
    })),
  };
}
