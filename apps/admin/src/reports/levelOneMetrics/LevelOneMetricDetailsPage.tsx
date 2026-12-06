import type { JSX, ReactNode } from "react";
import type { AdminAppConfig } from "../../config";
import { getAnalyticsFilterFieldExplanation } from "../../filters/analyticsFilters";
import { getAnalyticsAreaPath, type LevelOneMetricDetail } from "../../routing";
import { FirstLaunchFunnelDetailsPage } from "../firstLaunchFunnel/FirstLaunchFunnelDetailsPage";
import { firstLaunchFunnelTitle } from "../firstLaunchFunnel/firstLaunchFunnelTitle";
import { WhoOpenedTheAppBreakdownSections } from "../whoOpenedTheApp/WhoOpenedTheAppBreakdownSections";
import { WhoOpenedTheAppSection } from "../whoOpenedTheApp/WhoOpenedTheAppSection";
import { WhoPaidUsBreakdownSections } from "../whoPaidUs/WhoPaidUsBreakdownSections";
import { WhoPaidUsSection } from "../whoPaidUs/WhoPaidUsSection";
import { WhoSawUsDatasetPicker } from "../whoSawUs/WhoSawUsDatasetPicker";
import { WhoStudiedBreakdownSections } from "../whoStudied/WhoStudiedBreakdownSections";
import { WhoStudiedReviewEventSections } from "../whoStudied/WhoStudiedReviewEventSections";
import { WhoStudiedThresholdSections } from "../whoStudied/WhoStudiedThresholdSections";
import { LevelOneMetricDetailsHeader } from "./LevelOneMetricDetailsHeader";
import {
  LevelOneMetricsFrame,
  levelOneMetricsDateRangeFilterBar,
  levelOneMetricsDetailFilterFields,
  useLevelOneMetricsFilterBar,
  type LevelOneMetricsFilterBar,
} from "./LevelOneMetricsFrame";
import { buildLevelOneFirstLaunchFilters, type LevelOneMetricsSelection } from "./levelOneMetricsUrl";
import { reportPeriods } from "./reportPeriod";
import { useLevelOneMetricsSelection } from "./useLevelOneMetricsSelection";

/** Who saw us has a dataset picker instead, because its series come from unrelated sources. */
type ChartedLevelOneMetricDetail = Exclude<LevelOneMetricDetail, "who-saw-us">;

const levelOneMetricDetailLabels: Readonly<Record<ChartedLevelOneMetricDetail, string>> = {
  "first-launch": firstLaunchFunnelTitle,
  "who-opened-the-app": "Who opened the app",
  "who-studied": "Who studied",
  "who-paid-us": "Who paid us",
};

const firstLaunchFilterBar: LevelOneMetricsFilterBar = {
  ...levelOneMetricsDateRangeFilterBar,
  fields: ["dateRange", "comparisonDateRange", "eventPlatforms"],
  dateRangeExplanation: getAnalyticsFilterFieldExplanation("journeys", "dateRange"),
  title: "Filters",
  resetAllLabel: `Reset the ${firstLaunchFunnelTitle} filters`,
};

type LevelOneMetricDetailsPageProps<Metric extends LevelOneMetricDetail> = Readonly<{
  metric: Metric;
  config: AdminAppConfig;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
  /** The admin tab row, given the query string that carries this page's selection. */
  renderNavigation: (levelOneMetricsSearch: string) => ReactNode;
}>;

function renderMetricSections(
  props: LevelOneMetricDetailsPageProps<ChartedLevelOneMetricDetail>,
  selection: LevelOneMetricsSelection,
): JSX.Element {
  switch (props.metric) {
    case "first-launch":
      return (
        <FirstLaunchFunnelDetailsPage
          config={props.config}
          filters={buildLevelOneFirstLaunchFilters(selection)}
          isRangeLoading={false}
          onTerminalAdminError={props.onTerminalAdminError}
        />
      );
    case "who-opened-the-app":
      return (
        <>
          <WhoOpenedTheAppSection
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            detailsLink={null}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoOpenedTheAppBreakdownSections
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            onTerminalAdminError={props.onTerminalAdminError}
          />
        </>
      );
    case "who-studied":
      return (
        <>
          <WhoStudiedThresholdSections
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoStudiedBreakdownSections
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoStudiedReviewEventSections
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            onNavigate={props.onNavigate}
            onTerminalAdminError={props.onTerminalAdminError}
          />
        </>
      );
    case "who-paid-us":
      return (
        <>
          <WhoPaidUsSection
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            eventDeviceTypes={selection.eventDeviceTypes}
            appVersions={selection.appVersions}
            detailsLink={null}
            onTerminalAdminError={props.onTerminalAdminError}
          />
          <WhoPaidUsBreakdownSections
            config={props.config}
            dateRange={selection.dateRange}
            period={selection.period}
            eventPlatforms={selection.eventPlatforms}
            onTerminalAdminError={props.onTerminalAdminError}
          />
        </>
      );
  }
}

function ChartedLevelOneMetricDetailsPage(
  props: LevelOneMetricDetailsPageProps<ChartedLevelOneMetricDetail>,
): JSX.Element {
  const selectionState = useLevelOneMetricsSelection(props.config, props.onTerminalAdminError);
  const filterBar = useLevelOneMetricsFilterBar(
    props.config,
    selectionState.selection.dateRange,
    null,
    props.metric === "first-launch" ? firstLaunchFilterBar.fields : levelOneMetricsDetailFilterFields,
    props.onTerminalAdminError,
  );

  return (
    <>
      {props.renderNavigation(selectionState.search)}

      <LevelOneMetricDetailsHeader
        backPath={`${getAnalyticsAreaPath("level-1-metrics")}${selectionState.search}`}
        backLabel="Level 1 metrics"
        title={`${levelOneMetricDetailLabels[props.metric]} details`}
        onNavigate={props.onNavigate}
      />

      <LevelOneMetricsFrame
        selectionState={selectionState}
        filterBar={props.metric === "first-launch" ? firstLaunchFilterBar : filterBar}
        groupByPeriods={props.metric === "first-launch" ? null : reportPeriods}
        onNavigate={props.onNavigate}
        renderCharts={(selection) => (
          props.metric === "first-launch"
            ? renderMetricSections(props, selection)
            : <div className="level-1-metrics-grid">{renderMetricSections(props, selection)}</div>
        )}
      />
    </>
  );
}

export function LevelOneMetricDetailsPage(props: LevelOneMetricDetailsPageProps<LevelOneMetricDetail>): JSX.Element {
  return props.metric === "who-saw-us" ? (
    <WhoSawUsDatasetPicker onNavigate={props.onNavigate} renderNavigation={props.renderNavigation} />
  ) : (
    <ChartedLevelOneMetricDetailsPage {...props} metric={props.metric} />
  );
}
