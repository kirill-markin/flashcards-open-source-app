import { useMemo, type JSX } from "react";
import type { AdminAppConfig } from "../../config";
import { productEventDeviceTypes } from "../../adminApi";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import type { LevelOneMetricDetailsLink } from "../levelOneMetrics/LevelOneMetricDetailsLink";
import {
  buildFunnelRangeGroups,
  formatFunnelRangeSeriesLabel,
  useFunnelRangeReports,
  type FunnelRangeReport,
  type FunnelRangeReportsState,
} from "../funnels/funnelRangeReports";
import { FunnelSectionHeader } from "../funnels/FunnelSectionHeader";
import type { FunnelSectionProps } from "../funnels/funnelSections";
import {
  FunnelStepsChart,
  FunnelStepsEmptyChart,
  FunnelStepsLoadingChart,
  type FunnelStage,
} from "../funnels/FunnelStepsChart";
import {
  buildFunnelEmptyRangeNote,
  buildFunnelMaturingNote,
  buildFunnelRangeWarnings,
} from "../funnels/funnelWarnings";
import { firstLaunchFunnelAnchor, type FirstLaunchFunnelStepId } from "./firstLaunchFunnelAnchor";
import { firstLaunchFunnelTitle } from "./firstLaunchFunnelTitle";
import {
  firstLaunchDemoCardAllowanceSeconds,
  firstLaunchEngagedReviewThreshold,
  firstLaunchFunnelStartDate,
  loadFirstLaunchFunnelReport,
  type FirstLaunchFunnelCounts,
  type FirstLaunchFunnelGroup,
  type FirstLaunchFunnelReport,
} from "./query";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : `Unexpected ${firstLaunchFunnelTitle} error.`;
}

function loadReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  signal: AbortSignal,
): Promise<FirstLaunchFunnelReport> {
  return loadFirstLaunchFunnelReport(config, filters, null, signal);
}

/** The short note shown when the selected range starts before `firstLaunchFunnelStartDate`, or `null`. */
function buildStartDateNote(dateRange: AnalyticsFilterState["dateRange"]): string | null {
  if (dateRange.to < firstLaunchFunnelStartDate) {
    return `First launches count from ${firstLaunchFunnelStartDate}, the first day every app reported review screens and answer reveals, so the selected range has no data.`;
  }

  return dateRange.from < firstLaunchFunnelStartDate
    ? `First launches count from ${firstLaunchFunnelStartDate}, the first day every app reported review screens and answer reveals, so there is no data before that day.`
    : null;
}

export function buildFirstLaunchFunnelStages(
  counts: FirstLaunchFunnelCounts,
): ReadonlyArray<FunnelStage<FirstLaunchFunnelStepId>> {
  // Keyed by id, so the compiler demands every step exactly once; the order comes from `funnelStepIds`.
  const stages: Readonly<
    Record<FirstLaunchFunnelStepId, Readonly<{ label: string; count: number }>>
  > = {
    "first-launch": { label: "First app launch", count: counts.firstLaunchCount },
    "review-screen": { label: "Review screen", count: counts.reviewScreenCount },
    revealed: { label: "Answer revealed", count: counts.revealedCount },
    "one-review": { label: "1+ saved answer", count: counts.oneReviewCount },
    "review-and-card-added": { label: "1+ saved answer + 1+ card added", count: counts.reviewAndCardAddedCount },
    "two-reviews": { label: "2+ saved answers", count: counts.twoReviewsCount },
    "two-review-days": { label: "Saved answers on 2+ days", count: counts.twoReviewDaysCount },
    "engaged-returning": {
      label: `${firstLaunchEngagedReviewThreshold}+ saved answers on 3+ days`,
      count: counts.engagedReturningCount,
    },
  };

  return firstLaunchFunnelAnchor.stepIds.map((id) => ({ id, ...stages[id] }));
}

