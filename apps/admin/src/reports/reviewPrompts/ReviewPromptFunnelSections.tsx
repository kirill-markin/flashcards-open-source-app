import { useMemo, type JSX } from "react";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildFunnelGroupLabel,
  foldComparedFunnelGroups,
  foldFunnelGroups,
  type FunnelGroupByDimension,
  type FunnelGroupCounts,
} from "../funnels/funnelGroupBy";
import {
  buildFunnelRangeGroups,
  formatFunnelRangeSeriesLabel,
  useFunnelRangeReports,
  type FunnelRangeReport,
  type FunnelRangeReportsState,
  type FunnelReportLoader,
} from "../funnels/funnelRangeReports";
import { FunnelSectionHeader } from "../funnels/FunnelSectionHeader";
import type { FunnelReportProps } from "../funnels/funnelSections";
import {
  FunnelStepsChart,
  FunnelStepsEmptyChart,
  FunnelStepsLoadingChart,
  type FunnelChartGroups,
  type FunnelStage,
} from "../funnels/FunnelStepsChart";
import { buildFunnelEmptyRangeNote, buildFunnelRangeWarnings, type FunnelWarning } from "../funnels/funnelWarnings";
import {
  loadReviewPromptFunnelReport,
  reviewPromptFollowUpDays,
  reviewPromptFunnels,
  type ReviewPromptFunnel,
  type ReviewPromptFunnelCounts,
  type ReviewPromptFunnelGroup,
  type ReviewPromptFunnelReport,
} from "./detailsQuery";
import type { ReviewPromptCoverageLoad, ReviewPromptCoverageState } from "./coverageQuery";
import {
  buildReviewPromptCoverageNotes,
  buildReviewPromptWarnings,
  type ReviewPrompt,
  type ReviewPromptCoverage,
} from "./reviewPromptDefinitions";

const countLabel = "Showings";

/** The main card above names the ranges' caveats once for the whole page. */
const noWarnings: ReadonlyArray<FunnelWarning> = [];

/** The groups replace the plain funnel's steps, so the chart is given none; one array, so a render is not a change. */
const noStages: ReadonlyArray<FunnelStage<string>> = [];

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected review prompt funnel error.";
}

function buildStages(funnel: ReviewPromptFunnel, counts: ReviewPromptFunnelCounts): ReadonlyArray<FunnelStage<string>> {
  return funnel.steps.map((step, index) => {
    const count = counts.stepCounts[index];
    if (count === undefined) {
      throw new Error(`Review prompt funnel step "${step.id}" has no count.`);
    }

    return { id: step.id, label: step.label, count };
  });
}

/** The funnel as a whole: the groups partition the showings, so it is their sum. */
function sumGroups(funnel: ReviewPromptFunnel, groups: ReadonlyArray<ReviewPromptFunnelGroup>): ReviewPromptFunnelCounts {
  return groups.reduce<ReviewPromptFunnelCounts>((totals, group) => ({
    stepCounts: totals.stepCounts.map((count, index) => count + (group.stepCounts[index] ?? 0)),
    actedPendingCount: totals.actedPendingCount + group.actedPendingCount,
    followUpPendingCount: totals.followUpPendingCount + group.followUpPendingCount,
  }), { stepCounts: funnel.steps.map(() => 0), actedPendingCount: 0, followUpPendingCount: 0 });
}

/** Names the showings whose last step reads events past the Acted window and can still grow, or `null`. */
function buildFollowUpPendingNote(funnel: ReviewPromptFunnel, counts: ReviewPromptFunnelCounts): string | null {
  const lastStep = funnel.steps[funnel.steps.length - 1];
  return funnel.followUpEventsSql === null || lastStep === undefined || counts.followUpPendingCount === 0
    ? null
    : `${lastStep.label} can still grow for ${counts.followUpPendingCount.toLocaleString("en-US")} of ${(counts.stepCounts[0] ?? 0).toLocaleString("en-US")} showings less than ${reviewPromptFollowUpDays} days old.`;
}

/** The coverage notes of each step with its own event, keyed apart from the prompt's. */
function buildStepCoverageNotes(
  funnel: ReviewPromptFunnel,
  prompt: ReviewPrompt,
  coverage: ReviewPromptCoverage,
  filters: AnalyticsFilterState,
): Readonly<Record<string, string | null>> {
  return Object.fromEntries(funnel.steps.flatMap((step) => {
    if (step.coverageSubject === null) {
      return [];
    }

    // Every step event is in released apps.
    const notes = buildReviewPromptCoverageNotes(step.coverageSubject, prompt.platforms, [], coverage, filters);
    const stepNotes: ReadonlyArray<readonly [string, string | null]> = [
      [
        `${step.id}-coverage`,
        notes.lateStarts === null ? null : `${step.label} is first reported on ${notes.lateStarts}, so showings before that or on older apps never reach it.`,
      ],
      [`${step.id}-not-reported`, notes.notReported === null ? null : `${step.label} — ${notes.notReported}`],
    ];
    return stepNotes;
  }));
}

