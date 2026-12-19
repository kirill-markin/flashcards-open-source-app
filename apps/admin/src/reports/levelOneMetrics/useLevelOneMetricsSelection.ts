import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AdminAppConfig } from "../../config";
import {
  studyModeOptions,
  type AnalyticsDateRange,
  type AnalyticsFilterState,
  type AppStoreProductPageFilterState,
  type SiteVisitorFilterState,
  type StudyModeOption,
} from "../../filters/analyticsFilters";
import {
  areStringListsEqual,
  normalizeAppStoreProductPageFilterState,
  normalizeAppVersions,
  normalizeEventDeviceTypes,
  normalizeEventPlatforms,
  normalizeSiteVisitorFilterState,
} from "../../filters/analyticsFiltersUrl";
import type { LevelOneMetricDetail } from "../../routing";
import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "../firstLaunchFunnel/firstLaunchFunnelAnchor";
import { parseFunnelAnchorStepId, subscribeToFunnelAnchorChanges } from "../funnels/funnelAnchorUrl";
import {
  buildLookbackReportRangeEndingOn,
  buildPresetReportRange,
  defaultReportRangePreset,
  todayUtcCalendarDate,
} from "../reportValues";
import {
  buildLevelOneMetricsSearch,
  parseLevelOneMetricsSelection,
  parseProvisionalLevelOneMetricsSelection,
  readStudyModes,
  withStudyMode,
  type LevelOneMetricsSelection,
} from "./levelOneMetricsUrl";
import { loadLevelOneMetricsAvailableRange } from "./query";
import type { ReportPeriod } from "./reportPeriod";

const levelOneMetricsReportLabel = "Level 1 metrics";

type LevelOneMetricsRangeLookup =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; availableRange: AnalyticsDateRange; defaultRange: AnalyticsDateRange }>;

export type LevelOneMetricsSelectionState = Readonly<{
  /** Provisional until the range lookup returns; the charts start on it at once. */
  selection: LevelOneMetricsSelection;
  studyModes: ReadonlyArray<StudyModeOption>;
  rangeLookup: LevelOneMetricsRangeLookup;
  /** The lookup's default once it returns, the browser-computed one until then. */
  defaultRange: AnalyticsDateRange;
  /** The query string the selection is carried in, for links between the Level 1 pages. */
  search: string;
  dateRangeError: string;
  applyFilters: (nextFilters: AnalyticsFilterState) => boolean;
  setPeriod: (period: ReportPeriod) => void;
  setAppStoreListing: (listing: string) => void;
  retryRangeLoad: () => void;
}>;

type ProvisionalLevelOneMetricsSelection = Readonly<{
  openedSearch: string;
  defaultRange: AnalyticsDateRange;
  selection: LevelOneMetricsSelection;
}>;

// The lookup's default is the same lookback anchored on the available range's last day, which is
// always today's UTC date, so it matches this one unless the data starts later than the lookback.
function buildProvisionalSelection(): ProvisionalLevelOneMetricsSelection {
  const openedSearch = window.location.search;
  const todayUtc = todayUtcCalendarDate(new Date());
  const defaultRange = buildLookbackReportRangeEndingOn(
    todayUtc,
    defaultReportRangePreset.lookbackDays,
    levelOneMetricsReportLabel,
  );
  return {
    openedSearch,
    defaultRange,
    selection: parseProvisionalLevelOneMetricsSelection(
      new URLSearchParams(openedSearch),
      todayUtc,
      defaultRange,
    ),
  };
}

function isSameDateRange(left: AnalyticsDateRange | null, right: AnalyticsDateRange | null): boolean {
  return left?.from === right?.from && left?.to === right?.to;
}

function readFirstLaunchStep(): FirstLaunchFunnelStepId | null {
  return parseFunnelAnchorStepId(new URLSearchParams(window.location.search), firstLaunchFunnelAnchor);
}

