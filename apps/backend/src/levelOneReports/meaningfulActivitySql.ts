import { buildTrustedActorRowsFilterSql } from "./filterSql";
import {
  buildExcludedActorSqlLines,
  buildPracticeAnsweredEventFilterSql,
  buildReviewAnsweredEventFilterSql,
  buildStudyAnsweredEventsFilterSql,
} from "../reviewMetricsSql";
import type { DailyActivitySource } from "./dailyNewReturning";

function buildAnswerRowsFromSql(eventFilterSql: string): string {
  return `FROM analytics.product_events_resolved AS events
  WHERE ${eventFilterSql}
    AND events.actor_id IS NOT NULL
    AND ${buildTrustedActorRowsFilterSql("events.trust_level")}`;
}

export const reviewRowsFromSql = buildAnswerRowsFromSql(buildReviewAnsweredEventFilterSql("events"));
export const practiceRowsFromSql = buildAnswerRowsFromSql(buildPracticeAnsweredEventFilterSql("events"));
export const studyRowsFromSql = buildAnswerRowsFromSql(buildStudyAnsweredEventsFilterSql("events"));

// First use must survive every selection, and today's answers are shown in progress.
function buildAnswerActivityCtesSql(answerRowsFromSql: string): string {
  return `activity_clock AS (
  SELECT (now() AT TIME ZONE 'UTC')::date - 1 AS latest_complete_date
), recorded_activity AS MATERIALIZED (
  SELECT events.actor_id::text AS actor_id,
    (events.occurred_at AT TIME ZONE 'UTC')::date AS activity_date
  ${answerRowsFromSql}
), activity_coverage AS (
  SELECT MIN(activity_date) AS history_from FROM recorded_activity
), included_actors AS MATERIALIZED (
  SELECT DISTINCT recorded_activity.actor_id
  FROM recorded_activity
  WHERE recorded_activity.actor_id IS NOT NULL
${buildExcludedActorSqlLines("recorded_activity.actor_id").join("\n")}
), meaningful_activity AS MATERIALIZED (
  SELECT DISTINCT recorded_activity.actor_id, recorded_activity.activity_date
  FROM recorded_activity
  JOIN included_actors USING (actor_id)
), actor_first_use AS MATERIALIZED (
  SELECT actor_id, MIN(activity_date) AS first_use_date
  FROM meaningful_activity
  GROUP BY actor_id
)`;
}

export function buildMeaningfulActivityCtesSql(): string {
  return buildAnswerActivityCtesSql(reviewRowsFromSql);
}

export function buildStudyActivityCtesSql(): string {
  return buildAnswerActivityCtesSql(studyRowsFromSql);
}

function buildAnswerActivitySource(ctesSql: string, answerRowsFromSql: string): DailyActivitySource {
  return {
    ctesSql,
    activityCte: "meaningful_activity",
    firstUseCte: "actor_first_use",
    coverageCte: "activity_coverage",
    eventRowsFromSql: answerRowsFromSql,
    eventRowsAppVersionSql: null,
  };
}

export const reviewActivitySource = buildAnswerActivitySource(buildMeaningfulActivityCtesSql(), reviewRowsFromSql);
export const studyActivitySource = buildAnswerActivitySource(buildStudyActivityCtesSql(), studyRowsFromSql);
