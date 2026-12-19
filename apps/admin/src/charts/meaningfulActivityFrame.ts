import * as d3 from "d3";
import { chartMargin, chartWidth, createTickDates, stackedChartHeight, type ChartTooltipHandlers } from "./chartPrimitives";

/** `yTickValues` place both the grid lines and the left-axis labels, so no grid line goes unlabeled. */
export function renderMeaningfulActivityFrame(
  svgElement: SVGSVGElement,
  dates: ReadonlyArray<string>,
  y: d3.ScaleLinear<number, number>,
  yTickValues: ReadonlyArray<number>,
  yLabel: string,
  xLabel: string,
  formatValue: (value: number) => string,
  formatTick: (date: string) => string,
  compact?: Readonly<{
    width: number;
    height: number;
    margin: Readonly<{ top: number; right: number; bottom: number; left: number }>;
  }>,
): Readonly<{
  group: d3.Selection<SVGGElement, unknown, null, undefined>;
  x: d3.ScaleBand<string>;
  innerHeight: number;
}> {
  const { width, height, margin } = compact ?? { width: chartWidth, height: stackedChartHeight, margin: chartMargin };
  const innerWidth = width - margin.left - margin.right;
  const innerHeight = height - margin.top - margin.bottom;
  const x = d3.scaleBand<string>().domain(dates).range([0, innerWidth]).padding(0.12);
  const tickStride = Math.ceil(52 / x.step());
  const tickDates = compact
    ? dates.filter((_date, index) => index % tickStride === 0)
    : createTickDates(dates);
  const svg = d3.select(svgElement);
  svg.selectAll("*").remove();
  svg.attr("viewBox", `0 0 ${width} ${height}`);
  const group = svg.append("g").attr("transform", `translate(${margin.left},${margin.top})`);
  group.append("g").attr("class", "grid")
    .call(d3.axisLeft(y).tickValues(yTickValues).tickSize(-innerWidth).tickFormat(() => ""))
    .call((grid) => grid.select(".domain").remove());
  group.append("g").attr("class", "axis")
    .call(d3.axisLeft(y).tickValues(yTickValues).tickFormat((value) => formatValue(Number(value))));
  group.append("g").attr("class", "axis").attr("transform", `translate(0,${innerHeight})`)
    .call(d3.axisBottom(x).tickValues(tickDates).tickFormat(formatTick))
    .call((axis) => axis.selectAll<SVGTextElement, string>("text")
      .attr("transform", "rotate(-32)").style("text-anchor", "end").attr("dy", "0.3em")
      .each(function(key) {
        const lines = formatTick(key).split("\n");
        if (lines.length > 1) {
          d3.select(this).text("").selectAll("tspan").data(lines).join("tspan")
            .attr("x", 0).attr("dy", (_line, index) => index === 0 ? 0 : "1.1em").text((line) => line);
        }
      }));
  group.append("text").attr("class", "axis-label").attr("transform", "rotate(-90)")
    .attr("x", -innerHeight / 2).attr("y", 20 - margin.left).attr("text-anchor", "middle").text(yLabel);
  group.append("text").attr("class", "axis-label").attr("x", innerWidth / 2)
    .attr("y", innerHeight + margin.bottom - 14).attr("text-anchor", "middle").text(xLabel);
  return { group, x, innerHeight };
}

export function renderMeaningfulActivityHitTargets(
  frame: ReturnType<typeof renderMeaningfulActivityFrame>,
  dates: ReadonlyArray<string>,
  getLabel: (date: string) => string,
  getTooltipHtml: (date: string) => string,
  tooltipHandlers: ChartTooltipHandlers,
): d3.Selection<SVGRectElement, string, SVGGElement, unknown> {
  const showFocusedTooltip = function(this: SVGRectElement, _event: FocusEvent, date: string): void {
    const bounds = this.getBoundingClientRect();
    tooltipHandlers.showTooltip(getTooltipHtml(date), bounds.left, bounds.top);
  };
  return frame.group.selectAll<SVGRectElement, string>(".activity-chart-hit").data(dates).join("rect")
    .attr("class", "activity-chart-hit")
    .attr("x", (date) => frame.x(date) ?? 0).attr("y", 0)
    .attr("width", frame.x.bandwidth()).attr("height", frame.innerHeight)
    .attr("fill", "transparent").attr("tabindex", 0).attr("role", "img")
    .attr("aria-label", getLabel)
    .on("mousemove", (event: MouseEvent, date: string) => {
      tooltipHandlers.showTooltip(getTooltipHtml(date), event.clientX, event.clientY);
    })
    .on("focus", showFocusedTooltip)
    .on("blur", tooltipHandlers.hideTooltip)
    .on("mouseleave", tooltipHandlers.hideTooltip);
}
