import { breakdownOtherValue } from "../../charts/stackedBreakdownChart";
import { buildExcludedActorSqlLines } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { buildAgentCallRowsSql, buildAgentEffectFilterSql, buildAgentEffectJoinSql } from "../agentActivity/activitySql";
import {
  buildReportBucketColumnsSql, buildReportBucketSql, buildReportBucketsCteSql, parseReportPeriod,
} from "../levelOneMetrics/reportPeriod";
import { assertValidDateRange } from "../reportValues";
import type { McpSelection } from "./query";

export const callFields = ["tool", "client", "plugin", "outcome", "error", "origin"] as const;

function matchingSql(filters: McpSelection["filters"]): string {
  const conditions: Array<string> = [];
  if (filters.user !== null) conditions.push(`actor_id::text = ${escapeSqlStringLiteral(filters.user)}`);
  for (const field of callFields) {
    const value = filters[field];
    if (value !== null) conditions.push(`${field} = ${escapeSqlStringLiteral(value)}`);
  }
  return conditions.join("\n    AND ") || "TRUE";
}

export function buildMcpSql(selection: McpSelection): string {
  const range = assertValidDateRange(selection.dateRange, "MCP");
  const period = parseReportPeriod(selection.period);
  const from = escapeSqlStringLiteral(range.from);
  const to = escapeSqlStringLiteral(range.to);
  return `WITH ${buildReportBucketsCteSql(period, range)}, agent_calls AS (
  ${buildAgentCallRowsSql("TRUE")}
), history AS MATERIALIZED (
  SELECT actor_id, event_id, request_id, (occurred_at AT TIME ZONE 'UTC')::date AS day,
    (MIN(occurred_at) OVER (PARTITION BY actor_id) AT TIME ZONE 'UTC')::date AS first_day,
    tool, client, plugin, outcome, error, origin,
    CASE WHEN sql IS NOT NULL THEN COALESCE(NULLIF(sql_operation, ''), 'unknown') END AS operation,
    CASE WHEN sql IS NOT NULL THEN COALESCE(NULLIF(sql_resource, ''), 'unknown') END AS resource
  FROM agent_calls WHERE surface = 'mcp'
), coverage AS (
  SELECT MIN(day) AS history_from, MIN(day) FILTER (WHERE origin = 'server') AS live_from
  FROM history
), in_range AS MATERIALIZED (
  SELECT h.*, ${buildReportBucketSql(period, "h.day")} AS bucket_date
  FROM history AS h
  WHERE h.day BETWEEN ${from}::date AND ${to}::date AND h.actor_id IS NOT NULL
${buildExcludedActorSqlLines("h.actor_id::text").join("\n")}
), options AS (
  SELECT ${callFields.map((field) =>
    `ARRAY(SELECT DISTINCT ${field} FROM in_range WHERE ${field} IS NOT NULL ORDER BY ${field}) AS ${field}`
  ).join(",\n    ")}
), matching AS MATERIALIZED (
  SELECT *, MIN(day) OVER (PARTITION BY actor_id) AS first_match
  FROM in_range WHERE ${matchingSql(selection.filters)}
), effects AS MATERIALIZED (
  -- The planner can estimate one matching call and rescan the entire effects history for each call.
  SELECT a.actor_id, a.request_id, a.identity_state,
    COUNT(*) FILTER (WHERE a.event_name = 'card_created') AS cards,
    COUNT(*) FILTER (WHERE a.event_name = 'review_answered') AS reviews
  FROM analytics.product_events_resolved AS a
  WHERE a.request_id IS NOT NULL AND ${buildAgentEffectFilterSql("a")}
  GROUP BY a.actor_id, a.request_id, a.identity_state
), per_person AS MATERIALIZED (
  SELECT c.actor_id, c.bucket_date, MIN(c.first_day) AS first_day, BOOL_OR(c.day > c.first_match) AS repeated,
    COUNT(DISTINCT c.day) AS days, COUNT(*) AS calls, COUNT(c.request_id) AS linkable,
    COUNT(*) FILTER (WHERE c.outcome = 'success') AS successes,
    COUNT(*) FILTER (WHERE c.outcome = 'error') AS errors,
    COUNT(*) FILTER (WHERE c.outcome = 'refused') AS refused,
    COALESCE(SUM(e.cards), 0) AS cards, COALESCE(SUM(e.reviews), 0) AS reviews
  FROM matching AS c LEFT JOIN effects AS e ON ${buildAgentEffectJoinSql("e", "c")}
  GROUP BY GROUPING SETS ((c.actor_id, c.bucket_date), (c.actor_id))
), audience AS (
  SELECT actors.actor_id, emails.email
  FROM (SELECT DISTINCT actor_id FROM in_range) AS actors
  LEFT JOIN (
    SELECT lower(user_id) AS user_key, MIN(NULLIF(btrim(email), '')) AS email
    FROM org.user_settings GROUP BY lower(user_id)
  ) AS emails ON emails.user_key = actors.actor_id::text
), people AS (
  SELECT actor_id, first_day, days, calls, linkable, successes, errors, refused, cards, reviews
  FROM per_person WHERE bucket_date IS NULL
), activity AS (
  SELECT b.bucket_date,
    COUNT(*) FILTER (WHERE a.first_day >= b.selected_from) AS new_users,
    COUNT(*) FILTER (WHERE a.first_day < b.selected_from) AS returning_users,
    COUNT(*) FILTER (WHERE a.repeated) AS repeaters,
    SUM(a.calls) AS calls, SUM(a.linkable) AS linkable, SUM(a.cards) AS cards, SUM(a.reviews) AS reviews
  FROM report_buckets AS b JOIN per_person AS a USING (bucket_date)
  GROUP BY b.bucket_date
), statement_types(kind, dimension, label) AS (VALUES
  ('insert_cards', 'sqlActions', 'Create cards'),
  ('update_cards', 'sqlActions', 'Edit cards'),
  ('delete_cards', 'sqlActions', 'Delete cards'),
  ('select_cards', 'sqlActions', 'Read cards'),
  ('insert_decks', 'sqlActions', 'Create decks'),
  ('update_decks', 'sqlActions', 'Edit decks'),
  ('delete_decks', 'sqlActions', 'Delete decks'),
  ('select_decks', 'sqlActions', 'Read decks'),
  ('select_review_events', 'otherSql', 'Read review history'),
  ('select_workspace', 'otherSql', 'Read workspace'),
  ('describe_cards', 'otherSql', 'Describe tables'),
  ('describe_decks', 'otherSql', 'Describe tables'),
  ('describe_review_events', 'otherSql', 'Describe tables'),
  ('describe_workspace', 'otherSql', 'Describe tables'),
  ('show_tables', 'otherSql', 'Show tables')
), sql_activity AS (
  SELECT c.bucket_date, COALESCE(t.dimension, 'undetailedSql') AS dimension,
    COALESCE(t.label, 'Other calls') AS value, 1 AS amount
  FROM matching AS c
  LEFT JOIN statement_types AS t ON t.kind = CASE WHEN c.operation = 'show_tables' THEN c.operation
    ELSE c.operation || '_' || c.resource END
  WHERE c.outcome = 'success' AND c.operation <> 'batch'
  UNION ALL
  SELECT c.bucket_date, COALESCE(t.dimension, 'undetailedSql'), COALESCE(t.label, 'Batches'),
    CASE WHEN t.kind IS NULL THEN 1 ELSE (e.event_properties ->> ('sql_batch_' || t.kind))::integer END
  FROM matching AS c
  JOIN analytics.product_events AS e USING (event_id)
  LEFT JOIN statement_types AS t ON e.event_properties ? ('sql_batch_' || t.kind)
  WHERE c.outcome = 'success' AND c.operation = 'batch'
), by_value AS (
  SELECT c.bucket_date, dimension, value, COUNT(*) AS calls
  FROM matching AS c
  CROSS JOIN LATERAL (VALUES
    ('user', c.actor_id::text),
    ('reviewTools', CASE WHEN c.outcome = 'success' THEN CASE c.tool
      WHEN 'next_review_card' THEN 'Next card'
      WHEN 'reveal_answer' THEN 'Reveal answer'
      WHEN 'submit_review' THEN 'Submit review' END END),
    ${[...callFields, "operation", "resource"].map((key) => `('${key}', c.${key})`).join(",\n    ")}
  ) AS groups(dimension, value)
  WHERE value IS NOT NULL
  GROUP BY c.bucket_date, dimension, value
), ranked AS (
  SELECT dimension, value,
    ROW_NUMBER() OVER (PARTITION BY dimension ORDER BY SUM(calls) DESC, value) AS value_rank
  FROM by_value GROUP BY dimension, value
), grouped AS (
  SELECT bucket_date, dimension,
    CASE WHEN dimension IN ('user', 'tool', 'client', 'error') AND value_rank > 5 AND value <> 'unknown'
      THEN ${escapeSqlStringLiteral(breakdownOtherValue)} ELSE value END AS series_value,
    SUM(calls) AS amount
  FROM by_value JOIN ranked USING (dimension, value)
  GROUP BY 1, 2, 3
  UNION ALL
  SELECT bucket_date, dimension, value, SUM(amount)
  FROM sql_activity GROUP BY bucket_date, dimension, value
), series AS (
  SELECT bucket_date, dimension, json_object_agg(series_value, amount) AS counts
  FROM grouped GROUP BY bucket_date, dimension
), buckets AS (
  SELECT ${buildReportBucketColumnsSql("b")},
    COALESCE(a.new_users, 0) AS new_users, COALESCE(a.returning_users, 0) AS returning_users,
    COALESCE(a.repeaters, 0) AS repeaters, COALESCE(a.calls, 0) AS calls,
    COALESCE(a.linkable, 0) AS linkable, COALESCE(a.cards, 0) AS cards, COALESCE(a.reviews, 0) AS reviews,
    COALESCE(s.counts, '{}') AS counts
  FROM report_buckets AS b
  LEFT JOIN activity AS a USING (bucket_date)
  LEFT JOIN (
    SELECT bucket_date, json_object_agg(dimension, counts) AS counts
    FROM series GROUP BY bucket_date
  ) AS s USING (bucket_date)
)
SELECT to_char(history_from, 'YYYY-MM-DD') AS history_from, to_char(live_from, 'YYYY-MM-DD') AS live_from,
  row_to_json(options) AS options,
  COALESCE((SELECT json_agg(audience ORDER BY email, actor_id) FROM audience), '[]') AS audience,
  COALESCE((SELECT json_agg(people ORDER BY calls DESC, actor_id) FROM people), '[]') AS people,
  (SELECT json_agg(buckets ORDER BY bucket_date) FROM buckets) AS buckets
FROM coverage CROSS JOIN options`;
}
