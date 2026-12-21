import * as d3 from "d3";
import { chartMargin, chartWidth, type ChartTooltipHandlers } from "../../charts/chartPrimitives";
import { escapeHtml } from "../../charts/formatting";

const numberFormatter = d3.format(",");

/** One funnel step as the step chart draws it; the shares arrive preformatted so the chart and its text alternative cannot disagree. */
export type FunnelStepBar = Readonly<{
  label: string;
  count: number;
  shareOfFirstLabel: string;
  /** "—" on a step before the anchor. */
  shareOfAnchorLabel: string;
  shareOfPreviousLabel: string;
}>;

export type FunnelStepGroupBars = Readonly<{
  key: string;
  label: string;
  color: string;
  /**
   * Bars sharing it sit side by side with no gap between them: one group's range A and range B bars
   * in a date range comparison, otherwise the group's own key. Every pair holds the same number of bars.
   */
  pairKey: string;
  /** The range the bar draws in a paired comparison, or `null` outside one. */
  pairedRange: FunnelStepPairedRange | null;
  steps: ReadonlyArray<FunnelStepBar>;
  unavailable?: boolean;
}>;

type FunnelStepPairedRange = "a" | "b";

type RenderFunnelStepsChartParams = Readonly<{
  svgElement: SVGSVGElement;
  /** At least one group, each carrying the funnel's full step list in the same order. */
  groups: ReadonlyArray<FunnelStepGroupBars>;
  /**
   * Series were passed, such as the A/B date range comparison, so the bars are drawn in their colours
   * and named as such. It is not `groups.length > 1`: a passed series still has to draw its colour and
   * its key rather than pass for the plain funnel.
   */
  isGrouped: boolean;
  hasDropoffHeatmap: boolean;
  /** What one counted row is, plural; the tooltip names the number with it. */
  countLabel: string;
  /** The step every later share is measured from; 0 is the default view. */
  anchorIndex: number;
  onSelectStep: (stepIndex: number) => void;
  /** Grouped bars carry their numbers here, because a step band holding several has no room to write them. */
  tooltipHandlers: ChartTooltipHandlers;
}>;

type FunnelStepGroupBar = Readonly<{
  groupIndex: number;
  group: FunnelStepGroupBars;
  stepIndex: number;
  step: FunnelStepBar;
}>;

export const funnelChartHeight = 440;
const funnelChartMargin = { top: 76, right: 24, bottom: 64, left: chartMargin.left } as const;
const innerWidth = chartWidth - funnelChartMargin.left - funnelChartMargin.right;
const innerHeight = funnelChartHeight - funnelChartMargin.top - funnelChartMargin.bottom;
const funnelStepLabelMaxLineLength = 18;
/** In ems, so a step label's lines stay apart at whatever size its stylesheet gives it; the Level 1 grid enlarges it. */
const funnelStepLabelLineHeight = "1.25em";
/** Keeps the column's 1.5-unit selected stroke inside the viewBox, whose edges clip it. */
const funnelStepHitEdgeInset = 2;
/** Clears the column's selected stroke with the 2-unit focus ring drawn inside it. */
const funnelStepFocusRingInset = 4;
/** Depth of the zig-zag drawn inside a capped bar's top edge; it stays below the labels, whose last baseline sits 10 units above the plot. */
const funnelStepClipMarkDepth = 6;
const funnelStepClipMarkToothWidth = 10;
/** The gap between two groups inside one step band; the band's own edges stay flush with the step column. */
const funnelGroupBandPaddingInner = 0.16;
const funnelShareAxisFormatter = d3.format(".0%");

/** An even tooth count starts and ends the zig-zag at its depth, inside the bar's rounded top corners. */
function buildFunnelStepClipMarkPath(width: number): string {
  const toothCount = 2 * Math.max(1, Math.round(width / (2 * funnelStepClipMarkToothWidth)));
  const points = d3.range(toothCount + 1).map((index) => {
    const pointY = index % 2 === 0 ? funnelStepClipMarkDepth : 0;
    return `${(width * index) / toothCount},${pointY}`;
  });

  return `M${points.join("L")}`;
}

