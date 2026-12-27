import { useId, useLayoutEffect, useMemo, useRef, type JSX, type ReactNode } from "react";
import type { ChartAnnotationTargetKey } from "../../../../backend/src/admin/chartAnnotationContract";
import { selectChartAnnotations, useChartAnnotations } from "../../chartAnnotations/useChartAnnotations";
import { ChartAreaWithNote } from "../../charts/ChartAreaWithNote";
import { ChartLoadingPlaceholder } from "../../charts/ChartLoadingPlaceholder";
import { ChartNotesKey } from "../../charts/ChartNotesKey";
import { ChartTooltip, useChartTooltip } from "../../charts/ChartTooltip";
import type { ChartNote } from "../../charts/chartNotes";
import { chartWidth, stackedChartHeight } from "../../charts/chartPrimitives";
import {
  pairReportBuckets, placeComparedReportNotes, renderReportBucketChart,
  type ReportBucketComparisonPresenter, type ReportBucketRange,
} from "../../charts/reportBucketChart";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { formatFunnelRangeSeriesLabel } from "../funnels/funnelRangeReports";
import type { ReportPeriod } from "./reportPeriod";
import type { ReportRangeLoad } from "./useReportRange";

export type ReportComparison<Report> = Readonly<{
  primaryDateRange: AnalyticsDateRange;
  dateRange: AnalyticsDateRange;
  load: ReportRangeLoad<Report>;
}>;

export function ReportBucketChart<Report>(props: Readonly<{
  primary: ReportRangeLoad<Report>;
  plotWidth?: number;
  comparison: ReportComparison<Report> | null;
  buildRange: (report: Report, annotationNotes: ReadonlyArray<ChartNote>) => ReportBucketRange;
  annotationTargets: ReadonlyArray<ChartAnnotationTargetKey>;
  buildComparisonPresentation?: ReportBucketComparisonPresenter<Report>;
  title: string;
  period: ReportPeriod;
  yLabel: string;
  metaLabel: string;
  colorKey: ReactNode;
  showZeroLine: boolean;
  sharedPeak: number | null;
  emptyNote: string | null;
}>): JSX.Element {
  const chartRef = useRef<SVGSVGElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const detailsRef = useRef<HTMLDivElement | null>(null);
  const dialogTitleId = useId();
  const { tooltipState, tooltipHandlers } = useChartTooltip();
  const { primary, comparison, buildRange, annotationTargets, buildComparisonPresentation, period, yLabel, showZeroLine, sharedPeak } = props;
  const { plotWidth } = props;
  const primaryState = primary.state;
  const comparisonState = comparison?.load.state;
  const annotations = useChartAnnotations();
  const annotationNotes = useMemo(() => selectChartAnnotations(annotations, annotationTargets), [annotations, annotationTargets]);
  const rangeA = useMemo(() => primaryState.status === "ready" ? buildRange(primaryState.report, annotationNotes) : null, [primaryState, buildRange, annotationNotes]);
  const rangeB = useMemo(() => comparisonState?.status === "ready" ? buildRange(comparisonState.report, annotationNotes) : null, [comparisonState, buildRange, annotationNotes]);
  const presentComparison = useMemo(() =>
    buildComparisonPresentation !== undefined && primaryState.status === "ready" && comparisonState?.status === "ready"
      ? buildComparisonPresentation(primaryState.report, comparisonState.report)
      : null, [buildComparisonPresentation, comparisonState, primaryState]);
  const notes = useMemo(() => {
    if (rangeA === null) return null;
    return rangeB === null ? rangeA.notes : placeComparedReportNotes(pairReportBuckets(rangeA.buckets, rangeB.buckets), rangeA, rangeB);
  }, [rangeA, rangeB]);

  useLayoutEffect(() => {
    tooltipHandlers.hideTooltip();
    if (chartRef.current === null || rangeA === null || notes === null) return;
    const dialog = dialogRef.current;
    const details = detailsRef.current;
    const comparisonDetails = presentComparison === null || dialog === null || details === null ? null : {
      present: presentComparison,
      open: (html: string): void => {
        tooltipHandlers.hideTooltip();
        details.innerHTML = html;
        dialog.showModal();
        details.scrollTop = 0;
      },
    };
    renderReportBucketChart({
      svgElement: chartRef.current,
      plotWidth,
      primary: rangeA,
      comparison: rangeB,
      comparisonDetails,
      period,
      yLabel,
      showZeroLine,
      sharedPeak,
      notes,
      tooltipHandlers,
    });
    return () => { if (dialog?.open === true) dialog.close(); };
  }, [rangeA, rangeB, notes, period, plotWidth, presentComparison, yLabel, showZeroLine, sharedPeak, tooltipHandlers]);

  return (
    <>
      {primaryState.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>{props.title} query failed.</strong>
          <span>{primaryState.message}</span>
          <button className="filter-button" type="button" onClick={primary.retry}>Retry</button>
        </div>
      ) : (
        <section className="chart-column">
          <div className="chart-shell">
            <div className="chart-meta">
              <span>{props.metaLabel}</span>
              <div className="chart-meta-right">{props.colorKey}</div>
              {comparison === null ? null : (
                <div className="report-comparison-key" aria-label="Compared date ranges">
                  <span>{formatFunnelRangeSeriesLabel("a", comparison.primaryDateRange)}{rangeB === null ? "" : " (left)"}</span>
                  <span>{formatFunnelRangeSeriesLabel("b", comparison.dateRange)}{rangeB === null ? "" : " (right)"}</span>
                </div>
              )}
            </div>
            {comparison !== null && comparisonState?.status === "error" ? (
              <div className="report-state report-state-error" role="alert">
                <strong>Comparison query failed.</strong>
                <span>{comparisonState.message}</span>
                <button className="filter-button" type="button" onClick={comparison.load.retry}>Retry comparison</button>
              </div>
            ) : null}
            {comparisonState?.status === "loading" && rangeA !== null ? (
              <p className="activity-coverage-note" role="status">Loading comparison…</p>
            ) : null}
            {presentComparison === null ? null : <p className="chart-action-hint">Select a bucket for comparison details.</p>}
            <div className="chart-scroll">
              {rangeA === null ? (
                <ChartLoadingPlaceholder viewBoxWidth={chartWidth} viewBoxHeight={stackedChartHeight} label={`Loading ${props.title}…`} />
              ) : (
                <ChartAreaWithNote viewBoxWidth={plotWidth ?? chartWidth} viewBoxHeight={stackedChartHeight} note={props.emptyNote}>
                  <svg ref={chartRef} role="group" aria-label={`${props.title}: ${props.metaLabel}${rangeB === null ? "" : ", paired by position in each range"}`} />
                </ChartAreaWithNote>
              )}
            </div>
            <ChartNotesKey notes={notes} expandable={rangeB !== null} />
          </div>
        </section>
      )}
      <ChartTooltip {...tooltipState} />
      {presentComparison === null ? null : (
        <dialog ref={dialogRef} className="bucket-comparison-dialog" aria-labelledby={dialogTitleId}>
          <div className="bucket-comparison-dialog-header">
            <h2 id={dialogTitleId}>{props.title} comparison</h2>
            <form method="dialog"><button className="filter-button" type="submit">Close</button></form>
          </div>
          <div ref={detailsRef} className="bucket-comparison-dialog-body" role="region" aria-label="Compared bucket details" tabIndex={0} />
        </dialog>
      )}
    </>
  );
}
