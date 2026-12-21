import type { JSX } from "react";
import { getPlatformLabel } from "../../charts/chartPrimitives";
import type { AnalyticsFilterState } from "../../filters/analyticsFilters";
import {
  buildFunnelRangeGroups,
  useFunnelRangeReports,
  type FunnelRangeReport,
} from "../funnels/funnelRangeReports";
import { FunnelSectionHeader } from "../funnels/FunnelSectionHeader";
import type { FunnelSectionProps } from "../funnels/funnelSections";
import { FunnelStepsChart, FunnelStepsEmptyChart } from "../funnels/FunnelStepsChart";
import {
  buildFunnelEmptyRangeNote,
  buildFunnelMaturingNote,
  buildFunnelRangeWarnings,
} from "../funnels/funnelWarnings";
import { studyDepthDayStartHour } from "../studyDepth/query";
import { paywallStepWindowDays } from "./attributionQuery";
import { paymentPathCharts } from "./paymentPathCharts";
import { loadPaymentPathsReport, type PaymentPathsReport } from "./paymentPaths";

export const paywallFunnelTitle = "Payment paths";

type PaymentRange = FunnelRangeReport<PaymentPathsReport>;
const platforms = ["ios", "android", "web"] as const;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected payment paths error.";
}

function coverageDates(coverage: PaymentPathsReport["coverage"]): string {
  return platforms.map((platform) => `${getPlatformLabel(platform)} ${coverage[platform] ?? "not yet seen"}`).join(" · ");
}

function rangeCoverage(range: PaymentRange, starts: ReadonlyArray<string | null>) {
  const available = starts.some((day) => day !== null && day <= range.dateRange.to);
  const partial = starts.some((day) => day === null || day > range.dateRange.from);
  return { ...range, available, partial };
}

function offerRangeCoverage(range: PaymentRange, selected: AnalyticsFilterState["eventPlatforms"]) {
  const { coverage } = range.report;
  const days = platforms.filter((platform) => selected.includes(platform)).map((platform) => coverage[platform]);
  // A server refusal without a device can enter from the earliest observed platform rollout.
  const earliest = Object.values(coverage).filter((day) => day !== null).sort()[0] ?? null;
  const starts = selected.includes("unattributed") ? [...days, earliest] : days;
  const directAvailable = days.some((day) => day !== null && day <= range.dateRange.to);
  return { ...rangeCoverage(range, starts), directAvailable };
}

function coverageNote(range: ReturnType<typeof offerRangeCoverage>): string | null {
  if (!range.available) return "No offer data for the selected platforms and dates.";
  if (!range.directAvailable) return "Only entries with an unresolved platform can count in this range.";
  return range.partial ? "Partial coverage. Entries start on each platform’s first observed day." : null;
}

function PaymentPathChart({ chart, ranges }: Readonly<{
  chart: (typeof paymentPathCharts)[number];
  ranges: ReadonlyArray<ReturnType<typeof rangeCoverage>>;
}>): JSX.Element {
  const styles = chart.anchor.funnelId === "styles";
  const unavailable = styles
    ? "Style settings tracking is unavailable for the selected platforms and dates."
    : "No offer data for the selected platforms and dates.";
  const views = ranges.filter((range) => range.available).map((range) => ({ ...range, ...chart.buildView(range.report) }));
  const warnings = views.flatMap((range) => buildFunnelRangeWarnings(range, {
    maturing: buildFunnelMaturingNote(range.maturing, range.entered),
    empty: buildFunnelEmptyRangeNote(views, range),
  }));
  const first = views[0];
  return (
    <section data-testid={`payment-path-${chart.anchor.funnelId}`}>
      <FunnelSectionHeader
        funnelId={chart.anchor.funnelId}
        title={chart.title}
        warnings={warnings}
        onDetailsNavigate={null}
      />
      {styles ? (
        <p className="activity-coverage-note">First style settings opening (UTC) · {coverageDates(ranges[0].report.styleCoverage)}</p>
      ) : null}
      {styles && first !== undefined ? ranges.map((range) => (
        range.available && !range.partial ? null : (
          <p className="activity-coverage-note" key={range.key}>
            {range.seriesLabel === null ? "" : `${range.seriesLabel} · `}
            {range.available ? "Partial coverage. Entries start on each platform’s first recorded opening day." : unavailable}
          </p>
        )
      )) : null}
      {first !== undefined && views.some((range) => range.hasEntries) ? (
        <FunnelStepsChart
          anchor={chart.anchor}
          stages={first.stages}
          groups={buildFunnelRangeGroups(views)}
          countLabel="People"
          dateRange={first.dateRange}
        />
      ) : (
        <FunnelStepsEmptyChart
          countLabel="People"
          steps={chart.milestones}
          ranges={ranges}
          note={<strong>{first === undefined ? unavailable : "No entries match these filters."}</strong>}
        />
      )}
    </section>
  );
}