function wrapFunnelStepLabel(label: string): ReadonlyArray<string> {
  const lines: Array<string> = [];
  for (const word of label.split(" ")) {
    const lastLine = lines[lines.length - 1];
    if (lastLine !== undefined && `${lastLine} ${word}`.length <= funnelStepLabelMaxLineLength) {
      lines[lines.length - 1] = `${lastLine} ${word}`;
    } else {
      lines.push(word);
    }
  }

  return lines;
}

/** The anchored line reads "of selected" rather than the step's name, which can run past its ~153-unit column. */
function getFunnelStepAnchorShareText(step: FunnelStepBar, stepIndex: number, anchorIndex: number): string {
  if (stepIndex < anchorIndex || anchorIndex === 0) {
    return `${step.shareOfFirstLabel} of first`;
  }

  return `${step.shareOfAnchorLabel} of selected`;
}

function getFunnelStepAriaLabel(step: FunnelStepBar, stepIndex: number, anchorIndex: number): string {
  if (stepIndex === 0) {
    return `Measure from ${step.label} (default start)`;
  }

  if (stepIndex === anchorIndex) {
    return `Measure from ${step.label} (current start; press again to reset)`;
  }

  return `Measure from ${step.label}`;
}

/** Every share a grouped bar carries is that group's own, which is what the wording has to say. */
function buildFunnelStepGroupTooltipHtml(
  bar: FunnelStepGroupBar,
  countLabel: string,
  anchorIndex: number,
): string {
  return [
    `<p class="tooltip-title">${escapeHtml(bar.group.label)}</p>`,
    `<p class="tooltip-subtitle">${escapeHtml(bar.step.label)}</p>`,
    `<div class="tooltip-metric"><span>${escapeHtml(countLabel)}</span><strong>${numberFormatter(bar.step.count)}</strong></div>`,
    `<div class="tooltip-metric"><span>% of this group's first step</span><strong>${escapeHtml(bar.step.shareOfFirstLabel)}</strong></div>`,
    ...(anchorIndex > 0
      ? [`<div class="tooltip-metric"><span>% of this group's selected step</span><strong>${escapeHtml(bar.step.shareOfAnchorLabel)}</strong></div>`]
      : []),
    `<div class="tooltip-metric"><span>% of this group's previous step</span><strong>${escapeHtml(bar.step.shareOfPreviousLabel)}</strong></div>`,
  ].join("");
}

/** A group's share at a step, as its bar is measured: of its selected step from the anchor on, else of its first; `null` on a zero base. */
function getFunnelStepGroupShare(group: FunnelStepGroupBars, stepIndex: number, anchorIndex: number): number | null {
  const baseCount = group.steps[stepIndex < anchorIndex ? 0 : anchorIndex]?.count ?? 0;
  return baseCount === 0 ? null : (group.steps[stepIndex]?.count ?? 0) / baseCount;
}

/** The same one-decimal rounding as the shares the chart writes, so A, B and their change agree on screen. */
function formatFunnelStepShare(share: number | null): string {
  return share === null ? "—" : `${(share * 100).toFixed(1)}%`;
}

function formatFunnelStepShareChange(aShare: number | null, bShare: number | null): string {
  if (aShare === null || bShare === null) {
    return "—";
  }

  const change = Number(((bShare - aShare) * 100).toFixed(1));
  return `${change > 0 ? "+" : change < 0 ? "−" : ""}${Math.abs(change).toFixed(1)} pp`;
}

