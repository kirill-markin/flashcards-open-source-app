import { isObjectValue } from "../../../../backend/src/levelOneReports/reportValues";
import { runAdminQuery, type AdminQueryRow } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import type { BreakdownReport } from "../levelOneMetrics/breakdownReport";
import { assertIsString, buildRequestedDateRange, parseActivityCount, parseActivityDate, todayUtcCalendarDate } from "../reportValues";
import { buildAgentActivitySql, type AgentSelection } from "./activitySql";
import { agentSurfaces, breakdowns, surfaceLabels, type AgentSurface, type Breakdown } from "./agentActivityUrl";

const reportLabel = "Agent activity";

export type AgentMetric = Readonly<{
  dimension: Breakdown | "total" | "surface";
  label: string;
  people: number;
  repeaters: number;
  repeatDays: number;
  calls: number;
  successes: number;
  errors: number;
  refused: number;
  unknown: number;
  historical: number;
  sqlCalls: number;
  cards: number;
  reviews: number;
}>;

export type AgentPerson = Readonly<{
  actorId: string;
  email: string | null;
  days: number;
  calls: number;
  errors: number;
  refused: number;
  cards: number;
  reviews: number;
  eventId: string;
  lastCall: string;
}>;

export type AgentCoverage = Readonly<{
  channel: "agent" | "ai_chat";
  event: "card_created" | "review_answered";
  total: number;
  linked: number;
}>;

export type AgentActivityReport = Readonly<{
  metrics: ReadonlyArray<AgentMetric>;
  people: ReadonlyArray<AgentPerson>;
  coverage: ReadonlyArray<AgentCoverage>;
  dailyCalls: BreakdownReport;
  dailyPeople: BreakdownReport;
}>;

function rows(row: AdminQueryRow, field: string): ReadonlyArray<AdminQueryRow> {
  const values = row[field];
  if (!Array.isArray(values) || !values.every(isObjectValue)) throw new Error(`Invalid agent activity ${field}.`);
  return values;
}

function count(row: AdminQueryRow, field: string): number {
  const value = parseActivityCount(row[field] ?? null, reportLabel, field);
  if (value === null) throw new Error(`Missing agent activity ${field}.`);
  return value;
}

function parseSurface(value: string): AgentSurface {
  const surface = agentSurfaces.find((key) => key === value);
  if (!surface) throw new Error(`Unknown agent surface ${value}.`);
  return surface;
}

function parseMetric(row: AdminQueryRow): AgentMetric {
  const dimension = (["total", "surface", ...breakdowns] as const).find((key) => key === row.dimension);
  if (!dimension) throw new Error(`Invalid agent activity dimension ${row.dimension}.`);
  const label = assertIsString(row.label, reportLabel, "label");
  const calls = count(row, "calls");
  const successes = count(row, "successes");
  const errors = count(row, "errors");
  const refused = count(row, "refused");
  return {
    dimension,
    label: dimension === "surface" ? surfaceLabels[parseSurface(label)] : label,
    people: count(row, "people"),
    repeaters: count(row, "repeaters"),
    repeatDays: count(row, "repeat_days"),
    calls, successes, errors, refused,
    unknown: calls - successes - errors - refused,
    historical: count(row, "historical"),
    sqlCalls: count(row, "sql_calls"),
    cards: count(row, "cards"),
    reviews: count(row, "reviews"),
  };
}

function parsePerson(row: AdminQueryRow): AgentPerson {
  return {
    actorId: assertIsString(row.actor_id, reportLabel, "actor_id"),
    email: row.email === null ? null : assertIsString(row.email, reportLabel, "email"),
    days: count(row, "days"),
    calls: count(row, "calls"),
    errors: count(row, "errors"),
    refused: count(row, "refused"),
    cards: count(row, "cards"),
    reviews: count(row, "reviews"),
    eventId: assertIsString(row.event_id, reportLabel, "event_id"),
    lastCall: assertIsString(row.last_call, reportLabel, "last_call"),
  };
}

function parseCoverage(row: AdminQueryRow): AgentCoverage {
  const { channel, event_name: event } = row;
  if ((channel !== "agent" && channel !== "ai_chat") || (event !== "card_created" && event !== "review_answered")) {
    throw new Error("Invalid agent activity coverage channel or action.");
  }
  return { channel, event, total: count(row, "total"), linked: count(row, "linked") };
}

export function parseAgentActivity(row: AdminQueryRow, range: AnalyticsDateRange, generatedAtUtc: string): AgentActivityReport {
  const daily = rows(row, "daily").map((entry) => ({
    day: parseActivityDate(entry.day, reportLabel, "day"),
    surface: parseSurface(assertIsString(entry.surface, reportLabel, "surface")),
    calls: count(entry, "calls"),
    people: count(entry, "people"),
  }));
  const days = buildRequestedDateRange(range.from, range.to, reportLabel);
  const values = agentSurfaces.filter((surface) => daily.some((entry) => entry.surface === surface));
  function chart(field: "calls" | "people"): BreakdownReport {
    const byDay = new Map<string, Map<string, number>>();
    for (const entry of daily) {
      const counts = byDay.get(entry.day) ?? new Map<string, number>();
      counts.set(entry.surface, entry[field]);
      byDay.set(entry.day, counts);
    }
    return {
      generatedAtUtc,
      period: "day",
      today: todayUtcCalendarDate(new Date(generatedAtUtc)),
      values,
      valueLabels: new Map(values.map((value) => [value, surfaceLabels[value]])),
      buckets: days.map((day) => ({
        bucket: { key: day, from: day, to: day },
        countsByValue: byDay.get(day) ?? new Map(),
        freshness: "final",
      })),
    };
  }
  return {
    metrics: rows(row, "metrics").map(parseMetric),
    people: rows(row, "people").map(parsePerson),
    coverage: rows(row, "coverage").map(parseCoverage),
    dailyCalls: chart("calls"),
    dailyPeople: chart("people"),
  };
}

export async function loadAgentActivity(
  config: AdminAppConfig, selection: AgentSelection, signal: AbortSignal,
): Promise<AgentActivityReport> {
  const response = await runAdminQuery(config, buildAgentActivitySql(selection), signal);
  const result = response.resultSets[0];
  if (response.resultSets.length !== 1 || result.rows.length !== 1) {
    throw new Error("Agent activity must return one row in one result set.");
  }
  return parseAgentActivity(result.rows[0], selection.filters.dateRange, response.executedAtUtc);
}