function isSameSiteFilters(left: SiteVisitorFilterState, right: SiteVisitorFilterState): boolean {
  return areStringListsEqual(left.siteDeviceCategories, right.siteDeviceCategories)
    && areStringListsEqual(left.siteSources, right.siteSources)
    && areStringListsEqual(left.siteCountries, right.siteCountries)
    && areStringListsEqual(left.siteBrowserLanguages, right.siteBrowserLanguages)
    && areStringListsEqual(left.sitePageKinds, right.sitePageKinds);
}

function isSameAppStoreFilters(left: AppStoreProductPageFilterState, right: AppStoreProductPageFilterState): boolean {
  return areStringListsEqual(left.appStoreTerritories, right.appStoreTerritories)
    && areStringListsEqual(left.appStoreDevices, right.appStoreDevices)
    && areStringListsEqual(left.appStoreSourceTypes, right.appStoreSourceTypes);
}

function validateRequestedRange(
  range: AnalyticsDateRange,
  availableRange: AnalyticsDateRange,
): string | null {
  if (range.from > range.to) {
    return "From date must be on or before To date.";
  }

  if (range.from < availableRange.from) {
    return `From date must be on or after ${availableRange.from}.`;
  }

  if (range.to > availableRange.to) {
    return `To date must be on or before ${availableRange.to}.`;
  }

  return null;
}

