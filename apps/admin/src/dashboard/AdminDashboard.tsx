import { useCallback, useMemo, type JSX } from "react";
import type {
  CatalogInstallsReport,
  ReviewEventsByDateReport,
  ReviewEventsByDateUser,
} from "../adminApi";
import { getPackageColorScale } from "../charts/chartPrimitives";
import { formatDateRangeLabel } from "../charts/formatting";
import type { AdminAppConfig } from "../config";
import { AnalyticsFilterBar } from "../filters/AnalyticsFilterBar";
import { buildAnalyticsAreaDefaultDateRange } from "../filters/analyticsDateRanges";
import {
  analyticsFilterFieldsByArea,
  getAnalyticsFilterFieldExplanation,
  reviewPromptDetailsAnalyticsFilterFields,
  type AnalyticsDateRange,
  type AnalyticsFilterState,
} from "../filters/analyticsFilters";
import {
  isAnalyticsOptionField,
  loadAppVersionFilterOptions,
  noAppStoreProductPageFilterOptions,
  noSiteVisitorFilterOptions,
  type AnalyticsFilterOptions,
  type AnalyticsOptionList,
  type loadAnalyticsFilterOptions,
} from "../filters/optionsQuery";
import { AdminNavigation } from "../navigation/AdminNavigation";
import { AgentActivityArea } from "../reports/agentActivity/AgentActivityArea";
import { AiUsageCohortsSection } from "../reports/aiUsageCohorts/AiUsageCohortsSection";
import { AppStoreProductPagesPage } from "../reports/appStoreProductPages/AppStoreProductPagesPage";
import { AudienceSection } from "../reports/audience/AudienceSection";
import { BrowserChecksSection } from "../reports/browserChecks/BrowserChecksSection";
import type { BrowserChecksReport } from "../reports/browserChecks/query";
import { CatalogInstallsSection } from "../reports/catalogInstalls/CatalogInstallsSection";
import { FunnelDetailsHeader } from "../reports/funnels/FunnelDetailsHeader";
import { FunnelsArea, type FunnelPage } from "../reports/funnels/FunnelsArea";
import type { GeneralReportView } from "../reports/generalReportView";
import { HomeScreenWidgetsSection } from "../reports/homeScreenWidgets/HomeScreenWidgetsSection";
import type { HomeScreenWidgetsReport } from "../reports/homeScreenWidgets/query";
import { LevelOneMetricDetailsPage } from "../reports/levelOneMetrics/LevelOneMetricDetailsPage";
import { LevelOneMetricsArea } from "../reports/levelOneMetrics/LevelOneMetricsArea";
import { FilterOptionsError } from "../reports/levelOneMetrics/LevelOneMetricsFrame";
import { useFilterOptionsLookup } from "../reports/levelOneMetrics/useFilterOptionsLookup";
import { McpArea } from "../reports/mcp/McpArea";
import { PersonalFeedbackSection } from "../reports/personalFeedback/PersonalFeedbackSection";
import type { ReviewEventsByDateRange } from "../reports/reviewEventsByDate/query";
import type { ReviewPromptId } from "../reports/reviewPrompts/reviewPromptDefinitions";
import { ReviewPromptDetailsHeader, ReviewPromptDetailsPage } from "../reports/reviewPrompts/ReviewPromptDetailsPage";
import { ReviewPromptsArea } from "../reports/reviewPrompts/ReviewPromptsArea";
import { SocialConnectionsSection } from "../reports/socialConnections/SocialConnectionsSection";
import { StudyDepthArea } from "../reports/studyDepth/StudyDepthArea";
import { UserPathsArea } from "../reports/userPaths/UserPathsArea";
import { WhoSawUsDatasetPage } from "../reports/whoSawUs/WhoSawUsDatasetPage";
import { getFunnelDetailsArea, isFunnelArea, type AdminRoute, type AnalyticsArea } from "../routing";
import { getStableUserColorDomain, getUserColorScale } from "./userColors";

