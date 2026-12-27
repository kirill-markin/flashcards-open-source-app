import { useCallback, useRef, useState, type JSX } from "react";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import { BreakdownChartSection } from "../levelOneMetrics/BreakdownSection";
import { useReportRange, useSettledReportSelection } from "../levelOneMetrics/useReportRange";
import { breakdownTitles, CoverageTable, MetricsTable, PeopleTable } from "./ActivityTables";
import type { AgentSelection } from "./activitySql";
import {
  agentOrigins, agentSurfaces, breakdowns, parseAgentControls, surfaceLabels, withAgentControlSearchParams,
  type AgentControls,
} from "./agentActivityUrl";
import { ConversionSection } from "./ConversionSection";
import { loadAgentActivity } from "./query";
import "./agentActivity.css";

function CallFilters(props: Readonly<{
  controls: AgentControls;
  onChange: (controls: AgentControls) => void;
}>): JSX.Element {
  const { controls, onChange } = props;
  const { drilldown } = controls;
  return (
    <div className="agent-controls">
      <div role="group" aria-label="Surface">
        <strong>Surface</strong>
        {[null, ...agentSurfaces].map((surface) => (
          <button
            key={surface ?? "all"}
            type="button"
            className="filter-button filter-button-compact"
            data-testid={`agent-surface-${surface ?? "all"}`}
            aria-pressed={controls.surface === surface}
            onClick={() => onChange({ ...controls, surface })}
          >{surface === null ? "All" : surfaceLabels[surface]}</button>
        ))}
      </div>
      <div role="group" aria-label="Call origin">
        <strong>Call origin</strong>
        {[null, ...agentOrigins].map((origin) => (
          <button
            key={origin ?? "all"}
            type="button"
            className="filter-button filter-button-compact"
            data-testid={`agent-origin-${origin ?? "all"}`}
            aria-pressed={controls.origin === origin}
            onClick={() => onChange({ ...controls, origin })}
          >{origin === null ? "All" : origin === "server" ? "Live" : "Backfill"}</button>
        ))}
      </div>
      {drilldown === null ? null : (
        <div>
          <strong>{breakdownTitles[drilldown.field]}</strong> {drilldown.value}
          <button
            className="filter-button filter-button-compact"
            type="button"
            data-testid="agent-clear-breakdown"
            onClick={() => onChange({ ...controls, drilldown: null })}
          >Clear breakdown</button>
        </div>
      )}
    </div>
  );
}

