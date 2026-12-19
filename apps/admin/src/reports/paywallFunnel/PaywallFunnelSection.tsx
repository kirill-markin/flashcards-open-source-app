import { useId, useMemo, type JSX } from "react";
import type { AdminAppConfig } from "../../config";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import type { FunnelAnchor } from "../funnels/funnelAnchorUrl";
import {
  buildFunnelRangeGroups,
  useFunnelRangeReports,
} from "../funnels/funnelRangeReports";
import { FunnelSectionHeader } from "../funnels/FunnelSectionHeader";
import type { FunnelSectionProps } from "../funnels/funnelSections";
import {
  FunnelStepsChart,
  FunnelStepsEmptyChart,
  FunnelStepsLoadingChart,
  formatPercentage,
  type FunnelStage,
} from "../funnels/FunnelStepsChart";
import {
  buildFunnelEmptyRangeNote,
  buildFunnelMaturingNote,
  buildFunnelRangeWarnings,
} from "../funnels/funnelWarnings";
import {
  loadPaywallFunnelReport,
  paywallContentVersion,
  paywallFirstPaymentWindowDays,
  paywallFunnelStartDate,
  type PaywallFunnelCounts,
  type PaywallFunnelReport,
} from "./query";

const funnelStepIds = ["paywall-shown", "premium-clicked", "purchase-started", "converted", "paid"] as const;

type FunnelStepId = (typeof funnelStepIds)[number];

export const paywallFunnelAnchor: FunnelAnchor<FunnelStepId> = {
  funnelId: "paywall",
  stepIds: funnelStepIds,
};

export const paywallFunnelTitle = "Paywall to purchase";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected paywall funnel error.";
}

function loadReport(
  config: AdminAppConfig,
  filters: AnalyticsFilterState,
  signal: AbortSignal,
): Promise<PaywallFunnelReport> {
  return loadPaywallFunnelReport(config, filters, null, signal);
}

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

function fraction(value: number, total: number): string {
  return total === 0 ? "—" : `${value} / ${total} (${formatPercentage(value, total)})`;
}

