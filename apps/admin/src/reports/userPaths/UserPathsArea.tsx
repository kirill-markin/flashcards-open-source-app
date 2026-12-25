import { useCallback, useMemo, useState, type JSX, type MouseEvent } from "react";
import { formatGeneratedAt } from "../../charts/formatting";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import { buildDefaultAnalyticsFilterState, type AnalyticsFilterState } from "../../filters/analyticsFilters";
import { useReportRange, useSettledReportSelection } from "../levelOneMetrics/useReportRange";
import { isUserPathEventId } from "./events";
import { loadUserPathsReport, type UserPathsOptions, type UserPathsReport } from "./query";
import { PathCounts, stepLabel, UserPathsDetails, UserPathsOverview } from "./UserPathsDetails";
import { UserPathsGraph } from "./UserPathsGraph";
import { useInactiveMinutesDraft, UserPathsToolbar, type InactiveMinutesDraft } from "./UserPathsToolbar";
import { parseUserPathsControls, withUserPathsControlSearchParams, type UserPathsControls } from "./userPathsUrl";
import "./userPaths.css";

type PathSelection = Readonly<{ filters: AnalyticsFilterState; options: UserPathsOptions }>;

function PathExplorer(props: Readonly<{
  report: UserPathsReport;
  minutes: InactiveMinutesDraft;
  controls: UserPathsControls;
  onChange: (controls: UserPathsControls) => void;
}>): JSX.Element {
  const { report, controls, minutes, onChange } = props;
  const { metric, minimum, nodeId } = controls;
  const { nodes, edges } = report;
  const { inactiveMinutes } = controls.options;
  const graph = useMemo(() => ({
    nodes: nodes.map((item) => ({ id: item.id, label: stepLabel(item.id, inactiveMinutes), count: item[metric] })),
    edges: edges.map((item) => ({ from: item.from, to: item.to, count: item[metric] })),
  }), [nodes, edges, metric, inactiveMinutes]);
  const inactivity = nodes.find((item) => item.id === "inactive")?.inactivity;
  const hasSelection = nodeId !== null || controls.edge !== null;
  // Committing on blur would unmount the selection target before its click.
  function keepMinutesUntilClick(event: MouseEvent<HTMLElement>): void {
    if (minutes.value === inactiveMinutes) return;
    if (event.target instanceof Element && event.target.closest("button, .user-paths-arrow-hit")) {
      event.preventDefault();
    }
  }
  function changeSelection(selection: Pick<UserPathsControls, "nodeId" | "edge">): void {
    if (!minutes.invalid) minutes.setDraft(null);
    onChange({ ...controls, options: { ...controls.options, inactiveMinutes: minutes.value }, ...selection });
  }
  const clearSelection = hasSelection && (
    <button
      type="button" className="filter-button filter-button-compact" data-testid="user-paths-clear"
      onClick={() => changeSelection({ nodeId: null, edge: null })}
    >Clear selection</button>
  );
  if (nodes.length === 0) {
    return (
      <div className="report-state" role="status" data-testid="user-paths-empty" onMouseDown={keepMinutesUntilClick}>
        No recorded sessions matched these steps and filters. Try more steps, a wider range or all sessions.
        {clearSelection}
      </div>
    );
  }

  const edge = edges.find((item) => item.from === controls.edge?.from && item.to === controls.edge.to) ?? null;
  const node = controls.edge !== null && edge === null ? null : nodes.find((item) => item.id === nodeId) ?? null;
  const visible = edges.filter((item) => item[metric] >= minimum);
  const hiddenCount = edges.length - visible.length;
  const visibleEdge = edge && edge[metric] >= minimum ? edge : null;

  function selectNode(id: string): void {
    if (!isUserPathEventId(id)) throw new Error(`Unknown User paths step: ${id}.`);
    changeSelection({ nodeId: id, edge: null });
  }
  function selectEdge(from: string, to: string): void {
    if (!isUserPathEventId(from) || !isUserPathEventId(to)) throw new Error(`Unknown User paths arrow: ${from} → ${to}.`);
    changeSelection({ nodeId: node?.id === to ? to : from, edge: { from, to } });
  }

  return (
    <>
      <div className="user-paths-summary" data-testid="user-paths-summary">
        <PathCounts counts={report.total} />
        <span>Select a step{visible.length > 0 && " or arrow"} to explore {metric}.</span>
        {hiddenCount > 0 && (
          <span data-testid="user-paths-hidden">
            {hiddenCount} {hiddenCount === 1 ? "arrow" : "arrows"} below the minimum. Step breakdowns include all arrows.
          </span>
        )}
      </div>
      {inactivity && (
        <div className="user-paths-returns" data-testid="user-paths-returns">
          <strong>{stepLabel("inactive", inactiveMinutes)}</strong>
          <span><strong>{inactivity.returnedPeople.toLocaleString("en-US")}</strong> returned</span>
          <span><strong>{inactivity.noReturnPeople.toLocaleString("en-US")}</strong> with no observed return</span>
          <button
            type="button" className="filter-button filter-button-compact" data-testid="user-paths-focus-inactive"
            onMouseDown={keepMinutesUntilClick}
            onClick={() => changeSelection({ nodeId: "inactive", edge: null })}
          >View next steps</button>
          <p>
            Each person counts once after their first matching gap. Returns include hidden activity across sessions and
            platforms, even without an arrow. Observation ends at the earlier of the range end and report time.
          </p>
        </div>
      )}
      {controls.options.eventIds.includes("inactive") && !inactivity && (
        <p className="user-paths-note">No matching session had a confirmed gap of {inactiveMinutes} min within the observed range.</p>
      )}
      <div className="user-paths-explorer" onMouseDown={keepMinutesUntilClick}>
        <UserPathsGraph
          graph={graph} minimum={minimum}
          selectedNodeId={node && edge === null ? node.id : null} selectedEdge={visibleEdge}
          onSelectNode={selectNode} onSelectEdge={selectEdge}
        />
        <section className="user-paths-details" data-testid="user-paths-details" aria-live="polite">
          {clearSelection}
          {hasSelection && node === null && (
            <p role="status">The selected {controls.edge ? "arrow" : "step"} has no matches with these filters.</p>
          )}
          {node === null ? (
            <UserPathsOverview
              visible={visible} hiddenCount={hiddenCount} metric={metric} options={controls.options}
              onSelectEdge={selectEdge}
            />
          ) : (
            <UserPathsDetails
              node={node} edge={edge} edges={edges} metric={metric} minimum={minimum} options={controls.options}
              onSelectNode={selectNode} onSelectEdge={selectEdge}
            />
          )}
        </section>
      </div>
    </>
  );
}