/** The funnel as a whole: the groups are a partition of the cohort, so it is their sum. */
function sumFunnelGroups(
  groups: ReadonlyArray<FirstLaunchFunnelGroup>,
): FirstLaunchFunnelCounts {
  return groups.reduce<FirstLaunchFunnelCounts>((totals, group) => ({
    firstLaunchCount: totals.firstLaunchCount + group.firstLaunchCount,
    reviewScreenCount: totals.reviewScreenCount + group.reviewScreenCount,
    revealedCount: totals.revealedCount + group.revealedCount,
    oneReviewCount: totals.oneReviewCount + group.oneReviewCount,
    reviewAndCardAddedCount: totals.reviewAndCardAddedCount + group.reviewAndCardAddedCount,
    twoReviewsCount: totals.twoReviewsCount + group.twoReviewsCount,
    twoReviewDaysCount: totals.twoReviewDaysCount + group.twoReviewDaysCount,
    engagedReturningCount: totals.engagedReturningCount + group.engagedReturningCount,
    maturingCount: totals.maturingCount + group.maturingCount,
  }), {
    firstLaunchCount: 0,
    reviewScreenCount: 0,
    revealedCount: 0,
    oneReviewCount: 0,
    reviewAndCardAddedCount: 0,
    twoReviewsCount: 0,
    twoReviewDaysCount: 0,
    engagedReturningCount: 0,
    maturingCount: 0,
  });
}

export const firstLaunchSteps = buildFirstLaunchFunnelStages(sumFunnelGroups([]));

export type FirstLaunchFunnelSectionProps = FunnelSectionProps & Readonly<{
  levelOneDetailsLink?: LevelOneMetricDetailsLink;
  showDropoffHeatmap?: boolean;
}>;

export function FirstLaunchFunnelSection(props: FirstLaunchFunnelSectionProps): JSX.Element {
  const filters = useMemo(() => ({
    ...props.filters,
    eventDeviceTypes: productEventDeviceTypes,
    appVersions: [],
  }), [props.filters]);
  const { state: loadState, primary, retry } = useFunnelRangeReports({ ...props, filters }, loadReport, getErrorMessage);
  return <FirstLaunchFunnelView {...props} loadState={loadState} primary={primary} retry={retry} />;
}

