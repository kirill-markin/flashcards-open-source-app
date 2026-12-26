import { buildStudyAnsweredEventsFilterSql } from "../../../../backend/src/reviewMetricsSql";
import { runAdminQuery } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildAppUiLanguagesActorIdsSqlLines,
  buildConnectionCountriesActorIdsSqlLines,
  buildEventPlatformsFilterSql,
  buildExcludedActorSqlLines,
} from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { assertValidDateRange, toInteger } from "../reportValues";
import type { StudyDepthMaturityDays } from "./studyDepthUrl";

const reportLabel = "Study depth";

/** A study day starts at this local hour, so a late-night session counts on the day it began. */
export const studyDepthDayStartHour = 4;

// Inline the canonical Review ID hash to avoid a SQL function call for each historical Review row.
const reviewEventIdPrefix = "flashcards-open-source-app:product-analytics:server-derived-event-id:v1:review_answered:";
export const reviewEventIdSql = `left(encode(sha256(convert_to(${escapeSqlStringLiteral(reviewEventIdPrefix)} || review_event_id::text, 'UTF8')), 'hex'), 32)::uuid`;

export type StudyDepthCell = Readonly<{
  reviewCount: number;
  reviewDayCount: number;
  peopleCount: number;
}>;

/** One selected country or language test, as the CTE holding the distinct people it keeps. */
type PersonFilter = Readonly<{
  cteName: string;
  actorIdsSqlLines: ReadonlyArray<string>;
}>;

export type StudyDepthReport = Readonly<{
  generatedAtUtc: string;
  /** The joint counts every chart of the area is derived from, one per pair someone has. */
  cells: ReadonlyArray<StudyDepthCell>;
  cohortPeopleCount: number;
  reviewCount: number;
  /** Answers using the UTC boundary because their recorded time zone is unavailable. */
  noTimeZoneReviewCount: number;
}>;

/**
 * Country and language filter the person. Platform filters their answers, including the first answer
 * used to place them in a cohort.
 */
export function buildStudyDepthSql(filters: AnalyticsFilterState, maturityDays: StudyDepthMaturityDays): string {
  const { from, to } = assertValidDateRange(filters.dateRange, reportLabel);
  const rangeStart = `(${escapeSqlStringLiteral(from)}::date)::timestamp AT TIME ZONE 'UTC'`;
  const rangeEnd = `(${escapeSqlStringLiteral(to)}::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'UTC'`;
  // Each is deduplicated once and tested once per person after grouping, not per review row: the shared
  // filters probe an undeduplicated array linearly, which over every review ever outlasts the timeout.
  const personFilters: ReadonlyArray<PersonFilter> = [
    ...(filters.connectionCountries.length === 0 ? [] : [{
      cteName: "country_people",
      actorIdsSqlLines: buildConnectionCountriesActorIdsSqlLines(filters.connectionCountries, filters.dateRange),
    }]),
    ...(filters.appUiLanguages.length === 0 ? [] : [{
      cteName: "language_people",
      actorIdsSqlLines: buildAppUiLanguagesActorIdsSqlLines(filters.appUiLanguages, filters.dateRange),
    }]),
  ];
  const personFilterCtesSql = personFilters.map((personFilter) => `${personFilter.cteName} AS MATERIALIZED (
  SELECT DISTINCT selected.actor_id::uuid AS actor_id
  FROM (
${personFilter.actorIdsSqlLines.join("\n")}
  ) AS selected (actor_id)
), `).join("");
  const personWhereSql = personFilters.length === 0 ? "" : `WHERE ${personFilters
    .map((personFilter) => `person.actor_id IN (SELECT ${personFilter.cteName}.actor_id FROM ${personFilter.cteName})`)
    .join("\n  AND ")}
`;

  return `WITH ${personFilterCtesSql}answer_time_zones AS (
  SELECT 'review_answered' AS event_name,
    ${reviewEventIdSql} AS event_id,
    reviewed_time_zone AS time_zone
  FROM content.review_events
  WHERE reviewed_time_zone IS NOT NULL
  UNION ALL
  SELECT 'practice_answered',
    analytics.derive_server_event_id('practice_answered', ARRAY[attempt_id::text]), time_zone
  FROM content.practice_answers
), people AS (
  SELECT answer.actor_id,
    COUNT(*)::int AS review_count,
    COUNT(DISTINCT ((answer.occurred_at AT TIME ZONE COALESCE(answer_time_zones.time_zone, 'UTC'))
      - INTERVAL '${studyDepthDayStartHour} hours')::date)::int AS review_day_count,
    (COUNT(*) FILTER (WHERE answer_time_zones.time_zone IS NULL))::int AS no_time_zone_review_count
  FROM analytics.product_events_resolved AS answer
  LEFT JOIN answer_time_zones USING (event_name, event_id)
  WHERE ${buildStudyAnsweredEventsFilterSql("answer")}
    AND answer.actor_id IS NOT NULL
    AND answer.occurred_at <= now()
    AND ${buildEventPlatformsFilterSql("COALESCE(answer.platform, 'unattributed')", filters.eventPlatforms)}
    ${buildExcludedActorSqlLines("answer.actor_id::text").join("\n")}
  GROUP BY answer.actor_id
  HAVING MIN(answer.occurred_at) >= ${rangeStart}
    AND MIN(answer.occurred_at) < ${rangeEnd}
    AND MIN(answer.occurred_at) <= now() - INTERVAL '${maturityDays} days'
)
SELECT person.review_count, person.review_day_count,
  COUNT(*)::int AS people_count,
  SUM(person.no_time_zone_review_count)::int AS no_time_zone_review_count
FROM people AS person
${personWhereSql}GROUP BY person.review_count, person.review_day_count
ORDER BY person.review_count, person.review_day_count`;
}

export async function loadStudyDepthReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  maturityDays: StudyDepthMaturityDays,
  signal: AbortSignal,
): Promise<StudyDepthReport> {
  const response = await runAdminQuery(config, buildStudyDepthSql(filters, maturityDays), signal);
  if (response.resultSets.length !== 1) {
    throw new Error(`${reportLabel} must return exactly one result set. Got ${response.resultSets.length}.`);
  }

  let cohortPeopleCount = 0;
  let reviewCount = 0;
  let noTimeZoneReviewCount = 0;
  const cells = (response.resultSets[0]?.rows ?? []).map((row): StudyDepthCell => {
    const count = (fieldName: string): number => toInteger(row[fieldName] ?? null, reportLabel, fieldName);
    const cell = {
      reviewCount: count("review_count"),
      reviewDayCount: count("review_day_count"),
      peopleCount: count("people_count"),
    };
    cohortPeopleCount += cell.peopleCount;
    reviewCount += cell.reviewCount * cell.peopleCount;
    noTimeZoneReviewCount += count("no_time_zone_review_count");
    return cell;
  });

  return { generatedAtUtc: response.executedAtUtc, cells, cohortPeopleCount, reviewCount, noTimeZoneReviewCount };
}
