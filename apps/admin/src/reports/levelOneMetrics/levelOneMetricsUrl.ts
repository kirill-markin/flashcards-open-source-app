import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type {
  AnalyticsDateRange,
  AppStoreProductPageFilterState,
  SiteVisitorFilterState,
} from "../../filters/analyticsFilters";
import {
  parseAppStoreProductPageFilterState,
  parseAppVersions,
  parseDateRange,
  parseEventDeviceTypes,
  parseEventPlatforms,
  parseProvisionalDateRange,
  parseSiteVisitorFilterState,
  readSingleParam,
  setAppStoreProductPageFilterParams,
  setAppVersionsParam,
  setDateRangeParams,
  setEventDeviceTypesParam,
  setEventPlatformsParam,
  setSiteVisitorFilterParams,
} from "../../filters/analyticsFiltersUrl";
import type { ReportPeriod } from "./reportPeriod";
import { parseReportPeriodSearchParams, reportPeriodParamName } from "./reportPeriodUrl";

// The Level 1 main and Details pages carry their selection in the same query string, so a shared
// link or a move between them keeps it.

export type LevelOneMetricsSelection = Readonly<{
  dateRange: AnalyticsDateRange;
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
    period: parseReportPeriodSearchParams(searchParams),
    eventPlatforms: parseEventPlatforms(searchParams),
    eventDeviceTypes: parseEventDeviceTypes(searchParams),
    appVersions: parseAppVersions(searchParams),
    siteFilters: parseSiteVisitorFilterState(searchParams),
    appStoreFilters: parseAppStoreProductPageFilterState(searchParams),
    appStoreListing: parseAppStoreListing(searchParams),
  };
}

export function buildLevelOneMetricsSearch(selection: LevelOneMetricsSelection): string {
  const searchParams = new URLSearchParams();
  setDateRangeParams(searchParams, selection.dateRange);
  setEventPlatformsParam(searchParams, selection.eventPlatforms);
  setEventDeviceTypesParam(searchParams, selection.eventDeviceTypes);
  setAppVersionsParam(searchParams, selection.appVersions);
  setSiteVisitorFilterParams(searchParams, selection.siteFilters);
  setAppStoreProductPageFilterParams(searchParams, selection.appStoreFilters);
  searchParams.set(reportPeriodParamName, selection.period);
  if (selection.appStoreListing !== null) {
    searchParams.set(appStoreListingParamName, selection.appStoreListing);
  }
  return `?${searchParams}`;
}
