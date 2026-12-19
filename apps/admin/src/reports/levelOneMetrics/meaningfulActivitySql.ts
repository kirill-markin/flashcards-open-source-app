import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { buildEventDeviceTypesNarrowingSql, buildEventPlatformsNarrowingSql } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import type { StudyMode } from "./levelOneMetricsUrl";
import { buildReportBucketSql, buildReportBucketsCteSql, type ReportPeriod } from "./reportPeriod";
import { buildStudyActivityCtesSql, practiceRowsFromSql, reviewRowsFromSql, studyRowsFromSql } from "../../../../backend/src/levelOneReports/meaningfulActivitySql";
export {
  buildMeaningfulActivityCtesSql,
  buildStudyActivityCtesSql,
  reviewActivitySource,
  studyActivitySource,
} from "../../../../backend/src/levelOneReports/meaningfulActivitySql";

function buildAnswerRangeFilterSql(range: AnalyticsDateRange): string {
  return `AND events.occurred_at >= (${escapeSqlStringLiteral(range.from)}::date)::timestamp AT TIME ZONE 'UTC'
      AND events.occurred_at < (${escapeSqlStringLiteral(range.to)}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
}

export function buildRangeAnswersSql(
  answerRowsFromSql: string,
  period: ReportPeriod,
  range: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
): string {
  const deviceTypesNarrowingSql = buildEventDeviceTypesNarrowingSql("events.device_type", eventDeviceTypes);
  const deviceTypesNarrowingLineSql = deviceTypesNarrowingSql === "" ? "" : `\n      ${deviceTypesNarrowingSql}`;
  return `SELECT events.actor_id::text AS actor_id,
      (events.occurred_at AT TIME ZONE 'UTC')::date AS activity_date,
      ${buildReportBucketSql(period, "(events.occurred_at AT TIME ZONE 'UTC')::date")} AS bucket_date,
      events.occurred_at, events.event_id, events.event_name, events.platform, events.os_name, events.device_type
    ${answerRowsFromSql}
      ${buildAnswerRangeFilterSql(range)}
      ${buildEventPlatformsNarrowingSql("COALESCE(events.platform, 'unattributed')", eventPlatforms)}${deviceTypesNarrowingLineSql}`;
}

/**
 * The `meaningful_range_reviews` CTE, composed after `buildMeaningfulActivityCtesSql`: every
 * `review_answered` of the range on `eventPlatforms` and `eventDeviceTypes` that `meaningful_activity`
 * counts, one row per review, so the shared actor exclusions apply.
 */
export function buildMeaningfulRangeReviewsCteSql(
  period: ReportPeriod,
  range: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
): string {
  // Build the bounded review rows before the version join can change their scan plan.
  return `meaningful_range_reviews AS MATERIALIZED (
  SELECT range_reviews.actor_id, range_reviews.activity_date, range_reviews.bucket_date,
    range_reviews.platform, range_reviews.os_name, range_reviews.device_type
  FROM (
    ${buildRangeAnswersSql(reviewRowsFromSql, period, range, eventPlatforms, eventDeviceTypes)}
  ) AS range_reviews
  JOIN meaningful_activity USING (actor_id, activity_date)
)`;
}

const studyRowsByMode: Readonly<Record<StudyMode, string>> = {
  all: studyRowsFromSql,
  review: reviewRowsFromSql,
  practice: practiceRowsFromSql,
};

// Use the first recorded answer before any filters or exclusions. A missing mode has no measured days.
function buildStudyCoverageSql(mode: StudyMode): string {
  if (mode === "all") return "SELECT history_from FROM activity_coverage";
  return `SELECT (
    SELECT (events.occurred_at AT TIME ZONE 'UTC')::date
    ${studyRowsByMode[mode]}
    ORDER BY events.occurred_at
    LIMIT 1
  ) AS history_from`;
}

function buildStudyBucketsSql(mode: StudyMode, period: ReportPeriod, range: AnalyticsDateRange): string {
  const buckets = buildReportBucketsCteSql(period, range);
  if (mode !== "practice") return buckets;
  // Practice started mid-history. Keep its first partial week or month and label only the recorded days.
  return `report_buckets AS (
  WITH ${buckets}
  SELECT bucket_date,
    CASE WHEN history_from BETWEEN selected_from AND selected_to THEN history_from ELSE selected_from END AS selected_from,
    selected_to
  FROM report_buckets CROSS JOIN study_coverage
)`;
}

// First use stays cross-mode. Only the range answers and coverage follow the Details selection.
export function buildStudyDetailsCtesSql(
  mode: StudyMode,
  period: ReportPeriod,
  range: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
): string {
  return `${buildStudyActivityCtesSql()}, study_coverage AS (
  ${buildStudyCoverageSql(mode)}
), ${buildStudyBucketsSql(mode, period, range)}, meaningful_range_study_answers AS MATERIALIZED (
  SELECT range_answers.*
  FROM (
    ${buildRangeAnswersSql(studyRowsByMode[mode], period, range, eventPlatforms, eventDeviceTypes)}
  ) AS range_answers
  JOIN meaningful_activity USING (actor_id, activity_date)
)`;
}

export function buildMeaningfulLastStudyAnswersCteSql(): string {
  return `meaningful_last_study_answers AS (
  SELECT DISTINCT ON (bucket_date, actor_id) bucket_date, actor_id, platform
  FROM meaningful_range_study_answers
  ORDER BY bucket_date, actor_id, occurred_at DESC, event_id DESC
)`;
}

/**
 * The `meaningful_last_reviews` CTE, composed after `buildMeaningfulActivityCtesSql`: one row per
 * bucket of the range and person `meaningful_activity` counts in it on `eventPlatforms` and
 * `eventDeviceTypes`, carrying that person's last `review_answered` there in the bucket (latest
 * `occurred_at`, then `event_id`), so a breakdown places each person once per bar.
 */
export function buildMeaningfulLastReviewsCteSql(
  period: ReportPeriod,
  range: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
): string {
  return `meaningful_last_reviews AS (
  SELECT DISTINCT ON (range_reviews.bucket_date, range_reviews.actor_id) range_reviews.*
  FROM (
    ${buildRangeAnswersSql(reviewRowsFromSql, period, range, eventPlatforms, eventDeviceTypes)}
  ) AS range_reviews
  JOIN meaningful_activity USING (actor_id, activity_date)
  ORDER BY range_reviews.bucket_date, range_reviews.actor_id, range_reviews.occurred_at DESC, range_reviews.event_id DESC
)`;
}

/**
 * Compose after `buildStudyActivityCtesSql`. The first answer anywhere determines cohort platform,
 * even when a platform selection later narrows that cohort.
 */
export function buildActorFirstStudyPlatformCteSql(range: AnalyticsDateRange): string {
  return `actor_first_use_platform AS (
  SELECT DISTINCT ON (range_answers.actor_id) range_answers.actor_id, range_answers.platform
  FROM (
    SELECT events.actor_id::text AS actor_id, events.occurred_at, events.event_id, events.platform
    ${studyRowsFromSql}
      ${buildAnswerRangeFilterSql(range)}
  ) AS range_answers
  JOIN actor_first_use ON actor_first_use.actor_id = range_answers.actor_id
    AND actor_first_use.first_use_date = (range_answers.occurred_at AT TIME ZONE 'UTC')::date
  ORDER BY range_answers.actor_id, range_answers.occurred_at, range_answers.event_id
)`;
}
