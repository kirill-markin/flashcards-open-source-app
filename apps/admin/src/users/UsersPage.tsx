import { useCallback, useEffect, useLayoutEffect, useState, type JSX } from "react";
import { ExplanationTip } from "../explanations/ExplanationTip";
import { AdminLink } from "../navigation/AdminLink";
import { AdminNavigation } from "../navigation/AdminNavigation";
import { getUserPath, usersPath } from "../routing";
import { DataTable } from "../table/DataTable";
import {
  clampDataTablePage,
  getDataTablePageCount,
  type DataTableColumn,
  type DataTableLoadState,
} from "../table/dataTableModel";
import { UsersFilters } from "./UsersFilters";
import { buildUsersListSearch, parseUsersListState, userFields, type UsersListState } from "./usersListState";
import { loadUsersDetails, loadUsersPage, type UserDetails, type UserRow, type UsersPageResult } from "./usersQuery";
import { getUsersErrorMessage, useUsersLookup, type UsersQueryContext } from "./useUsersLookup";
import "./users.css";

export function renderUserLink(userId: string | null, text: string | null, onNavigate: (path: string) => void): JSX.Element | null {
  return userId === null || text === null ? null : (
    <AdminLink className="data-table-link" path={getUserPath(userId, "profile")} onNavigate={onNavigate}>{text}</AdminLink>
  );
}

type PageRequest = Readonly<{ state: UsersListState; delayMs: number }>;
type PageResponse = Readonly<{
  request: PageRequest;
  loadState: DataTableLoadState<UsersPageResult>;
}>;

function useUsersPage(
  { config, onTerminalAdminError }: UsersQueryContext,
  request: PageRequest,
  replaceState: (state: UsersListState, delayMs: number) => void,
): Readonly<{ loadState: DataTableLoadState<UsersPageResult>; navigationPageCount: number | null }> {
  const [response, setResponse] = useState<PageResponse | null>(null);
  const { table, minimumStep } = request.state;

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function loadPage(): Promise<void> {
      try {
        const result = await loadUsersPage(config, table, userFields, minimumStep, signal);
        if (signal.aborted) return;
        const page = clampDataTablePage(table.page, result.totalCount);
        if (page !== table.page) {
          replaceState({ table: { ...table, page }, minimumStep }, 0);
          return;
        }
        setResponse({
          request,
          loadState: { status: "ready", result, resultState: table, isLoading: false, reloadError: null },
        });
      } catch (error: unknown) {
        if (signal.aborted || onTerminalAdminError(error, config)) return;
        setResponse({ request, loadState: { status: "error", message: getUsersErrorMessage(error) } });
      }
    }

    const timer = window.setTimeout(() => { void loadPage(); }, request.delayMs);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [config, minimumStep, onTerminalAdminError, replaceState, request, table]);

  // Retain only the page bound across rapid Next clicks. Never pair earlier rows with a new URL.
  const navigationPageCount = response?.loadState.status === "ready"
    && response.request.state.minimumStep === minimumStep
    && response.loadState.resultState.filters === table.filters
    && response.loadState.resultState.sort === table.sort
    ? getDataTablePageCount(response.loadState.result.totalCount)
    : null;
  return {
    loadState: response?.request === request ? response.loadState : { status: "loading" },
    navigationPageCount,
  };
}

