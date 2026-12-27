import { useEffect, useRef, useState, type JSX } from "react";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import { isSameDateRange } from "../../filters/analyticsDateRanges";
import { getAnalyticsFilterFieldExplanation, getAnalyticsFilterFieldLabel, type AnalyticsDateRange } from "../../filters/analyticsFilters";
import { DateRangeCalendar } from "../../filters/DateRangeCalendar";
import { FilterFieldResetButton } from "../../filters/FilterFieldResetButton";
import { parseReportPeriod, reportPeriodLabels, reportPeriods } from "../levelOneMetrics/reportPeriod";
import { McpControls } from "./McpControls";
import { emptyMcpFilters } from "./mcpFilters";
import type { McpOptions, McpSelection } from "./query";

export type McpView = McpSelection & Readonly<{ comparisonDateRange: AnalyticsDateRange | null }>;

function DateFilter(props: Readonly<{
  field: "dateRange" | "comparisonDateRange";
  range: AnalyticsDateRange | null;
  availableRange: AnalyticsDateRange;
  defaultRange: AnalyticsDateRange | null;
  onChange: (range: AnalyticsDateRange | null) => void;
}>): JSX.Element {
  const { field, range } = props;
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const filtered = !isSameDateRange(range, props.defaultRange);
  const label = getAnalyticsFilterFieldLabel("mcp", field);
  const summary = range === null ? "No comparison" : `${range.from} to ${range.to}`;
  const id = `mcp-${field}`;

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: Event): void {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [open]);

  function close(): void {
    setOpen(false);
    trigger.current?.focus();
  }

  function pick(next: AnalyticsDateRange | null): void {
    props.onChange(next);
    close();
  }

  return (
    <div ref={anchor} className="filter-popover-anchor filter-popover-anchor-wide filter-popover-anchor-start"
      onKeyDown={(event) => { if (open && event.key === "Escape") close(); }}>
      <button ref={trigger} type="button" data-testid={`analytics-filter-${field}`}
        className={`filter-menu-button${filtered ? " filtered" : ""}${open ? " active" : ""}`}
        aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${label}: ${summary}`}
        onClick={() => setOpen(!open)}>
        {filtered ? <span className="filter-menu-dot" aria-hidden="true" /> : null}
        {label}
      </button>
      {open ? (
        <div className="filter-popover" id={id}>
          <div className="filter-popover-header">
            <div className="filter-popover-field">
              {label}
              <ExplanationTip label={`What ${label} means`} explanationId={`${id}-explanation`}>
                {getAnalyticsFilterFieldExplanation("mcp", field)}
              </ExplanationTip>
            </div>
            <span>{summary}</span>
          </div>
          <div className="filter-popover-content">
            <DateRangeCalendar availableRange={props.availableRange} selectedRange={range} onRangeChange={pick} />
            {filtered ? <FilterFieldResetButton
              label={field === "dateRange" ? "Reset to default range" : "Clear comparison"}
              onReset={() => pick(props.defaultRange)}
            /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function McpFilterBar(props: Readonly<{
  view: McpView;
  availableRange: AnalyticsDateRange;
  defaultRange: AnalyticsDateRange;
  options: McpOptions | null;
  loading: boolean;
  onChange: (view: McpView) => void;
}>): JSX.Element {
  const { view, onChange } = props;
  return (
    <section className="filter-panel" aria-label="MCP filters">
      <div className="filter-panel-header">
        <div>
          <p className="eyebrow">Filters</p>
          <h2>MCP usage</h2>
        </div>
        <span className={`filter-status${props.loading ? " active" : ""}`} aria-live="polite">
          {props.loading ? "Updating" : ""}
        </span>
      </div>
      <div className="filter-bar">
        <DateFilter field="dateRange" range={view.dateRange} availableRange={props.availableRange}
          defaultRange={props.defaultRange} onChange={(dateRange) => {
            if (dateRange === null) throw new Error("MCP requires a primary date range.");
            onChange({ ...view, dateRange });
          }} />
        <DateFilter field="comparisonDateRange" range={view.comparisonDateRange} availableRange={props.availableRange}
          defaultRange={null} onChange={(comparisonDateRange) => onChange({ ...view, comparisonDateRange })} />
        <label className="funnel-group-by">
          Group by
          <select className="funnel-group-by-select" data-testid="mcp-group-by" value={view.period}
            onChange={(event) => onChange({ ...view, period: parseReportPeriod(event.target.value) })}>
            {reportPeriods.map((period) => <option key={period} value={period}>{reportPeriodLabels[period]}</option>)}
          </select>
        </label>
        <button className="filter-button filter-button-reset-all" type="button" data-testid="mcp-reset"
          onClick={() => onChange({ dateRange: props.defaultRange, comparisonDateRange: null, period: "day", filters: emptyMcpFilters })}>
          Reset all
        </button>
      </div>
      <McpControls filters={view.filters} options={props.options}
        onChange={(filters) => onChange({ ...view, filters })} />
    </section>
  );
}
