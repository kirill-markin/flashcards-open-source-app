import { formatCompactDateLabel } from "../../charts/formatting";
import type { ReportBucket, ReportPeriod } from "../../../../backend/src/levelOneReports/reportPeriod";
export * from "../../../../backend/src/levelOneReports/reportPeriod";

export const reportPeriodLabels: Readonly<Record<ReportPeriod, string>> = { day: "Days", week: "Weeks", month: "Months" };
export const reportPeriodColumnLabels: Readonly<Record<ReportPeriod, string>> = { day: "Day", week: "Week", month: "Month" };
export const reportPeriodAxisLabels: Readonly<Record<ReportPeriod, string>> = {
  day: "Day (UTC)",
  week: "Week (Monday–Sunday, UTC)",
  month: "Month (UTC)",
};

export function formatReportBucketTick(period: ReportPeriod, key: string): string {
  return period === "month" ? key.slice(0, 7) : formatCompactDateLabel(key);
}

export function formatReportBucketLabel(period: ReportPeriod, key: string): string {
  switch (period) {
    case "day":
      return key;
    case "week":
      return `Week of ${key}`;
    case "month":
      return key.slice(0, 7);
  }
}

/** The bar's name, plus its selected days for a week or month, since an edge bar holds only those. */
export function formatReportBucketTitle(period: ReportPeriod, bucket: ReportBucket): string {
  const label = formatReportBucketLabel(period, bucket.key);
  return period === "day" ? label : `${label} (${bucket.from} – ${bucket.to})`;
}
