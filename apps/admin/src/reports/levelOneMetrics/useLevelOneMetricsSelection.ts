import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AdminAppConfig } from "../../config";
import {
  applyAnalyticsDateRangeEdits,
  buildAnalyticsAreaDefaultDateRange,
  reconcileAnalyticsDateRanges,
  validateRequestedRanges,
} from "../../filters/analyticsDateRanges";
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
  buildProvisionalAvailableRange,
  normalizeAppStoreProductPageFilterState,
  normalizeAppVersions,
  normalizeEventDeviceTypes,
  normalizeEventPlatforms,
  normalizeSiteVisitorFilterState,
} from "../../filters/analyticsFiltersUrl";
import type { LevelOneMetricDetail } from "../../routing";
import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "../firstLaunchFunnel/firstLaunchFunnelAnchor";
import { parseFunnelAnchorStepId, subscribeToFunnelAnchorChanges } from "../funnels/funnelAnchorUrl";
import { todayUtcCalendarDate } from "../reportValues";
import {
  buildLevelOneMetricsSearch,
  parseLevelOneMetricsSelection,
  readStudyModes,
  withStudyMode,
  type LevelOneMetricsSelection,
} from "./levelOneMetricsUrl";
import { loadLevelOneMetricsAvailableRange } from "./query";
import type { ReportPeriod } from "./reportPeriod";

type LevelOneMetricsRangeLookup =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; availableRange: AnalyticsDateRange; defaultRange: AnalyticsDateRange }>;

export type LevelOneMetricsSelectionState = Readonly<{
  /** Provisional until the range lookup returns; the charts start on it at once. */
  selection: LevelOneMetricsSelection;
  studyModes: ReadonlyArray<StudyModeOption>;
  rangeLookup: LevelOneMetricsRangeLookup;
  availableRange: AnalyticsDateRange;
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
  availableRange: AnalyticsDateRange;
  defaultRange: AnalyticsDateRange;
  selection: LevelOneMetricsSelection;
}>;

function buildProvisionalSelection(): ProvisionalLevelOneMetricsSelection {
  const params = new URLSearchParams(window.location.search);
  const availableRange = buildProvisionalAvailableRange(params, todayUtcCalendarDate(new Date()));
  const defaultRange = buildAnalyticsAreaDefaultDateRange("level-1-metrics", availableRange);
  return {
    availableRange,
    defaultRange,
    selection: parseLevelOneMetricsSelection(params, availableRange, defaultRange),
  };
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

export function useLevelOneMetricsSelection(
  config: AdminAppConfig,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
  metric?: LevelOneMetricDetail,
): LevelOneMetricsSelectionState {
  const [provisional] = useState<ProvisionalLevelOneMetricsSelection>(buildProvisionalSelection);
  const [{ selection, rangeLookup }, setSelectionState] = useState<Readonly<{
    selection: LevelOneMetricsSelection;
    rangeLookup: LevelOneMetricsRangeLookup;
  }>>({ selection: provisional.selection, rangeLookup: { status: "loading" } });
  const [rangeLoadRevision, setRangeLoadRevision] = useState<number>(0);
  const [dateRangeError, setDateRangeError] = useState<string>("");
  const [studyModes, setStudyModes] = useState(() => (
    metric === "who-studied" ? readStudyModes(new URLSearchParams(window.location.search)) : studyModeOptions
  ));

  useEffect(() => {
    let cancelled = false;
    setSelectionState((current) => ({ ...current, rangeLookup: { status: "loading" } }));
    const abortController = new AbortController();
    void loadLevelOneMetricsAvailableRange(config, abortController.signal).then((availableRange) => {
      if (cancelled) return;
      const defaultRange = buildAnalyticsAreaDefaultDateRange("level-1-metrics", availableRange);
      setSelectionState((current) => ({
        rangeLookup: { status: "ready", availableRange, defaultRange },
        selection: reconcileAnalyticsDateRanges(current.selection, provisional.availableRange, availableRange, "level-1-metrics"),
      }));
    }).catch((error: unknown) => {
      if (cancelled || onTerminalAdminError(error, config)) return;
      setSelectionState((current) => ({
        ...current,
        rangeLookup: {
          status: "error",
          message: error instanceof Error ? error.message : "Unexpected Level 1 metrics range error.",
        },
      }));
    });
    return () => { cancelled = true; abortController.abort(); };
  }, [config, onTerminalAdminError, provisional, rangeLoadRevision]);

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

  const availableRange = rangeLookup.status === "ready" ? rangeLookup.availableRange : provisional.availableRange;

  const setSelection = useCallback((
    update: (current: LevelOneMetricsSelection, bounds: AnalyticsDateRange) => LevelOneMetricsSelection,
  ): void => {
    setSelectionState((current) => {
      const bounds = current.rangeLookup.status === "ready" ? current.rangeLookup.availableRange : provisional.availableRange;
      return { ...current, selection: update(current.selection, bounds) };
    });
  }, [provisional]);

  const applyFilters = useCallback((nextFilters: AnalyticsFilterState): boolean => {
    const validationError = validateRequestedRanges(nextFilters, availableRange);
    if (validationError !== null) {
      setDateRangeError(validationError);
      return false;
    }

    setDateRangeError("");
    setStudyModes(nextFilters.studyModes);
    const eventPlatforms = normalizeEventPlatforms(nextFilters.eventPlatforms);
    const eventDeviceTypes = normalizeEventDeviceTypes(nextFilters.eventDeviceTypes);
    const appVersions = normalizeAppVersions(nextFilters.appVersions);
    const siteFilters = normalizeSiteVisitorFilterState(nextFilters);
    const appStoreFilters = normalizeAppStoreProductPageFilterState(nextFilters);
    // An unchanged filter keeps its object, so the charts it cannot change do not reload.
    setSelection((currentSelection, bounds) => ({
      ...currentSelection,
      ...applyAnalyticsDateRangeEdits(currentSelection, selection, nextFilters, availableRange, bounds, "level-1-metrics"),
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
  }, [availableRange, selection, setSelection]);

  const setPeriod = useCallback((period: ReportPeriod): void => {
    setSelection((currentSelection) => ({ ...currentSelection, period }));
  }, [setSelection]);

  const setAppStoreListing = useCallback((appStoreListing: string): void => {
    setSelection((currentSelection) => ({ ...currentSelection, appStoreListing }));
  }, [setSelection]);

  const retryRangeLoad = useCallback((): void => {
    setRangeLoadRevision((revision) => revision + 1);
  }, []);

  return {
    selection,
    studyModes,
    rangeLookup,
    availableRange,
    defaultRange,
    search,
    dateRangeError,
    applyFilters,
    setPeriod,
    setAppStoreListing,
    retryRangeLoad,
  };
}
