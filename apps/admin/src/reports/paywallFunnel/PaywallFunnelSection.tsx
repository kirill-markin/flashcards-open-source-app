import { useMemo, type JSX } from "react";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import type { FunnelAnchor } from "../funnels/funnelAnchorUrl";
import { buildFunnelRangeGroups } from "../funnels/funnelRangeReports";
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
import {
  paywallContentVersion,
  paywallFirstPaymentWindowDays,
  paywallFunnelStartDate,
  type PaywallFunnelCounts,
} from "./query";
import { usePaywallFunnelReports } from "./usePaywallFunnelReports";

const funnelStepIds = ["paywall-shown", "premium-clicked", "purchase-started", "converted", "paid"] as const;

type FunnelStepId = (typeof funnelStepIds)[number];

export const paywallFunnelAnchor: FunnelAnchor<FunnelStepId> = {
  funnelId: "paywall",
  stepIds: funnelStepIds,
};

export const paywallFunnelTitle = "Paywall to purchase";

function buildStartDateNote(dateRange: AnalyticsFilterState["dateRange"]): string | null {
  if (dateRange.to < paywallFunnelStartDate) {
    return `Paywall entries count from ${paywallFunnelStartDate}, the first day the paywall events could be reported, so the selected range has no data.`;
  }

  return dateRange.from < paywallFunnelStartDate
    ? `Paywall entries count from ${paywallFunnelStartDate}, the first day the paywall events could be reported, so there is no data before that day.`
    : null;
}

function buildStages(counts: PaywallFunnelCounts): ReadonlyArray<FunnelStage<FunnelStepId>> {
  const stages: Readonly<
    Record<FunnelStepId, Readonly<{ label: string; count: number }>>
  > = {
    "paywall-shown": { label: "Paywall opened", count: counts.paywallShownCount },
    "premium-clicked": { label: "Product chosen", count: counts.productCount },
    "purchase-started": { label: "Checkout requested", count: counts.purchaseStartedCount },
    converted: { label: "Trial or first payment", count: counts.convertedCount },
    paid: { label: "Linked first payment", count: counts.paidCount },
  };

  return funnelStepIds.map((id) => ({ id, ...stages[id] }));
}

const emptyCounts: PaywallFunnelCounts = {
  paywallShownCount: 0, productCount: 0, premiumCount: 0, purchaseStartedCount: 0, convertedCount: 0,
  trialCount: 0, paidCount: 0, freeCount: 0, dismissedCount: 0, unknownChoiceCount: 0,
  maturingCount: 0, firstPaymentPendingCount: 0,
};

function buildFirstPaymentPendingNote(pendingCount: number, entryCount: number): string | null {
  return pendingCount === 0
    ? null
    : `${pendingCount.toLocaleString("en-US")} of ${entryCount.toLocaleString("en-US")} people entered less than ${paywallFirstPaymentWindowDays} days ago; their first payments can still arrive.`;
}

export function PaywallFunnelSection(props: FunnelSectionProps): JSX.Element {
  const { state: loadState, retry } = usePaywallFunnelReports(props);
  const rangeViews = useMemo(
    () => (loadState.status === "ready" ? loadState.ranges : []).map((range) => {
      const totals = range.report.groups[0] ?? emptyCounts;
      return { ...range, totals, stages: buildStages(totals), hasEntries: totals.paywallShownCount > 0 };
    }),
    [loadState],
  );
  const groups = useMemo(() => buildFunnelRangeGroups(rangeViews), [rangeViews]);
  const warnings = useMemo(() => rangeViews.flatMap((range) => buildFunnelRangeWarnings(range, {
    "start-date": buildStartDateNote(range.dateRange),
    maturing: buildFunnelMaturingNote(range.totals.maturingCount, range.totals.paywallShownCount),
    "first-payment-pending": buildFirstPaymentPendingNote(range.totals.firstPaymentPendingCount, range.totals.paywallShownCount),
    empty: buildFunnelEmptyRangeNote(rangeViews, range),
  })), [rangeViews]);
  const primaryRange = rangeViews[0];
  const hasEntries = rangeViews.some((range) => range.hasEntries);
  const isComparing = props.filters.comparisonDateRange !== null;

  return (
    <section className="dashboard-section funnel-report journeys-paywall">
      <FunnelSectionHeader funnelId={paywallFunnelAnchor.funnelId} title={paywallFunnelTitle} warnings={warnings} onDetailsNavigate={props.onDetailsNavigate} />

      {loadState.status === "error" ? <div className="report-state report-state-error"><strong>Funnel query failed.</strong><span>{loadState.message}</span><button className="filter-button" type="button" onClick={retry}>Retry</button></div> : null}

      {loadState.status === "loading" ? (
        <FunnelStepsLoadingChart
          countLabel="People"
          dateRange={props.filters.dateRange}
          isGrouped={isComparing}
          label="Loading paywall funnel…"
        />
      ) : null}
      {loadState.status === "ready" && hasEntries === false ? (
        <FunnelStepsEmptyChart
          countLabel="People"
          dateRange={props.filters.dateRange}
          isGrouped={isComparing}
          note={<><strong>No paywall views match these filters.</strong><span>A person enters this funnel when a web, iOS or Android client reports the paywall reaching the screen on a selected day.</span></>}
        />
      ) : null}

      {primaryRange !== undefined && hasEntries ? (
        <FunnelStepsChart
          anchor={paywallFunnelAnchor}
          stages={primaryRange.stages}
          groups={groups}
          countLabel="People"
          dateRange={props.filters.dateRange}
        />
      ) : null}

      {primaryRange !== undefined ? (
        <details className="funnel-explainer">
          <summary>How it&rsquo;s counted</summary>
          <div className="funnel-detail-row funnel-explainer-figure"><span>Paywall entries still inside 7-day window</span><strong>{primaryRange.totals.maturingCount.toLocaleString("en-US")}</strong></div>
          <div className="funnel-detail-row funnel-explainer-figure"><span>Paywall entries still inside {paywallFirstPaymentWindowDays}-day first-payment window</span><strong>{primaryRange.totals.firstPaymentPendingCount.toLocaleString("en-US")}</strong></div>
          <p>The chart starts at each person’s first paywall opening in the selected UTC dates. Only <code>{paywallContentVersion}</code> confirms visible prices. Later openings can count within seven days. Missing analytics leaves the action unknown.</p>
          <p>Checkout follows the same product choice on the same presentation. Older clients without presentation IDs can show a Premium tap through a unique checkout. A payment needs a presentation ID and exactly one matching checkout for that person, product and store in the preceding 14 days. A trial needs a first charge on the same subscription to count as paid. Only a verified positive production charge can establish a first payer.</p>
        </details>
      ) : null}
    </section>
  );
}
