import type { JSX } from "react";
import type { FunnelStepGroupBars } from "./funnelStepsRenderer";

const conversionFormatter = new Intl.NumberFormat("en-US", { style: "percent", maximumSignificantDigits: 3 });
const countFormatter = new Intl.NumberFormat("en-US");

function formatConversion(count: number, previousCount: number): string {
  const label = conversionFormatter.format(count / previousCount);
  if (label === "100%" && count !== previousCount) {
    return count < previousCount ? "<100%" : ">100%";
  }

  return label;
}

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
      aria-label={`${props.chartTitle} step conversion and people reached`}
      tabIndex={0}
    >
      <table className="funnel-dropoff-table" data-testid="funnel-dropoff-heatmap">
        <caption>Percent of previous step, with people reached in parentheses. Stronger shading shows more drop-off.</caption>
        <thead>
          <tr>
            <th scope="col">Group</th>
            {steps.map((step, index) => {
              const previousStep = steps[index - 1];
              return (
                <th
                  key={step.label}
                  scope="col"
                  aria-label={previousStep === undefined ? `${step.label}, cohort start` : `${previousStep.label} to ${step.label}`}
                >
                  {step.label}
                </th>
              );
            })}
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
                {group.steps.map((step, index) => {
                  const previousStep = group.steps[index - 1];
                  const previousCount = previousStep?.count ?? step.count;
                  const countLabel = countFormatter.format(step.count);
                  const stepCountDetail = `${step.label}: ${countLabel}`;
                  const title = previousStep === undefined
                    ? stepCountDetail
                    : `${stepCountDetail}\n${previousStep.label}: ${countFormatter.format(previousCount)}`;
                  const hasConversion = previousCount > 0;
                  const tint = hasConversion ? Math.max(0, (previousCount - step.count) / previousCount) * 50 : 0;
                  return (
                    <td
                      key={step.label}
                      className={hasConversion ? undefined : "funnel-dropoff-unavailable"}
                      style={tint > 0 ? { backgroundColor: `color-mix(in srgb, var(--accent) ${tint}%, var(--panel))` } : undefined}
                      title={title}
                    >
                      {hasConversion ? formatConversion(step.count, previousCount) : (
                        <><span aria-hidden="true">—</span><span className="visually-hidden">Conversion unavailable</span></>
                      )} ({countLabel})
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
