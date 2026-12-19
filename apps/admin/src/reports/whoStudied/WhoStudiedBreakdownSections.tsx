import { useMemo, type JSX } from "react";
import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { BreakdownSection } from "../levelOneMetrics/BreakdownSection";
import type { BreakdownReportLoader } from "../levelOneMetrics/breakdownReport";
import type { StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import { buildPeopleBreakdowns, PeopleBreakdownSections } from "../levelOneMetrics/PeopleBreakdownSections";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { loadWhoStudiedBreakdownReport } from "./breakdownQuery";
import { buildWhoStudiedByDeviceLoader } from "./deviceBreakdownQuery";

const metricTitle = "Who studied";
const showDevice = (value: string): string => value;

const fromLastAppOpen = "This comes from the person’s last app open on a selected platform and device in the same bar. A person who studied there without opening the app appears as Unknown.";

const placements = {
  platform: <li>A person counts once per bar, under the platform of their last saved answer matching the Mode, Platform and Device filters. The server resolves the platform from the device or agent connection that stored the answer.</li>,
  country: <li>A person counts once per bar under the alphabetically first country in their retained connection samples for the whole selection. Samples are kept 90 days and agent requests carry none, so older bars and agent-only people are mostly Unknown.</li>,
  "app-ui-language": <li>A person counts once per bar, under one app interface language. {fromLastAppOpen} An older client sends none.</li>,
  "sign-in-state": <li>A person counts once per bar, under one sign-in state: Guest or Signed in. {fromLastAppOpen} A reconstructed open shows its trust level as stored.</li>,
  "app-version": <li>A person counts once per bar, under one app version. {fromLastAppOpen}</li>,
};

export function WhoStudiedBreakdownSections(props: Readonly<{
  mode: StudyMode;
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const breakdowns = useMemo(() => buildPeopleBreakdowns(
    metricTitle, placements, loadWhoStudiedBreakdownReport.bind(null, props.mode),
  ), [props.mode]);
  const loadDevices = useMemo<BreakdownReportLoader>(() => {
    const load = buildWhoStudiedByDeviceLoader(props.mode);
    return (config, dateRange, period, signal) =>
      load(config, dateRange, period, props.eventPlatforms, props.eventDeviceTypes, props.appVersions, signal);
  }, [props.mode, props.eventPlatforms, props.eventDeviceTypes, props.appVersions]);

  return (
    <PeopleBreakdownSections
      config={props.config}
      dateRange={props.dateRange}
      period={props.period}
      eventPlatforms={props.eventPlatforms}
      eventDeviceTypes={props.eventDeviceTypes}
      appVersions={props.appVersions}
      onTerminalAdminError={props.onTerminalAdminError}
      metricTitle={metricTitle}
      testIdPrefix="who-studied"
      breakdowns={breakdowns}
      deviceSection={(
        <BreakdownSection
          config={props.config}
          dateRange={props.dateRange}
          period={props.period}
          onTerminalAdminError={props.onTerminalAdminError}
          title="Who studied by device"
          testId="who-studied-by-device-section"
          explanationId="who-studied-by-device-explanation"
          explanation={<>
            <li>A person counts once per UTC day, week or month in each native or Web device category where they saved an answer matching the Mode filter. The same person can count in several categories.</li>
            <li>Unknown includes native answers with missing or unsupported device details. Web · Unknown device covers browser answers with missing or unsupported device class.</li>
            <li>The Platform and Device filters apply to each answer. The App version filter keeps a person when their last app open in the same bucket, on a selected platform and device class, has a selected version.</li>
            <li>The shared actor exclusions apply, and only credentialed rows count. Edge bars hold only the selected days. Today’s bucket is in progress. A bucket that starts before the retained history is unavailable.</li>
            <li>Later offline syncs can revise past bars.</li>
          </>}
          countLabel="Unique people"
          unavailableBarText="Unavailable: retained source history does not cover all of its days."
          noAvailableBarText="Retained source history does not cover this range."
          loadReport={loadDevices}
          formatValue={showDevice}
          buildExtraNotes={null}
          keyLink={null}
          chartStyle="grouped"
          showDataTable
        />
      )}
      appVersionFilterNote={<li>The Mode and App version filters narrow these people as they narrow the 1+ answers chart.</li>}
    />
  );
}
