import type { JSX } from "react";
import type { FunnelReportProps } from "../funnels/funnelSections";
import {
  FirstLaunchFunnelBreakdownSection,
  buildFirstLaunchFunnelBreakdowns,
  firstLaunchCohortBreakdown,
  type FirstLaunchFunnelBreakdown,
} from "./FirstLaunchFunnelBreakdownSection";
import { FirstLaunchFunnelSection } from "./FirstLaunchFunnelSection";

const journeysBreakdowns = buildFirstLaunchFunnelBreakdowns([
  "platform", "country", "language", "sign-in-state", "app-version",
]);
const levelOneBreakdowns = [
  firstLaunchCohortBreakdown,
  ...buildFirstLaunchFunnelBreakdowns(["platform", "device", "app-version", "country", "language", "sign-in-state"]),
];

function FirstLaunchFunnelDetailsCharts({
  className,
  breakdowns,
  showDropoffHeatmap,
  ...reportProps
}: FunnelReportProps & Readonly<{
  className: string;
  breakdowns: ReadonlyArray<FirstLaunchFunnelBreakdown>;
  showDropoffHeatmap?: boolean;
}>): JSX.Element {
  return (
    <div className={className}>
      <FirstLaunchFunnelSection {...reportProps} onDetailsNavigate={null} showDropoffHeatmap={showDropoffHeatmap} />
      {breakdowns.map((breakdown) => (
        <FirstLaunchFunnelBreakdownSection
          key={breakdown.dimension.id}
          {...reportProps}
          breakdown={breakdown}
          showDropoffHeatmap={showDropoffHeatmap}
        />
      ))}
    </div>
  );
}

export function FirstLaunchFunnelDetailsPage(props: FunnelReportProps): JSX.Element {
  return <FirstLaunchFunnelDetailsCharts {...props} className="level-1-metrics-grid" breakdowns={journeysBreakdowns} />;
}

export function LevelOneFirstLaunchFunnelDetailsPage(props: FunnelReportProps): JSX.Element {
  return (
    <FirstLaunchFunnelDetailsCharts
      {...props}
      className="level-1-metrics-grid level-1-first-launch-details"
      breakdowns={levelOneBreakdowns}
      showDropoffHeatmap
    />
  );
}