function PaywallBreakdown({ report, label }: Readonly<{ report: PaywallFunnelReport; label: string }>): JSX.Element {
  const rangeId = useId();
  const cohortsId = `${rangeId}-cohorts`;
  const sourcesId = `${rangeId}-sources`;
  const people = report.groups[0] ?? emptyCounts;
  return (
    <div className="funnel-detail-card">
      <h3 id={rangeId}>{label}</h3>
      <p><strong>First payers by charge date · {report.coverage === "unavailable" ? "Unavailable" : report.payers}</strong>
        {report.coverage === "partial" ? " (partial)" : null}
        {report.payers > 0 ? ` · No linked checkout ${report.unlinked} · Ambiguous source ${report.ambiguous}` : null}</p>
      {report.missingOwner + report.unclassified + report.unpriced > 0 ? (
        <p>Store records before country and language filters · No verified buyer {report.missingOwner} · Unclassified charges {report.unclassified} · Styles sales missing a price {report.unpriced}. These groups can overlap.</p>
      ) : null}
      {report.unknownAccess > 0 ? <p>Access at entry was uncertain for {report.unknownAccess} people. Those starts are excluded.</p> : null}
      <h4 id={cohortsId}>Verified first payments within {paywallFirstPaymentWindowDays} days across all stores</h4>
      <p id={`${cohortsId}-note`}>Counts and rates are partial. New users are split by their first confirmed price view before payment.</p>
      <div className="paywall-table-scroll" role="region" aria-labelledby={`${rangeId} ${cohortsId}`} tabIndex={0}>
        <table className="payment-import-status-table" aria-labelledby={cohortsId} aria-describedby={`${cohortsId}-note`}>
          <thead><tr><th scope="col">Starting point</th><th scope="col">People</th><th scope="col">Paid so far</th>
            <th scope="col">Still open</th><th scope="col">Paid / elapsed</th><th scope="col">Per 1,000</th>
            <th scope="col">Within import dates</th><th scope="col">Unresolved charges in window</th>
            <th scope="col">5+ cards / measured</th><th scope="col">Card count unknown</th><th scope="col">Review ≤ 1h</th>
            <th scope="col">7-day return (lower bound)</th><th scope="col">No follow-up / elapsed</th></tr></thead>
          <tbody>
            {report.cohorts.length === 0 ? <tr><td colSpan={13}>No eligible starts in these dates.</td></tr> : null}
            {report.cohorts.map((group) => (
              <tr key={`${group.segment}/${group.version ?? ""}`}>
                <th scope="row">{group.segment}{group.version === null ? null : <span>↳ {group.version}</span>}</th>
                <td>{group.people}</td><td>{group.paid ?? "—"}</td><td>{group.people - group.mature}</td>
                <td>{group.mature > 0 ? `${group.maturePaid ?? "—"} / ${group.mature}` : "—"}</td>
                <td>{group.maturePaid === null ? "—" : (1000 * group.maturePaid / group.mature).toFixed(1)}</td>
                <td>{fraction(group.imported, group.mature)}</td><td>{fraction(group.uncertain, group.mature)}</td>
                <td>{fraction(group.five, group.measured)}</td><td>{group.cardsUnknown}</td>
                <td>{fraction(group.reviewed, group.reviewClosed)}</td>
                <td>{group.returnObserved === 0 ? "—" : fraction(group.returned, group.returnClosed)}</td>
                <td>{fraction(group.returnClosed - group.returnObserved, group.returnClosed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p><strong>First style choice and preview · {report.previews} people</strong> → Keep {report.kept} → Price shown {report.visible} → Product chosen {report.chosen} → Checkout {report.started} → Linked first payment {report.paid}</p>
      {report.expired > 0 ? <p>Expired previews · {report.expired} people. They can still choose Keep later.</p> : null}
      <p><strong>Chat hint · {report.hints} people</strong> → Saw a linked price {fraction(report.opened, report.hints)}</p>
      {people.paywallShownCount > 0 ? (
        <p><strong>People who opened a paywall</strong> · Premium {people.premiumCount} · Trial {people.trialCount} · Continue free {people.freeCount} · Closed {people.dismissedCount} · No reported choice {people.unknownChoiceCount}</p>
      ) : null}
      {report.sources.length > 0 ? (
        <>
          <h4 id={sourcesId}>Paywall openings by entry point and version</h4>
          <p id={`${sourcesId}-note`}>Older openings do not establish price visibility. Actions can overlap.</p>
          <div className="paywall-table-scroll" role="region" aria-labelledby={`${rangeId} ${sourcesId}`} tabIndex={0}>
            <table className="payment-import-status-table" aria-labelledby={sourcesId} aria-describedby={`${sourcesId}-note`}>
              <thead><tr><th scope="col">Entry point / version</th><th scope="col">Opened</th><th scope="col">Price visible</th>
                <th scope="col">Premium</th><th scope="col">Styles</th><th scope="col">Checkout</th><th scope="col">Linked first payment</th>
                <th scope="col">Free</th><th scope="col">Closed</th><th scope="col">No choice reported</th>
                <th scope="col">Cancelled</th><th scope="col">Failed</th><th scope="col">Pending</th></tr></thead>
              <tbody>{report.sources.map((row) => (
                <tr key={`${row.entry}/${row.version}`}>
                  <th scope="row">{row.entry.replaceAll("_", " ")}<span>{row.version}</span></th>
                  <td>{row.shown}</td><td>{row.prices ?? "—"}</td><td>{row.premium}</td><td>{row.styles}</td><td>{row.checkout}</td><td>{row.paid}</td>
                  <td>{row.free}</td><td>{row.dismissed}</td><td>{row.noChoice}</td>
                  <td>{row.cancelled}</td><td>{row.failed}</td><td>{row.pending}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </>
      ) : null}
      <p>Apple and Google cover only known records. Styles sales have no completeness guarantee. Stripe subscription coverage (UTC, end exclusive) · {report.covered ?? "unavailable"}. A dash means the result is unknown or has no denominator.</p>
    </div>
  );
}

function buildFirstPaymentPendingNote(pendingCount: number, entryCount: number): string | null {
  return pendingCount === 0
    ? null
    : `${pendingCount.toLocaleString("en-US")} of ${entryCount.toLocaleString("en-US")} people entered less than ${paywallFirstPaymentWindowDays} days ago; their first payments can still arrive.`;
}

export function PaywallFunnelSection(props: FunnelSectionProps): JSX.Element {
  const { state: loadState, retry } = useFunnelRangeReports(props, loadReport, getErrorMessage);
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

      {rangeViews.map((range) => (
        <PaywallBreakdown key={range.key} report={range.report}
          label={range.seriesLabel ?? `${range.dateRange.from} – ${range.dateRange.to}`} />
      ))}

      {primaryRange !== undefined ? (
        <details className="funnel-explainer">
          <summary>How it&rsquo;s counted</summary>
          <div className="funnel-detail-row funnel-explainer-figure"><span>Paywall entries still inside 7-day window</span><strong>{primaryRange.totals.maturingCount.toLocaleString("en-US")}</strong></div>
          <div className="funnel-detail-row funnel-explainer-figure"><span>Paywall entries still inside {paywallFirstPaymentWindowDays}-day first-payment window</span><strong>{primaryRange.totals.firstPaymentPendingCount.toLocaleString("en-US")}</strong></div>
          <p>The chart starts at each person’s first paywall opening in the selected UTC dates. Only <code>{paywallContentVersion}</code> confirms visible prices. Later openings can count within seven days. The preview and hint paths also allow seven days to reach checkout or open prices. The source table credits the actual sheet. A chat hint has its own denominator. Missing analytics leaves the action unknown.</p>
          <p>Checkout follows the same product choice on the same presentation. Older clients without presentation IDs can show a Premium tap through a unique checkout. A payment needs a presentation ID and exactly one matching checkout for that person, product and store in the preceding 14 days. A trial needs a first charge on the same subscription to count as paid. Only a verified positive production charge can establish a first payer.</p>
          <p>New and returning users start at their first app launch in the range. First Launch rules check all earlier trusted activity and allow the demo card. First preview and first platform-funded free chat use their own dates and can overlap. People with prior payments, grants or active access at entry are excluded. Guest merges count once. Country and language filter the person. Platform filters the starting event, or the store for payments by date.</p>
          <p>Per 1,000 uses people with 21 days elapsed. Import dates show how many of those windows fit inside all three stores’ latest scans. Unresolved windows overlap an unpriced sale, an unclassified charge or a charge without a verified buyer. A gap can affect anyone in that window.</p>
          <p>A person reaches 5+ cards as soon as one free chat request creates at least five cards within 21 days, including imports. Otherwise, any missing result leaves the outcome unknown. People without a free chat are outside both groups. Review counts people who revealed or answered a card within an hour of their first confirmed 5+ result.</p>
          <p>The 7-day return rate counts people who reopened the app between 24 hours and seven days after entry. Everyone with seven days elapsed stays in the denominator, even when no app open or screen view was reported in that interval. That makes the rate a lower bound.</p>
          <p>Compare dates before and after the shared release and check for <code>{paywallContentVersion}</code>. Changes cannot isolate one button’s effect. Reconcile revenue and renewals in Who paid us after 30–60 days.</p>
        </details>
      ) : null}
    </section>
  );
}
