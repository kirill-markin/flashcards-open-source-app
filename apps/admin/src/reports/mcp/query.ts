import { isObjectValue } from "../../../../backend/src/levelOneReports/reportValues";
import { runAdminQuery, type AdminQueryRow, type AdminQueryValue } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { readRowNullableString, readRowString } from "../../users/userPage/queryRowValues";
import { parseReportBucket, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { assertIsString, parseActivityCount, parseActivityDate } from "../reportValues";
import { buildCharts, metrics, rangeTotals, type McpBucket, type McpOptions, type McpPerson, type McpReport } from "./report";
import { buildMcpSql, callFields } from "./sql";

export type { McpBucket, McpMetrics, McpOptions, McpPerson, McpReport } from "./report";

export type McpSelection = Readonly<{
  dateRange: AnalyticsDateRange;
  period: ReportPeriod;
  filters: Readonly<Record<"user" | (typeof callFields)[number], string | null>>;
}>;

function rows(row: AdminQueryRow, field: string): ReadonlyArray<AdminQueryRow> {
  const values = row[field];
  if (!Array.isArray(values) || !values.every(isObjectValue)) throw new Error(`Invalid MCP ${field} rows.`);
  return values;
}

function count(row: AdminQueryRow, field: string): number {
  const value = parseActivityCount(row[field] ?? null, "MCP", field);
  if (value === null) throw new Error(`Missing MCP ${field} count.`);
  return value;
}

function optionalDate(value: AdminQueryValue, field: string): string | null {
  return value === null ? null : parseActivityDate(value, "MCP", field);
}

function parseOptions(row: AdminQueryRow, user: McpOptions["user"]): McpOptions {
  function options(field: (typeof callFields)[number]): McpOptions["user"] {
    const values = row[field];
    if (!Array.isArray(values)) throw new Error(`Invalid MCP ${field} options.`);
    return values.map((entry) => {
      const value = assertIsString(entry, "MCP options", field);
      if (field === "origin") {
        if (value !== "server" && value !== "backfill") throw new Error(`Invalid MCP origin ${value}.`);
        return { value, label: value === "server" ? "Live" : "Historical" };
      }
      return { value, label: value === "unknown" ? "Unknown" : value };
    });
  }
  return {
    user, client: options("client"), tool: options("tool"), plugin: options("plugin"),
    outcome: options("outcome"), error: options("error"), origin: options("origin"),
  };
}

function parsePerson(row: AdminQueryRow, emails: ReadonlyMap<string, string | null>): McpPerson {
  const actorId = readRowString(row, "actor_id", "MCP person");
  const email = emails.get(actorId);
  if (email === undefined) throw new Error(`Missing MCP user option for ${actorId}.`);
  const calls = count(row, "calls");
  const successes = count(row, "successes");
  const errors = count(row, "errors");
  const refused = count(row, "refused");
  const unknown = calls - successes - errors - refused;
  const days = count(row, "days");
  const linkable = count(row, "linkable");
  if (unknown < 0 || days === 0 || days > calls || linkable > calls) throw new Error(`Invalid MCP counts for ${actorId}.`);
  return {
    actorId, label: email ?? actorId, email, firstDay: parseActivityDate(row.first_day, "MCP", "first_day"),
    calls, days, successes, errors, refused, unknown, linkable, cards: count(row, "cards"), reviews: count(row, "reviews"),
  };
}

function parseBucket(row: AdminQueryRow, liveFrom: string | null): McpBucket {
  const bucket = parseReportBucket(row, "MCP");
  const calls = count(row, "calls");
  const { counts } = row;
  if (!isObjectValue(counts)) throw new Error(`Missing MCP breakdowns for ${bucket.key}.`);
  const values = (field: keyof McpBucket["series"]): ReadonlyMap<string, number> => {
    const source = counts[field];
    if (source === undefined) return new Map();
    if (!isObjectValue(source)) throw new Error(`Invalid MCP ${field} breakdown for ${bucket.key}.`);
    return new Map(Object.keys(source).map((value) => [value, count(source, value)]));
  };
  const series = {
    user: values("user"), tool: values("tool"), client: values("client"), plugin: values("plugin"),
    outcome: values("outcome"), error: values("error"), origin: values("origin"),
    operation: values("operation"), resource: values("resource"),
    sqlActions: values("sqlActions"), reviewTools: values("reviewTools"),
    otherSql: values("otherSql"), undetailedSql: values("undetailedSql"),
  };
  for (const field of ["user", "tool", "client", "plugin", "outcome", "origin"] as const) {
    if ([...series[field].values()].reduce((sum, n) => sum + n, 0) !== calls) {
      throw new Error(`MCP ${field} breakdown does not match calls for ${bucket.key}.`);
    }
  }
  // An empty historical bucket can mean missing records. Keep any calls we did observe.
  if (calls === 0 && (liveFrom === null || bucket.from <= liveFrom)) return { bucket, series, metrics: null };
  return {
    bucket, series,
    metrics: metrics({
      calls, successes: series.outcome.get("success") ?? 0, errors: series.outcome.get("error") ?? 0,
      refused: series.outcome.get("refused") ?? 0, unknown: series.outcome.get("unknown") ?? 0,
      linkable: count(row, "linkable"), cards: count(row, "cards"), reviews: count(row, "reviews"),
    }, count(row, "new_users"), count(row, "returning_users"), count(row, "repeaters")),
  };
}

export function parseMcpReport(row: AdminQueryRow, selection: McpSelection, generatedAtUtc: string): McpReport {
  const historyFrom = optionalDate(row.history_from, "history_from");
  const liveFrom = optionalDate(row.live_from, "live_from");
  const emails = new Map(rows(row, "audience").map((entry) => [
    readRowString(entry, "actor_id", "MCP audience"), readRowNullableString(entry, "email", "MCP audience"),
  ]));
  const people = rows(row, "people").map((entry) => parsePerson(entry, emails));
  const user = Array.from(emails, ([value, email]) => ({ value, label: email ?? value }));
  if (!isObjectValue(row.options)) throw new Error("Missing MCP filter options.");
  const options = parseOptions(row.options, user);
  const buckets = rows(row, "buckets").map((entry) => parseBucket(entry, liveFrom));
  const totals = rangeTotals(people, selection.dateRange.from);
  if (buckets[0]?.bucket.from !== selection.dateRange.from || buckets.at(-1)?.bucket.to !== selection.dateRange.to
    || buckets.reduce((sum, entry) => sum + (entry.metrics?.calls ?? 0), 0) !== totals.calls) {
    throw new Error("MCP buckets do not match the requested range or people totals.");
  }
  return {
    historyFrom, liveFrom, options, people, totals, buckets,
    charts: buildCharts(buckets, options, generatedAtUtc, selection.period),
  };
}

export async function loadMcpReport(
  config: AdminAppConfig, selection: McpSelection, signal: AbortSignal,
): Promise<McpReport> {
  const response = await runAdminQuery(config, buildMcpSql(selection), signal);
  const result = response.resultSets[0];
  if (response.resultSets.length !== 1 || result.rows.length !== 1) {
    throw new Error("MCP usage requires one row in one result set.");
  }
  return parseMcpReport(result.rows[0], selection, response.executedAtUtc);
}