export function UserPathsArea(props: Readonly<{
  config: AdminAppConfig;
  filters: AnalyticsFilterState;
  isRangeLoading: boolean;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const [controls, setControls] = useState(() => parseUserPathsControls(new URLSearchParams(window.location.search)));
  const minutes = useInactiveMinutesDraft(controls.options.inactiveMinutes);
  function changeControls(next: UserPathsControls): void {
    setControls(next);
    const params = withUserPathsControlSearchParams(new URLSearchParams(window.location.search), next);
    window.history.replaceState(null, "", `${window.location.pathname}?${params}${window.location.hash}`);
  }

  const { config, filters, onTerminalAdminError } = props;
  const { dateRange, userCohorts, eventPlatforms, appVersions, connectionCountries, appUiLanguages } = filters;
  const hasAppPlatform = eventPlatforms.some((platform) => platform === "web" || platform === "ios" || platform === "android");
  const hasCohort = userCohorts.length > 0;
  const canQuery = hasAppPlatform && hasCohort;
  const selection = useSettledReportSelection(canQuery ? {
    filters: {
      ...buildDefaultAnalyticsFilterState(dateRange),
      userCohorts, eventPlatforms, appVersions, connectionCountries, appUiLanguages,
    },
    options: controls.options,
  } : null, props.isRangeLoading);
  const load = useCallback((input: PathSelection, signal: AbortSignal) =>
    loadUserPathsReport(config, input.filters, input.options, signal), [config]);
  const { state, retry } = useReportRange(config, selection, "User paths", load, onTerminalAdminError);

  return (
    <section className="dashboard-section" data-testid="user-paths-section">
      <header className="dashboard-section-header">
        <div className="explained-heading-row">
          <h2>User paths</h2>
          <ExplanationTip label="How User paths counts steps and returns" explanationId="user-paths-explanation">
            <ul>
              <li>Paths use trusted iOS, Android and web app sessions in the UTC range. Web events need an app version. Paths across sessions can span multiple selected platforms for the same person.</li>
              <li>Card answered uses uncancelled app review grades recorded by the server. We estimate the session only when one matches the person and platform in the preceding 30 minutes with no known device or OS conflict. A path shows order and cannot identify the card.</li>
              <li>Inactivity starts after the chosen time without recorded activity. The last activity must belong to one matching session for the gap to appear. Hidden activity, including unassigned answers and sent AI messages, can interrupt a gap or count as a return even outside the selected sessions.</li>
              <li>First means the session containing the earliest recorded app open or screen view across all platforms, even before the date range. Tied first sessions are excluded from First. Later sessions start after that launch.</li>
              <li>New and returning describe the person independently of session order. A new person can have later sessions in the same range.</li>
              <li>App version and sign-in state come from session entry. Country and language filter the person.</li>
              <li>People and sessions count once per step or arrow. Arrows use the starting session. Occurrences count every visible visit or transition. The median uses all transitions on the arrow.</li>
              <li>Collapsing repeats keeps the first in each consecutive run of a selected step. Conflicting steps or sessions at the same instant break the path. Only that instant is omitted.</li>
              {state.status === "ready" && <li>Generated {formatGeneratedAt(state.report.generatedAtUtc)}.</li>}
            </ul>
          </ExplanationTip>
        </div>
        <p className="state-copy">
          Arrows lead to the next selected step {controls.options.crossSessions ? "for the same person across matching sessions" : "within the same session"}.
          {controls.options.eventIds.includes("inactive") && " Inactivity means a gap in recorded activity. It cannot confirm an app exit."}
        </p>
      </header>
      <UserPathsToolbar minutes={minutes} controls={controls} onChange={changeControls} />
      {!canQuery && (
        <div className="report-state" role="status" data-testid="user-paths-invalid-filters">
          {!hasAppPlatform && <span>Select Web, iOS or Android to see recorded app sessions.</span>}
          {!hasCohort && <span>Select at least one user group (New or Returning).</span>}
        </div>
      )}
      {canQuery && state.status === "loading" && (
        <div className="report-state" role="status" data-testid="user-paths-loading">Loading user paths…</div>
      )}
      {state.status === "error" && (
        <div className="report-state report-state-error" role="alert" data-testid="user-paths-error">
          <strong>User paths query failed.</strong><span>{state.message}</span>
          <button type="button" className="filter-button" data-testid="user-paths-retry" onClick={retry}>Retry</button>
        </div>
      )}
      {state.status === "ready" && (
        <>
          <PathExplorer minutes={minutes} report={state.report} controls={controls} onChange={changeControls} />
          <p className="user-paths-note" data-testid="user-paths-excluded">
            Timestamp ties affected {state.report.excludedAmbiguousSessions.toLocaleString("en-US")} {state.report.excludedAmbiguousSessions === 1 ? "session" : "sessions"}.
            {" "}Ambiguous steps are omitted and split the path into segments.
          </p>
        </>
      )}
    </section>
  );
}
