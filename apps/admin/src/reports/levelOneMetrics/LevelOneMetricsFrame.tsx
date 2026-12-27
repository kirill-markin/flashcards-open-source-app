import { useMemo, useState, type JSX, type ReactNode } from "react";
import type { AdminAppConfig } from "../../config";
import { getUserColorScale } from "../../dashboard/userColors";
import { AnalyticsFilterBar } from "../../filters/AnalyticsFilterBar";
import { isSameDateRange } from "../../filters/analyticsDateRanges";
import {
  analyticsFilterFieldsByArea,
  buildDefaultAnalyticsFilterState,
  getAnalyticsFilterFieldExplanation,
  whoSawUsDatasetAnalyticsFilterFields,
  type AnalyticsDateRange,
  type AnalyticsFilterField,
} from "../../filters/analyticsFilters";
import {
  loadAppVersionFilterOptions,
  noAppStoreProductPageFilterOptions,
  noSiteVisitorFilterOptions,
  type AppStoreProductPageFilterOptions,
  type SiteVisitorFilterOptions,
} from "../../filters/optionsQuery";
import type { LevelOneMetricsSelection } from "./levelOneMetricsUrl";
import { parseReportPeriod, reportPeriodLabels, type ReportPeriod } from "./reportPeriod";
import { useFilterOptionsLookup, type FilterOptionsLookup } from "./useFilterOptionsLookup";
import type { LevelOneMetricsSelectionState } from "./useLevelOneMetricsSelection";

const levelOneMetricsGroupByFieldId = "level-1-metrics-group-by";

const noOptions: ReadonlyArray<never> = [];
const noUserColorScale = getUserColorScale([]);
export const levelOneMetricsDetailFilterFields = analyticsFilterFieldsByArea["level-1-metrics"].filter((field) => field !== "comparisonDateRange");

/**
 * The fields one Level 1 page's bar offers, what its date range means, what its site, App Store and
 * app version fields offer, and how the bar names itself and its `Reset all`.
 */
export type LevelOneMetricsFilterBar = Readonly<{
  fields: ReadonlyArray<AnalyticsFilterField>;
  dateRangeExplanation: string;
  siteOptions: FilterOptionsLookup<SiteVisitorFilterOptions>;
  appStoreOptions: FilterOptionsLookup<AppStoreProductPageFilterOptions>;
  appVersionOptions: FilterOptionsLookup<ReadonlyArray<string>>;
  title: string;
  resetAllLabel: string;
}>;

/** The date range wording of every Level 1 page that counts days. */
export const levelOneMetricsDateRangeExplanation = getAnalyticsFilterFieldExplanation("level-1-metrics", "dateRange");

export const noSiteOptions: FilterOptionsLookup<SiteVisitorFilterOptions> = { status: "ready", options: noSiteVisitorFilterOptions };

/** For every bar that does not offer the App Store fields. */
export const noAppStoreOptions: FilterOptionsLookup<AppStoreProductPageFilterOptions> = {
  status: "ready",
  options: noAppStoreProductPageFilterOptions,
};

/** For every bar that does not offer the app version field. */
export const noAppVersionOptions: FilterOptionsLookup<ReadonlyArray<string>> = { status: "ready", options: noOptions };

type VersionRanges = readonly [AnalyticsDateRange | null, AnalyticsDateRange | null];

function useVersionRanges(primary: AnalyticsDateRange, comparison: AnalyticsDateRange | null): VersionRanges {
  // Keep each distinct range on the same hook even when the primary moves onto or off the comparison.
  const distinct = isSameDateRange(primary, comparison) ? null : comparison;
  const [ranges, setRanges] = useState<VersionRanges>([primary, distinct]);
  const swap = isSameDateRange(primary, ranges[1]) || (distinct !== null && isSameDateRange(distinct, ranges[0]));
  const [first, second] = swap ? [distinct, primary] : [primary, distinct];
  const nextFirst = isSameDateRange(first, ranges[0]) ? ranges[0] : first;
  const nextSecond = isSameDateRange(second, ranges[1]) ? ranges[1] : second;
  if (nextFirst !== ranges[0] || nextSecond !== ranges[1]) setRanges([nextFirst, nextSecond]);
  return ranges;
}