function PaymentPaths({ ranges, filters }: Readonly<{
  ranges: ReadonlyArray<PaymentRange>;
  filters: AnalyticsFilterState;
}>): JSX.Element {
  const views = ranges.map((range) => offerRangeCoverage(range, filters.eventPlatforms));
  const stylePlatforms = platforms.filter((platform) => filters.eventPlatforms.includes(platform));
  const styleViews = ranges.map((range) => rangeCoverage(range, stylePlatforms.map((platform) => range.report.styleCoverage[platform])));
  const coverage = ranges[0].report.coverage;
  return (
    <>
      <p className="activity-coverage-note">
        {paywallStepWindowDays} days from entry · Premium trials and direct buyers · First preview, hint or offer (UTC) · {coverageDates(coverage)}
      </p>
      {views.map((range) => {
        const note = coverageNote(range);
        return note === null ? null : (
          <p className="activity-coverage-note" key={range.key}>
            Premium trials and direct buyers · {range.seriesLabel === null ? "" : `${range.seriesLabel} · `}{note}
          </p>
        );
      })}
      <div className="level-1-metrics-grid payment-paths">
        {paymentPathCharts.map((chart) => (
          <PaymentPathChart key={chart.anchor.funnelId} chart={chart} ranges={chart.anchor.funnelId === "styles" ? styleViews : views} />
        ))}
        <section>
          <h2>Direct Styles buyers</h2>
          <p className="activity-coverage-note">By UTC charge date from Settings, app open or chat offers with no linked Keep request.</p>
          {views.map((range) => (
            <div className="funnel-detail-row" key={range.key}>
              <span>{range.seriesLabel ?? `${range.dateRange.from} – ${range.dateRange.to}`}</span>
              <strong>{range.directAvailable ? range.report.directStylesBuyers.toLocaleString("en-US") : "Unavailable"}</strong>
            </div>
          ))}
        </section>
      </div>
      <details className="funnel-explainer">
        <summary>How it&rsquo;s counted</summary>
        <p>Each path counts people once from their first qualifying step in the selected UTC dates. Later steps can fall after the end date. A person can enter several paths.</p>
        <p>Opening any style settings screen counts even without an edit. A preview must start on a platform where the person opened style settings. Keep links that preview to its offer.</p>
        <p>Only the new offers count. Platform filters apply to entry, or to the price view for direct buyers. Refusals without a device count under Unresolved from the earliest rollout.</p>
        <p>AI limits use a recorded refusal or an estimate from monthly app-funded messages and server send records. Study days start at {String(studyDepthDayStartHour).padStart(2, "0")}:00 in the answer’s time zone (UTC if absent). The app may open in a different zone during travel.</p>
        <p>Counts are lower bounds. Missing events, merged accounts and access changes can affect timing and totals. Trials and payments need server confirmation and a unique checkout match. Repeated requests, including resumed web checkouts, can prevent a match.</p>
      </details>
    </>
  );
}

export function PaywallFunnelSection(props: FunnelSectionProps): JSX.Element {
  const { state, retry } = useFunnelRangeReports(props, loadPaymentPathsReport, getErrorMessage);
  return (
    <section className="dashboard-section funnel-report journeys-paywall">
      <FunnelSectionHeader
        funnelId="paywall"
        title={paywallFunnelTitle}
        warnings={[]}
        onDetailsNavigate={props.onDetailsNavigate}
      />
      {state.status === "loading" ? <div className="report-state" role="status">Loading payment paths…</div> : null}
      {state.status === "error" ? (
        <div className="report-state report-state-error" role="alert">
          <strong>Payment paths query failed.</strong>
          <span>{state.message}</span>
          <button className="filter-button" type="button" onClick={retry}>Retry</button>
        </div>
      ) : null}
      {state.status === "ready" ? <PaymentPaths ranges={state.ranges} filters={props.filters} /> : null}
    </section>
  );
}
