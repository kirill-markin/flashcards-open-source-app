import * as d3 from "d3";
import type { DailyNewReturningReport, NewReturningBucket } from "../reports/dailyNewReturning/query";
import { buildInProgressChartNote, placeChartNotes, type ChartNote } from "./chartNotes";
import { uniqueUserCohortColors } from "./chartPrimitives";
import { escapeHtml } from "./formatting";
import type { ReportBucketRange } from "./reportBucketChart";

const formatCount = d3.format(",d");

export function getNewReturningChartPeak(buckets: ReadonlyArray<NewReturningBucket>): number {
  return d3.max(buckets, (entry) => (entry.newUsers ?? 0) + (entry.returningUsers ?? 0)) ?? 0;
}

export function buildNewReturningChartRange(
  report: DailyNewReturningReport,
  annotationNotes: ReadonlyArray<ChartNote>,
): ReportBucketRange {
  return {
    buckets: report.buckets.map(({ bucket, newUsers, returningUsers }) => {
      const notFinal = bucket.to === report.today;
      const description = newUsers === null || returningUsers === null
        ? "Unavailable: retained source history does not cover all of its days."
        : `${notFinal ? "In progress through today. " : ""}New: ${formatCount(newUsers)}; returning: ${formatCount(returningUsers)}; total: ${formatCount(newUsers + returningUsers)}.`;
      return {
        bucket,
        values: [
          { count: returningUsers, color: uniqueUserCohortColors.returning, notFinal },
          { count: newUsers, color: uniqueUserCohortColors.new, notFinal },
        ],
        description,
        tooltipHtml: `<p>${escapeHtml(description)}</p>`,
      };
    }),
    notes: placeChartNotes([buildInProgressChartNote(report.today), ...annotationNotes], report.buckets.map((entry) => entry.bucket)),
  };
}