function FunnelQueryError(props: Readonly<{ message: string; onRetry: () => void }>): JSX.Element {
  return (
    <div className="report-state report-state-error">
      <strong>Funnel query failed.</strong><span>{props.message}</span>
      <button className="filter-button" type="button" onClick={props.onRetry}>Retry</button>
    </div>
  );
}

type ReviewPromptFunnelProps = FunnelReportProps & Readonly<{
  prompt: ReviewPrompt;
  coverageLoad: ReviewPromptCoverageLoad;
}>;

type ReviewPromptRange = FunnelRangeReport<ReviewPromptFunnelReport> & Readonly<{
  totals: ReviewPromptFunnelCounts;
  hasEntries: boolean;
  available: boolean;
}>;

function useReviewPromptRanges(
  props: ReviewPromptFunnelProps,
  dimension: FunnelGroupByDimension | null,
): Readonly<{
  loadState: FunnelRangeReportsState<ReviewPromptFunnelReport>;
  retry: () => void;
  ranges: ReadonlyArray<ReviewPromptRange>;
  measured: ReadonlyArray<ReviewPromptRange>;
  hasEntries: boolean;
}> {
  const { prompt, filters, coverageLoad } = props;
  const { state } = coverageLoad;
  const loadReport = useMemo<FunnelReportLoader<ReviewPromptFunnelReport>>(
    () => (config, rangeFilters, signal) => loadReviewPromptFunnelReport(config, rangeFilters, prompt.id, dimension, signal),
    [dimension, prompt.id],
  );
  const { state: loadState, retry } = useFunnelRangeReports(props, loadReport, getErrorMessage);
  const ranges = useMemo(() => (loadState.status === "ready" ? loadState.ranges : []).map((range) => {
    const totals = sumGroups(reviewPromptFunnels[prompt.id], range.report.groups);
    const hasEntries = (totals.stepCounts[0] ?? 0) > 0;
    const available = hasEntries || (state.status === "ready" && prompt.platforms.some((platform) => {
      const firstSeen = state.coverage.firstSeen[prompt.id][platform];
      return filters.eventPlatforms.includes(platform) && firstSeen !== undefined && firstSeen.date <= range.dateRange.to;
    }));
    return { ...range, totals, hasEntries, available };
  }), [filters.eventPlatforms, loadState, prompt, state]);
  const measured = useMemo(() => ranges.filter((range) => range.available), [ranges]);
  if (loadState.status === "ready" && ranges.length === 0) {
    throw new Error(`${prompt.title} has no range A report.`);
  }

  return { loadState, retry, ranges, measured, hasEntries: ranges.some((range) => range.hasEntries) };
}

function coverageStatusNote(state: ReviewPromptCoverageState): string | null {
  if (state.status === "loading") return "Checking prompt coverage…";
  if (state.status === "error") return "Prompt coverage could not be verified.";
  return null;
}

function EmptyReviewPromptFunnel({ prompt, coverageLoad, ranges }: ReviewPromptFunnelProps & Readonly<{
  ranges: ReadonlyArray<ReviewPromptRange>;
}>): JSX.Element {
  const note = coverageStatusNote(coverageLoad.state) ?? (ranges.some((range) => range.available)
    ? "No showings of this prompt match these filters."
    : "No prompt data for the selected platforms and dates.");
  return (
    <FunnelStepsEmptyChart
      countLabel={countLabel}
      steps={reviewPromptFunnels[prompt.id].steps}
      ranges={ranges}
      note={<strong>{note}</strong>}
    />
  );
}