function FunnelProgressBadge({ generatedAtUtc }: Readonly<{ generatedAtUtc: string | null }>): JSX.Element {
  const staleAt = generatedAtUtc === null ? null : Date.parse(generatedAtUtc) + 15 * 60 * 1000;
  const [isStale, setIsStale] = useState(() => staleAt !== null && Date.now() >= staleAt);

  useEffect(() => {
    if (staleAt === null || isStale) return;
    const timer = window.setTimeout(() => setIsStale(true), Math.max(0, staleAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [isStale, staleAt]);

  return (
    <span className={`hero-badge users-funnel-progress${isStale ? " stale" : ""}`} role="status" data-testid="users-funnel-progress">
      Funnel progress {generatedAtUtc ?? "—"}{isStale ? " · Stale (over 15 minutes old)" : null}
    </span>
  );
}

export function UsersPage(props: UsersQueryContext & Readonly<{
  adminEmail: string;
  onNavigate: (path: string) => void;
  onListPathChange: (path: string) => void;
}>): JSX.Element {
  const { config, onListPathChange, onNavigate } = props;
  const [request, setRequest] = useState<PageRequest>(() => ({
    state: parseUsersListState(new URLSearchParams(window.location.search)),
    delayMs: 0,
  }));
  const { state } = request;
  const listPath = `${usersPath}${buildUsersListSearch(state)}`;
  useEffect(() => {
    onListPathChange(listPath);
  }, [listPath, onListPathChange]);

  const replaceState = useCallback((next: UsersListState, delayMs: number): void => {
    setRequest({ state: next, delayMs });
    window.history.replaceState(null, "", `${usersPath}${buildUsersListSearch(next)}${window.location.hash}`);
  }, []);

  const { loadState, navigationPageCount } = useUsersPage(props, request, replaceState);
  const page = loadState.status === "ready" ? loadState.result : null;
  const loadDetails = useCallback((signal: AbortSignal) => (
    loadUsersDetails(config, page?.rows.map((row) => row.userId) ?? [], signal)
  ), [config, page]);
  const hasRows = page !== null && page.rows.length > 0;
  const details = useUsersLookup(props, hasRows ? loadDetails : null);

  function getDetails(user: UserRow): UserDetails | undefined {
    return details.status === "ready" ? details.value.get(user.userId) : undefined;
  }

  function renderKind(user: UserRow): JSX.Element {
    const info = getDetails(user);
    return <>
      {user.kind}
      {info !== undefined && info.exclusionReason.length > 0 ? (
        <span className="users-exclusion" data-testid="users-exclusion">Excluded · {info.exclusionReason.join(", ")}</span>
      ) : null}
    </>;
  }

  const pendingCell = details.status === "ready" ? null : () => details.status === "loading" ? "…" : "Unavailable";
  const columns: ReadonlyArray<DataTableColumn<UserRow>> = [
    { id: "user-id", label: "User ID", kind: "text", value: (user) => user.userId, renderCell: (user) => renderUserLink(user.userId, user.userId, onNavigate) },
    { id: "email", label: "Email", kind: "text", value: (user) => user.email, renderCell: (user) => renderUserLink(user.userId, user.email, onNavigate) },
    { id: "kind", label: "Kind", kind: "enum", value: (user) => user.kind, renderCell: renderKind },
    { id: "created", label: "Created", kind: "date", value: (user) => user.createdAt, renderCell: null },
    { id: "platforms", label: "Platform", kind: "enum-list", value: (user) => getDetails(user)?.platforms ?? [], renderCell: pendingCell },
    { id: "countries", label: "Country", kind: "enum-list", value: (user) => getDetails(user)?.connectionCountries ?? [], renderCell: pendingCell },
    { id: "last-active", label: "Last active", kind: "date", value: (user) => getDetails(user)?.lastActiveAt ?? null, renderCell: pendingCell },
  ];

  return (
    <main className="shell">
      <section className="hero">
        <div>
          <p className="eyebrow">Admin</p>
          <div className="explained-heading-row">
            <h1>Users</h1>
            <ExplanationTip label="What the Users list shows" explanationId="users-explanation">
              <ul>
                <li>
                  <strong>What it shows:</strong> live accounts and guests, newest first by default
                  <ul>
                    <li>A deleted account is not listed</li>
                    <li>Highlighted filters differ from the defaults. Choose <strong>Clear all filters</strong> to include merged guests and people at any funnel step.</li>
                    <li>Dimmed rows show why usage reports exclude a person. The Main funnel filter only includes eligible people.</li>
                  </ul>
                </li>
                <li><strong>Platform and Last active:</strong> trusted analytics events credited to the row&rsquo;s own id, so a merged guest&rsquo;s activity shows on its account&rsquo;s row instead</li>
                <li><strong>Country:</strong> from connection samples, which are kept for 90 days</li>
                <li>Sorting, filters and pages apply to every user</li>
              </ul>
            </ExplanationTip>
          </div>
        </div>
        <div className="hero-meta">
          <span className="hero-badge">Signed in as {props.adminEmail}</span>
          <span className="hero-badge">All dates and times in UTC</span>
          <span className="hero-badge users-generated" data-testid="users-live-query">Live query {page?.generatedAtUtc ?? "—"}</span>
          {state.minimumStep === null ? null : (
            <FunnelProgressBadge key={page?.funnelGeneratedAtUtc} generatedAtUtc={page?.funnelGeneratedAtUtc ?? null} />
          )}
        </div>
      </section>

      <AdminNavigation activePage="users" levelOneMetricsSearch="" onNavigate={props.onNavigate} />

      <section className="users-section" data-testid="users-section">
        {loadState.status === "error" ? (
          <div className="report-reload-banner" role="alert" data-testid="users-reload-error">
            <div className="report-reload-banner-text">
              <strong>Users query failed.</strong>
              <span title={loadState.message}>{loadState.message}</span>
            </div>
            <button className="filter-button" type="button" data-testid="users-retry" onClick={() => replaceState(state, 0)}>Retry</button>
          </div>
        ) : null}
        {details.status === "error" ? (
          <div className="report-reload-banner" role="alert" data-testid="users-details-error">
            <div className="report-reload-banner-text">
              <strong>Could not load platform, country, last activity or exclusions.</strong>
              <span title={details.message}>{details.message}</span>
            </div>
            <button className="filter-button" type="button" data-testid="users-details-retry" onClick={details.retry}>Retry details</button>
          </div>
        ) : null}
        <UsersFilters
          config={config}
          onTerminalAdminError={props.onTerminalAdminError}
          state={state}
          isLoading={loadState.status === "loading"}
          onChange={replaceState}
        />
        <div className="users-details-status" role="status" data-testid="users-details-status">
          {hasRows && details.status === "loading" ? "Loading activity and exclusions…" : null}
        </div>
        <DataTable
          testId="users-table"
          columns={columns}
          rows={page?.rows ?? []}
          rowKey={(user) => user.userId}
          rowClassName={(user) => getDetails(user)?.exclusionReason.length ? "data-table-row-muted" : ""}
          state={state.table}
          onStateChange={(table) => replaceState({ ...state, table }, 0)}
          server={{ loadState, externalFilters: true, navigationPageCount }}
        />
      </section>
    </main>
  );
}
