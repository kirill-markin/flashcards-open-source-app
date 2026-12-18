import { practiceRowsFromSql, reviewRowsFromSql, studyRowsFromSql } from "../../../../backend/src/levelOneReports/meaningfulActivitySql";
import { runAdminQuery, type AdminQueryResponse, type AdminQueryRow, type ProductEventDeviceType, type ReviewEventPlatform } from "../../adminApi";
import { breakdownOtherValue, breakdownUnknownValue } from "../../charts/stackedBreakdownChart";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { buildExcludedActorSqlLines } from "../../filters/filterSql";
import { buildBreakdownSql, parseBreakdownReport } from "../levelOneMetrics/breakdownQuery";
import { liveSourceBarFreshness, type BreakdownReport } from "../levelOneMetrics/breakdownReport";
import { buildRangeAnswersSql } from "../levelOneMetrics/meaningfulActivitySql";
import { buildReportBucketsCteSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertIsString, assertValidDateRange } from "../reportValues";
import { buildLastAppOpenVersionPeopleCtesSql } from "../whoOpenedTheApp/appOpenActivitySql";

type StudyEventsByPersonReports = Readonly<{
  review: BreakdownReport;
  practice: BreakdownReport;
}>;

export function isNamedPerson(value: string): boolean {
  return value !== breakdownOtherValue && value !== breakdownUnknownValue;
}

export function buildStudyEventsByPersonSql(
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
): string {
  const range = assertValidDateRange(dateRange, "Study events by person report");
  const isVersionNarrowed = appVersions.length > 0;
  const appVersionPeopleCtesSql = isVersionNarrowed
    ? `, ${buildLastAppOpenVersionPeopleCtesSql(period, range, eventPlatforms, eventDeviceTypes, appVersions)}`
    : "";
  const appVersionPeopleJoinSql = isVersionNarrowed ? "\n  JOIN app_version_people USING (bucket_date, actor_id)" : "";
  // Order by the raw timestamp so each coverage lookup can use the event-time index.
  return `WITH ${buildReportBucketsCteSql(period, range)}, range_answers AS MATERIALIZED (
  SELECT actor_id, event_name, bucket_date
  FROM (
    ${buildRangeAnswersSql(studyRowsFromSql, period, range, eventPlatforms, eventDeviceTypes)}
${buildExcludedActorSqlLines("events.actor_id::text").join("\n")}
  ) AS eligible_answers
)${appVersionPeopleCtesSql}, review_coverage AS (
  SELECT (events.occurred_at AT TIME ZONE 'UTC')::date AS history_from
  ${reviewRowsFromSql}
  ORDER BY events.occurred_at
  LIMIT 1
), practice_coverage AS (
  SELECT (events.occurred_at AT TIME ZONE 'UTC')::date AS history_from
  ${practiceRowsFromSql}
  ORDER BY events.occurred_at
  LIMIT 1
), measured_mode_buckets AS (
  SELECT buckets.bucket_date, buckets.selected_from, 'review_answered' AS event_name
  FROM report_buckets AS buckets
  CROSS JOIN review_coverage AS coverage
  WHERE buckets.selected_from >= coverage.history_from
  UNION ALL
  SELECT buckets.bucket_date, GREATEST(buckets.selected_from, coverage.history_from) AS selected_from,
    'practice_answered' AS event_name
  FROM report_buckets AS buckets
  CROSS JOIN practice_coverage AS coverage
  WHERE buckets.selected_to >= coverage.history_from
), person_counts AS MATERIALIZED (
  SELECT event_name, bucket_date, actor_id AS dimension_value, COUNT(*) AS value_count
  FROM range_answers
  JOIN measured_mode_buckets USING (event_name, bucket_date)${appVersionPeopleJoinSql}
  GROUP BY event_name, bucket_date, actor_id
)
SELECT modes.event_name, breakdown.*, actor_email.email AS series_email
FROM (VALUES ('review_answered'), ('practice_answered')) AS modes(event_name)
CROSS JOIN LATERAL (
${buildBreakdownSql(`measured_buckets AS (
  SELECT bucket_date, selected_from
  FROM measured_mode_buckets
  WHERE measured_mode_buckets.event_name = modes.event_name
), report_buckets AS (
  SELECT buckets.bucket_date, COALESCE(measured_buckets.selected_from, buckets.selected_from) AS selected_from,
    buckets.selected_to
  FROM report_buckets AS buckets
  LEFT JOIN measured_buckets USING (bucket_date)
), measured_values AS (
  SELECT bucket_date, dimension_value, value_count
  FROM person_counts
  WHERE person_counts.event_name = modes.event_name
)`)}
) AS breakdown
LEFT JOIN (
  SELECT pg_catalog.lower(settings.user_id) AS actor_id, MIN(NULLIF(btrim(settings.email), '')) AS email
  FROM org.user_settings AS settings
  GROUP BY pg_catalog.lower(settings.user_id)
) AS actor_email ON actor_email.actor_id = breakdown.series_value
ORDER BY breakdown.bucket_date, modes.event_name, breakdown.series_rank`;
}

function parsePersonLabels(rows: ReadonlyArray<AdminQueryRow>, reportLabel: string): ReadonlyMap<string, string> {
  return new Map(rows.flatMap((row) => {
    if ((row.series_value ?? null) === null) return [];
    const actorId = assertIsString(row.series_value ?? null, reportLabel, "series_value");
    if (!isNamedPerson(actorId)) return [];
    const email = row.series_email ?? null;
    return [[actorId, email === null ? `(no email) ${actorId.slice(0, 8)}` : assertIsString(email, reportLabel, "series_email")] as const];
  }));
}

function parseStudyEventsByPersonReports(response: AdminQueryResponse, period: ReportPeriod): StudyEventsByPersonReports {
  const result = response.resultSets[0];
  if (response.resultSets.length !== 1 || result === undefined) {
    throw new Error("Study events by person report must return one result set.");
  }
  const review: AdminQueryRow[] = [];
  const practice: AdminQueryRow[] = [];
  for (const row of result.rows) {
    switch (row.event_name) {
      case "review_answered": review.push(row); break;
      case "practice_answered": practice.push(row); break;
      default: throw new Error(`Study events by person report returned an unexpected event name: ${row.event_name}.`);
    }
  }
  const parseMode = (rows: ReadonlyArray<AdminQueryRow>, reportLabel: string): BreakdownReport => ({
    ...parseBreakdownReport({ ...response, resultSets: [{ ...result, rows }] }, period, reportLabel, liveSourceBarFreshness),
    valueLabels: parsePersonLabels(rows, reportLabel),
  });
  return {
    review: parseMode(review, "Review events by person report"),
    practice: parseMode(practice, "Practice events by person report"),
  };
}

export async function loadStudyEventsByPersonReports(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  period: ReportPeriod,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<StudyEventsByPersonReports> {
  const sql = buildStudyEventsByPersonSql(dateRange, period, eventPlatforms, eventDeviceTypes, appVersions);
  return parseStudyEventsByPersonReports(await runAdminQuery(config, sql, signal), period);
}