/** One prompt's funnel of showings, with every caveat its ranges trigger; the coverage caveats join once coverage loads. */
export function ReviewPromptFunnelSection(
  props: ReviewPromptFunnelProps,
): JSX.Element {
  const { prompt, filters, coverageLoad } = props;
  const coverage = coverageLoad.state.status === "ready" ? coverageLoad.state.coverage : null;
  const funnel = reviewPromptFunnels[prompt.id];
  const { loadState, retry, ranges, measured, hasEntries } = useReviewPromptRanges(props, null);
  const chartRanges = useMemo(() => measured.map((range) => ({
    ...range,
    stages: buildStages(funnel, range.totals),
  })), [funnel, measured]);
  const groups = useMemo(() => buildFunnelRangeGroups(chartRanges), [chartRanges]);
  const warnings = useMemo(() => [
    ...ranges.flatMap((range) => {
      const rangeFilters = { ...filters, dateRange: range.dateRange };
      const promptWarnings = buildReviewPromptWarnings(
        prompt,
        // No funnel step is Gone, so its maturing caveat stays with the outcome chart's Maturing stack.
        { shownCount: range.totals.stepCounts[0] ?? 0, maturingCount: 0, actedPendingCount: range.totals.actedPendingCount },
        coverage,
        rangeFilters,
      );
      return buildFunnelRangeWarnings(range, {
        ...Object.fromEntries(promptWarnings.map((warning) => [warning.id, warning.text])),
        ...(coverage === null ? {} : buildStepCoverageNotes(funnel, prompt, coverage, rangeFilters)),
        "follow-up-pending": buildFollowUpPendingNote(funnel, range.totals),
        coverage: hasEntries && !range.available ? coverageStatusNote(coverageLoad.state) : null,
        empty: range.available ? buildFunnelEmptyRangeNote(measured, range) : null,
      });
    }),
    ...(funnel.warning === null ? [] : [funnel.warning]),
  ], [coverage, coverageLoad.state, filters, funnel, hasEntries, measured, prompt, ranges]);
  const primaryRange = chartRanges[0];
  const isComparing = filters.comparisonDateRange !== null;

  return (
    <section className="dashboard-section funnel-report" data-testid="review-prompt-funnel">
      <FunnelSectionHeader
        funnelId={funnel.anchor.funnelId}
        title={prompt.title}
        warnings={warnings}
        explanation={prompt.id === "hard-reminder"
          ? "The Hard rating outcome counts saved answers in Review and Practice."
          : undefined}
        onDetailsNavigate={null}
      />

      {loadState.status === "error" ? <FunnelQueryError message={loadState.message} onRetry={retry} /> : null}
      {coverageLoad.state.status === "error" ? <FunnelQueryError message={coverageLoad.state.message} onRetry={coverageLoad.retry} /> : null}
      {loadState.status === "loading" ? (
        <FunnelStepsLoadingChart countLabel={countLabel} dateRange={filters.dateRange} isGrouped={isComparing} label={`Loading ${prompt.title} funnel…`} />
      ) : null}
      {loadState.status === "ready" && hasEntries === false ? (
        <EmptyReviewPromptFunnel {...props} ranges={ranges} />
      ) : null}
      {primaryRange !== undefined && hasEntries ? (
        <FunnelStepsChart anchor={funnel.anchor} stages={primaryRange.stages} groups={groups} countLabel={countLabel} dateRange={primaryRange.dateRange} />
      ) : null}

      {loadState.status === "ready" ? (
        <details className="funnel-explainer">
          <summary>How it&rsquo;s counted</summary>
          <p>Every step counts showings, so one person shown the prompt twice counts twice, and a showing counts at a step only after reaching every step above it. Each step is the same person after that showing:</p>
          <ul>
            {funnel.steps.map((step) => <li key={step.id}><strong>{step.label}:</strong> {step.rule}</li>)}
          </ul>
          <p>The platform and app version are the showing&rsquo;s own; the country and language filters keep a person as the table does. Test accounts, admins and excluded actors are left out.</p>
        </details>
      ) : null}
    </section>
  );
}

function buildGroupCounts(
  funnel: ReviewPromptFunnel,
  dimension: FunnelGroupByDimension,
  report: ReviewPromptFunnelReport,
): ReadonlyArray<FunnelGroupCounts<string>> {
  return report.groups.map((group) => ({
    key: group.key,
    label: buildFunnelGroupLabel(dimension, group.key),
    stages: buildStages(funnel, group),
  }));
}

export function ReviewPromptFunnelBreakdownSection(
  props: ReviewPromptFunnelProps & Readonly<{ dimension: FunnelGroupByDimension }>,
): JSX.Element {
  const { prompt, dimension, filters } = props;
  const funnel = reviewPromptFunnels[prompt.id];
  const title = `${prompt.title} by ${dimension.label.toLowerCase()}`;
  const { loadState, retry, ranges, measured, hasEntries } = useReviewPromptRanges(props, dimension);
  const [first, second] = measured;
  const groups = useMemo<FunnelChartGroups<string> | undefined>(() => {
    if (first === undefined || !hasEntries) {
      return undefined;
    }

    const firstGroups = buildGroupCounts(funnel, dimension, first.report);
    if (second === undefined) {
      return { kind: "groups", groups: foldFunnelGroups(dimension, firstGroups) };
    }

    return {
      kind: "range-pairs",
      rangeLabels: {
        a: formatFunnelRangeSeriesLabel(first.key, first.dateRange),
        b: formatFunnelRangeSeriesLabel(second.key, second.dateRange),
      },
      groups: foldComparedFunnelGroups(dimension, firstGroups, buildGroupCounts(funnel, dimension, second.report)),
    };
  }, [dimension, first, funnel, hasEntries, second]);

  return (
    <section className="dashboard-section funnel-report" data-testid={`review-prompt-funnel-by-${dimension.id}`}>
      <FunnelSectionHeader funnelId={funnel.anchor.funnelId} title={title} warnings={noWarnings} onDetailsNavigate={null} />

      {loadState.status === "error" ? <FunnelQueryError message={loadState.message} onRetry={retry} /> : null}
      {loadState.status === "loading" ? (
        <FunnelStepsLoadingChart countLabel={countLabel} dateRange={filters.dateRange} isGrouped label={`Loading ${title.toLowerCase()}…`} />
      ) : null}
      {loadState.status === "ready" && hasEntries === false ? (
        <EmptyReviewPromptFunnel {...props} ranges={ranges} />
      ) : null}
      {first !== undefined && groups !== undefined ? (
        <FunnelStepsChart anchor={funnel.anchor} stages={noStages} groups={groups} countLabel={countLabel} dateRange={first.dateRange} />
      ) : null}
    </section>
  );
}
