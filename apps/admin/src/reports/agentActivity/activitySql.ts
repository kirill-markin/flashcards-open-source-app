import { buildReviewAnsweredEventFilterSql } from "../../../../backend/src/reviewMetricsSql";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildAppUiLanguagesFilterSql,
  buildConnectionCountriesFilterSql,
  buildEventPlatformsFilterSql,
  buildExcludedActorSqlLines,
  buildMinimumEventCountsFilterSql,
  buildUsersFilterSql,
} from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { utcInstantSql } from "../../users/usersQuery";
import { assertValidDateRange } from "../reportValues";
import { breakdowns, type AgentControls } from "./agentActivityUrl";

export type AgentSelection = Readonly<{
  filters: Pick<AnalyticsFilterState,
    "dateRange" | "users" | "eventPlatforms" | "minimumEventCounts" | "connectionCountries" | "appUiLanguages">;
  controls: AgentControls;
}>;

export function buildAgentActorFilterSql(actor: string, filters: AgentSelection["filters"]): string {
  const { dateRange, users, minimumEventCounts, connectionCountries, appUiLanguages } = filters;
  return `${actor} IS NOT NULL
    AND ${buildUsersFilterSql(actor, users)}
    AND ${buildMinimumEventCountsFilterSql(actor, minimumEventCounts, dateRange)}
    AND ${buildConnectionCountriesFilterSql(actor, connectionCountries, dateRange)}
    AND ${buildAppUiLanguagesFilterSql(actor, appUiLanguages, dateRange)}
${buildExcludedActorSqlLines(actor).join("\n")}`;
}

export function buildAgentFactFilterSql(alias: string): string {
  return `((${alias}.origin = 'server' AND ${alias}.trust_level = 'server_derived')
      OR (${alias}.origin = 'backfill' AND ${alias}.trust_level = 'backfill_derived'))`;
}

export function buildAgentActionSourceSql(alias: string): string {
  return `(${alias}.platform = 'agent' OR ${alias}.event_properties ->> 'source' IN ('agent', 'ai_chat'))`;
}

export function buildAgentSurfaceSql(alias: string): string {
  return `CASE WHEN ${alias}.event_name = 'mcp_tool_called' THEN 'mcp'
    WHEN ${alias}.event_properties ->> 'surface' IN ('agent_rest', 'ai_chat') THEN ${alias}.event_properties ->> 'surface'
    ELSE 'unknown' END`;
}

export function buildAgentCallsSql(filters: AgentSelection["filters"]): string {
  return buildAgentCallRowsSql(buildAgentActorFilterSql("e.actor_id::text", filters));
}

export function buildAgentEffectFilterSql(alias: string): string {
  return `(${alias}.event_name = 'card_created' OR ${buildReviewAnsweredEventFilterSql(alias)})
    AND ${buildAgentFactFilterSql(alias)}`;
}

export function buildAgentEffectJoinSql(action: string, invocation: string): string {
  return `${invocation}.actor_id = ${action}.actor_id AND ${invocation}.request_id = ${action}.request_id
    AND ${action}.identity_state <> 'anonymized'`;
}

