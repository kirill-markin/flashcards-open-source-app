import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import { AdminLink } from "../../navigation/AdminLink";
import { agentSurfaces, parseSurface, surfaceLabels } from "../../reports/agentActivity/agentActivityUrl";
import { getEventPath, parseAdminRoute } from "../../routing";
import { DataTable } from "../../table/DataTable";
import {
  clampDataTablePage,
  emptyDataTableState,
  withDataTableFilter,
  type DataTableColumn,
  type DataTableEnumOptionsState,
  type DataTableLoadState,
  type DataTableState,
} from "../../table/dataTableModel";
import { JsonPreviewCell } from "../../table/JsonPreviewCell";
import {
  loadActivityEnumOptions,
  loadActivityPage,
  type ActivityPageResult,
  type ActivityRow,
} from "./activityQuery";
import { isUuid } from "./userSubjectSql";

// Every state change is a query, so a burst of keystrokes in a filter would be a burst of queries. The
// newest state waits this long before it is sent, and the ones it superseded never reach the network.
const tableReloadDebounceMs = 300;

/**
 * An analytics row's name links to that event's page; purchases, grants and feedback have none. Each
 * column's SQL is `activityColumnSqlById`.
 */
function buildActivityColumns(
  onNavigate: (path: string) => void,
  showCall: (id: string) => void,
): ReadonlyArray<DataTableColumn<ActivityRow>> {
  return [
    { id: "occurred", label: "Occurred at (UTC)", kind: "date", value: (row) => row.occurredAt, renderCell: null },
    { id: "source", label: "Source", kind: "enum", value: (row) => row.source, renderCell: null },
    { id: "recorded-as", label: "Recorded as", kind: "enum", value: (row) => row.recordedAs, renderCell: null },
    {
      id: "name",
      label: "Event",
      kind: "enum",
      value: (row) => row.name,
      renderCell: (row) => row.eventId === null ? row.name : (
        <AdminLink className="data-table-link" path={getEventPath(row.eventId)} onNavigate={onNavigate}>{row.name}</AdminLink>
      ),
    },
    {
      id: "surface", label: "Agent surface", kind: "enum", value: (row) => row.surface,
      enumOptionLabel: (value) => surfaceLabels[parseSurface(value)],
      renderCell: (row) => row.surface === null ? null : surfaceLabels[row.surface],
    },
    { id: "tool", label: "Tool", kind: "enum", value: (row) => row.tool, renderCell: null },
    { id: "client", label: "Client", kind: "enum", value: (row) => row.client, renderCell: null },
    { id: "outcome", label: "Call outcome", kind: "enum", value: (row) => row.outcome, renderCell: null },
    {
      id: "callId", label: "Call ID", kind: "text", value: (row) => row.callId,
      renderCell: ({ callId, eventId, effectCount }) => callId === null ? null : (
        <>
          <AdminLink className="data-table-link" path={getEventPath(callId)} onNavigate={onNavigate}>
            <span title={callId}>{callId.slice(0, 8)}</span>
          </AdminLink>{" "}
          {callId === eventId && effectCount !== null && effectCount > 0 ? (
            <button type="button" className="filter-button filter-button-compact" data-testid={`activity-effects-${callId}`}
              onClick={() => showCall(callId)}>View {effectCount} linked {effectCount === 1 ? "event" : "events"}</button>
          ) : null}
        </>
      ),
    },
    { id: "platform", label: "Platform", kind: "enum", value: (row) => row.platform, renderCell: null },
    { id: "app-version", label: "App version", kind: "enum", value: (row) => row.appVersion, renderCell: null },
    { id: "screen", label: "Screen", kind: "enum", value: (row) => row.screen, renderCell: null },
    { id: "country", label: "Country", kind: "enum", value: (row) => row.country, renderCell: null },
    { id: "ui-locale", label: "UI locale", kind: "enum", value: (row) => row.uiLocale, renderCell: null },
    { id: "session", label: "Session ID", kind: "text", value: (row) => row.sessionId, renderCell: null },
    { id: "origin", label: "Origin / trust level", kind: "enum", value: (row) => row.origin, renderCell: null },
    { id: "details", label: "Details", kind: "text", value: (row) => row.details, renderCell: (row) => <JsonPreviewCell json={row.details} /> },
  ];
}

function getActivityRowKey(row: ActivityRow): string {
  return row.key;
}