export type AdminReportsData = Readonly<{
  catalogPackageSlugs: ReadonlyArray<string> | null;
  report: ReviewEventsByDateReport;
  catalogInstallsReport: CatalogInstallsReport;
  homeScreenWidgetsReport: HomeScreenWidgetsReport;
  browserChecksReport: BrowserChecksReport;
}>;

export type AdminReportState =
  | Readonly<{ status: "loading" }>
  | Readonly<{
      status: "error";
      message: string;
      /** A Retry the operator pressed is in flight, so the control says so instead of reading as dead. */
      isRetrying: boolean;
    }>
  | Readonly<{
      status: "ready";
      data: AdminReportsData;
      isReportLoading: boolean;
      /**
       * The failure of a reload that had numbers on screen already. Non-empty is also the record
       * that those numbers answer an older selection than the current one, so it drives both the
       * sticky failure banner and the stale mark on the sections. Only an outcome clears it.
       */
      reloadError: string;
    }>;

/** The available range the date picker is bounded by, looked up once per page load in the background. */
export type AnalyticsRangeLookup =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; availableRange: ReviewEventsByDateRange }>;

const noOptions: ReadonlyArray<never> = [];

/** The app version options of a bar that does not offer the field, so it queries nothing. */
async function loadNoAppVersionOptions(): Promise<ReadonlyArray<string>> {
  return noOptions;
}

