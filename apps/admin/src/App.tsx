import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { AdminApiError, fetchAdminSession, type AdminSession } from "./adminApi";
import { ChartAnnotationsPage } from "./chartAnnotations/ChartAnnotationsPage";
import { ChartAnnotationsContext, useAdminChartAnnotations } from "./chartAnnotations/useChartAnnotations";
import { getAdminAppConfig, type AdminAppConfig } from "./config";
import {
  AdminDashboard,
  type AdminReportState,
  type AnalyticsRangeLookup,
} from "./dashboard/AdminDashboard";
import { EventPage } from "./events/eventPage/EventPage";
import { EventsPage } from "./events/EventsPage";
import {
  applyAnalyticsDateRangeEdits,
  buildAnalyticsAreaDefaultDateRange,
  isSameDateRange,
  reconcileAnalyticsDateRanges,
  validateRequestedRanges,
} from "./filters/analyticsDateRanges";
import {
  type AnalyticsDateRange,
  type AnalyticsFilterState,
} from "./filters/analyticsFilters";
import {
  buildProvisionalAvailableRange,
  normalizeAnalyticsFilterState,
  parseAnalyticsFilterState,
  toAnalyticsFilterSearchParams,
} from "./filters/analyticsFiltersUrl";
import {
  loadAnalyticsFilterOptions,
  type AnalyticsFilterOptions,
  type AnalyticsOptionList,
} from "./filters/optionsQuery";
import { McpSearchContext } from "./navigation/AdminNavigation";
import { MessagePage } from "./navigation/MessagePage";
import { NotFoundPage } from "./navigation/NotFoundPage";
import { parseAgentControls, withAgentControlSearchParams } from "./reports/agentActivity/agentActivityUrl";
import {
  parseAiUsageControls,
  withAiUsageControlSearchParams,
} from "./reports/aiUsageCohorts/aiUsageCohortsUrl";
import { loadBrowserChecksReport, type BrowserChecksReport } from "./reports/browserChecks/query";
import { loadCatalogInstallFunnelAvailableRange } from "./reports/catalogInstallFunnel/query";
import { loadCatalogInstallsReport } from "./reports/catalogInstalls/query";
import { loadHomeScreenWidgetsReport } from "./reports/homeScreenWidgets/query";
import {
  parseFunnelAnchorStepId,
  withFunnelAnchorSearchParams,
} from "./reports/funnels/funnelAnchorUrl";
import { funnelAnchors } from "./reports/funnels/funnelSections";
import {
  parseReportPeriodSearchParams,
  withReportPeriodSearchParams,
} from "./reports/levelOneMetrics/reportPeriodUrl";
import { reviewPromptFunnels } from "./reports/reviewPrompts/detailsQuery";
import {
  parseStudyDepthControls,
  withStudyDepthControlSearchParams,
} from "./reports/studyDepth/studyDepthUrl";
import { parseUserPathsControls, withUserPathsControlSearchParams } from "./reports/userPaths/userPathsUrl";
import { todayUtcCalendarDate } from "./reports/reportValues";
import {
  loadReviewEventsByDateAvailableRange,
  loadReviewEventsByDateReport,
  type ReviewEventsByDateRange,
} from "./reports/reviewEventsByDate/query";
import {
  eventsPath,
  getAdminRoutePath,
  getFunnelDetailsArea,
  isFunnelArea,
  parseAdminRoute,
  usersPath,
  type AdminRoute,
  type AnalyticsArea,
} from "./routing";
import { UserPage } from "./users/userPage/UserPage";
import { UsersPage } from "./users/UsersPage";

type AppState =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "redirecting" }>
  | Readonly<{ status: "denied" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; config: AdminAppConfig; session: AdminSession }>;

type LoadedFilterOptions = Readonly<{
  dateRange: AnalyticsDateRange;
  options: AnalyticsFilterOptions;
}>;

function getCachedOptions(loaded: LoadedFilterOptions | null, dateRange: AnalyticsDateRange | null): AnalyticsFilterOptions {
  if (loaded === null) return {};
  if (isSameDateRange(loaded.dateRange, dateRange)) return loaded.options;
  // Install attribution options cover the lifetime of the catalog, independent of the range.
  const { installedDecks, catalogPlacements, catalogSources, catalogDeviceCategories, catalogClickBrowserLanguages } = loaded.options;
  return { installedDecks, catalogPlacements, catalogSources, catalogDeviceCategories, catalogClickBrowserLanguages };
}