/** A paired comparison's step tooltip: every group's A and B shares at the step and the change from A to B. */
function buildFunnelStepPairedTooltipHtml(
  groups: ReadonlyArray<FunnelStepGroupBars>,
  pairKeys: ReadonlyArray<string>,
  stepIndex: number,
  anchorIndex: number,
): string {
  const findPairBar = (pairKey: string, range: FunnelStepPairedRange): FunnelStepGroupBars => {
    const bar = groups.find((group) => group.pairKey === pairKey && group.pairedRange === range);
    if (bar === undefined) {
      throw new Error(`Funnel pair "${pairKey}" has no range ${range.toUpperCase()} bar.`);
    }

    return bar;
  };
  const rows = pairKeys.map((pairKey) => {
    const aBar = findPairBar(pairKey, "a");
    const aShare = getFunnelStepGroupShare(aBar, stepIndex, anchorIndex);
    const bShare = getFunnelStepGroupShare(findPairBar(pairKey, "b"), stepIndex, anchorIndex);
    return [
      "<tr>",
      `<th><span class="funnel-tooltip-swatch" style="background-color: ${escapeHtml(aBar.color)}"></span>${escapeHtml(aBar.label)}</th>`,
      `<td>${formatFunnelStepShare(aShare)}</td>`,
      `<td>${formatFunnelStepShare(bShare)}</td>`,
      `<td>${formatFunnelStepShareChange(aShare, bShare)}</td>`,
      "</tr>",
    ].join("");
  });
  const isOfSelected = anchorIndex > 0 && stepIndex >= anchorIndex;

  return [
    `<p class="tooltip-title">${escapeHtml(groups[0]?.steps[stepIndex]?.label ?? "")}</p>`,
    `<p class="tooltip-subtitle">${isOfSelected ? "% of each group's selected step" : "% of each group's first step"}</p>`,
    "<table class=\"payment-tooltip-table\"><thead><tr><th>Group</th><th>A</th><th>B</th><th>Change</th></tr></thead>",
    `<tbody>${rows.join("")}</tbody></table>`,
  ].join("");
}

function funnelStepScale(labels: ReadonlyArray<string>): d3.ScaleBand<string> {
  return d3.scaleBand<string>()
    .domain(labels)
    .range([0, innerWidth])
    .paddingInner(0.28)
    .paddingOuter(0.14);
}

function renderFunnelAxes(
  svgElement: SVGSVGElement,
  x: d3.ScaleBand<string>,
  y: d3.ScaleLinear<number, number>,
  axisTicks: ReadonlyArray<number>,
  axisTickFormatter: (value: number) => string,
  axisLabel: string,
  anchorIndex: number,
): d3.Selection<SVGGElement, unknown, null, undefined> {
  const svg = d3.select(svgElement);
  svg.selectAll("*").remove();
  svg.attr("viewBox", `0 0 ${chartWidth} ${funnelChartHeight}`);

  const group = svg.append("g")
    .attr("transform", `translate(${funnelChartMargin.left},${funnelChartMargin.top})`);

  group.append("g")
    .attr("class", "grid")
    .attr("aria-hidden", "true")
    .call(d3.axisLeft(y).tickValues(axisTicks).tickSize(-innerWidth).tickFormat(() => ""))
    .call((grid) => grid.select(".domain").remove());

  group.append("g")
    .attr("class", "axis")
    .attr("aria-hidden", "true")
    .call(d3.axisLeft(y).tickValues(axisTicks).tickFormat((value) => axisTickFormatter(Number(value))));

  const xAxis = group.append("g")
    .attr("class", "axis")
    .attr("aria-hidden", "true")
    .attr("transform", `translate(0,${innerHeight})`)
    .call(d3.axisBottom(x).tickSize(0))
    .call((axis) => axis.selectAll(".tick text").remove());
  xAxis.selectAll<SVGGElement, string>(".tick")
    .append("text")
    .attr("class", (_label, index) => {
      if (index < anchorIndex) {
        return "funnel-step-axis-label funnel-step-faded";
      }

      return anchorIndex > 0 && index === anchorIndex
        ? "funnel-step-axis-label funnel-step-axis-label-selected"
        : "funnel-step-axis-label";
    })
    .attr("text-anchor", "middle")
    .attr("y", 18)
    .selectAll("tspan")
    .data((label) => wrapFunnelStepLabel(label))
    .join("tspan")
    .attr("x", 0)
    .attr("dy", (_line, index) => (index === 0 ? 0 : funnelStepLabelLineHeight))
    .text((line) => line);

  group.append("text")
    .attr("class", "axis-label")
    .attr("aria-hidden", "true")
    .attr("x", -innerHeight / 2)
    .attr("y", -48)
    .attr("transform", "rotate(-90)")
    .attr("text-anchor", "middle")
    .text(axisLabel);

  return group;
}