type AnalyticsReportSectionsProps = Readonly<{
  activeArea: AnalyticsArea;
  funnelPage: FunnelPage | null;
  /** The prompt whose Details page the Review prompts area shows, or `null` for its table. */
  reviewPromptDetail: ReviewPromptId | null;
  config: AdminAppConfig;
  reportState: AdminReportState;
  loadFilterOptions: typeof loadAnalyticsFilterOptions;
  rangeLookup: AnalyticsRangeLookup;
  cachedOptions: AnalyticsFilterOptions;
  availableRange: ReviewEventsByDateRange;
  filters: AnalyticsFilterState;
  /** A filter change is still inside the reload debounce, so the areas that query on their own wait. */
  isSelectionSettling: boolean;
  dateRangeError: string;
  onReportRetry: () => void;
  onRangeLookupRetry: () => void;
  onFiltersChange: (filters: AnalyticsFilterState) => boolean;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>;

type GeneralReportState = Extract<AdminReportState, { status: "loading" | "ready" }>;

/** Loading while a batch is in flight, so the charts hold placeholders; a failed reload falls back to the last loaded report, marked stale. */
function toGeneralReportView<Report>(
  reportState: GeneralReportState,
  selectReport: (data: AdminReportsData) => Report,
): GeneralReportView<Report> {
  if (reportState.status === "loading") {
    return { status: "loading", lastLoadedReport: null };
  }

  const report = selectReport(reportState.data);
  return reportState.isReportLoading
    ? { status: "loading", lastLoadedReport: report }
    : { status: "ready", report };
}

function GeneralReportSections(
  props: Readonly<{
    reportState: GeneralReportState;
    isLoadingOptions: boolean;
  }>,
): JSX.Element {
  const isReportStale = props.reportState.status === "ready" && props.reportState.reloadError !== "";
  const catalogReport = toGeneralReportView(props.reportState, (loaded) => loaded.catalogInstallsReport);
  const catalogPackageSlugs = props.reportState.status === "ready" ? props.reportState.data.catalogPackageSlugs : null;
  const needsPackageColors = catalogReport.status === "ready" && catalogPackageSlugs === null;

  // From the options rather than the report, so a deck does not change colour because a filter
  // removed another deck.
  const packageColorScale = useMemo(
    () => getPackageColorScale(catalogPackageSlugs ?? noOptions),
    [catalogPackageSlugs],
  );

  return (
    <div className={isReportStale ? "report-sections-stale" : undefined}>
      <CatalogInstallsSection
        filteredReport={needsPackageColors
          ? { status: "loading", lastLoadedReport: catalogReport.report }
          : catalogReport}
        packageColorScale={packageColorScale}
        packageColorsUnavailable={needsPackageColors && !props.isLoadingOptions}
      />

      <SocialConnectionsSection
        filteredReport={toGeneralReportView(props.reportState, (loaded) => loaded.report)}
      />

      <HomeScreenWidgetsSection
        filteredReport={toGeneralReportView(props.reportState, (loaded) => loaded.homeScreenWidgetsReport)}
      />

      <BrowserChecksSection
        filteredReport={toGeneralReportView(props.reportState, (loaded) => loaded.browserChecksReport)}
      />
    </div>
  );
}

function AnalyticsReportSections(props: AnalyticsReportSectionsProps): JSX.Element {
  const reportState = props.reportState;
  // Only General draws the General batch, so only there does its reload drive the bar; every other
  // area queries on its own once the selection settles.
  const usesGeneralReports = props.activeArea === "general";
  const isReportLoading = usesGeneralReports
    ? reportState.status === "loading" || (reportState.status === "ready" && reportState.isReportLoading)
    : props.isSelectionSettling;
  const fields = props.reviewPromptDetail === null
    ? analyticsFilterFieldsByArea[props.activeArea]
    : reviewPromptDetailsAnalyticsFilterFields;
  const offersAppVersions = fields.includes("appVersions");
  // Other filter changes can replace the date object without changing either day.
  const { from, to } = props.filters.dateRange;
  const optionsDateRange = useMemo(() => ({ from, to }), [from, to]);
  const lists: Array<AnalyticsOptionList> = fields.filter(isAnalyticsOptionField);
  if (usesGeneralReports) lists.push("catalogPackageSlugs");
  // Switching between bars with the same lists must not restart an in-flight lookup.
  const optionsKey = lists.join(",");
  const { loadFilterOptions } = props;
  const loadOptions = useCallback((
    config: AdminAppConfig, dateRange: AnalyticsDateRange, signal: AbortSignal,
  ) => loadFilterOptions(config, dateRange, lists, signal), [loadFilterOptions, optionsKey]);
  const optionsLookup = useFilterOptionsLookup(
    props.config,
    optionsDateRange,
    loadOptions,
    "Unexpected analytics filter options error.",
    props.onTerminalAdminError,
  );
  const filterOptions = optionsLookup.status === "ready" ? optionsLookup.options : props.cachedOptions;
  const userOptions: ReadonlyArray<ReviewEventsByDateUser> = filterOptions.users ?? noOptions;
  const appVersionOptions = useFilterOptionsLookup(
    props.config,
    optionsDateRange,
    offersAppVersions ? loadAppVersionFilterOptions : loadNoAppVersionOptions,
    "Unexpected app version filter options error.",
    props.onTerminalAdminError,
  );

  // The user colour domain comes from the range-scoped options rather than from the reports on
  // screen, so a person keeps one colour wherever they appear. The options span every section's
  // users, so no section can ask the shared scale for an id it does not hold.
  const userColorScale = useMemo(
    () => getUserColorScale(getStableUserColorDomain(userOptions)),
    [userOptions],
  );
  // The shared bar offers catalog fields only on the user-scoped areas, which match a person through a
  // completed install and offer what that bridge can reach.
  return (
    <>
      <AnalyticsFilterBar
        area={props.activeArea}
        dateRangeExplanation={getAnalyticsFilterFieldExplanation(props.activeArea, "dateRange")}
        fields={fields}
        title="Filters"
        headingLevel={2}
        headingId="analytics-filters-title"
        resetAllLabel="Reset all filters"
        availableRange={props.availableRange}
        rangeStatus={props.rangeLookup.status}
        defaultRange={buildAnalyticsAreaDefaultDateRange(props.activeArea, props.availableRange)}
        filters={props.filters}
        userOptions={userOptions}
        connectionCountryOptions={filterOptions.connectionCountries ?? noOptions}
        appUiLanguageOptions={filterOptions.appUiLanguages ?? noOptions}
        appVersionOptions={appVersionOptions.status === "ready" ? appVersionOptions.options : noOptions}
        catalogDeckOptions={filterOptions.installedDecks ?? noOptions}
        catalogPlacementOptions={filterOptions.catalogPlacements ?? noOptions}
        catalogSourceOptions={filterOptions.catalogSources ?? noOptions}
        catalogDeviceCategoryOptions={filterOptions.catalogDeviceCategories ?? noOptions}
        catalogClickBrowserLanguageOptions={filterOptions.catalogClickBrowserLanguages ?? noOptions}
        siteVisitorOptions={noSiteVisitorFilterOptions}
        appStoreProductPageOptions={noAppStoreProductPageFilterOptions}
        optionLookups={{
          ...Object.fromEntries(lists.filter((list) => filterOptions[list] === undefined).map((list) => [list, optionsLookup])),
          appVersions: appVersionOptions,
        }}
        isReportLoading={isReportLoading}
        dateRangeError={props.dateRangeError}
        userColorScale={userColorScale}
        onFiltersChange={props.onFiltersChange}
        onNavigate={props.onNavigate}
      />

      {props.rangeLookup.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>The analytics date range failed to load.</strong>
          <span>{props.rangeLookup.message}</span>
          <button
            className="filter-button"
            type="button"
            onClick={props.onRangeLookupRetry}
          >Retry</button>
        </div>
      ) : null}

      <FilterOptionsError lookup={optionsLookup} />
      <FilterOptionsError lookup={appVersionOptions} />

      {usesGeneralReports && reportState.status === "error" ? (
        <div className="report-state report-state-error">
          <strong>Some General reports failed to load.</strong>
          <span>{reportState.message}</span>
          <button
            className="filter-button"
            type="button"
            disabled={reportState.isRetrying}
            onClick={props.onReportRetry}
          >{reportState.isRetrying ? "Retrying…" : "Retry"}</button>
        </div>
      ) : null}

      {usesGeneralReports && reportState.status !== "error" ? <GeneralReportSections
        reportState={reportState}
        isLoadingOptions={optionsLookup.status === "loading"}
      /> : null}

      {usesGeneralReports ? <PersonalFeedbackSection
        key={`${from}/${to}`}
        config={props.config}
        dateRange={props.filters.dateRange}
        isSelectionSettling={props.isSelectionSettling}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {props.funnelPage !== null ? <FunnelsArea
        config={props.config}
        filters={props.filters}
        page={props.funnelPage}
        isReportLoading={props.isSelectionSettling}
        onNavigate={props.onNavigate}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {props.activeArea === "user-paths" ? <UserPathsArea
        config={props.config}
        filters={props.filters}
        isRangeLoading={props.isSelectionSettling}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {props.activeArea === "review-prompts" && props.reviewPromptDetail === null ? <ReviewPromptsArea
        config={props.config}
        filters={props.filters}
        isReportLoading={props.isSelectionSettling}
        onNavigate={props.onNavigate}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {/* Keyed by prompt, so moving between two Details pages starts each card afresh. */}
      {props.reviewPromptDetail === null ? null : <ReviewPromptDetailsPage
        key={props.reviewPromptDetail}
        promptId={props.reviewPromptDetail}
        config={props.config}
        filters={props.filters}
        isRangeLoading={props.isSelectionSettling}
        onTerminalAdminError={props.onTerminalAdminError}
      />}

      {props.activeArea === "study-depth" ? <StudyDepthArea
        config={props.config}
        filters={props.filters}
        isRangeLoading={props.isSelectionSettling}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {props.activeArea === "audience" ? <AudienceSection
        config={props.config}
        filters={props.filters}
        isRangeLoading={props.isSelectionSettling}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {props.activeArea === "agent-activity" ? <AgentActivityArea
        config={props.config}
        filters={props.filters}
        isRangeLoading={props.isSelectionSettling}
        onNavigate={props.onNavigate}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}

      {props.activeArea === "ai-usage" ? <AiUsageCohortsSection
        config={props.config}
        filters={props.filters}
        isRangeLoading={props.isSelectionSettling}
        onTerminalAdminError={props.onTerminalAdminError}
      /> : null}
    </>
  );
}

/**
 * The routes the dashboard shell renders: an analytics area, or a Level 1 Details, Who saw us
 * dataset, App Store Product pages, funnel Details, Retention Details or review prompt Details page
 * under its tab.
 */
export type AdminDashboardRoute = Extract<
  AdminRoute,
  {
    kind:
      | "analyticsArea"
      | "levelOneMetricDetails"
      | "whoSawUsDataset"
      | "appStoreProductPages"
      | "funnelDetails"
      | "retentionDetails"
      | "reviewPromptDetails";
  }
>;

function getActiveArea(route: AdminDashboardRoute): AnalyticsArea {
  switch (route.kind) {
    case "analyticsArea":
      return route.area;
    case "funnelDetails":
      return getFunnelDetailsArea(route.funnelId);
    case "retentionDetails":
      return "journeys";
    case "reviewPromptDetails":
      return "review-prompts";
    case "levelOneMetricDetails":
    case "whoSawUsDataset":
    case "appStoreProductPages":
      return "level-1-metrics";
  }
}

function getFunnelPage(route: AdminDashboardRoute): FunnelPage | null {
  switch (route.kind) {
    case "analyticsArea":
      return isFunnelArea(route.area) ? { kind: "cards", area: route.area } : null;
    case "funnelDetails":
    case "retentionDetails":
      return route;
    case "levelOneMetricDetails":
    case "whoSawUsDataset":
    case "appStoreProductPages":
    case "reviewPromptDetails":
      return null;
  }
}

export function AdminDashboard(
  props: Readonly<{
    route: AdminDashboardRoute;
    onMcpSearchChange: (search: string) => void;
    onNavigate: (path: string) => void;
    config: AdminAppConfig;
    adminEmail: string;
    reportState: AdminReportState;
    loadFilterOptions: typeof loadAnalyticsFilterOptions;
    rangeLookup: AnalyticsRangeLookup;
    /** `null` exactly while `filters` is, before the first analytics area opens. */
    availableRange: ReviewEventsByDateRange | null;
    cachedOptions: AnalyticsFilterOptions;
    filters: AnalyticsFilterState | null;
    isSelectionSettling: boolean;
    dateRangeError: string;
    onReportRetry: () => void;
    onRangeLookupRetry: () => void;
    chartAnnotationsError: string | null;
    onChartAnnotationsRetry: () => void;
    onFiltersChange: (filters: AnalyticsFilterState) => boolean;
    onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
  }>,
): JSX.Element {
  const activeArea = getActiveArea(props.route);
  const funnelPage = getFunnelPage(props.route);
  const reviewPromptDetail = props.route.kind === "reviewPromptDetails" ? props.route.promptId : null;
  const usesGeneralReports = activeArea === "general";
  // The range the numbers on screen were produced with, which lags the selection while a reload runs.
  const appliedRange = usesGeneralReports && props.reportState.status === "ready"
    ? { from: props.reportState.data.report.from, to: props.reportState.data.report.to }
    : null;
  const renderNavigation = (levelOneMetricsSearch: string): JSX.Element => (
    <AdminNavigation
      activePage={activeArea}
      levelOneMetricsSearch={levelOneMetricsSearch}
      onNavigate={props.onNavigate}
    />
  );

  return (
    <main className="shell">
      <section className="hero">
        <div>
          <p className="eyebrow">Admin Analytics</p>
          <h1>Product Analytics</h1>
        </div>
        <div className="hero-meta">
          <span className="hero-badge">Signed in as {props.adminEmail}</span>
          {appliedRange !== null ? <span className="hero-badge">General range {formatDateRangeLabel(appliedRange.from)} to {formatDateRangeLabel(appliedRange.to)}</span> : null}
          <span className="hero-badge">All dates and times in UTC</span>
        </div>
      </section>

      {props.chartAnnotationsError === null ? null : (
        <div className="report-state report-state-error" role="alert">
          <strong>Chart annotations failed to load.</strong><span>{props.chartAnnotationsError}</span>
          <button type="button" className="filter-button" onClick={props.onChartAnnotationsRetry}>Retry annotations</button>
        </div>
      )}

      {/*
        A Details, Who saw us dataset or Product pages page renders the tab row itself, because only it knows the
        selection its Level 1 metrics tab has to carry back. Keyed by metric or dataset, because its
        selection is read from the URL once, so moving between two such pages in history has to
        remount it.
      */}
      {props.route.kind === "levelOneMetricDetails" ? (
        <LevelOneMetricDetailsPage
          key={props.route.metric}
          metric={props.route.metric}
          config={props.config}
          onNavigate={props.onNavigate}
          onTerminalAdminError={props.onTerminalAdminError}
          renderNavigation={renderNavigation}
        />
      ) : null}

      {props.route.kind === "whoSawUsDataset" ? (
        <WhoSawUsDatasetPage
          key={props.route.dataset}
          dataset={props.route.dataset}
          config={props.config}
          onNavigate={props.onNavigate}
          onTerminalAdminError={props.onTerminalAdminError}
          renderNavigation={renderNavigation}
        />
      ) : null}

      {props.route.kind === "appStoreProductPages" ? (
        <AppStoreProductPagesPage
          config={props.config}
          onNavigate={props.onNavigate}
          onTerminalAdminError={props.onTerminalAdminError}
          renderNavigation={renderNavigation}
        />
      ) : null}

      {props.route.kind === "analyticsArea"
        || props.route.kind === "funnelDetails"
        || props.route.kind === "retentionDetails"
        || props.route.kind === "reviewPromptDetails"
        ? renderNavigation("")
        : null}

      {funnelPage === null || funnelPage.kind === "cards"
        ? null
        : <FunnelDetailsHeader page={funnelPage} onNavigate={props.onNavigate} />}
      {reviewPromptDetail === null ? null : <ReviewPromptDetailsHeader promptId={reviewPromptDetail} onNavigate={props.onNavigate} />}

      {props.route.kind === "analyticsArea" && props.route.area === "level-1-metrics" ? (
        <LevelOneMetricsArea
          config={props.config}
          onNavigate={props.onNavigate}
          onTerminalAdminError={props.onTerminalAdminError}
        />
      ) : null}

      {/*
        A reload that fails leaves complete, confidently drawn numbers on screen, so the failure gets
        the one place a filter popover cannot cover and a scroll to the charts cannot leave behind: a
        sticky banner above the filter panel, stacked over the popovers, carrying the Retry the
        operator has to press because nothing retries on its own.
      */}
      {usesGeneralReports && props.reportState.status === "ready" && props.reportState.reloadError !== "" ? (
        <div className="report-reload-banner" role="alert">
          <div className="report-reload-banner-text">
            <strong>Some General reports failed to reload. Charts marked stale show the previous selection.</strong>
            {/* Clamped to three lines in CSS, so a long backend message cannot take over a short
                viewport for as long as the failure stands; `title` keeps the whole text reachable. */}
            <span title={props.reportState.reloadError}>{props.reportState.reloadError}</span>
          </div>
          <button
            className="filter-button"
            type="button"
            disabled={props.reportState.isReportLoading}
            onClick={props.onReportRetry}
          >{props.reportState.isReportLoading ? "Reloading…" : "Retry"}</button>
        </div>
      ) : null}

      {activeArea === "mcp" ? (
        <McpArea
          config={props.config}
          onNavigate={props.onNavigate}
          onSearchChange={props.onMcpSearchChange}
          onTerminalAdminError={props.onTerminalAdminError}
        />
      ) : null}

      {activeArea !== "level-1-metrics" && activeArea !== "mcp" && props.filters !== null && props.availableRange !== null ? (
        <AnalyticsReportSections
          activeArea={activeArea}
          funnelPage={funnelPage}
          reviewPromptDetail={reviewPromptDetail}
          config={props.config}
          reportState={props.reportState}
          loadFilterOptions={props.loadFilterOptions}
          rangeLookup={props.rangeLookup}
          availableRange={props.availableRange}
          cachedOptions={props.cachedOptions}
          filters={props.filters}
          isSelectionSettling={props.isSelectionSettling}
          dateRangeError={props.dateRangeError}
          onReportRetry={props.onReportRetry}
          onRangeLookupRetry={props.onRangeLookupRetry}
          onFiltersChange={props.onFiltersChange}
          onNavigate={props.onNavigate}
          onTerminalAdminError={props.onTerminalAdminError}
        />
      ) : null}
    </main>
  );
}
