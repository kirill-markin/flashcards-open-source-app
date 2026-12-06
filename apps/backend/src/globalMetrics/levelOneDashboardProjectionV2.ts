import type { PayingAccountsBucket } from "../levelOneReports/payingAccounts";
import type { LevelOneDashboardSnapshotV2, LevelOnePublishedExactCount } from "./levelOneDashboardSnapshot";
import { isPublicFirstLaunchProvisional } from "./levelOneFunnelSteps";
import type { LevelOneDashboardReportInputsV2 } from "./levelOneReportInputs";

type ReportCount = LevelOneDashboardReportInputsV2["firstLaunch"]["steps"][number]["count"];

function projectCount(count: ReportCount): LevelOnePublishedExactCount {
  return count.value === null
    ? { status: "unavailable", value: null }
    : { status: count.status, value: count.value };
}

function projectPayerCount({ bucket, payers, coverage }: PayingAccountsBucket): LevelOnePublishedExactCount {
  if ((payers === null) !== (coverage === "unavailable")) {
    throw new Error(`Level 1 payer count and coverage disagree for bucket ${bucket.key}.`);
  }
  return payers === null
    ? { status: "unavailable", value: null }
    : { status: coverage === "complete" ? "final" : "provisional", value: payers };
}

function projectPeopleWeeks(rows: LevelOneDashboardReportInputsV2["whoStudied"]): LevelOneDashboardSnapshotV2["whoStudied"] {
  return rows.map(({ bucket: { from, to }, counts }) => ({
    from,
    to,
    counts: { new: projectCount(counts.new), returning: projectCount(counts.returning) },
  }));
}

export function projectLevelOneDashboardSnapshotV2(
  report: LevelOneDashboardReportInputsV2,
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
    whoPaidUs: report.whoPaidUs.map((row) => ({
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
