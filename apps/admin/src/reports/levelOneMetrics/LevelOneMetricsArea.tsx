import type { JSX } from "react";
import { productEventDeviceTypes, reviewEventPlatforms } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import { analyticsFilterFieldsByArea, defaultSiteVisitorFilterState } from "../../filters/analyticsFilters";
import { areStringListsEqual } from "../../filters/analyticsFiltersUrl";
import { DefaultFirstLaunchFunnelSection } from "../firstLaunchFunnel/DefaultFirstLaunchFunnelSection";
import { FirstLaunchFunnelSection } from "../firstLaunchFunnel/FirstLaunchFunnelSection";
import { firstLaunchFunnelTitle } from "../firstLaunchFunnel/firstLaunchFunnelTitle";
import { WhoPaidUsOverviewSection } from "../whoPaidUs/WhoPaidUsSection";
import { WhoStudiedSection } from "../whoStudied/WhoStudiedSection";
import { WhoOpenedTheAppSection } from "../whoOpenedTheApp/WhoOpenedTheAppSection";
import { WhoSawUsSection } from "../whoSawUs/WhoSawUsSection";
import { buildLevelOneMetricDetailsLink } from "./LevelOneMetricDetailsLink";
import { LevelOneMetricsFrame, useLevelOneMetricsFilterBar } from "./LevelOneMetricsFrame";
import { buildLevelOneFirstLaunchFilters } from "./levelOneMetricsUrl";
import { reportPeriods } from "./reportPeriod";
import { useLevelOneMetricsSelection } from "./useLevelOneMetricsSelection";

export function LevelOneMetricsArea(
  props: Readonly<{
    config: AdminAppConfig;
    onNavigate: (path: string) => void;
    onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
  }>,
): JSX.Element {
  const selectionState = useLevelOneMetricsSelection(props.config, props.onTerminalAdminError);
  const filterBar = useLevelOneMetricsFilterBar(
    props.config,
    selectionState.selection.dateRange,
    selectionState.selection.comparisonDateRange,
    analyticsFilterFieldsByArea["level-1-metrics"],
    props.onTerminalAdminError,
  );
  const firstLaunchFilters = buildLevelOneFirstLaunchFilters(selectionState.selection);
  const { from, to } = firstLaunchFilters.dateRange;
  const { defaultRange } = selectionState;
  const isDefaultFirstLaunchSelection = from === defaultRange.from && to === defaultRange.to
    && firstLaunchFilters.comparisonDateRange === null
    && areStringListsEqual(firstLaunchFilters.eventPlatforms, reviewEventPlatforms)
    && areStringListsEqual(firstLaunchFilters.eventDeviceTypes, productEventDeviceTypes)
    && firstLaunchFilters.appVersions.length === 0;
  const FirstLaunchSection = isDefaultFirstLaunchSelection ? DefaultFirstLaunchFunnelSection : FirstLaunchFunnelSection;

  return (
    <LevelOneMetricsFrame
      selectionState={selectionState}
      filterBar={{
        ...filterBar,
        dateRangeExplanation: `Counts the selected UTC calendar days, both ends included. The ${firstLaunchFunnelTitle} selects people by their first launch date and follows them for seven days, including after the range ends.`,
      }}
      groupByPeriods={reportPeriods}
      onNavigate={props.onNavigate}
      renderCharts={(selection, search) => (
        <div className="level-1-metrics-grid journeys-overview-grid">
          <div className="journeys-first-launch">
            <FirstLaunchSection
              key={isDefaultFirstLaunchSelection ? `${from}/${to}` : undefined}
              config={props.config}
              filters={firstLaunchFilters}
              isRangeLoading={false}
              onTerminalAdminError={props.onTerminalAdminError}
              onDetailsNavigate={null}
              levelOneDetailsLink={buildLevelOneMetricDetailsLink("first-launch", search, props.onNavigate)}
            />
          </div>
          <WhoPaidUsOverviewSection
            config={props.config}
            dateRange={selection.dateRange}
            comparisonDateRange={selection.comparisonDateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            detailsLink={buildLevelOneMetricDetailsLink("who-paid-us", search, props.onNavigate)}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoStudiedSection
            config={props.config}
            dateRange={selection.dateRange}
            comparisonDateRange={selection.comparisonDateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            detailsLink={buildLevelOneMetricDetailsLink("who-studied", search, props.onNavigate)}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoOpenedTheAppSection
            config={props.config}
            dateRange={selection.dateRange}
            comparisonDateRange={selection.comparisonDateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            detailsLink={buildLevelOneMetricDetailsLink("who-opened-the-app", search, props.onNavigate)}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoSawUsSection
            config={props.config}
            dateRange={selection.dateRange}
            comparisonDateRange={selection.comparisonDateRange}
            period={selection.period}
            series={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            siteFilters={defaultSiteVisitorFilterState}
            detailsLink={buildLevelOneMetricDetailsLink("who-saw-us", search, props.onNavigate)}
            onTerminalAdminError={props.onTerminalAdminError}
          />
        </div>
      )}
    />
  );
}
