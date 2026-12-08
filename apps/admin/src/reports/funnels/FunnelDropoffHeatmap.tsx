import type { JSX } from "react";
import type { FunnelStepGroupBars } from "./funnelStepsRenderer";

const dropoffFormatter = new Intl.NumberFormat("en-US", { style: "percent", maximumSignificantDigits: 3 });

export function FunnelDropoffHeatmap(props: Readonly<{
  chartTitle: string;
  groups: ReadonlyArray<FunnelStepGroupBars>;
  isGrouped: boolean;
  rangeLabels: Readonly<{ a: string; b: string }> | undefined;
  singleRangeLabel: string | null;
}>): JSX.Element {
  const steps = props.groups[0]?.steps ?? [];

  return (
    <div
      className="funnel-dropoff-scroll"
      role="region"
      aria-label={`${props.chartTitle} drop-off from previous step`}
      tabIndex={0}
    >
      <table className="funnel-dropoff-table" data-testid="funnel-dropoff-heatmap">
        <caption>Drop-off from previous step</caption>
        <thead>
          <tr>
            <th scope="col">Group</th>
            {steps.slice(1).map((step, index) => (
              <th key={step.label} scope="col" aria-label={`${steps[index].label} to ${step.label}`}>
                {step.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {props.groups.map((group) => {
            const rangeLabel = group.pairedRange === null ? props.singleRangeLabel : props.rangeLabels?.[group.pairedRange];
            return (
              <tr key={group.key}>
                <th scope="row">
                  <span className="funnel-dropoff-group">
                    <span className="platform-key-swatch" style={{ backgroundColor: group.color }} aria-hidden="true" />
                    <span>
                      {props.isGrouped ? group.label : "All people"}
                      {rangeLabel ? <span className="funnel-dropoff-range">{rangeLabel}</span> : null}
                    </span>
                  </span>
                </th>
                {group.steps.slice(1).map((step, index) => {
                  const previousCount = group.steps[index].count;
                  if (previousCount === 0) {
                    return (
                      <td key={step.label} className="funnel-dropoff-unavailable">
                        <span aria-hidden="true">—</span><span className="visually-hidden">Unavailable</span>
                      </td>
                    );
                  }

                  const dropoff = (previousCount - step.count) / previousCount;
                  const tint = Math.max(0, dropoff) * 50;
                  const label = dropoffFormatter.format(dropoff);
                  return (
                    <td key={step.label} style={{ backgroundColor: `color-mix(in srgb, var(--accent) ${tint}%, var(--panel))` }}>
                      {label === "100%" && step.count > 0 ? ">99.9%" : label}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
