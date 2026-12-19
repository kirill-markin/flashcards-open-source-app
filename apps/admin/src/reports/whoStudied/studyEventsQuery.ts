import { isObjectValue } from "../../../../backend/src/levelOneReports/reportValues";
import { runAdminQuery, type AdminQueryRow, type AdminQueryValue } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { parseBreakdownReport } from "../levelOneMetrics/breakdownQuery";
import { liveSourceBarFreshness, type BreakdownReport } from "../levelOneMetrics/breakdownReport";
import { assertIsString, parseActivityCount, parseActivityDate } from "../reportValues";
import {
  buildPeoplePageSql, buildStudyEventCtesSql, buildStudyEventsSql, selectedSources,
  type StudyEventColumn, type StudyEventSelection,
} from "./studyEventsSql";

export const eventDimensions = ["person", "platform", "device"] as const;
export type EventDimension = (typeof eventDimensions)[number];
type EventValue = Readonly<{ value: string; label: string; total: number }>;
type PeoplePage = Readonly<{ people: ReadonlyArray<EventValue>; count: number }>;
export type SourceHistory = Readonly<{ label: string; from: string | null }>;
type EventBreakdown = Readonly<{
  chart: BreakdownReport;
  totals: ReadonlyArray<EventValue>;
}>;
export type StudyEvents = Readonly<{
  charts: Readonly<Record<EventDimension, EventBreakdown>>;
  history: ReadonlyArray<SourceHistory>;
  total: number | null;
  firstPage: PeoplePage;
  loadPage: (page: number, signal: AbortSignal) => Promise<PeoplePage | null>;
}>;

const reportLabel = "Study events";

function count(row: AdminQueryRow, field: string): number {
  const value = parseActivityCount(row[field] ?? null, reportLabel, field);
  if (value === null) throw new Error(`Study events is missing ${field}.`);
  return value;
}

function readRows(value: AdminQueryValue | undefined, field: string): ReadonlyArray<AdminQueryRow> {
  if (!Array.isArray(value) || !value.every(isObjectValue)) throw new Error(`Invalid study events ${field}.`);
  return value;
}

function parsePage(rows: ReadonlyArray<AdminQueryRow>): PeoplePage {
  return {
    count: rows[0] === undefined ? 0 : count(rows[0], "people"),
    people: rows.map((row) => {
      const value = assertIsString(row.dimension_value, reportLabel, "dimension_value");
      const label = row.email === null ? `(no email) ${value.slice(0, 8)}` : assertIsString(row.email, reportLabel, "email");
      return { value, label, total: count(row, "total") };
    }),
  };
}

export async function loadStudyEvents(
  config: AdminAppConfig,
  column: StudyEventColumn,
  range: AnalyticsDateRange,
  selection: StudyEventSelection,
  signal: AbortSignal,
): Promise<StudyEvents> {
  const ctes = buildStudyEventCtesSql(column, range, selection, null);
  const response = await runAdminQuery(config, buildStudyEventsSql(ctes), signal);
  const result = response.resultSets[0];
  const first = result?.rows[0];
  if (response.resultSets.length !== 1 || result === undefined || first === undefined || !isObjectValue(first.history)) {
    throw new Error("Study events requires a single result with buckets and source history.");
  }
  const history = first.history;
  const cutoff = assertIsString(first.cutoff, reportLabel, "cutoff");
  const revision = assertIsString(first.people_revision, reportLabel, "people_revision");
  const firstPage = parsePage(readRows(first.people_page, "people_page"));
  const labels = new Map(firstPage.people.map(({ value, label }) => [value, label]));
  const buckets = result.rows.map((row) => {
    const series = readRows(row.series, "series");
    const counts: Record<EventDimension, AdminQueryRow[]> = { person: [], platform: [], device: [] };
    for (const entry of series) {
      const dimension = eventDimensions.find((key) => key === entry.dimension);
      if (dimension === undefined) throw new Error(`Unknown study event dimension: ${entry.dimension}.`);
      counts[dimension].push(entry);
    }
    return { row, counts };
  });

  function breakdown(dimension: EventDimension): EventBreakdown {
    const rows = buckets.flatMap(({ row, counts }) => {
      if (counts[dimension].length === 0) return [row];
      return counts[dimension].map((entry) => ({
        ...row,
        series_value: assertIsString(entry.series_value, reportLabel, "series_value"),
        series_rank: entry.series_rank,
        series_count: entry.series_count,
      }));
    });
    const parsed = parseBreakdownReport({ ...response, resultSets: [{ ...result, rows }] }, selection.period, reportLabel, liveSourceBarFreshness);
    return {
      chart: dimension === "person" ? { ...parsed, valueLabels: labels } : parsed,
      totals: parsed.values.map((value) => ({
        value,
        label: dimension === "person" ? labels.get(value) ?? value : value,
        total: parsed.buckets.reduce((sum, bucket) => sum + (bucket.countsByValue?.get(value) ?? 0), 0),
      })),
    };
  }
  const person = breakdown("person");
  return {
    charts: { person, platform: breakdown("platform"), device: breakdown("device") },
    history: selectedSources(column, selection.mode).map(({ label }) => ({
      label, from: history[label] === null ? null : parseActivityDate(history[label], reportLabel, label),
    })),
    total: person.chart.buckets.some((bucket) => bucket.countsByValue !== null)
      ? person.totals.reduce((sum, entry) => sum + entry.total, 0) : null,
    firstPage,
    loadPage: async (page, pageSignal) => {
      const pageCtes = buildStudyEventCtesSql(column, range, selection, cutoff);
      const pageResponse = await runAdminQuery(config, `WITH ${pageCtes} ${buildPeoplePageSql(page)}`, pageSignal);
      const pageResult = pageResponse.resultSets[0]?.rows[0];
      if (pageResponse.resultSets.length !== 1 || pageResult === undefined) throw new Error("Missing study events people page.");
      if (assertIsString(pageResult.people_revision, reportLabel, "people_revision") !== revision) return null;
      return parsePage(readRows(pageResult.people_page, "people_page"));
    },
  };
}
