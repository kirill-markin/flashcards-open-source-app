import { extent } from "d3";
import { Fragment, useState, type FocusEvent, type JSX } from "react";
import type { FunnelStepGroupBars } from "./funnelStepsRenderer";

const conversionFormatter = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const countFormatter = new Intl.NumberFormat("en-US");
const groupLabelCollator = new Intl.Collator("en-US");

type StepSort = Readonly<{ stepIndex: number; direction: "ascending" | "descending" }>;

function formatConversion(conversion: number): string {
  const label = conversionFormatter.format(conversion);
  if (label === "0.0%" && conversion > 0) {
    return "<0.1%";
  }
  if (label === "100.0%" && conversion !== 1) {
    return conversion < 1 ? "<100.0%" : ">100.0%";
  }
  return label;
}

function revealFocusedSortButton(event: FocusEvent<HTMLButtonElement>): void {
  const button = event.currentTarget;
  if (!button.matches(":focus-visible")) {
    return;
  }

  const stickyHeader = button.closest("tr")?.cells[0];
  const scroller = button.closest(".funnel-dropoff-scroll");
  if (stickyHeader === undefined || scroller === null) {
    return;
  }

  const { left, right } = button.getBoundingClientRect();
  const bounds = scroller.getBoundingClientRect();
  const visibleLeft = stickyHeader.contains(button)
    ? bounds.left
    : Math.max(bounds.left, stickyHeader.getBoundingClientRect().right);
  if (left < visibleLeft + 2 || right > bounds.right - 2) {
    button.scrollIntoView({ block: "nearest", inline: "center" });
  }
}