// Resolve collisions across all dates and surfaces before filtering. A shared transport ID
// must never become a unique call ID just because its other call fell outside the selection.
export function buildAgentCallRowsSql(actorCondition: string): string {
  return `SELECT e.actor_id, e.event_id, e.occurred_at, e.platform, e.origin, e.identity_state,
    CASE WHEN e.identity_state <> 'anonymized'
      AND COUNT(*) OVER (PARTITION BY e.actor_id, e.request_id) = 1 THEN NULLIF(e.request_id, '') END AS request_id,
    ${buildAgentSurfaceSql("e")} AS surface,
    COALESCE(NULLIF(e.event_properties ->> 'tool', ''), 'unknown') AS tool,
    COALESCE(NULLIF(e.event_properties ->> 'client', ''), 'unknown') AS client,
    COALESCE(NULLIF(e.event_properties ->> 'plugin', ''), 'unknown') AS plugin,
    CASE WHEN e.event_properties ->> 'outcome' IN ('success', 'error', 'refused')
      THEN e.event_properties ->> 'outcome' ELSE 'unknown' END AS outcome,
    CASE WHEN e.event_properties ->> 'outcome' IN ('error', 'refused') OR e.event_properties ? 'error_code'
      THEN COALESCE(NULLIF(e.event_properties ->> 'error_code', ''), 'unknown') END AS error,
    CASE WHEN e.event_properties ->> 'tool' = 'sql_batch_status' THEN NULL
      WHEN e.event_properties ->> 'tool' IN ('sql_query', 'sql_execute', 'sandbox_sql_query', 'sandbox_sql_execute')
        OR e.event_properties ?| ARRAY['sql_operation', 'sql_resource']
      THEN COALESCE(e.event_properties ->> 'sql_operation', 'unknown') || ' · ' ||
        COALESCE(e.event_properties ->> 'sql_resource', 'unknown') END AS sql,
    e.event_properties ->> 'sql_operation' AS sql_operation,
    e.event_properties ->> 'sql_resource' AS sql_resource,
    NULLIF(e.event_properties ->> 'guide_topic', '') AS guide
  FROM analytics.product_events_resolved AS e
  WHERE e.event_name IN ('mcp_tool_called', 'agent_tool_called')
    AND ${buildAgentFactFilterSql("e")}
    AND ${actorCondition}`;
}

export function buildAgentCallFilterSql(alias: string, selection: AgentSelection): string {
  const { controls: { surface, origin, drilldown }, filters } = selection;
  const clauses = [buildEventPlatformsFilterSql(`COALESCE(${alias}.platform, 'unattributed')`, filters.eventPlatforms)];
  if (surface !== null) clauses.push(`${alias}.surface = ${escapeSqlStringLiteral(surface)}`);
  if (origin !== null) clauses.push(`${alias}.origin = ${escapeSqlStringLiteral(origin)}`);
  if (drilldown !== null) {
    if (!breakdowns.includes(drilldown.field)) throw new Error("Invalid agent activity breakdown.");
    clauses.push(`${alias}.${drilldown.field} = ${escapeSqlStringLiteral(drilldown.value)}`);
  }
  return clauses.join("\n    AND ");
}

