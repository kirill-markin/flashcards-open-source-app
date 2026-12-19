import type { JSX } from "react";
import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { DailyNewReturningSection } from "../dailyNewReturning/DailyNewReturningSection";
import type { LevelOneMetricDetailsLink } from "../levelOneMetrics/LevelOneMetricDetailsLink";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { studyActivitySource } from "../levelOneMetrics/meaningfulActivitySql";

export const whoStudiedReportExplanation = <>
  <li>New means the person’s first recorded answer in Review or Practice is on one of the bar’s days. Returning means they first answered earlier. First use reads all retained history across platforms, devices and app versions.</li>
  <li>The Platform and Device filters keep answers on the selected platforms and device classes. Unresolved means no resolved platform. Unknown means no recorded device class. Phone, Tablet and Desktop can include Web answers. Watch answers count as Watch.</li>
  <li>The App version filter keeps a person in a bar when their last app open in it, on a selected platform and device, has a selected version. A person needs an app open in the bar to match.</li>
  <li>The shared actor exclusions apply, and only credentialed rows count. Edge bars hold only the selected days. The bar holding today is shown and in progress; a bar with days before retained history is unavailable, never zero.</li>
  <li>Answer analytics retain anonymized deletion history. Later offline syncs can revise past days.</li>
</>;

export function WhoStudiedSection(props: Readonly<{
  config: AdminAppConfig;
  dateRange: AnalyticsDateRange;
  comparisonDateRange?: AnalyticsDateRange | null;
  period: ReportPeriod;
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>;
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
  appVersions: ReadonlyArray<string>;
  detailsLink: LevelOneMetricDetailsLink | null;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  return (
    <DailyNewReturningSection
      config={props.config}
      dateRange={props.dateRange}
      comparisonDateRange={props.comparisonDateRange}
      period={props.period}
      eventPlatforms={props.eventPlatforms}
      eventDeviceTypes={props.eventDeviceTypes}
      appVersions={props.appVersions}
      onTerminalAdminError={props.onTerminalAdminError}
      detailsLink={props.detailsLink}
      title="Who studied"
      testId="who-studied-section"
      explanationId="who-studied-explanation"
      source={studyActivitySource}
      explanation={<>
        <li>Each bar counts people who saved any rating in Review or Practice during that UTC day, week or month. Neither Later nor Show answer alone counts.</li>
        <li>Each person counts once per bar across both modes, however many answers, days or devices. Guests merged into one account count as one person.</li>
        {whoStudiedReportExplanation}
      </>}
    />
  );
}
