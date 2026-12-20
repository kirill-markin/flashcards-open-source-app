import type { JSX } from "react";
import { analyticsAreaLabels, getAnalyticsAreaPath, getFunnelDetailsArea, type FunnelDetail } from "../../routing";
import { firstLaunchFunnelTitle } from "../firstLaunchFunnel/firstLaunchFunnelTitle";
import { paywallFunnelTitle } from "../paywallFunnel/PaywallFunnelSection";
import { studiedRetentionCurveTitle } from "../retentionCurve/RetentionCurveSections";
import type { FunnelPage } from "./FunnelsArea";
import { FunnelsLink } from "./FunnelsLink";

const funnelDetailTitles: Readonly<Record<FunnelDetail, string>> = {
  "first-launch": firstLaunchFunnelTitle,
  paywall: paywallFunnelTitle,
};

export function FunnelDetailsHeader(
  props: Readonly<{
    page: Exclude<FunnelPage, Readonly<{ kind: "cards" }>>;
    onNavigate: (path: string) => void;
  }>,
): JSX.Element {
  const area = props.page.kind === "retentionDetails" ? "journeys" : getFunnelDetailsArea(props.page.funnelId);
  const title = props.page.kind === "retentionDetails"
    ? studiedRetentionCurveTitle
    : funnelDetailTitles[props.page.funnelId];

  return (
    <header className="level-1-metric-details-header">
      <FunnelsLink
        className="state-link"
        path={getAnalyticsAreaPath(area)}
        testId="funnel-details-back"
        onNavigate={props.onNavigate}
      >← {analyticsAreaLabels[area]}</FunnelsLink>
      <h2 data-testid="funnel-details-title">{title} details</h2>
    </header>
  );
}