function useVersionOptions(
  config: AdminAppConfig,
  range: AnalyticsDateRange | null,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): FilterOptionsLookup<ReadonlyArray<string>> {
  const lookup = useFilterOptionsLookup(
    config,
    range,
    loadAppVersionFilterOptions,
    "Unexpected app version filter options error.",
    onTerminalAdminError,
  );
  return range === null ? noAppVersionOptions : lookup;
}

function mergeVersionOptions(
  first: FilterOptionsLookup<ReadonlyArray<string>>,
  second: FilterOptionsLookup<ReadonlyArray<string>>,
): FilterOptionsLookup<ReadonlyArray<string>> {
  if (first.status === "error" && second.status === "error") {
    return { ...first, retry: () => { first.retry(); second.retry(); } };
  }
  if (first.status === "error") return first;
  if (second.status === "error") return second;
  if (first.status === "loading" || second.status === "loading") return { status: "loading" };
  if (first.options.length === 0) return second;
  if (second.options.length === 0) return first;
  const options = [...new Set([...first.options, ...second.options])]
    .sort((left, right) => right.localeCompare(left, "en", { numeric: true }));
  return { status: "ready", options };
}

/** The bar of the main page and charted Details pages, with app versions from the displayed ranges. */
export function useLevelOneMetricsFilterBar(
  config: AdminAppConfig,
  dateRange: AnalyticsDateRange,
  comparisonDateRange: AnalyticsDateRange | null,
  fields: ReadonlyArray<AnalyticsFilterField>,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): LevelOneMetricsFilterBar {
  const offersAppVersions = fields.includes("appVersions");
  const [first, second] = useVersionRanges(dateRange, comparisonDateRange);
  const firstOptions = useVersionOptions(config, offersAppVersions ? first : null, onTerminalAdminError);
  const secondOptions = useVersionOptions(config, offersAppVersions ? second : null, onTerminalAdminError);
  return useMemo(() => ({
    fields,
    dateRangeExplanation: levelOneMetricsDateRangeExplanation,
    siteOptions: noSiteOptions,
    appStoreOptions: noAppStoreOptions,
    appVersionOptions: mergeVersionOptions(firstOptions, secondOptions),
    title: "Filters",
    resetAllLabel: "Reset the Level 1 metrics filters",
  }), [firstOptions, secondOptions, fields]);
}

export const levelOneMetricsDateRangeFilterBar: LevelOneMetricsFilterBar = {
  fields: whoSawUsDatasetAnalyticsFilterFields,
  dateRangeExplanation: levelOneMetricsDateRangeExplanation,
  siteOptions: noSiteOptions,
  appStoreOptions: noAppStoreOptions,
  appVersionOptions: noAppVersionOptions,
  title: "Date range",
  resetAllLabel: "Reset the Level 1 metrics date range",
};

export function FilterOptionsError<Options>(props: Readonly<{ lookup: FilterOptionsLookup<Options> }>): JSX.Element | null {
  if (props.lookup.status !== "error") return null;
  return (
    <div className="report-state report-state-error" role="alert">
      <strong>The filter options failed to load.</strong>
      <span>{props.lookup.message}</span>
      <button className="filter-button" type="button" onClick={props.lookup.retry}>Retry</button>
    </div>
  );
}

