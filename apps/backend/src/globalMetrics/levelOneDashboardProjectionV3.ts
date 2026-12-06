import { getPaymentSeriesTotal } from "../levelOneReports/whoPaidUs";
import type { LevelOneDashboardSnapshotV3 } from "./levelOneDashboardSnapshot";
import type { LevelOneDashboardReportInputsV3 } from "./levelOneReportInputs";

function projectPeopleWeeks(rows: LevelOneDashboardReportInputsV3["whoStudied"]): LevelOneDashboardSnapshotV3["whoStudied"] {
  return rows.map(({ bucket: { from, to }, counts }) => ({
    from,
    to,
    counts: { new: counts.new.value, returning: counts.returning.value },
  }));
}

export function projectLevelOneDashboardSnapshotV3(
  report: LevelOneDashboardReportInputsV3,
): LevelOneDashboardSnapshotV3 {
  if (report.period !== "week") throw new Error("Public Level 1 dashboard requires weekly report inputs.");
  const { from, to } = report.range;

  return {
    schemaVersion: 3,
    generatedAtUtc: report.generatedAtUtc,
    from,
    to,
    period: "week",
    firstLaunch: {
      from,
      to,
      steps: report.firstLaunch.steps.map(({ id, count }) => ({ id, count: count.value })),
    },
    whoPaidUs: report.whoPaidUs.map((entry) => ({
      from: entry.bucket.from,
      to: entry.bucket.to,
      counts: {
        trial: getPaymentSeriesTotal(entry, "trial"),
        first: getPaymentSeriesTotal(entry, "first"),
        recurring: getPaymentSeriesTotal(entry, "recurring"),
        cancellations: entry.cancellations?.total ?? null,
      },
    })),
    whoStudied: projectPeopleWeeks(report.whoStudied),
    whoOpenedTheApp: projectPeopleWeeks(report.whoOpenedTheApp),
    whoSawUs: report.whoSawUs.map(({ bucket: { from, to }, counts }) => ({
      from,
      to,
      counts: {
        "web-engaged": counts["web-engaged"].value,
        "app-store": counts["app-store"].value,
        "google-play": counts["google-play"].value,
      },
    })),
  };
}
