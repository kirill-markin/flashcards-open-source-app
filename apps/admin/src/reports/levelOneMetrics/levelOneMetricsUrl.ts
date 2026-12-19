import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import {
  buildDefaultAnalyticsFilterState,
  studyModeOptionLabels,
  studyModeOptions,
  type AnalyticsDateRange,
  type AnalyticsFilterState,
  type AppStoreProductPageFilterState,
  type SiteVisitorFilterState,
  type StudyModeOption,
} from "../../filters/analyticsFilters";
import {
  parseAppStoreProductPageFilterState,
  parseAppVersions,
  parseComparisonDateRange,
  parseDateRange,
  parseEventDeviceTypes,
  parseEventPlatforms,
  parseProvisionalComparisonDateRange,
  parseProvisionalDateRange,
  parseSiteVisitorFilterState,
  readSingleParam,
  setAppStoreProductPageFilterParams,
  setAppVersionsParam,
  setComparisonDateRangeParams,
  setDateRangeParams,
  setEventDeviceTypesParam,
  setEventPlatformsParam,
  setSiteVisitorFilterParams,
} from "../../filters/analyticsFiltersUrl";
import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "../firstLaunchFunnel/firstLaunchFunnelAnchor";
import { withFunnelAnchorSearchParams } from "../funnels/funnelAnchorUrl";
import type { ReportPeriod } from "./reportPeriod";
import { parseReportPeriodSearchParams, reportPeriodParamName } from "./reportPeriodUrl";

export const studyModes = ["all", ...studyModeOptions] as const;
export type StudyMode = (typeof studyModes)[number];
export const studyModeLabels: Readonly<Record<StudyMode, string>> = { all: "All", ...studyModeOptionLabels };

const studyModeParamName = "study-mode";

export function readStudyModes(searchParams: URLSearchParams): ReadonlyArray<StudyModeOption> {
  const value = readSingleParam(searchParams, studyModeParamName);
  if (value === "") return [];
  const selected = studyModeOptions.find((mode) => mode === value);
  return selected === undefined ? studyModeOptions : [selected];
}

export function getStudyMode(modes: ReadonlyArray<StudyModeOption>): StudyMode | null {
  if (modes.length === 0) return null;
  return modes.length === 1 ? modes[0] : "all";
}

// Only the Details address carries the mode. Links back to Level 1 keep the shared filters.
export function withStudyMode(search: string, modes: ReadonlyArray<StudyModeOption>): string {
  const mode = getStudyMode(modes);
  if (mode === "all") return search;
  const params = new URLSearchParams(search);
  params.set(studyModeParamName, mode ?? "");
  return `?${params}`;
}

export type LevelOneMetricsSelection = Readonly<{
  dateRange: AnalyticsDateRange;
  comparisonDateRange: AnalyticsDateRange | null;
  period: ReportPeriod;
  /** Applied on the main page and the charted Details pages, and carried by the Who saw us dataset pages. */
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  /** Applied on the Who opened the app and Who studied charts and Details pages, and carried like `eventPlatforms`. */
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  /** Exact versions, `[]` for every version; carried and applied like `eventPlatforms`. */
  appVersions: ReadonlyArray<string>;
  /** Applied on the Web engaged page only, and carried by every Level 1 page so a move keeps them. */
  siteFilters: SiteVisitorFilterState;
  /** Carried by every Level 1 page like `siteFilters`. */
  appStoreFilters: AppStoreProductPageFilterState;
  /** Apple's `page_title` picked on the Product pages page, `null` for its default; carried like `siteFilters`. */
  appStoreListing: string | null;
}>;

const appStoreListingParamName = "app-store-listing";

export function buildLevelOneFirstLaunchFilters(selection: LevelOneMetricsSelection): AnalyticsFilterState {
  const { dateRange, comparisonDateRange, eventPlatforms, eventDeviceTypes, appVersions } = selection;
  return {
    ...buildDefaultAnalyticsFilterState(dateRange),
    comparisonDateRange,
    eventPlatforms,
    eventDeviceTypes,
    appVersions,
  };
}

function parseAppStoreListing(searchParams: URLSearchParams): string | null {
  const listing = readSingleParam(searchParams, appStoreListingParamName);
  return listing === undefined || listing === "" ? null : listing;
}

export function parseLevelOneMetricsSelection(
  searchParams: URLSearchParams,
  availableRange: AnalyticsDateRange,
  defaultRange: AnalyticsDateRange,
): LevelOneMetricsSelection {
  return {
    dateRange: parseDateRange(searchParams, availableRange, defaultRange),
    comparisonDateRange: parseComparisonDateRange(searchParams, availableRange),
    period: parseReportPeriodSearchParams(searchParams),
    eventPlatforms: parseEventPlatforms(searchParams),
    eventDeviceTypes: parseEventDeviceTypes(searchParams),
    appVersions: parseAppVersions(searchParams),
    siteFilters: parseSiteVisitorFilterState(searchParams),
    appStoreFilters: parseAppStoreProductPageFilterState(searchParams),
    appStoreListing: parseAppStoreListing(searchParams),
  };
}

/** The selection the charts start on before the available range is known; see `parseProvisionalDateRange`. */
export function parseProvisionalLevelOneMetricsSelection(
  searchParams: URLSearchParams,
  todayUtc: string,
  provisionalDefaultRange: AnalyticsDateRange,
): LevelOneMetricsSelection {
  return {
    dateRange: parseProvisionalDateRange(searchParams, todayUtc) ?? provisionalDefaultRange,
    comparisonDateRange: parseProvisionalComparisonDateRange(searchParams, todayUtc),
    period: parseReportPeriodSearchParams(searchParams),
    eventPlatforms: parseEventPlatforms(searchParams),
    eventDeviceTypes: parseEventDeviceTypes(searchParams),
    appVersions: parseAppVersions(searchParams),
    siteFilters: parseSiteVisitorFilterState(searchParams),
    appStoreFilters: parseAppStoreProductPageFilterState(searchParams),
    appStoreListing: parseAppStoreListing(searchParams),
  };
}

export function buildLevelOneMetricsSearch(
  selection: LevelOneMetricsSelection,
  firstLaunchStep: FirstLaunchFunnelStepId | null,
): string {
  const searchParams = new URLSearchParams();
  setDateRangeParams(searchParams, selection.dateRange);
  setComparisonDateRangeParams(searchParams, selection.comparisonDateRange);
  setEventPlatformsParam(searchParams, selection.eventPlatforms);
  setEventDeviceTypesParam(searchParams, selection.eventDeviceTypes);
  setAppVersionsParam(searchParams, selection.appVersions);
  setSiteVisitorFilterParams(searchParams, selection.siteFilters);
  setAppStoreProductPageFilterParams(searchParams, selection.appStoreFilters);
  searchParams.set(reportPeriodParamName, selection.period);
  if (selection.appStoreListing !== null) {
    searchParams.set(appStoreListingParamName, selection.appStoreListing);
  }
  return `?${withFunnelAnchorSearchParams(searchParams, firstLaunchFunnelAnchor, firstLaunchStep)}`;
}