export function buildAgentActivitySql(selection: AgentSelection): string {
  const { filters } = selection;
  const { from, to } = assertValidDateRange(filters.dateRange, "Agent activity");
  const inRange = (alias: string): string =>
    `${alias}.occurred_at >= ${escapeSqlStringLiteral(from)}::date::timestamp AT TIME ZONE 'UTC'
    AND ${alias}.occurred_at < (${escapeSqlStringLiteral(to)}::date + 1)::timestamp AT TIME ZONE 'UTC'`;

  return `WITH agent_calls AS (
  ${buildAgentCallsSql(filters)}
), actions AS (
  SELECT a.event_name, a.occurred_at, a.platform, c.event_id AS call_id,
    CASE WHEN a.event_properties ->> 'source' = 'ai_chat' THEN 'ai_chat'
      WHEN a.event_properties ->> 'source' = 'agent' OR a.platform = 'agent' THEN 'agent'
      WHEN c.surface = 'ai_chat' THEN 'ai_chat'
      WHEN c.surface IN ('agent_rest', 'mcp') THEN 'agent'
      ELSE 'unknown' END AS channel
  FROM analytics.product_events_resolved AS a
  LEFT JOIN agent_calls AS c ON ${buildAgentEffectJoinSql("a", "c")}
  WHERE ${buildAgentEffectFilterSql("a")}
    AND (a.request_id IS NOT NULL OR (${buildAgentActionSourceSql("a")} AND ${inRange("a")}))
    AND ${buildAgentActorFilterSql("a.actor_id::text", filters)}
), coverage AS (
  SELECT channel, event_name, COUNT(*) AS total, COUNT(call_id) AS linked
  FROM actions AS a
  WHERE ${inRange("a")}
    AND ${buildEventPlatformsFilterSql("COALESCE(a.platform, 'unattributed')", filters.eventPlatforms)}
    AND channel <> 'unknown'
  GROUP BY channel, event_name
), effects AS (
  SELECT call_id, COUNT(*) FILTER (WHERE event_name = 'card_created') AS cards,
    COUNT(*) FILTER (WHERE event_name = 'review_answered') AS reviews
  FROM actions WHERE call_id IS NOT NULL GROUP BY call_id
), selected_calls AS (
  SELECT c.*, (c.occurred_at AT TIME ZONE 'UTC')::date AS day,
    COALESCE(effects.cards, 0) AS cards, COALESCE(effects.reviews, 0) AS reviews
  FROM agent_calls AS c LEFT JOIN effects ON effects.call_id = c.event_id
  WHERE ${inRange("c")}
    AND ${buildAgentCallFilterSql("c", selection)}
), daily AS (
  SELECT to_char(day, 'YYYY-MM-DD') AS day, surface, COUNT(*) AS calls, COUNT(DISTINCT actor_id) AS people
  FROM selected_calls GROUP BY day, surface
), by_person AS (
  SELECT dimension, label, actor_id, COUNT(*) AS calls, COUNT(DISTINCT day) AS days,
    COUNT(*) FILTER (WHERE outcome = 'success') AS successes,
    COUNT(*) FILTER (WHERE outcome = 'error') AS errors,
    COUNT(*) FILTER (WHERE outcome = 'refused') AS refused,
    COUNT(*) FILTER (WHERE origin = 'backfill') AS historical,
    COUNT(*) FILTER (WHERE sql IS NOT NULL) AS sql_calls,
    SUM(cards) AS cards, SUM(reviews) AS reviews
  FROM selected_calls AS c
  CROSS JOIN LATERAL (VALUES
    ('total', 'All'), ('surface', c.surface),
    ${breakdowns.map((key) => `('${key}', c.${key})`).join(",\n    ")}
  ) AS groups(dimension, label)
  WHERE label IS NOT NULL
  GROUP BY dimension, label, actor_id
), metrics AS (
  SELECT dimension, label, COUNT(*) AS people, COUNT(*) FILTER (WHERE days > 1) AS repeaters,
    SUM(days - 1) AS repeat_days, SUM(calls) AS calls, SUM(successes) AS successes,
    SUM(errors) AS errors, SUM(refused) AS refused, SUM(historical) AS historical,
    SUM(sql_calls) AS sql_calls, SUM(cards) AS cards, SUM(reviews) AS reviews
  FROM by_person GROUP BY dimension, label
), latest AS (
  SELECT DISTINCT ON (actor_id) actor_id, event_id, occurred_at
  FROM selected_calls ORDER BY actor_id, occurred_at DESC, event_id DESC
), people AS (
  SELECT p.actor_id, emails.email, days, calls, errors, refused, cards, reviews, latest.event_id,
    ${utcInstantSql("latest.occurred_at")} AS last_call
  FROM by_person AS p JOIN latest USING (actor_id)
  LEFT JOIN (
    SELECT lower(user_id) AS user_key, MIN(NULLIF(btrim(email), '')) AS email
    FROM org.user_settings GROUP BY lower(user_id)
  ) AS emails ON emails.user_key = p.actor_id::text
  WHERE dimension = 'total'
)
SELECT
  COALESCE((SELECT json_agg(metrics ORDER BY calls DESC, label) FROM metrics), '[]') AS metrics,
  COALESCE((SELECT json_agg(daily ORDER BY day, surface) FROM daily), '[]') AS daily,
  COALESCE((SELECT json_agg(people ORDER BY calls DESC, actor_id) FROM people), '[]') AS people,
  COALESCE((SELECT json_agg(coverage ORDER BY channel, event_name) FROM coverage), '[]') AS coverage`;
}
