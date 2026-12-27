import { useCallback, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import type { ChartColorKeyLink } from "../../charts/ChartLegends";
import { breakdownOtherValue } from "../../charts/stackedBreakdownChart";
import type { AdminAppConfig } from "../../config";
import { buildAnalyticsAreaDefaultDateRange, buildProvisionalDateBounds, isSameDateRange } from "../../filters/analyticsDateRanges";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import {
  parseComparisonDateRange, parseDateRange, readSingleParam, setComparisonDateRangeParams, setDateRangeParams,
} from "../../filters/analyticsFiltersUrl";
import { findReportPeriod } from "../levelOneMetrics/reportPeriod";
import { reportPeriodParamName, withReportPeriodSearchParams } from "../levelOneMetrics/reportPeriodUrl";
import { useReportRange, useSettledReportSelection, type ReportRangeLoad } from "../levelOneMetrics/useReportRange";
import { todayUtcCalendarDate } from "../reportValues";
import { getAnalyticsAreaPath } from "../../routing";
import { McpCharts } from "./McpCharts";
import { McpFilterBar, type McpView } from "./McpFilterBar";
import { mcpFilterFields, parseMcpFilters, withMcpFilterSearchParams, type McpFilters } from "./mcpFilters";
import { McpPeople, McpSummary } from "./McpTables";
import { loadMcpReport, type McpOptions, type McpReport, type McpSelection } from "./query";
import "./mcp.css";

function readView(availableRange: AnalyticsDateRange, defaultRange: AnalyticsDateRange): McpView {
  const params = new URLSearchParams(window.location.search);
  return {
    dateRange: parseDateRange(params, availableRange, defaultRange),
    comparisonDateRange: parseComparisonDateRange(params, availableRange),
    period: findReportPeriod(readSingleParam(params, reportPeriodParamName) ?? "") ?? "day",
    filters: parseMcpFilters(params),
  };
}

function viewSearch(view: McpView): string {
  const params = new URLSearchParams();
  setDateRangeParams(params, view.dateRange);
  setComparisonDateRangeParams(params, view.comparisonDateRange);
  return `?${withMcpFilterSearchParams(withReportPeriodSearchParams(params, view.period), view.filters)}`;
}

function mergeOptions(primary: McpOptions, comparison: McpOptions | null): McpOptions {
  if (comparison === null || primary === comparison) return primary;
  const options = { ...primary };
  for (const field of mcpFilterFields) {
    const values = new Map([...primary[field], ...comparison[field]].map((option) => [option.value, option]));
    options[field] = [...values.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  return options;
}

export type McpRange = Readonly<{
  key: "a" | "b";
  dateRange: AnalyticsDateRange;
  report: McpReport;
  load: ReportRangeLoad<McpReport>;
}>;

function LoadMessage(props: Readonly<{ name: string; load: ReportRangeLoad<McpReport> }>): JSX.Element | null {
  const { state, retry } = props.load;
  if (state.status === "ready") return null;
  if (state.status === "loading") return <p role="status">Loading {props.name}…</p>;
  return (
    <div className="report-state report-state-error" role="alert">
      <strong>Could not load {props.name}.</strong><span>{state.message}</span>
      <button className="filter-button" type="button" onClick={retry}>Retry</button>
    </div>
  );
}

export function McpArea(props: Readonly<{
  config: AdminAppConfig;
  onNavigate: (path: string) => void;
  onSearchChange: (search: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, onSearchChange, onTerminalAdminError } = props;
  const [availableRange] = useState(() => buildProvisionalDateBounds(null, null, todayUtcCalendarDate(new Date())));
  const defaultRange = buildAnalyticsAreaDefaultDateRange("mcp", availableRange);
  const [view, setView] = useState(() => readView(availableRange, defaultRange));
  const section = useRef<HTMLDivElement>(null);
  const { dateRange, comparisonDateRange, filters, period } = view;
  useLayoutEffect(() => {
    const search = viewSearch(view);
    if (window.location.search !== search) {
      window.history.replaceState(null, "", `${window.location.pathname}${search}${window.location.hash}`);
    }
    onSearchChange(search);
  }, [view, onSearchChange]);

  const loadReport = useCallback((selection: McpSelection, signal: AbortSignal) =>
    loadMcpReport(config, selection, signal), [config]);
  const sameRange = isSameDateRange(dateRange, comparisonDateRange);
  const selectionA = useSettledReportSelection({ dateRange, filters, period }, false);
  const selectionB = useSettledReportSelection(comparisonDateRange === null || sameRange
    ? null : { dateRange: comparisonDateRange, filters, period }, false);
  const primary = useReportRange(config, selectionA, "MCP", loadReport, onTerminalAdminError);
  const comparison = useReportRange(config, selectionB, "MCP comparison", loadReport, onTerminalAdminError);
  const loadB = sameRange ? primary : comparison;
  const a = primary.state.status === "ready" ? primary.state.report : null;
  const b = comparisonDateRange !== null && loadB.state.status === "ready" ? loadB.state.report : null;
  const loading = primary.state.status === "loading" || (comparisonDateRange !== null && loadB.state.status === "loading");
  const complete = a !== null && (comparisonDateRange === null || b !== null);
  const options = useMemo(() => complete ? mergeOptions(a.options, b?.options ?? null) : null, [complete, a, b]);
  // The lists depend only on the dates. Keep the pickers usable while narrower counts load.
  const [previous, setPrevious] = useState({ dateRange, comparisonDateRange, options });
  const datesChanged = !isSameDateRange(previous.dateRange, dateRange)
    || !isSameDateRange(previous.comparisonDateRange, comparisonDateRange);
  if (datesChanged || (options !== null && options !== previous.options)) {
    setPrevious({ dateRange, comparisonDateRange, options });
  }

  const ranges: Array<McpRange> = [];
  if (a !== null) ranges.push({ key: "a", dateRange, report: a, load: primary });
  if (b !== null && comparisonDateRange !== null) {
    ranges.push({ key: "b", dateRange: comparisonDateRange, report: b, load: loadB });
  }
  const hasCalls = ranges.some(({ report }) => report.totals.calls > 0);

  function drillDown(next: McpFilters): void {
    setView({ ...view, filters: next });
    section.current?.focus();
    section.current?.scrollIntoView();
  }

  function legendLink(dimension: keyof McpReport["charts"]): ChartColorKeyLink<string> | undefined {
    const field = mcpFilterFields.find((candidate) => candidate === dimension);
    if (field === undefined) return undefined;
    return {
      getPath: (value) => {
        if (value === breakdownOtherValue || value === filters[field]) return null;
        const search = viewSearch({ ...view, filters: { ...filters, [field]: value } });
        return getAnalyticsAreaPath("mcp") + search;
      },
      onNavigate: (path) => drillDown(parseMcpFilters(new URL(path, window.location.origin).searchParams)),
    };
  }

  return (
    <div className="mcp-area" data-testid="mcp-section" ref={section} tabIndex={-1}>
      <McpFilterBar view={view} availableRange={availableRange} defaultRange={defaultRange}
        options={previous.options} loading={loading} onChange={setView} />
      <LoadMessage name="MCP usage" load={primary} />
      {comparisonDateRange !== null && !sameRange ? <LoadMessage name="MCP comparison" load={comparison} /> : null}
      {a === null ? null : (
        <>
          <McpSummary ranges={ranges} />
          {hasCalls ? (
            <>
              <McpCharts ranges={ranges} legendLink={legendLink} />
              {ranges.map((range) => <McpPeople key={range.key} range={range} comparing={ranges.length > 1}
                onSelect={(user) => drillDown({ ...filters, user })} onNavigate={props.onNavigate} />)}
            </>
          ) : complete ? <p data-testid="mcp-no-calls">No MCP calls recorded for this selection.</p> : null}
        </>
      )}
    </div>
  );
}