export function renderEmptyFunnelStepsChart(
  svgElement: SVGSVGElement,
  labels: ReadonlyArray<string>,
  countLabel: string,
  value: string,
): void {
  const x = funnelStepScale(labels);
  const y = d3.scaleLinear().domain([0, 1]).range([innerHeight, 0]);
  const group = renderFunnelAxes(svgElement, x, y, [0, 1], numberFormatter, countLabel, 0);
  group.selectAll("text.funnel-step-count")
    .data(labels)
    .join("text")
    .attr("class", "funnel-step-count")
    .attr("text-anchor", "middle")
    .attr("x", (label) => (x(label) ?? 0) + x.bandwidth() / 2)
    .attr("y", innerHeight - 12)
    .text(value);
}

/**
 * Vertical funnel bars, one coloured bar per group inside every step band. A zero step keeps a thin
 * muted stub so it still reads as a measured step.
 * Each step's whole column is a toggle button that re-anchors the shares on it, for every group at
 * once. A selected step re-bases the chart: the axis reads as a share of it, EVERY GROUP IS THEN
 * DRAWN AS A SHARE OF ITS OWN COUNT AT THAT STEP, which is what keeps two groups of very different
 * size comparable. The axis grows past 100% to fit the tallest share at or after the selected step,
 * since steps counted on their own can outgrow it; the steps before it turn grey and are capped at the
 * plot top with a zig-zag clip mark when taller. A group with nobody at the selected step has no share
 * to draw from there on, so those bars are stubs.
 * A redraw keeps keyboard focus on the column that held it.
 *
 * A PAIRED COMPARISON draws each group's A and B bars touching inside the step band, and hovering a
 * step's column compares every group's A and B there in one tooltip instead of describing one bar.
 *
 * THE UNGROUPED CHART IS THE ONE-GROUP CASE OF ALL OF THAT, and it alone writes the exact count and
 * both shares above each bar: a step band that may hold several bars has no room for any of it, so a
 * grouped chart moves those numbers to the hover tooltip, whether its dimension resolved to seven
 * groups or to one.
 */