// Every filter is applied server-side, so a burst of clicks would be a burst of report queries. The
// newest selection waits this long before it is sent, and the ones it superseded never reach the
// network at all.
const filterReloadDebounceMs = 400;

// General's reports do not read the comparison range or the app version, so its batch is keyed on the
// selection with them blanked: picking either neither reloads General nor takes query slots ahead of
// the cards that read it. Keyed on content, because every apply makes a new selection object.
function toGeneralReportFilters(filters: AnalyticsFilterState): AnalyticsFilterState {
  return normalizeAnalyticsFilterState({
    ...filters,
    comparisonDateRange: null,
    appVersions: [],
  });
}

/**
 * The bounds the shared date picker allows: every day either area can carry data on.
 *
 * The review events and the catalog funnel start on different days, and one bar now drives both, so
 * a range with data in one area and none in the other stays selectable and simply shows an empty
 * tail rather than being refused.
 */
function buildUnionRange(
  left: ReviewEventsByDateRange,
  right: ReviewEventsByDateRange,
): ReviewEventsByDateRange {
  return {
    from: left.from <= right.from ? left.from : right.from,
    to: left.to >= right.to ? left.to : right.to,
  };
}

function getAnalyticsFilterArea(route: AdminRoute): AnalyticsArea | null {
  switch (route.kind) {
    case "analyticsArea":
      return route.area === "level-1-metrics" || route.area === "mcp" ? null : route.area;
    case "funnelDetails":
      return getFunnelDetailsArea(route.funnelId);
    case "retentionDetails":
      return "journeys";
    case "reviewPromptDetails":
      return "review-prompts";
    default:
      return null;
  }
}

function buildAreaSearchParams(
  route: AdminRoute,
  filterSearchParams: URLSearchParams,
  currentSearchParams: URLSearchParams,
): URLSearchParams {
  // Both funnel tabs and their Details links share anchors so a round trip keeps every selected step.
  if (
    route.kind === "funnelDetails"
    || route.kind === "retentionDetails"
    || (route.kind === "analyticsArea" && isFunnelArea(route.area))
  ) {
    const anchoredSearchParams = funnelAnchors.reduce(
      (nextSearchParams, anchor) => withFunnelAnchorSearchParams(
        nextSearchParams,
        anchor,
        parseFunnelAnchorStepId(currentSearchParams, anchor),
      ),
      filterSearchParams,
    );
    return route.kind === "retentionDetails"
      ? withReportPeriodSearchParams(anchoredSearchParams, parseReportPeriodSearchParams(currentSearchParams))
      : anchoredSearchParams;
  }

  // A review prompt Details page carries its own funnel's anchor; the table has none.
  if (route.kind === "reviewPromptDetails") {
    const anchor = reviewPromptFunnels[route.promptId].anchor;
    const anchoredSearchParams = withFunnelAnchorSearchParams(
      filterSearchParams,
      anchor,
      parseFunnelAnchorStepId(currentSearchParams, anchor),
    );
    return withReportPeriodSearchParams(anchoredSearchParams, parseReportPeriodSearchParams(currentSearchParams));
  }

  if (route.kind === "analyticsArea" && route.area === "agent-activity") {
    return withAgentControlSearchParams(filterSearchParams, parseAgentControls(currentSearchParams));
  }

  if (route.kind === "analyticsArea" && route.area === "ai-usage") {
    return withAiUsageControlSearchParams(
      filterSearchParams,
      parseAiUsageControls(currentSearchParams),
    );
  }

  if (route.kind === "analyticsArea" && route.area === "user-paths") {
    return withUserPathsControlSearchParams(filterSearchParams, parseUserPathsControls(currentSearchParams));
  }

  if (route.kind === "analyticsArea" && route.area === "study-depth") {
    return withStudyDepthControlSearchParams(
      filterSearchParams,
      parseStudyDepthControls(currentSearchParams),
    );
  }

  return filterSearchParams;
}

