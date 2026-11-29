import { runAdminQuery, type AdminQueryRow } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { buildExcludedActorSqlLines } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { buildFeedbackActorIdSql, buildFeedbackGuestUpgradeJoinSql, guestUpgradesCteBodySql } from "../feedbackSql";
import {
  buildReportBucketColumnsSql,
  buildReportBucketsCteSql,
  buildReportBucketSql,
  parseReportBucket,
  type ReportBucket,
} from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange, parseActivityCount } from "../reportValues";
import { automaticFeedbackReplyWindow, formatReviewPromptActedWindow } from "../reviewPrompts/reviewPromptDefinitions";

const reportLabel = "Personal feedback";

export type PersonalFeedbackWeek = Readonly<{
  bucket: ReportBucket;
  automaticCount: number;
  settingsCount: number;
  shownPeople: number;
  repliedPeople: number;
}>;

export type PersonalFeedbackReport = Readonly<{
  generatedAtUtc: string;
  weeks: ReadonlyArray<PersonalFeedbackWeek>;
}>;

export function buildPersonalFeedbackSql(dateRange: AnalyticsDateRange): string {
  const range = assertValidDateRange(dateRange, reportLabel);
  const rangeStart = `${escapeSqlStringLiteral(range.from)}::date::timestamp AT TIME ZONE 'UTC'`;
  const rangeEnd = `(${escapeSqlStringLiteral(range.to)}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
  const replyWindow = `INTERVAL '${formatReviewPromptActedWindow(automaticFeedbackReplyWindow)}'`;

  return `WITH ${buildReportBucketsCteSql("week", range)}, guest_upgrades AS (
  ${guestUpgradesCteBodySql}
), feedback_submissions AS MATERIALIZED (
  SELECT ${buildFeedbackActorIdSql("submission")} AS actor_id,
    submission.created_at_server AS submitted_at, submission.trigger
  FROM support.feedback_submissions AS submission
  ${buildFeedbackGuestUpgradeJoinSql("submission")}
  WHERE submission.created_at_server >= (${rangeStart})
    AND submission.created_at_server < (${rangeEnd}) + ${replyWindow}
    AND (submission.created_at_server < (${rangeEnd}) OR submission.trigger = 'automatic')
), feedback_showings AS MATERIALIZED (
  SELECT ${buildFeedbackActorIdSql("prompt_shown")} AS actor_id,
    prompt_shown.created_at_server AS shown_at
  FROM support.feedback_prompt_events AS prompt_shown
  ${buildFeedbackGuestUpgradeJoinSql("prompt_shown")}
  WHERE prompt_shown.event_type = 'automatic_prompt_shown'
    AND prompt_shown.created_at_server >= (${rangeStart})
    AND prompt_shown.created_at_server < (${rangeEnd})
), counted_actors AS MATERIALIZED (
  SELECT actor.actor_id
  FROM (
    SELECT actor_id FROM feedback_submissions
    UNION
    SELECT actor_id FROM feedback_showings
  ) AS actor
  WHERE TRUE
  ${buildExcludedActorSqlLines("actor.actor_id").join("\n")}
), weekly_submissions AS (
  SELECT ${buildReportBucketSql("week", "submission.submitted_at AT TIME ZONE 'UTC'")} AS bucket_date,
    COUNT(*) FILTER (WHERE submission.trigger = 'automatic') AS automatic_count,
    COUNT(*) FILTER (WHERE submission.trigger = 'settings') AS settings_count
  FROM feedback_submissions AS submission
  JOIN counted_actors AS actor USING (actor_id)
  WHERE submission.submitted_at < (${rangeEnd})
  GROUP BY 1
), weekly_prompt_responses AS (
  SELECT ${buildReportBucketSql("week", "showing.shown_at AT TIME ZONE 'UTC'")} AS bucket_date,
    COUNT(DISTINCT showing.actor_id) AS shown_people,
    COUNT(DISTINCT reply.actor_id) AS replied_people
  FROM feedback_showings AS showing
  JOIN counted_actors AS actor USING (actor_id)
  LEFT JOIN feedback_submissions AS reply ON reply.actor_id = showing.actor_id
    AND reply.trigger = 'automatic'
    AND reply.submitted_at >= showing.shown_at
    AND reply.submitted_at <= showing.shown_at + ${replyWindow}
  GROUP BY 1
)
SELECT ${buildReportBucketColumnsSql("bucket")},
  COALESCE(submission.automatic_count, 0) AS automatic_count,
  COALESCE(submission.settings_count, 0) AS settings_count,
  COALESCE(response.shown_people, 0) AS shown_people,
  COALESCE(response.replied_people, 0) AS replied_people
FROM report_buckets AS bucket
LEFT JOIN weekly_submissions AS submission USING (bucket_date)
LEFT JOIN weekly_prompt_responses AS response USING (bucket_date)
ORDER BY bucket.bucket_date;`;
}

function parseCount(row: AdminQueryRow, field: string): number {
  const count = parseActivityCount(row[field] ?? null, reportLabel, field);
  if (count === null) {
    throw new Error(`${reportLabel} is missing the count for "${field}".`);
  }
  return count;
}

export async function loadPersonalFeedbackReport(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  signal: AbortSignal,
): Promise<PersonalFeedbackReport> {
  const response = await runAdminQuery(config, buildPersonalFeedbackSql(dateRange), signal);
  const [result] = response.resultSets;
  if (response.resultSets.length !== 1 || result === undefined) {
    throw new Error(`${reportLabel} must return exactly one result set. Got ${response.resultSets.length}.`);
  }
  return {
    generatedAtUtc: response.executedAtUtc,
    weeks: result.rows.map((row) => ({
      bucket: parseReportBucket(row, reportLabel),
      automaticCount: parseCount(row, "automatic_count"),
      settingsCount: parseCount(row, "settings_count"),
      shownPeople: parseCount(row, "shown_people"),
      repliedPeople: parseCount(row, "replied_people"),
    })),
  };
}
