import { useCallback, useMemo, type JSX } from "react";
import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { getUserPath } from "../../routing";
import { BreakdownChartSection, BreakdownSection } from "../levelOneMetrics/BreakdownSection";
import type { BreakdownReport, BreakdownReportLoader } from "../levelOneMetrics/breakdownReport";
import type { StudyMode } from "../levelOneMetrics/levelOneMetricsUrl";
import { showPlatform } from "../levelOneMetrics/PeopleBreakdownSections";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange, type ReportRangeLoadState } from "../levelOneMetrics/useReportRange";
import { loadReviewEventsByDeviceReport } from "./deviceBreakdownQuery";
import { loadReviewEventsByPlatformReport } from "./reviewEventsBreakdownQuery";
import { isNamedPerson, loadStudyEventsByPersonReports } from "./studyEventsByPersonQuery";

const showValue = (value: string): string => value;
const personChartModes = [
  { key: "review", label: "Review" },
  { key: "practice", label: "Practice" },
] as const;

const getPersonPath = (value: string): string | null => (isNamedPerson(value) ? getUserPath(value, "activity") : null);

const reviewEventsCount = <li>Every answered review of the Who studied people, with any rating, so a person adds each of their reviews to a bar, not one point.</li>;

const reviewHistoryRule = <li>A bar that starts before retained history is unavailable.</li>;

const studyEventRules = <>
  <li>The Platform and Device filters keep answers on the selected platforms and device classes. Unresolved means no resolved platform. Unknown means no recorded device class.</li>
  <li>The App version filter keeps a person’s answers in a bar when their last app open in it, on a selected platform and device, has a selected version.</li>
  <li>The shared actor exclusions apply, and only credentialed rows count. Guests merged into one account count as one person. Edge bars hold only the selected days. The bar holding today is in progress.</li>
  <li>Later offline syncs can revise past bars.</li>
</>;

export function WhoStudiedReviewEventSections(props: Readonly<{
  mode: StudyMode;
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, onTerminalAdminError } = props;
  const loadByPerson = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadStudyEventsByPersonReports(config, range, period, eventPlatforms, eventDeviceTypes, appVersions, signal),
  [config, period, eventPlatforms, eventDeviceTypes, appVersions]);
  const { state, retry } = useReportRange(config, dateRange, "Study events by person", loadByPerson, onTerminalAdminError);
  const personCharts = useMemo(() => personChartModes.map(({ key, label }) => ({
    key,
    label,
    state: state.status === "ready" ? { status: "ready", report: state.report[key] } : state,
  } satisfies Readonly<{ key: string; label: string; state: ReportRangeLoadState<BreakdownReport> }>)), [state]);
  const loadByPlatform = useMemo((): BreakdownReportLoader => (config, dateRange, period, signal) => (
    loadReviewEventsByPlatformReport(config, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, signal)
  ), [eventPlatforms, eventDeviceTypes, appVersions]);
  const loadByDevice = useMemo((): BreakdownReportLoader => (config, dateRange, period, signal) => (
    loadReviewEventsByDeviceReport(config, dateRange, period, eventPlatforms, eventDeviceTypes, appVersions, signal)
  ), [eventPlatforms, eventDeviceTypes, appVersions]);
  return (
    <>
      <div className="level-1-metrics-grid who-studied-person-events-grid">
        {personCharts.map(({ key, label, state: chartState }) => (
          <BreakdownChartSection
            key={key}
            period={period}
            title={`${label} events by person`}
            testId={`who-studied-${key}-events-by-person-section`}
            explanationId={`who-studied-${key}-events-by-person-explanation`}
            explanation={<>
              <li>Each saved {label} answer of any rating counts as one event.</li>
              <li>The five people with the most {label} answers over the available bars get their own colour. The key shows their email or (no email) and the start of their id, with a link to their Activity. Everyone else is summed into Other.</li>
              {studyEventRules}
              {key === "practice"
                ? <li>The first bar counts from the first recorded Practice answer. Earlier bars are unavailable.</li>
                : reviewHistoryRule}
            </>}
            countLabel={`${label} events`}
            unavailableBarText={key === "practice"
              ? "Unavailable: before retained Practice history."
              : "Unavailable: retained source history does not cover all of its days."}
            noAvailableBarText="Retained source history does not cover this range."
            load={{ state: chartState, retry }}
            formatValue={showValue}
            buildExtraNotes={null}
            keyLink={{ getPath: getPersonPath, onNavigate: props.onNavigate }}
          />
        ))}
      </div>
      <BreakdownSection
        config={props.config}
        dateRange={props.dateRange}
        period={props.period}
        onTerminalAdminError={props.onTerminalAdminError}
        title="Review events by platform"
        testId="who-studied-review-events-by-platform-section"
        explanationId="who-studied-review-events-by-platform-explanation"
        explanation={<>
          {reviewEventsCount}
          <li>Each review counts under its own platform, as the server resolved it from the device or agent connection that stored it. The five platforms with the most reviews over the available bars get their own colour; the rest are summed into Other. A missing platform is Unknown and ranks like any other.</li>
          {studyEventRules}
          {reviewHistoryRule}
        </>}
        countLabel="Review events"
        unavailableBarText="Unavailable: retained source history does not cover all of its days."
        noAvailableBarText="Retained source history does not cover this range."
        loadReport={loadByPlatform}
        formatValue={showPlatform}
        buildExtraNotes={null}
        keyLink={null}
      />
      <BreakdownSection
        config={props.config}
        dateRange={props.dateRange}
        period={props.period}
        onTerminalAdminError={props.onTerminalAdminError}
        title="Review events by device"
        testId="who-studied-review-events-by-device-section"
        explanationId="who-studied-review-events-by-device-explanation"
        explanation={<>
          <li>Each review recorded on a native device or in a browser counts once under its own device category, whatever its rating.</li>
          <li>Unknown includes native reviews with missing or unsupported device details. Web · Unknown device covers browser reviews with missing or unsupported device class.</li>
          {studyEventRules}
          {reviewHistoryRule}
        </>}
        countLabel="Review events"
        unavailableBarText="Unavailable: retained source history does not cover all of its days."
        noAvailableBarText="Retained source history does not cover this range."
        loadReport={loadByDevice}
        formatValue={showValue}
        buildExtraNotes={null}
        keyLink={null}
        showDataTable
      />
    </>
  );
}