export function FirstLaunchFunnelView(props: FirstLaunchFunnelSectionProps & Readonly<{
  loadState: FunnelRangeReportsState<FirstLaunchFunnelReport>;
  primary: FunnelRangeReport<FirstLaunchFunnelReport> | null;
  retry: (() => void) | null;
  reportControls?: JSX.Element;
}>): JSX.Element {
  const { loadState, primary, retry } = props;
  const rangeViews = useMemo(
    () => (loadState.status === "ready" ? loadState.ranges : primary === null ? [] : [primary]).map((range) => {
      const totals = sumFunnelGroups(range.report.groups);
      return {
        ...range,
        available: range.dateRange.to >= firstLaunchFunnelStartDate,
        totals,
        stages: buildFirstLaunchFunnelStages(totals),
        hasEntries: totals.firstLaunchCount > 0,
      };
    }),
    [loadState, primary],
  );
  const coveredRanges = useMemo(
    () => rangeViews.filter((range) => range.available),
    [rangeViews],
  );
  const groups = useMemo(() => buildFunnelRangeGroups(coveredRanges), [coveredRanges]);
  const warnings = useMemo(() => rangeViews.flatMap((range) => buildFunnelRangeWarnings(range, {
    "start-date": buildStartDateNote(range.dateRange),
    maturing: buildFunnelMaturingNote(range.totals.maturingCount, range.totals.firstLaunchCount),
    empty: range.available ? buildFunnelEmptyRangeNote(coveredRanges, range) : null,
  })), [coveredRanges, rangeViews]);
  const chartRange = coveredRanges[0];
  const hasEntries = coveredRanges.some((range) => range.hasEntries);
  const comparisonDateRange = props.filters.comparisonDateRange;
  const comparisonLabel = comparisonDateRange === null ? null : formatFunnelRangeSeriesLabel("b", comparisonDateRange);
  const isComparing = comparisonLabel !== null;

  return (
    <section className="dashboard-section funnel-report" data-testid="first-launch-section">
      <FunnelSectionHeader
        funnelId={firstLaunchFunnelAnchor.funnelId}
        title={firstLaunchFunnelTitle}
        warnings={warnings}
        explanation="Answer reveals and saved answers count in both scheduled Review and Practice. A person can switch modes between steps."
        onDetailsNavigate={props.onDetailsNavigate}
        levelOneDetailsLink={props.levelOneDetailsLink}
      />

      {props.reportControls}
      {props.levelOneDetailsLink !== undefined && props.filters.eventDeviceTypes.length !== productEventDeviceTypes.length ? (
        <p className="activity-coverage-note">Not filtered by device.</p>
      ) : null}
      {props.levelOneDetailsLink !== undefined && props.filters.appVersions.length > 0 ? (
        <p className="activity-coverage-note">Not filtered by app version.</p>
      ) : null}
      {rangeViews.filter((range) => range.seriesLabel !== null && range.dateRange.to < firstLaunchFunnelStartDate).map((range) => (
        <p className="activity-coverage-note" key={range.key}>
          {range.seriesLabel} · No {firstLaunchFunnelTitle} data before {firstLaunchFunnelStartDate}.
        </p>
      ))}

      {loadState.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>{primary === null ? "Funnel query failed." : "Comparison query failed."}</strong>
          <span>{loadState.message}</span>
          {retry === null ? null : (
            <button className="filter-button" type="button" onClick={retry}>{primary === null ? "Retry" : "Retry comparison"}</button>
          )}
        </div>
      ) : null}

      {loadState.status === "loading" && !hasEntries ? (
        <FunnelStepsLoadingChart
          countLabel="People"
          dateRange={props.filters.dateRange}
          isGrouped={isComparing}
          label={`Loading ${firstLaunchFunnelTitle.toLowerCase()}…`}
        />
      ) : null}
      {loadState.status === "loading" && hasEntries && comparisonLabel !== null ? (
        <p className="activity-coverage-note" role="status">Loading {comparisonLabel}…</p>
      ) : null}
      {loadState.status === "ready" && hasEntries === false ? (
        <FunnelStepsEmptyChart
          countLabel="People"
          steps={rangeViews[0].stages}
          ranges={rangeViews}
          note={coveredRanges.length === 0
            ? <strong>{firstLaunchFunnelTitle} data is available from {firstLaunchFunnelStartDate}.</strong>
            : <><strong>No first app launches match in the covered dates.</strong><span>Only a person whose first event anywhere is launching the iOS, Android or web app on a selected day enters this funnel; a website visit, a sign-in page and a reconstructed open are not launches.</span></>}
        />
      ) : null}

      {chartRange !== undefined && hasEntries ? (
        <>
          <p className="activity-coverage-note" data-testid="first-launch-card-addition-coverage">
            Counts from “1+ saved answer + 1+ card added” onward are lower bounds where older additions cannot be confirmed.
          </p>
          <FunnelStepsChart
            anchor={firstLaunchFunnelAnchor}
            stages={chartRange.stages}
            groups={groups}
            countLabel="People"
            dateRange={chartRange.dateRange}
            dropoffHeatmap={props.showDropoffHeatmap ? { chartTitle: firstLaunchFunnelTitle, singleRangeLabel: null } : undefined}
          />
        </>
      ) : null}

      {primary !== null ? (
        <details className="funnel-explainer">
          <summary>How it&rsquo;s counted</summary>
          {coveredRanges.map((range) => (
            <div className="funnel-detail-row funnel-explainer-figure" key={range.key}>
              <span>{range.seriesLabel === null ? "" : `${range.seriesLabel} · `}First launches still inside 7-day window</span>
              <strong>{range.totals.maturingCount.toLocaleString("en-US")}</strong>
            </div>
          ))}
          <p>Every step counts people: a person adds at most one to each step, and counts at a step only after reaching every step above it.</p>
          <p>One row is one person, anchored at their first app launch on iOS, Android or web in the selected UTC dates, and only when that launch is their first trusted event anywhere. The one exception is a <code>card_created</code> up to {firstLaunchDemoCardAllowanceSeconds} seconds before it, the demo card the app seeds on first launch. A launch is an <code>app_opened</code> or a <code>screen_viewed</code> the app itself sent, whichever came first. The auth service&rsquo;s sign-in page is not the app, so its rows are ignored entirely; a reconstructed <code>app_opened</code> (origin <code>backfill</code>) is never a launch but still counts as earlier activity. First launches count from {firstLaunchFunnelStartDate}, the first UTC day every app reported review screens and answer reveals.</p>
          <p>Every step uses the same seven-day window after launch. The person opens the review screen, reveals an answer, then saves an answer. The launch itself can be the review-screen view.</p>
          <p>The first card addition can happen before or after the first saved answer. A manual save, a card created by the built-in AI or an external agent, or a catalog deck or workspace package import that adds cards all qualify. The automatic demo seed is excluded. For older saves without a clear source, a recorded creation counts only when it matches the saved card and the writer had already seeded a confirmed demo in the same workspace.</p>
          <p>The person must save another answer after both their first accepted answer and the card addition. Answers and distinct UTC study days accumulate from the first accepted answer, on any device. The later study steps exclude answers for which only the server receipt time is known. People with time left in their seven-day window can still advance.</p>
          <p>The platform is the first launch&rsquo;s, so a selection without iOS, Android or web empties this funnel; the country and language keep a person the way they do on General. Test accounts, admins and excluded actors are left out.</p>
        </details>
      ) : null}
    </section>
  );
}