export function LevelOneMetricsFrame(
  props: Readonly<{
    selectionState: LevelOneMetricsSelectionState;
    filterBar: LevelOneMetricsFilterBar;
    /**
     * What the page's Group by offers. A selected period it does not offer shows, and reaches
     * `renderCharts`, as the first one, and stays in the URL so the other Level 1 pages keep it.
     */
    groupByPeriods: readonly [ReportPeriod, ...ReadonlyArray<ReportPeriod>] | null;
    onNavigate: (path: string) => void;
    renderCharts: (selection: LevelOneMetricsSelection, search: string) => ReactNode;
  }>,
): JSX.Element {
  const selectionState = props.selectionState;
  const selection = selectionState.selection;
  const groupByPeriods = props.groupByPeriods;
  const shownPeriod = groupByPeriods === null || groupByPeriods.includes(selection.period) ? selection.period : groupByPeriods[0];
  const shownSelection = useMemo(
    () => (shownPeriod === selection.period ? selection : { ...selection, period: shownPeriod }),
    [selection, shownPeriod],
  );
  const rangeLookup = selectionState.rangeLookup;
  const dateRange = selectionState.selection.dateRange;
  const comparisonDateRange = selectionState.selection.comparisonDateRange;
  const eventPlatforms = selectionState.selection.eventPlatforms;
  const eventDeviceTypes = selectionState.selection.eventDeviceTypes;
  const appVersions = selectionState.selection.appVersions;
  const studyModes = selectionState.studyModes;
  const siteFilters = selectionState.selection.siteFilters;
  const appStoreFilters = selectionState.selection.appStoreFilters;
  const siteOptions = props.filterBar.siteOptions;
  const appStoreOptions = props.filterBar.appStoreOptions;
  const appVersionOptions = props.filterBar.appVersionOptions;
  // The platform, device, version, site and App Store filters ride along on every page, so a page
  // that does not offer them keeps them.
  const filters = useMemo(
    () => ({ ...buildDefaultAnalyticsFilterState(dateRange), comparisonDateRange, eventPlatforms, eventDeviceTypes, appVersions, studyModes, ...siteFilters, ...appStoreFilters }),
    [dateRange, comparisonDateRange, eventPlatforms, eventDeviceTypes, appVersions, studyModes, siteFilters, appStoreFilters],
  );

  return (
    <>
      <AnalyticsFilterBar
        area="level-1-metrics"
        dateRangeExplanation={props.filterBar.dateRangeExplanation}
        fields={props.filterBar.fields}
        title={props.filterBar.title}
        headingLevel={2}
        headingId="level-1-metrics-filters-title"
        resetAllLabel={props.filterBar.resetAllLabel}
        availableRange={selectionState.availableRange}
        rangeStatus={rangeLookup.status}
        defaultRange={selectionState.defaultRange}
        filters={filters}
        userOptions={noOptions}
        connectionCountryOptions={noOptions}
        appUiLanguageOptions={noOptions}
        appVersionOptions={appVersionOptions.status === "ready" ? appVersionOptions.options : noOptions}
        catalogDeckOptions={noOptions}
        catalogPlacementOptions={noOptions}
        catalogSourceOptions={noOptions}
        catalogDeviceCategoryOptions={noOptions}
        catalogClickBrowserLanguageOptions={noOptions}
        siteVisitorOptions={siteOptions.status === "ready" ? siteOptions.options : noSiteVisitorFilterOptions}
        appStoreProductPageOptions={appStoreOptions.status === "ready" ? appStoreOptions.options : noAppStoreProductPageFilterOptions}
        optionLookups={{
          appVersions: appVersionOptions,
          siteCountries: siteOptions,
          siteBrowserLanguages: siteOptions,
          sitePageKinds: siteOptions,
          appStoreTerritories: appStoreOptions,
          appStoreDevices: appStoreOptions,
          appStoreSourceTypes: appStoreOptions,
        }}
        isReportLoading={false}
        dateRangeError={selectionState.dateRangeError}
        userColorScale={noUserColorScale}
        onFiltersChange={selectionState.applyFilters}
        onNavigate={props.onNavigate}
      />

      {rangeLookup.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>The Level 1 date range failed to load.</strong>
          <span>{rangeLookup.message}</span>
          <button
            className="filter-button"
            type="button"
            onClick={selectionState.retryRangeLoad}
          >Retry</button>
        </div>
      ) : null}

      <FilterOptionsError lookup={siteOptions} />
      <FilterOptionsError lookup={appStoreOptions} />
      <FilterOptionsError lookup={appVersionOptions} />

      {groupByPeriods === null ? null : <div className="funnel-group-by-row">
        <div className="funnel-group-by">
          <label htmlFor={levelOneMetricsGroupByFieldId}>Group by</label>
          <select
            id={levelOneMetricsGroupByFieldId}
            className="funnel-group-by-select"
            data-testid={levelOneMetricsGroupByFieldId}
            value={shownPeriod}
            onChange={(event) => selectionState.setPeriod(parseReportPeriod(event.target.value))}
          >
            {groupByPeriods.map((option) => (
              <option key={option} value={option}>{reportPeriodLabels[option]}</option>
            ))}
          </select>
        </div>
      </div>}

      {props.renderCharts(shownSelection, selectionState.search)}
    </>
  );
}