function getActivityRowClassName(): string {
  return "";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected user activity query error.";
}

function readPartialCallId(userId: string): string | null {
  const saved: { userId: string; contains: string } | undefined = window.history.state?.activityPartialCall;
  return saved?.userId === userId && typeof saved.contains === "string" && !isUuid(saved.contains)
    ? saved.contains : null;
}

function restoreAgentFilters(current: DataTableState, params: URLSearchParams, partialCallId: string | null): DataTableState {
  const selected = params.getAll("agent-surface");
  const values = [...agentSurfaces, ""].filter((value) => selected.includes(value));
  const id = params.get("agent-call");
  const callId = id !== null && isUuid(id) ? id : partialCallId;
  const surface = current.filters.surface;
  const call = current.filters.callId;
  const previous = surface?.kind === "enum" ? surface.values : [];
  if (previous.length === values.length && previous.every((value) => values.includes(value))
    && (call?.kind === "text" ? call.contains : null) === callId) return current;

  const state = withDataTableFilter(current, "surface", { kind: "enum", values });
  return withDataTableFilter(state, "callId", callId === null ? null : { kind: "text", contains: callId });
}

export function ActivityTab(props: Readonly<{
  config: AdminAppConfig;
  userId: string;
  isActive: boolean;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, userId, onNavigate, onTerminalAdminError } = props;
  const [loadState, setLoadState] = useState<DataTableLoadState<ActivityPageResult>>({ status: "loading" });
  const [revision, setRevision] = useState<number>(0);
  const [tableState, setTableState] = useState<DataTableState>(() =>
    restoreAgentFilters(emptyDataTableState, new URLSearchParams(window.location.search), readPartialCallId(userId)));
  const activityColumns = useMemo(() => buildActivityColumns(onNavigate, (id) => {
    setTableState(withDataTableFilter(emptyDataTableState, "callId", { kind: "text", contains: id }));
  }), [onNavigate]);
  const [enumOptionsState, setEnumOptionsState] = useState<DataTableEnumOptionsState>({ status: "loading" });
  const [enumOptionsRevision, setEnumOptionsRevision] = useState<number>(0);
  const initialTableState = useRef(tableState);

  // Clicking the tab pushes a fresh entry without firing popstate, but keeps this component mounted.
  const [wasActive, setWasActive] = useState(props.isActive);
  if (wasActive !== props.isActive) {
    setWasActive(props.isActive);
    const call = tableState.filters.callId;
    if (props.isActive && call?.kind === "text" && !isUuid(call.contains) && readPartialCallId(userId) === null) {
      setTableState(withDataTableFilter(tableState, "callId", null));
    }
  }

  useEffect(() => {
    function restoreHistoryEntry(): void {
      const route = parseAdminRoute(window.location.pathname);
      if (route.kind !== "user" || route.userId !== userId || route.tab !== "activity") return;
      const params = new URLSearchParams(window.location.search);
      const partialCallId = readPartialCallId(userId);
      setTableState((current) => restoreAgentFilters(current, params, partialCallId));
    }

    // Restore even while hidden, before the router reactivates this tab.
    window.addEventListener("popstate", restoreHistoryEntry, true);
    return () => window.removeEventListener("popstate", restoreHistoryEntry, true);
  }, [userId]);

  useEffect(() => {
    if (!props.isActive) return;
    const url = new URL(window.location.href);
    const { surface, callId } = tableState.filters;
    url.searchParams.delete("agent-surface");
    url.searchParams.delete("agent-call");
    if (surface?.kind === "enum") {
      for (const value of surface.values) url.searchParams.append("agent-surface", value);
    }
    const state: Record<string, unknown> = { ...window.history.state };
    delete state.activityPartialCall;
    if (callId?.kind === "text") {
      if (isUuid(callId.contains)) url.searchParams.set("agent-call", callId.contains);
      else state.activityPartialCall = { userId, contains: callId.contains };
    }
    window.history.replaceState(Object.keys(state).length === 0 ? null : state, "", url);
  }, [props.isActive, tableState.filters, userId]);

  // Blind to the table state, so neither a table change nor the clamp re-request asks for them again.
  useEffect(() => {
    let isSuperseded = false;
    const abortController = new AbortController();
    setEnumOptionsState({ status: "loading" });

    async function loadEnumOptions(): Promise<void> {
      try {
        const options = await loadActivityEnumOptions(config, userId, abortController.signal);
        if (isSuperseded) return;
        setEnumOptionsState({ status: "ready", options });
      } catch (error: unknown) {
        if (isSuperseded || onTerminalAdminError(error, config)) return;
        setEnumOptionsState({ status: "error", message: getErrorMessage(error) });
      }
    }

    void loadEnumOptions();
    return () => {
      isSuperseded = true;
      abortController.abort();
    };
  }, [config, enumOptionsRevision, onTerminalAdminError, userId]);

  useLayoutEffect(() => {
    const requestedState = tableState;
    let isSuperseded = false;
    const abortController = new AbortController();
    setLoadState((current) => {
      if (current.status === "ready" && !current.isLoading) return { ...current, isLoading: true };
      return current.status === "error" ? { status: "loading" } : current;
    });

    async function loadPage(): Promise<void> {
      try {
        const result = await loadActivityPage(config, userId, requestedState, activityColumns, abortController.signal);
        if (isSuperseded) return;
        // A page past the end, from a shrunken total, is asked for again as the last page the table shows instead.
        const clampedPage = clampDataTablePage(requestedState.page, result.totalCount);
        if (clampedPage !== requestedState.page) {
          setTableState({ ...requestedState, page: clampedPage });
          return;
        }
        setLoadState({ status: "ready", result, resultState: requestedState, isLoading: false, reloadError: null });
      } catch (error: unknown) {
        if (isSuperseded || onTerminalAdminError(error, config)) return;
        const message = getErrorMessage(error);
        setLoadState((current) => current.status === "ready"
          ? { ...current, isLoading: false, reloadError: message }
          : { status: "error", message });
      }
    }

    const reloadTimeoutId = window.setTimeout(
      () => { void loadPage(); },
      requestedState === initialTableState.current ? 0 : tableReloadDebounceMs,
    );
    return () => {
      isSuperseded = true;
      abortController.abort();
      window.clearTimeout(reloadTimeoutId);
    };
  }, [activityColumns, config, onTerminalAdminError, revision, tableState, userId]);

  return (
    <div className="activity-tab" data-testid="user-activity">
      <div className="explained-heading-row">
        <ExplanationTip label="What the Activity tab shows" explanationId="user-activity-explanation">
          <ul>
            <li>
              <strong>What it shows:</strong> every analytics event credited to this person, every trust level included, plus their purchases, grants and feedback, newest first
              <ul>
                <li>Reviews, cards and AI chat appear as their analytics events</li>
              </ul>
            </li>
            <li>
              <strong>Recorded as:</strong> the credential behind each event: guest, account, or visitor with no user at all
              <ul>
                <li>Where a server-made event carries none: whether its user id was still a guest at that moment</li>
              </ul>
            </li>
            <li>Agent surface includes tool calls and their linked card creations and uncancelled reviews.
              A link requires one call with the same person and request ID across all dates. Select a call ID to inspect it,
              or view linked events to replace the filters with that call and its effects. Clear filters for the full timeline.</li>
            <li>Sorting, filters and pages apply to the whole history</li>
          </ul>
        </ExplanationTip>
      </div>
      {loadState.status === "error" ? <div className="report-state report-state-error">
        <strong>User activity query failed.</strong><span>{loadState.message}</span>
        <button className="filter-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button>
      </div> : null}
      {loadState.status === "ready" && loadState.reloadError !== null ? <div className="report-state report-state-error" role="alert" data-testid="user-activity-reload-error">
        <strong>User activity query failed; the rows below are from the previous query.</strong><span>{loadState.reloadError}</span>
        <button className="filter-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button>
      </div> : null}
      {enumOptionsState.status === "error" ? <div className="report-state report-state-error" role="alert" data-testid="user-activity-enum-options-error">
        <strong>Filter options query failed.</strong><span>{enumOptionsState.message}</span>
        <button className="filter-button" type="button" onClick={() => setEnumOptionsRevision((value) => value + 1)}>Retry</button>
      </div> : null}
      <DataTable
        testId="user-activity-table"
        columns={activityColumns}
        rows={loadState.status === "ready" ? loadState.result.rows : []}
        rowKey={getActivityRowKey}
        rowClassName={getActivityRowClassName}
        state={tableState}
        onStateChange={setTableState}
        server={{
          loadState,
          enumOptions: enumOptionsState,
          retryEnumOptions: () => setEnumOptionsRevision((value) => value + 1),
        }}
      />
    </div>
  );
}