export function AgentActivityArea(props: Readonly<{
  config: AdminAppConfig;
  filters: AnalyticsFilterState;
  isRangeLoading: boolean;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, filters, onTerminalAdminError } = props;
  const [controls, setControls] = useState(() => parseAgentControls(new URLSearchParams(window.location.search)));
  const heading = useRef<HTMLHeadingElement>(null);
  const { dateRange, users, eventPlatforms, minimumEventCounts, connectionCountries, appUiLanguages } = filters;
  const selection = useSettledReportSelection<AgentSelection>({
    filters: { dateRange, users, eventPlatforms, minimumEventCounts, connectionCountries, appUiLanguages },
    controls,
  }, props.isRangeLoading);
  const load = useCallback((input: AgentSelection, signal: AbortSignal) =>
    loadAgentActivity(config, input, signal), [config]);
  const { state, retry } = useReportRange(config, selection, "Agent activity", load, onTerminalAdminError);
  const report = state.status === "ready" ? state.report : null;

  function changeControls(next: AgentControls): void {
    setControls(next);
    const params = withAgentControlSearchParams(new URLSearchParams(window.location.search), next);
    window.history.replaceState(null, "", `${window.location.pathname}?${params}${window.location.hash}`);
  }

  function drillDown(drilldown: AgentControls["drilldown"]): void {
    changeControls({ ...controls, drilldown });
    heading.current?.focus();
    heading.current?.scrollIntoView();
  }

  return (
    <section className="dashboard-section" data-testid="agent-activity-section">
      <header className="dashboard-section-header">
        <div className="explained-heading-row">
          <h2 tabIndex={-1} ref={heading}>Agent activity</h2>
          <ExplanationTip label="How agent activity is counted" explanationId="agent-activity-explanation">
            <ul>
              <li>Each recorded tool invocation counts once. Connections, handshakes and chat messages alone do not count.</li>
              <li>People are distinct resolved actors after Admin exclusions. A person can appear under more than one surface.</li>
              <li>2+ days counts people active on multiple UTC days. Repeat days adds up each person’s active days after their first in that row.</li>
              <li>Cards and reviews count exact effects of the selected calls, even across a date boundary. Cancelled answers are excluded.</li>
              <li>Unknown outcomes remain separate from errors and refusals. An unknown package means no declaration was recorded.</li>
            </ul>
          </ExplanationTip>
        </div>
        <CallFilters controls={controls} onChange={changeControls} />
      </header>
      <p className="activity-coverage-note">
        Counts use recorded calls only. Historical coverage is partial, so gaps can reflect missing records.
        Cards and reviews here count actions linked to the selected calls by call date.
      </p>
      {state.status === "loading" ? <p role="status">Loading agent activity…</p> : null}
      {state.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>Agent activity query failed.</strong><span>{state.message}</span>
          <button className="filter-button" type="button" onClick={retry}>Retry</button>
        </div>
      ) : null}
      {report === null ? null : (
        <>
          {report.metrics.length === 0 ? (
            <p data-testid="agent-no-calls">No tool calls recorded for this selection.</p>
          ) : (
            <MetricsTable
              field="surface"
              rows={[
                ...report.metrics.filter((row) => row.dimension === "total"),
                ...report.metrics.filter((row) => row.dimension === "surface"),
              ]}
              onDrilldown={drillDown}
            />
          )}
          <CoverageTable rows={report.coverage} />
        </>
      )}
      <ConversionSection config={config} selection={selection} onNavigate={props.onNavigate} onTerminalAdminError={onTerminalAdminError} />
      {report !== null && report.metrics.length > 0 ? (
        <>
          <BreakdownChartSection
            title="Daily tool calls"
            testId="agent-daily-calls"
            explanationId="agent-daily-calls-explanation"
            explanation={<li>Each call counts on its recorded UTC day, including historical calls on their original dates.</li>}
            countLabel="Calls"
            period="day"
            load={{ state: { status: "ready", report: report.dailyCalls }, retry }}
            formatValue={(value) => value}
            unavailableBarText="No call records."
            noAvailableBarText="No recorded calls."
            buildExtraNotes={null}
            keyLink={null}
            showDataTable
          />
          <BreakdownChartSection
            title="Daily active people"
            testId="agent-daily-people"
            explanationId="agent-daily-people-explanation"
            explanation={<li>Each person counts once per surface per UTC day. People can use multiple surfaces on the same day.</li>}
            countLabel="People"
            period="day"
            chartStyle="grouped"
            load={{ state: { status: "ready", report: report.dailyPeople }, retry }}
            formatValue={(value) => value}
            unavailableBarText="No call records."
            noAvailableBarText="No recorded calls."
            buildExtraNotes={null}
            keyLink={null}
            showDataTable
          />
          <section className="dashboard-section">
            <h2>Call breakdowns</h2>
            <p className="activity-coverage-note">
              Select a value to filter calls and people. Selecting another replaces that filter.
              Packages are client declarations and do not confirm installation.
            </p>
            {breakdowns.map((field) => (
              <MetricsTable
                key={field}
                field={field}
                rows={report.metrics.filter((row) => row.dimension === field)}
                onDrilldown={drillDown}
              />
            ))}
          </section>
          <PeopleTable people={report.people} controls={controls} onNavigate={props.onNavigate} />
        </>
      ) : null}
    </section>
  );
}