export function FunnelDropoffHeatmap(props: Readonly<{
  chartTitle: string;
  groups: ReadonlyArray<FunnelStepGroupBars>;
  isGrouped: boolean;
  rangeLabels: Readonly<{ a: string; b: string }> | undefined;
  singleRangeLabel: string | null;
}>): JSX.Element {
  const [stepSort, setStepSort] = useState<StepSort | null>(null);
  const steps = props.groups[0]?.steps ?? [];
  const rows = props.groups.map((group) => {
    const startCount = group.steps[0]?.count ?? 0;
    return {
      group,
      label: props.isGrouped ? group.label : "All people",
      cells: group.steps.map((step, index) => {
        const previousStep = group.steps[index - 1];
        const previousCount = previousStep?.count ?? step.count;
        const startConversion = !group.unavailable && startCount > 0 ? step.count / startCount : null;
        const previousConversion = !group.unavailable && previousCount > 0 ? step.count / previousCount : null;
        return { step, previousStep, startConversion, previousConversion };
      }),
    };
  }).sort((a, b) => groupLabelCollator.compare(a.label, b.label));
  const startConversionRanges = steps.map((_, index) => extent(rows, (row) => row.cells[index].startConversion ?? undefined));

  if (stepSort !== null) {
    const { stepIndex, direction } = stepSort;
    rows.sort((a, b) => {
      const left = a.cells[stepIndex].startConversion;
      const right = b.cells[stepIndex].startConversion;
      if (left === null || right === null) {
        return Number(left === null) - Number(right === null);
      }

      return direction === "ascending" ? left - right : right - left;
    });
  }

  return (
    <div
      className="funnel-dropoff-scroll"
      role="region"
      aria-label={`${props.chartTitle} step conversion and people reached`}
      tabIndex={0}
    >
      <table className="funnel-dropoff-table" data-testid="funnel-dropoff-heatmap">
        <caption>
          Start % compares with the first step, and Prev % with the previous step.
          Select a step to sort by Start %. Brighter cells show higher Start % within each step.
        </caption>
        <colgroup />
        {steps.map((step) => <colgroup key={step.label} span={3} />)}
        <thead>
          <tr>
            <th scope="col" rowSpan={2} aria-sort={stepSort === null ? "ascending" : undefined}>
              <button
                className="funnel-dropoff-sort-button"
                type="button"
                data-testid="funnel-dropoff-sort-group"
                onFocus={revealFocusedSortButton}
                onClick={() => setStepSort(null)}
              >
                Group <span className="funnel-dropoff-sort-direction" aria-hidden="true">{stepSort === null ? "▲" : ""}</span>
              </button>
            </th>
            {steps.map((step, index) => {
              const direction = stepSort?.stepIndex === index ? stepSort.direction : undefined;
              return (
                <th
                  key={step.label}
                  scope="colgroup"
                  colSpan={3}
                  data-sort-direction={direction}
                >
                  <button
                    className="funnel-dropoff-sort-button"
                    type="button"
                    data-testid={`funnel-dropoff-sort-step-${index}`}
                    aria-label={`${step.label}, sort by Start %`}
                    onFocus={revealFocusedSortButton}
                    onClick={() => setStepSort((current) => ({
                      stepIndex: index,
                      direction: current?.stepIndex === index && current.direction === "descending"
                        ? "ascending"
                        : "descending",
                    }))}
                  >
                    {step.label} <span className="funnel-dropoff-sort-direction" aria-hidden="true">
                      {direction === "ascending" ? "▲" : direction === "descending" ? "▼" : ""}
                    </span>
                  </button>
                </th>
              );
            })}
          </tr>
          <tr>
            {steps.map((step, index) => (
              <Fragment key={step.label}>
                <th scope="col" aria-sort={stepSort?.stepIndex === index ? stepSort.direction : undefined}>Start %</th>
                <th scope="col">Prev %</th>
                <th scope="col">Count</th>
              </Fragment>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ group, label, cells }) => {
            const rangeLabel = group.pairedRange === null ? props.singleRangeLabel : props.rangeLabels?.[group.pairedRange];
            return (
              <tr key={group.key}>
                <th scope="row">
                  <span className="funnel-dropoff-group">
                    <span className="platform-key-swatch" style={{ backgroundColor: group.color }} aria-hidden="true" />
                    <span>
                      {label}
                      {rangeLabel ? <span className="funnel-dropoff-range">{rangeLabel}</span> : null}
                    </span>
                  </span>
                </th>
                {cells.map(({ step, previousStep, startConversion, previousConversion }, index) => {
                  const countLabel = group.unavailable ? null : countFormatter.format(step.count);
                  const stepCountDetail = countLabel === null ? "Data unavailable" : `${step.label}: ${countLabel}`;
                  const title = countLabel === null || previousStep === undefined
                    ? stepCountDetail
                    : `${stepCountDetail}\n${previousStep.label}: ${countFormatter.format(previousStep.count)}`;
                  const [minimum, maximum] = startConversionRanges[index];
                  const tint = startConversion !== null && minimum !== undefined && maximum !== undefined && minimum < maximum
                    ? 10 + ((startConversion - minimum) / (maximum - minimum)) * 40
                    : 0;
                  const style = tint > 0
                    ? { backgroundColor: `color-mix(in srgb, var(--accent) ${tint}%, var(--panel))` }
                    : undefined;
                  return (
                    <Fragment key={step.label}>
                      <td className={startConversion === null ? "funnel-dropoff-unavailable" : undefined} style={style} title={stepCountDetail}>
                        {startConversion === null ? (
                          <><span aria-hidden="true">—</span><span className="visually-hidden">Start conversion unavailable</span></>
                        ) : formatConversion(startConversion)}
                      </td>
                      <td className={previousConversion === null ? "funnel-dropoff-unavailable" : undefined} style={style} title={title}>
                        {previousConversion === null ? (
                          <><span aria-hidden="true">—</span><span className="visually-hidden">Conversion unavailable</span></>
                        ) : formatConversion(previousConversion)}
                      </td>
                      <td className={countLabel === null ? "funnel-dropoff-unavailable" : undefined} style={style} title={title}>
                        {countLabel === null ? (
                          <><span aria-hidden="true">—</span><span className="visually-hidden">Count unavailable</span></>
                        ) : countLabel}
                      </td>
                    </Fragment>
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