function replaceWithCanonicalPath(): void {
  const canonicalPath = getAdminRoutePath(parseAdminRoute(window.location.pathname));
  if (canonicalPath !== window.location.pathname) {
    window.history.replaceState(
      null,
      "",
      `${canonicalPath}${window.location.search}${window.location.hash}`,
    );
  }
}

function redirectToLogin(config: AdminAppConfig): void {
  const loginUrl = new URL(`${config.authBaseUrl}/login`);
  loginUrl.searchParams.set("redirect_uri", window.location.href);
  loginUrl.searchParams.set("locale", navigator.language || "en");
  window.location.replace(loginUrl.toString());
}

function LoadingState(): JSX.Element {
  return (
    <MessagePage>
      <p className="eyebrow">Admin</p>
      <h1>Loading dashboard</h1>
      <p className="state-copy">Checking the current admin session.</p>
    </MessagePage>
  );
}

function DeniedState(): JSX.Element {
  return (
    <MessagePage>
      <p className="eyebrow">Admin Access Required</p>
      <h1>У вас нет доступа администратора.</h1>
      <p className="state-copy">Запросите доступ администратора, пожалуйста.</p>
    </MessagePage>
  );
}

function ErrorState(props: Readonly<{ message: string }>): JSX.Element {
  const isUnsupportedHostError = props.message.startsWith("Unsupported admin hostname:");
  const title = isUnsupportedHostError ? "Unsupported admin hostname" : "Dashboard failed to load";

  return (
    <MessagePage>
      <p className="eyebrow">Admin Error</p>
      <h1>{title}</h1>
      <p className="state-copy">{props.message}</p>
    </MessagePage>
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected admin app error.";
}

export default function App(): JSX.Element {
  const [mcpSearch, setMcpSearch] = useState("");
  return (
    <McpSearchContext.Provider value={mcpSearch}>
      <AdminApp onMcpSearchChange={setMcpSearch} />
    </McpSearchContext.Provider>
  );
}

function AdminApp(props: Readonly<{ onMcpSearchChange: (search: string) => void }>): JSX.Element {
  const [appState, setAppState] = useState<AppState>({ status: "loading" });
  const [reportState, setReportState] = useState<AdminReportState>({ status: "loading" });
  const [route, setRoute] = useState<AdminRoute>(() => parseAdminRoute(window.location.pathname));
  // The Users and Events lists report their paths, query string included, on entry and on every table
  // change, so the user and event pages' back links return to the list exactly as it was last left.
  const [usersListPath, setUsersListPath] = useState<string>(usersPath);
  const [eventsListPath, setEventsListPath] = useState<string>(eventsPath);
  const [reportLoadRevision, setReportLoadRevision] = useState<number>(0);
  // The whole filter selection lives here, above every area, so leaving General for Journeys and
  // coming back keeps it. It is null until the first analytics area opens, which starts it
  // provisionally from the URL; the range lookup then reconciles its range.
  const [provisionalRange, setProvisionalRange] = useState<AnalyticsDateRange | null>(null);
  const [{ filters: filterState, rangeLookup }, setFilterSelection] = useState<Readonly<{
    filters: AnalyticsFilterState | null;
    rangeLookup: AnalyticsRangeLookup;
  }>>({ filters: null, rangeLookup: { status: "loading" } });
  const availableRange = rangeLookup.status === "ready" ? rangeLookup.availableRange : provisionalRange;
  // The last area that rendered the shared filter bar, whose default the date range is measured against
  // when the next one opens; a page without the bar between two areas leaves it unchanged.
  const lastFilterAreaRef = useRef<AnalyticsArea | null>(getAnalyticsFilterArea(route));
  const [rangeLookupRevision, setRangeLookupRevision] = useState<number>(0);
  // Raised by a filter change and lowered once it has stood for the reload debounce; the areas that
  // query on their own wait it out, as the General batch does.
  const [isSelectionSettling, setIsSelectionSettling] = useState<boolean>(false);
  // The synchronous rejection of a requested range, shown inside the filter panel.
  const [dateRangeError, setDateRangeError] = useState<string>("");
  const hasStartedReportsRef = useRef<boolean>(false);
  const browserChecksRef = useRef<Readonly<{
    controller: AbortController;
    report: Promise<BrowserChecksReport>;
  }> | null>(null);
  // The General batch can finish before React renders the newly loaded package colours.
  const loadedFilterOptionsRef = useRef<LoadedFilterOptions | null>(null);
  const [loadedFilterOptions, setLoadedFilterOptions] = useState<LoadedFilterOptions | null>(null);

  // A trailing-slash variant of a known route, and `/` or `/analytics`, is rewritten in place, so the
  // address bar and any later history entry carry the canonical path without a network redirect.
  useEffect(() => {
    replaceWithCanonicalPath();
  }, []);

  // Areas open on different default ranges, so a range still at the area's default moves to the next
  // area's default on the way in, in the same render as the route change, so the area never queries
  // the old one. Any other range is a choice and is kept.
  const setRouteFollowingDefaultRange = useCallback((nextRoute: AdminRoute): void => {
    setRoute(nextRoute);
    const nextArea = getAnalyticsFilterArea(nextRoute);
    const previousArea = lastFilterAreaRef.current;
    if (nextArea === null) {
      return;
    }

    lastFilterAreaRef.current = nextArea;
    if (previousArea === null || provisionalRange === null) return;

    setFilterSelection((current) => {
      if (current.filters === null) return current;
      const bounds = current.rangeLookup.status === "ready" ? current.rangeLookup.availableRange : provisionalRange;
      const previousDefaultRange = buildAnalyticsAreaDefaultDateRange(previousArea, bounds);
      const nextDefaultRange = buildAnalyticsAreaDefaultDateRange(nextArea, bounds);
      if (
        !isSameDateRange(current.filters.dateRange, previousDefaultRange)
        || isSameDateRange(previousDefaultRange, nextDefaultRange)
      ) {
        return current;
      }

      return { ...current, filters: { ...current.filters, dateRange: nextDefaultRange } };
    });
  }, [provisionalRange]);

  useEffect(() => {
    function handlePopState(): void {
      replaceWithCanonicalPath();
      setRouteFollowingDefaultRange(parseAdminRoute(window.location.pathname));
    }

    window.addEventListener("popstate", handlePopState);

    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [setRouteFollowingDefaultRange]);

  // `path` may carry a query string, which is pushed with it but never read as part of the route.
  const navigateToPath = useCallback((path: string): void => {
    if (path !== window.location.pathname && path !== window.location.pathname + window.location.search) {
      window.history.pushState(null, "", path);
    }

    setRouteFollowingDefaultRange(parseAdminRoute(new URL(path, window.location.origin).pathname));
  }, [setRouteFollowingDefaultRange]);

  const handleTerminalAdminError = useCallback((error: unknown, config: AdminAppConfig): boolean => {
    if (error instanceof AdminApiError) {
      if (error.status === 401) {
        setAppState({ status: "redirecting" });
        redirectToLogin(config);
        return true;
      }

      if (error.status === 403 && error.code === "ADMIN_ACCESS_REQUIRED") {
        setAppState({ status: "denied" });
        return true;
      }
    }

    return false;
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadSession(): Promise<void> {
      let config: AdminAppConfig | null = null;

      try {
        config = getAdminAppConfig();
        const session = await fetchAdminSession(config);

        if (cancelled) {
          return;
        }

        setAppState({ status: "ready", config, session });
      } catch (error) {
        if (cancelled) {
          return;
        }

        if (config !== null && handleTerminalAdminError(error, config)) {
          return;
        }

        setAppState({
          status: "error",
          message: getErrorMessage(error),
        });
      }
    }

    void loadSession();

    return () => {
      cancelled = true;
    };
  }, [handleTerminalAdminError]);

  const sessionConfig = appState.status === "ready" ? appState.config : null;
  const chartAnnotations = useAdminChartAnnotations(sessionConfig, handleTerminalAdminError);
  const filterArea = getAnalyticsFilterArea(route);
  const needsRangeLookup = filterArea !== null && rangeLookup.status !== "ready";

  // The first analytics area starts on the URL's selection at once, its range clamped to today and
  // the browser's default where the URL has none. A layout effect, so the area never paints without it.
  useLayoutEffect(() => {
    if (filterArea === null || sessionConfig === null || filterState !== null) {
      return;
    }

    const params = new URLSearchParams(window.location.search);
    const range = buildProvisionalAvailableRange(params, todayUtcCalendarDate(new Date()));
    const provisionalFilters = parseAnalyticsFilterState(params, range, filterArea);
    setProvisionalRange(range);
    setFilterSelection({ filters: provisionalFilters, rangeLookup: { status: "loading" } });
  }, [filterArea, filterState, sessionConfig]);

  useEffect(() => {
    if (!needsRangeLookup || sessionConfig === null || provisionalRange === null) {
      return;
    }

    const abortController = new AbortController();
    setFilterSelection((current) => ({ ...current, rangeLookup: { status: "loading" } }));

    async function loadAvailableRange(config: AdminAppConfig, initialRange: AnalyticsDateRange): Promise<void> {
      try {
        const [reviewAvailableRange, funnelAvailableRange] = await Promise.all([
          loadReviewEventsByDateAvailableRange(config, abortController.signal),
          loadCatalogInstallFunnelAvailableRange(config, abortController.signal),
        ]);
        if (abortController.signal.aborted) return;
        const availableRange = buildUnionRange(reviewAvailableRange, funnelAvailableRange);
        const currentArea = lastFilterAreaRef.current;
        if (currentArea === null) {
          throw new Error("The analytics range lookup returned before any area with the shared filter bar opened.");
        }

        setFilterSelection((current) => {
          if (current.filters === null) throw new Error("Cannot reconcile analytics dates before filters are initialized.");
          return {
            filters: reconcileAnalyticsDateRanges(current.filters, initialRange, availableRange, currentArea),
            rangeLookup: { status: "ready", availableRange },
          };
        });
      } catch (error) {
        if (abortController.signal.aborted) return;

        if (handleTerminalAdminError(error, config)) {
          return;
        }

        setFilterSelection((current) => ({
          ...current,
          rangeLookup: { status: "error", message: getErrorMessage(error) },
        }));
      }
    }

    void loadAvailableRange(sessionConfig, provisionalRange);
    return () => { abortController.abort(); };
  }, [
    handleTerminalAdminError,
    provisionalRange,
    rangeLookupRevision,
    sessionConfig,
    needsRangeLookup,
  ]);

  // Choices and chart colours span the whole range even when the selection narrows a report.
  const loadFilterOptions = useCallback(async (
    config: AdminAppConfig,
    dateRange: AnalyticsDateRange,
    lists: ReadonlyArray<AnalyticsOptionList>,
    signal: AbortSignal,
  ): Promise<AnalyticsFilterOptions> => {
    const cached = getCachedOptions(loadedFilterOptionsRef.current, dateRange);
    const missing = lists.filter((list) => cached[list] === undefined);
    if (missing.length === 0) return cached;

    const delay = loadedFilterOptionsRef.current === null ? 0 : filterReloadDebounceMs;
    await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
    signal.throwIfAborted();

    const fetched = await loadAnalyticsFilterOptions(config, dateRange, missing, signal);
    signal.throwIfAborted();
    const options = { ...cached, ...fetched };
    loadedFilterOptionsRef.current = { dateRange, options };
    setLoadedFilterOptions(loadedFilterOptionsRef.current);
    const { catalogPackageSlugs } = fetched;
    if (catalogPackageSlugs !== undefined) {
      setReportState((current) => (
        current.status === "ready"
        && current.data.catalogPackageSlugs === null
        && isSameDateRange(current.data.report, dateRange)
          ? { ...current, data: { ...current.data, catalogPackageSlugs } }
          : current
      ));
    }
    return options;
  }, []);

  const generalReportFilters = filterArea === "general" && filterState !== null
    ? toGeneralReportFilters(filterState)
    : null;
  const generalReportFiltersKey = generalReportFilters === null ? null : JSON.stringify(generalReportFilters);

  // Browser checks start with the debounced batch but survive edits to its other filters.
  useLayoutEffect(() => {
    return () => {
      browserChecksRef.current?.controller.abort();
      browserChecksRef.current = null;
    };
  }, [sessionConfig, generalReportFilters?.dateRange.from, generalReportFilters?.dateRange.to, reportLoadRevision]);

  // Mark the previous selection as loading before paint, including on return to General.
  // Keep the stale warning until this attempt has an outcome.
  useLayoutEffect(() => {
    if (sessionConfig === null || generalReportFilters === null) {
      return;
    }

    const config = sessionConfig;
    const filters = generalReportFilters;
    const abortController = new AbortController();
    setReportState((current) => {
      if (current.status === "ready") return { ...current, isReportLoading: true };
      if (current.status === "error") return { ...current, isRetrying: true };
      return current;
    });

    async function loadReports(): Promise<void> {
      hasStartedReportsRef.current = true;
      try {
        if (browserChecksRef.current === null) {
          const controller = new AbortController();
          const report = loadBrowserChecksReport(config, filters.dateRange, controller.signal).catch((error: unknown) => {
            if (!controller.signal.aborted) browserChecksRef.current = null;
            throw error;
          });
          browserChecksRef.current = { controller, report };
        }
        const [report, catalogInstallsReport, homeScreenWidgetsReport, browserChecksReport] = await Promise.all([
          loadReviewEventsByDateReport(config, filters, abortController.signal),
          loadCatalogInstallsReport(config, filters, abortController.signal),
          loadHomeScreenWidgetsReport(config, filters, abortController.signal),
          browserChecksRef.current.report,
        ]);

        if (abortController.signal.aborted) {
          return;
        }

        const loadedOptions = loadedFilterOptionsRef.current;
        setReportState({
          status: "ready",
          data: {
            catalogPackageSlugs: loadedOptions !== null && isSameDateRange(loadedOptions.dateRange, filters.dateRange)
              ? loadedOptions.options.catalogPackageSlugs ?? null
              : null,
            report,
            catalogInstallsReport,
            homeScreenWidgetsReport,
            browserChecksReport,
          },
          isReportLoading: false,
          reloadError: "",
        });
      } catch (error) {
        if (abortController.signal.aborted) {
          return;
        }

        if (handleTerminalAdminError(error, config)) {
          return;
        }

        // A selection that fails keeps the numbers it replaced, and the failure goes into
        // `reloadError`, which the dashboard shows as a sticky banner over the reports and uses to
        // mark those numbers stale; only a view that has nothing on screen yet falls back to the
        // retryable error state.
        setReportState((currentState) => (currentState.status === "ready"
          ? { ...currentState, isReportLoading: false, reloadError: getErrorMessage(error) }
          : { status: "error", message: getErrorMessage(error), isRetrying: false }));
      }
    }

    const reloadTimeoutId = window.setTimeout(
      () => { void loadReports(); },
      hasStartedReportsRef.current ? filterReloadDebounceMs : 0,
    );

    return () => {
      abortController.abort();
      window.clearTimeout(reloadTimeoutId);
    };
  }, [
    generalReportFiltersKey,
    handleTerminalAdminError,
    reportLoadRevision,
    sessionConfig,
  ]);

  useEffect(() => {
    if (isSelectionSettling === false) {
      return;
    }

    const settleTimeoutId = window.setTimeout(
      () => { setIsSelectionSettling(false); },
      filterReloadDebounceMs,
    );

    return () => {
      window.clearTimeout(settleTimeoutId);
    };
  }, [filterState, isSelectionSettling]);

  // Keep the shared selection in the current history entry so Back still leaves the area.
  useLayoutEffect(() => {
    if (filterState === null || filterArea === null) {
      return;
    }

    const filterSearchParams = toAnalyticsFilterSearchParams(filterState);
    const currentSearchParams = new URLSearchParams(window.location.search);
    const searchParams = buildAreaSearchParams(route, filterSearchParams, currentSearchParams);
    const nextSearch = `?${searchParams}`;
    if (nextSearch === window.location.search) {
      return;
    }

    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${nextSearch}${window.location.hash}`,
    );
  }, [filterArea, filterState, route]);

  const retryReportLoad = useCallback((): void => {
    setReportLoadRevision((revision) => revision + 1);
  }, []);

  const retryRangeLookup = useCallback((): void => {
    setRangeLookupRevision((revision) => revision + 1);
  }, []);

  const applyFilters = useCallback((nextFilters: AnalyticsFilterState): boolean => {
    if (filterState === null || filterArea === null || availableRange === null) {
      throw new Error("Cannot apply analytics filters before the filter bar is initialized.");
    }
    const validationError = validateRequestedRanges(nextFilters, availableRange);
    if (validationError !== null) {
      setDateRangeError(validationError);
      return false;
    }

    setDateRangeError("");
    setIsSelectionSettling(true);
    const filters = normalizeAnalyticsFilterState(nextFilters);
    setFilterSelection((current) => {
      if (current.filters === null) throw new Error("Cannot apply analytics filters before they are initialized.");
      const bounds = current.rangeLookup.status === "ready" ? current.rangeLookup.availableRange : availableRange;
      const dates = applyAnalyticsDateRangeEdits(current.filters, filterState, filters, availableRange, bounds, filterArea);
      return { ...current, filters: { ...filters, ...dates } };
    });
    return true;
  }, [availableRange, filterArea, filterState]);

  if (appState.status === "loading" || appState.status === "redirecting") {
    return <LoadingState />;
  }

  if (appState.status === "denied") {
    return <DeniedState />;
  }

  if (appState.status === "error") {
    return <ErrorState message={appState.message} />;
  }

  if (route.kind === "notFound") {
    return <NotFoundPage pathname={route.pathname} onNavigate={navigateToPath} />;
  }

  if (route.kind === "users") {
    return (
      <UsersPage
        config={appState.config}
        adminEmail={appState.session.email}
        onNavigate={navigateToPath}
        onListPathChange={setUsersListPath}
        onTerminalAdminError={handleTerminalAdminError}
      />
    );
  }

  if (route.kind === "user" || route.kind === "userChat") {
    return (
      <UserPage
        key={route.userId}
        config={appState.config}
        adminEmail={appState.session.email}
        userId={route.userId}
        tab={route.kind === "user" ? route.tab : "chats"}
        openChatSessionId={route.kind === "userChat" ? route.sessionId : null}
        usersListPath={usersListPath}
        onNavigate={navigateToPath}
        onTerminalAdminError={handleTerminalAdminError}
      />
    );
  }

  if (route.kind === "events") {
    return (
      <EventsPage
        config={appState.config}
        adminEmail={appState.session.email}
        onNavigate={navigateToPath}
        onListPathChange={setEventsListPath}
        onTerminalAdminError={handleTerminalAdminError}
      />
    );
  }

  if (route.kind === "event") {
    return (
      <EventPage
        key={route.eventId}
        config={appState.config}
        adminEmail={appState.session.email}
        eventId={route.eventId}
        eventsListPath={eventsListPath}
        onNavigate={navigateToPath}
        onTerminalAdminError={handleTerminalAdminError}
      />
    );
  }

  if (route.kind === "chartAnnotations") {
    return (
      <ChartAnnotationsPage
        config={appState.config}
        adminEmail={appState.session.email}
        annotations={chartAnnotations}
        onNavigate={navigateToPath}
        onTerminalAdminError={handleTerminalAdminError}
      />
    );
  }

  return (
    <ChartAnnotationsContext.Provider value={chartAnnotations.state}>
      <AdminDashboard
        route={route}
        onMcpSearchChange={props.onMcpSearchChange}
        onNavigate={navigateToPath}
        config={appState.config}
        adminEmail={appState.session.email}
        reportState={reportState}
        loadFilterOptions={loadFilterOptions}
        cachedOptions={getCachedOptions(loadedFilterOptions, filterState?.dateRange ?? null)}
        rangeLookup={rangeLookup}
        availableRange={availableRange}
        filters={filterState}
        isSelectionSettling={isSelectionSettling}
        dateRangeError={dateRangeError}
        onReportRetry={retryReportLoad}
        onRangeLookupRetry={retryRangeLookup}
        chartAnnotationsError={chartAnnotations.state.status === "error" ? chartAnnotations.state.message : null}
        onChartAnnotationsRetry={chartAnnotations.retry}
        onFiltersChange={applyFilters}
        onTerminalAdminError={handleTerminalAdminError}
      />
    </ChartAnnotationsContext.Provider>
  );
}