export function useLevelOneMetricsSelection(
  config: AdminAppConfig,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
  metric?: LevelOneMetricDetail,
): LevelOneMetricsSelectionState {
  const [provisional] = useState<ProvisionalLevelOneMetricsSelection>(buildProvisionalSelection);
  const [selection, setSelection] = useState<LevelOneMetricsSelection>(provisional.selection);
  const [rangeLookup, setRangeLookup] = useState<LevelOneMetricsRangeLookup>({ status: "loading" });
  const [rangeLoadRevision, setRangeLoadRevision] = useState<number>(0);
  const [dateRangeError, setDateRangeError] = useState<string>("");
  const openedSearch = provisional.openedSearch;
  const [studyModes, setStudyModes] = useState(() => (
    metric === "who-studied" ? readStudyModes(new URLSearchParams(openedSearch)) : studyModeOptions
  ));

  useEffect(() => {
    let cancelled = false;
    setRangeLookup({ status: "loading" });
    const abortController = new AbortController();
    void loadLevelOneMetricsAvailableRange(config, abortController.signal).then((availableRange) => {
      if (cancelled) return;
      const defaultRange = buildPresetReportRange(
        defaultReportRangePreset,
        availableRange,
        levelOneMetricsReportLabel,
      );
      // Keep an omitted date distinct from the provisional dates written to the address bar.
      const reconciled = parseLevelOneMetricsSelection(
        new URLSearchParams(openedSearch),
        availableRange,
        defaultRange,
      );
      setRangeLookup({ status: "ready", availableRange, defaultRange });
      // An unchanged range keeps its object, so the charts do not reload.
      setSelection((current) => ({
        ...current,
        dateRange: isSameDateRange(current.dateRange, reconciled.dateRange) ? current.dateRange : reconciled.dateRange,
        comparisonDateRange: isSameDateRange(current.comparisonDateRange, reconciled.comparisonDateRange)
          ? current.comparisonDateRange
          : reconciled.comparisonDateRange,
      }));
    }).catch((error: unknown) => {
      if (cancelled || onTerminalAdminError(error, config)) return;
      setRangeLookup({
        status: "error",
        message: error instanceof Error ? error.message : "Unexpected Level 1 metrics range error.",
      });
    });
    return () => { cancelled = true; abortController.abort(); };
  }, [config, onTerminalAdminError, openedSearch, rangeLoadRevision]);

  const defaultRange = rangeLookup.status === "ready" ? rangeLookup.defaultRange : provisional.defaultRange;
  const firstLaunchStep = useSyncExternalStore(subscribeToFunnelAnchorChanges, readFirstLaunchStep);
  const search = useMemo(
    () => buildLevelOneMetricsSearch(selection, firstLaunchStep),
    [selection, firstLaunchStep],
  );

  useLayoutEffect(() => {
    const pageSearch = withStudyMode(search, studyModes);
    if (pageSearch === window.location.search) {
      return;
    }

    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${pageSearch}${window.location.hash}`,
    );
  }, [search, studyModes]);

  const availableRange = rangeLookup.status === "ready" ? rangeLookup.availableRange : null;

  const { dateRange: selectedDateRange, comparisonDateRange: selectedComparisonRange } = selection;

  // Only a new range is judged against the available range, so a platform, device, version, site or App Store filter
  // applies before the lookup returns too.
  const applyFilters = useCallback((nextFilters: AnalyticsFilterState): boolean => {
    if (isSameDateRange(nextFilters.dateRange, selectedDateRange) === false) {
      if (availableRange === null) {
        return false;
      }

      const validationError = validateRequestedRange(nextFilters.dateRange, availableRange);
      if (validationError !== null) {
        setDateRangeError(validationError);
        return false;
      }
    }
    if (nextFilters.comparisonDateRange !== null
      && !isSameDateRange(nextFilters.comparisonDateRange, selectedComparisonRange)) {
      if (availableRange === null) return false;
      const validationError = validateRequestedRange(nextFilters.comparisonDateRange, availableRange);
      if (validationError !== null) {
        setDateRangeError(`Compare with: ${validationError}`);
        return false;
      }
    }

    setDateRangeError("");
    setStudyModes(nextFilters.studyModes);
    const eventPlatforms = normalizeEventPlatforms(nextFilters.eventPlatforms);
    const eventDeviceTypes = normalizeEventDeviceTypes(nextFilters.eventDeviceTypes);
    const appVersions = normalizeAppVersions(nextFilters.appVersions);
    const siteFilters = normalizeSiteVisitorFilterState(nextFilters);
    const appStoreFilters = normalizeAppStoreProductPageFilterState(nextFilters);
    // An unchanged filter keeps its object, so the charts it cannot change do not reload.
    setSelection((currentSelection) => ({
      ...currentSelection,
      dateRange: isSameDateRange(currentSelection.dateRange, nextFilters.dateRange)
        ? currentSelection.dateRange
        : nextFilters.dateRange,
      comparisonDateRange: isSameDateRange(currentSelection.comparisonDateRange, nextFilters.comparisonDateRange)
        ? currentSelection.comparisonDateRange
        : nextFilters.comparisonDateRange,
      eventPlatforms: areStringListsEqual(currentSelection.eventPlatforms, eventPlatforms)
        ? currentSelection.eventPlatforms
        : eventPlatforms,
      eventDeviceTypes: areStringListsEqual(currentSelection.eventDeviceTypes, eventDeviceTypes)
        ? currentSelection.eventDeviceTypes
        : eventDeviceTypes,
      appVersions: areStringListsEqual(currentSelection.appVersions, appVersions)
        ? currentSelection.appVersions
        : appVersions,
      siteFilters: isSameSiteFilters(currentSelection.siteFilters, siteFilters)
        ? currentSelection.siteFilters
        : siteFilters,
      appStoreFilters: isSameAppStoreFilters(currentSelection.appStoreFilters, appStoreFilters)
        ? currentSelection.appStoreFilters
        : appStoreFilters,
    }));
    return true;
  }, [availableRange, selectedComparisonRange, selectedDateRange]);

  const setPeriod = useCallback((period: ReportPeriod): void => {
    setSelection((currentSelection) => ({ ...currentSelection, period }));
  }, []);

  const setAppStoreListing = useCallback((appStoreListing: string): void => {
    setSelection((currentSelection) => ({ ...currentSelection, appStoreListing }));
  }, []);

  const retryRangeLoad = useCallback((): void => {
    setRangeLoadRevision((revision) => revision + 1);
  }, []);

  return {
    selection,
    studyModes,
    rangeLookup,
    defaultRange,
    search,
    dateRangeError,
    applyFilters,
    setPeriod,
    setAppStoreListing,
    retryRangeLoad,
  };
}
