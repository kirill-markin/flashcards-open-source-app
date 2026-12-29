import { breakdownOtherValue } from "../../charts/stackedBreakdownChart";
import type { BreakdownReport } from "../levelOneMetrics/breakdownReport";
import type { ReportBucket, ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { todayUtcCalendarDate } from "../reportValues";
import type { McpSelection } from "./query";

type Option = Readonly<{ value: string; label: string }>;
export type McpOptions = Readonly<Record<keyof McpSelection["filters"], ReadonlyArray<Option>>>;

type Counts = Readonly<{
  calls: number;
  successes: number;
  errors: number;
  refused: number;
  unknown: number;
  linkable: number;
  cards: number;
  reviews: number;
}>;

export type McpPerson = Counts & Readonly<{
  actorId: string;
  email: string | null;
  label: string;
  firstDay: string;
  days: number;
}>;

export type McpMetrics = Counts & Readonly<{
  people: number;
  newUsers: number;
  returningUsers: number;
  /** Active on a later matching UTC day than their first matching day in the range. */
  repeaters: number;
  knownOutcomes: number;
  /** Percentage of known outcomes. Refusals count in the denominator. */
  successRate: number | null;
}>;

type Dimension = keyof McpOptions | "operation" | "resource" | "sqlActions" | "reviewTools" | "otherSql" | "undetailedSql";
type Chart = Dimension | "active" | "repeaters" | "calls" | "successRate" | "effects";
type Series = ReadonlyMap<string, number>;

export type McpBucket = Readonly<{
  bucket: ReportBucket;
  metrics: McpMetrics | null;
  series: Readonly<Record<Dimension, Series>>;
}>;

export type McpReport = Readonly<{
  options: McpOptions;
  historyFrom: string | null;
  liveFrom: string | null;
  totals: McpMetrics;
  people: ReadonlyArray<McpPerson>;
  buckets: ReadonlyArray<McpBucket>;
  charts: Readonly<Record<Chart, BreakdownReport>>;
}>;

export function metrics(counts: Counts, newUsers: number, returningUsers: number, repeaters: number): McpMetrics {
  const knownOutcomes = counts.successes + counts.errors + counts.refused;
  if (knownOutcomes + counts.unknown !== counts.calls || counts.linkable > counts.calls
    || repeaters > newUsers + returningUsers || newUsers + returningUsers > counts.calls) {
    throw new Error("Inconsistent MCP call or people counts.");
  }
  return {
    ...counts, newUsers, returningUsers, repeaters, people: newUsers + returningUsers, knownOutcomes,
    successRate: knownOutcomes === 0 ? null : 100 * counts.successes / knownOutcomes,
  };
}

export function rangeTotals(people: ReadonlyArray<McpPerson>, from: string): McpMetrics {
  const sum = (field: keyof Counts): number => people.reduce((total, person) => total + person[field], 0);
  const newUsers = people.filter((person) => person.firstDay >= from).length;
  return metrics({
    calls: sum("calls"), successes: sum("successes"), errors: sum("errors"), refused: sum("refused"),
    unknown: sum("unknown"), linkable: sum("linkable"), cards: sum("cards"), reviews: sum("reviews"),
  }, newUsers, people.length - newUsers, people.filter((person) => person.days > 1).length);
}

export function buildCharts(
  buckets: ReadonlyArray<McpBucket>, options: McpOptions, generatedAtUtc: string, period: ReportPeriod,
): McpReport["charts"] {
  const today = todayUtcCalendarDate(new Date(generatedAtUtc));
  function chart(
    values: ReadonlyArray<string>, labels: ReadonlyMap<string, string> | null,
    getCounts: (metrics: McpMetrics, entry: McpBucket) => Series | null,
  ): BreakdownReport {
    return {
      generatedAtUtc, period, today, values, valueLabels: labels,
      buckets: buckets.map((entry) => ({
        bucket: entry.bucket,
        countsByValue: entry.metrics === null ? null : getCounts(entry.metrics, entry),
        freshness: "final",
      })),
    };
  }
  function breakdown(field: Dimension): BreakdownReport {
    const totals = new Map<string, number>();
    for (const { series } of buckets) {
      for (const [value, calls] of series[field]) totals.set(value, (totals.get(value) ?? 0) + calls);
    }
    const values = [...totals.keys()].sort((a, b) => {
      if (a === breakdownOtherValue) return 1;
      if (b === breakdownOtherValue) return -1;
      return (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || a.localeCompare(b);
    });
    const labels = field === "user" || field === "origin"
      ? new Map(options[field].filter(({ value }) => totals.has(value)).map(({ value, label }) => [value, label]))
      : null;
    return chart(values, labels, (_, entry) => entry.series[field]);
  }
  return {
    active: chart(["New", "Returning"], null, (m) => new Map([["New", m.newUsers], ["Returning", m.returningUsers]])),
    repeaters: chart(["Repeat users"], null, (m) => new Map([["Repeat users", m.repeaters]])),
    calls: chart(["Calls"], null, (m) => new Map([["Calls", m.calls]])),
    successRate: chart(["Success %"], null, (m) => m.successRate === null ? null : new Map([["Success %", m.successRate]])),
    effects: chart(["Cards", "Reviews"], null, (m) =>
      m.calls > 0 && m.linkable === 0 ? null : new Map([["Cards", m.cards], ["Reviews", m.reviews]])),
    user: breakdown("user"), tool: breakdown("tool"), client: breakdown("client"), plugin: breakdown("plugin"),
    outcome: breakdown("outcome"), error: breakdown("error"), origin: breakdown("origin"),
    operation: breakdown("operation"), resource: breakdown("resource"),
    sqlActions: breakdown("sqlActions"), reviewTools: breakdown("reviewTools"),
    otherSql: breakdown("otherSql"), undetailedSql: breakdown("undetailedSql"),
  };
}
