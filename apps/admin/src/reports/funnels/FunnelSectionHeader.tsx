import { useState, type JSX } from "react";
import { ExplanationTip, WarningTip, type TipOpenControl } from "../../explanations/ExplanationTip";
import { findFunnelDetail, getFunnelDetailsPath } from "../../routing";
import { LevelOneMetricDetailsButton, type LevelOneMetricDetailsLink } from "../levelOneMetrics/LevelOneMetricDetailsLink";
import { FunnelsLink } from "./FunnelsLink";
import type { FunnelWarning } from "./funnelWarnings";

const detailsButtonClassName = "filter-button filter-button-compact level-1-metric-details-link";

export function FunnelSectionHeader(
  props: Readonly<{
    funnelId: string;
    title: string;
    warnings: ReadonlyArray<FunnelWarning>;
    explanation?: string;
    onDetailsNavigate: ((path: string) => void) | null;
    levelOneDetailsLink?: LevelOneMetricDetailsLink;
  }>,
): JSX.Element {
  const funnelDetail = findFunnelDetail(props.funnelId);
  const testId = `funnel-${props.funnelId}-details-button`;
  const explanationId = `funnel-${props.funnelId}-explanation`;
  const [openTipId, setOpenTipId] = useState<string | null>(null);
  const getTipOpenControl = (tipId: string): TipOpenControl => ({
    isOpen: openTipId === tipId,
    onOpenChange: (isOpen) => setOpenTipId((current) => (
      isOpen ? tipId : current === tipId ? null : current
    )),
  });

  return (
    <header className="dashboard-section-header level-1-metric-section-header">
      <div className="explained-heading-row funnel-heading-row">
        <h2>{props.title}</h2>
        {props.explanation === undefined ? null : (
          <ExplanationTip
            label={`How ${props.title} is counted`}
            explanationId={explanationId}
            openControl={getTipOpenControl(explanationId)}
          >{props.explanation}</ExplanationTip>
        )}
        {props.warnings.map((warning) => {
          const warningId = `funnel-${props.funnelId}-${warning.id}-warning`;
          return (
            <WarningTip
              key={warning.id}
              label={`${props.title} data warning: ${warning.label}`}
              explanationId={warningId}
              {...getTipOpenControl(warningId)}
            >{warning.text}</WarningTip>
          );
        })}
      </div>
      {props.levelOneDetailsLink !== undefined ? <LevelOneMetricDetailsButton link={props.levelOneDetailsLink} /> : null}
      {props.onDetailsNavigate !== null && funnelDetail !== undefined ? (
        <FunnelsLink
          className={detailsButtonClassName}
          path={getFunnelDetailsPath(funnelDetail)}
          testId={testId}
          onNavigate={props.onDetailsNavigate}
        >Details</FunnelsLink>
      ) : null}
      {/* The hint sits on a wrapper, because some browsers show no tooltip for a disabled control. */}
      {props.onDetailsNavigate !== null && funnelDetail === undefined ? (
        <span title="Coming soon">
          <button className={detailsButtonClassName} type="button" data-testid={testId} disabled>Details</button>
        </span>
      ) : null}
    </header>
  );
}