export function renderFunnelStepsChart(params: RenderFunnelStepsChartParams): void {
  const firstGroup = params.groups[0];
  if (firstGroup === undefined) {
    throw new Error("A funnel step chart needs at least one group to draw.");
  }

  const isGrouped = params.isGrouped;
  const steps = firstGroup.steps;
  const measuredGroups = params.groups.filter((group) => !group.unavailable);
  const peakCount = Math.max(1, ...measuredGroups.flatMap((group) => group.steps.map((step) => step.count)));
  const hasAnchor = params.anchorIndex > 0;
  const groupAnchorCounts = params.groups.map((group) => group.unavailable ? 0 : (group.steps[params.anchorIndex]?.count ?? 0));
  // An anchor no group has anybody at has nothing to scale to, so the chart keeps the visitor scale.
  const isRebased = hasAnchor && Math.max(...groupAnchorCounts) > 0;
  const x = funnelStepScale(steps.map((step) => step.label));
  const bandWidth = x.bandwidth();
  const pairKeys = Array.from(new Set(params.groups.map((group) => group.pairKey)));
  const pairX = d3.scaleBand<string>()
    .domain(pairKeys)
    .range([0, bandWidth])
    .paddingInner(isGrouped ? funnelGroupBandPaddingInner : 0)
    .paddingOuter(0);
  const barsPerPair = params.groups.length / pairKeys.length;
  const barOffsetByGroupKey = new Map<string, number>();
  for (const pairKey of pairKeys) {
    const pairBars = params.groups.filter((group) => group.pairKey === pairKey);
    if (pairBars.length !== barsPerPair) {
      throw new Error(`Funnel pair "${pairKey}" has ${pairBars.length} bars; every pair needs the same number.`);
    }

    pairBars.forEach((group, index) => {
      barOffsetByGroupKey.set(group.key, (pairX(pairKey) ?? 0) + (index * pairX.bandwidth()) / barsPerPair);
    });
  }
  const isPaired = params.groups.some((group) => group.pairedRange !== null);
  /**
   * What a bar plots inside its own group: a count, or that group's own share of its own anchor;
   * `null` draws a stub. A group with nobody at the anchor has no share from the anchor on, while
   * anything it still has at an earlier step is infinitely tall and capped at the plot top.
   */
  const getBarValue = (bar: FunnelStepGroupBar): number | null => {
    if (bar.step.count === 0) {
      return null;
    }

    if (isRebased === false) {
      return bar.step.count;
    }

    const anchorCount = groupAnchorCounts[bar.groupIndex] ?? 0;
    if (anchorCount === 0) {
      return bar.stepIndex < params.anchorIndex ? Number.POSITIVE_INFINITY : null;
    }

    return bar.step.count / anchorCount;
  };
  const peakShareFromAnchor = Math.max(1, ...params.groups.flatMap((group, groupIndex) => {
    const anchorCount = groupAnchorCounts[groupIndex] ?? 0;
    return anchorCount === 0
      ? []
      : group.steps.slice(params.anchorIndex).map((step) => step.count / anchorCount);
  }));
  // One scale for the plot and the axis: counts, or shares once a step is selected. Every step from
  // the anchor on fits, so clamping caps only the steps before it at the plot top.
  const yDomainTop = isRebased ? peakShareFromAnchor : peakCount;
  const y = d3.scaleLinear().domain([0, yDomainTop]).range([innerHeight, 0]).clamp(true);
  const axisTicks = isRebased
    ? y.ticks(5)
    : y.ticks(Math.min(6, peakCount + 1)).filter((tick) => Number.isInteger(tick));
  const axisTickFormatter = isRebased ? funnelShareAxisFormatter : numberFormatter;
  const emptyStepHeight = 2;
  const getBarTopY = (bar: FunnelStepGroupBar): number => {
    const value = getBarValue(bar);
    return value === null ? innerHeight - emptyStepHeight : y(value);
  };

  const svg = d3.select(params.svgElement);
  const focusedStepIndex = svg.selectAll<SVGGElement, FunnelStepBar>("g.funnel-step").nodes()
    .findIndex((node) => node === params.svgElement.ownerDocument.activeElement);
  const stepIndexByLabel = new Map(steps.map((step, index) => [step.label, index]));
  const getStepIndex = (label: string): number => {
    const index = stepIndexByLabel.get(label);
    if (index === undefined) {
      throw new Error(`Funnel step "${label}" is missing from the rendered steps.`);
    }

    return index;
  };
  /** Every group's bar at one step, in group order; each group carries the same steps in the same order. */
  const getStepGroupBars = (stepLabel: string): ReadonlyArray<FunnelStepGroupBar> => {
    const stepIndex = getStepIndex(stepLabel);
    return params.groups.map((group, groupIndex) => {
      const step = group.steps[stepIndex];
      if (step === undefined) {
        throw new Error(`Funnel group "${group.key}" is missing step ${stepIndex}.`);
      }

      return { groupIndex, group, stepIndex, step };
    });
  };
  const group = renderFunnelAxes(
    params.svgElement, x, y, axisTicks, axisTickFormatter, isRebased ? "% of selected" : "Visitors", params.anchorIndex,
  );

  const heatmapStepSummary = !isPaired && params.hasDropoffHeatmap && params.groups.length > 8
    ? "See the heatmap for counts by group."
    : null;
  const stepGroups = group.selectAll<SVGGElement, FunnelStepBar>("g.funnel-step")
    .data(steps)
    .join("g")
    .attr("class", (step) => {
      const index = getStepIndex(step.label);
      if (index < params.anchorIndex) {
        return "funnel-step funnel-step-before-anchor";
      }

      return hasAnchor && index === params.anchorIndex ? "funnel-step funnel-step-selected" : "funnel-step";
    })
    .attr("transform", (step) => `translate(${x(step.label) ?? 0},0)`)
    .attr("tabindex", 0)
    .attr("role", "button")
    .attr("aria-pressed", (step) => String(hasAnchor && getStepIndex(step.label) === params.anchorIndex))
    .attr("aria-label", (step) => getFunnelStepAriaLabel(step, getStepIndex(step.label), params.anchorIndex))
    .attr("aria-description", (step) => getStepGroupBars(step.label).map(({ group, step: groupStep }) => (
      group.unavailable
        ? `${group.label}.`
        : `${group.label}${group.pairedRange === null ? "" : ` ${group.pairedRange.toUpperCase()}`}: ${numberFormatter(groupStep.count)}. ${getFunnelStepAnchorShareText(groupStep, getStepIndex(step.label), params.anchorIndex)}.`
    )).join(" "))
    .on("click", (_event: MouseEvent, step: FunnelStepBar) => {
      params.onSelectStep(getStepIndex(step.label));
    })
    .on("keydown", (event: KeyboardEvent, step: FunnelStepBar) => {
      if (event.repeat || (event.key !== "Enter" && event.key !== " ")) {
        return;
      }

      event.preventDefault();
      params.onSelectStep(getStepIndex(step.label));
    });

  if (isGrouped) {
    stepGroups.on("focus", function(_event: FocusEvent, step: FunnelStepBar) {
      const bounds = this.getBoundingClientRect();
      if (heatmapStepSummary !== null) {
        const html = `<p class="tooltip-title">${escapeHtml(step.label)}</p><p class="tooltip-subtitle">${heatmapStepSummary}</p>`;
        params.tooltipHandlers.showTooltip(html, bounds.left, bounds.top);
        return;
      }

      const stepIndex = getStepIndex(step.label);
      const html = isPaired
        ? buildFunnelStepPairedTooltipHtml(params.groups, pairKeys, stepIndex, params.anchorIndex)
        : getStepGroupBars(step.label).map(({ group, step: groupStep }) => (
          group.unavailable
            ? `<div class="tooltip-metric"><span>${escapeHtml(group.label)}</span></div>`
            : `<div class="tooltip-metric"><span>${escapeHtml(group.label)}</span><strong>${numberFormatter(groupStep.count)}</strong></div>`
        )).join("");
      params.tooltipHandlers.showTooltip(html, bounds.left, bounds.top);
    }).on("blur", params.tooltipHandlers.hideTooltip);
  }

  // The full column from the top edge to below the axis labels, drawn first so the bars and labels sit over it.
  // It stops short of the viewBox's top and bottom edges, which clip overflow, so its stroke is drawn whole.
  const columnInset = (x.step() - bandWidth) / 2;
  stepGroups.append("rect")
    .attr("class", "funnel-step-hit")
    .attr("x", -columnInset)
    .attr("y", -funnelChartMargin.top + funnelStepHitEdgeInset)
    .attr("width", x.step())
    .attr("height", funnelChartHeight - funnelStepHitEdgeInset * 2)
    .attr("rx", 6);
  // The keyboard focus ring sits inside the column's own edge, so it shows alongside the anchor's accent stroke.
  stepGroups.append("rect")
    .attr("class", "funnel-step-focus-ring")
    .attr("x", -columnInset + funnelStepFocusRingInset)
    .attr("y", -funnelChartMargin.top + funnelStepHitEdgeInset + funnelStepFocusRingInset)
    .attr("width", x.step() - funnelStepFocusRingInset * 2)
    .attr("height", funnelChartHeight - (funnelStepHitEdgeInset + funnelStepFocusRingInset) * 2)
    .attr("rx", 4);

  const groupBandWidth = pairX.bandwidth() / barsPerPair;
  const barGroups = stepGroups.selectAll<SVGGElement, FunnelStepGroupBar>("g.funnel-step-group")
    .data((step) => getStepGroupBars(step.label).filter(({ group }) => !group.unavailable))
    .join("g")
    .attr("class", "funnel-step-group")
    .attr("transform", (bar) => `translate(${barOffsetByGroupKey.get(bar.group.key) ?? 0},0)`);

  const bars = barGroups.append("rect")
    .attr("class", (bar) => (getBarValue(bar) === null ? "funnel-step-bar funnel-step-bar-empty" : "funnel-step-bar"))
    .attr("x", 0)
    .attr("y", getBarTopY)
    .attr("width", groupBandWidth)
    .attr("height", (bar) => innerHeight - getBarTopY(bar))
    .attr("rx", 4);
  if (isGrouped) {
    // An inline style rather than a `fill` attribute, which the stylesheet's own `.funnel-step-bar`
    // rule would win over. Two bars keep that stylesheet fill on purpose: a stub, which is the
    // absence of a count or of a share rather than a reading of the group, and a step before the
    // anchor, which is outside the measured funnel and drops its colour the way the accent one does.
    bars.style("fill", (bar) => (
      getBarValue(bar) === null || bar.stepIndex < params.anchorIndex ? null : bar.group.color
    ));
  }

  barGroups.filter((bar) => (getBarValue(bar) ?? 0) > yDomainTop)
    .append("path")
    .attr("class", "funnel-step-clip-mark")
    .attr("d", buildFunnelStepClipMarkPath(groupBandWidth));

  if (isPaired) {
    stepGroups
      .on("mousemove", (event: MouseEvent, step: FunnelStepBar) => {
        params.tooltipHandlers.showTooltip(
          buildFunnelStepPairedTooltipHtml(params.groups, pairKeys, getStepIndex(step.label), params.anchorIndex),
          event.clientX,
          event.clientY,
        );
      })
      .on("mouseleave", params.tooltipHandlers.hideTooltip);
  } else if (isGrouped) {
    barGroups
      .on("mousemove", (event: MouseEvent, bar: FunnelStepGroupBar) => {
        params.tooltipHandlers.showTooltip(
          buildFunnelStepGroupTooltipHtml(bar, params.countLabel, params.anchorIndex),
          event.clientX,
          event.clientY,
        );
      })
      .on("mouseleave", params.tooltipHandlers.hideTooltip);
  }

  // Only the ungrouped chart writes its numbers above the bars; a step band holding several has no
  // room for them, so a grouped chart puts them in the hover tooltip.
  if (isGrouped === false) {
    // The block's last baseline sits 10 units above its own bar.
    const valueLabels = barGroups.append("text")
      .attr("class", "funnel-step-value")
      .attr("text-anchor", "middle")
      .attr("x", groupBandWidth / 2)
      .attr("y", (bar) => getBarTopY(bar) - 47);
    valueLabels.append("tspan")
      .attr("class", "funnel-step-count")
      .attr("x", groupBandWidth / 2)
      .text((bar) => numberFormatter(bar.step.count));
    valueLabels.append("tspan")
      .attr("class", "funnel-step-share")
      .attr("x", groupBandWidth / 2)
      .attr("dy", 20)
      .text((bar) => getFunnelStepAnchorShareText(bar.step, bar.stepIndex, params.anchorIndex));
    valueLabels.append("tspan")
      .attr("class", "funnel-step-share")
      .attr("x", groupBandWidth / 2)
      .attr("dy", 17)
      .text((bar) => `${bar.step.shareOfPreviousLabel} of previous`);
  }

  if (focusedStepIndex >= 0) {
    stepGroups.nodes()[focusedStepIndex]?.focus({ preventScroll: true });
  }
}
