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
import { formatPercentage, FunnelStepsChart, FunnelStepsEmptyChart } from "../funnels/FunnelStepsChart";
import {
  buildFunnelEmptyRangeNote,
  buildFunnelMaturingNote,
  buildFunnelRangeWarnings,
} from "../funnels/funnelWarnings";
import { studyDepthDayStartHour } from "../studyDepth/query";
import { paywallStepWindowDays } from "./attributionQuery";
import { paymentPathCharts } from "./paymentPathCharts";
import { loadPaymentPathsReport, paymentPlatforms as platforms, type PaymentPathsReport } from "./paymentPaths";

export const paywallFunnelTitle = "Payment paths";

type PaymentRange = FunnelRangeReport<PaymentPathsReport>;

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

function offerRangeCoverage(
  range: PaymentRange,
  selected: AnalyticsFilterState["eventPlatforms"],
  coverage: PaymentPathsReport["coverage"],
) {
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

type PaymentChart = (typeof paymentPathCharts)[number];
type PathRange = ReturnType<typeof rangeCoverage> & ReturnType<PaymentChart["buildView"]>;

function trialRate(trials: number, requests: number): string {
  if (requests === 0) return "—";
  return `${trials.toLocaleString("en-US")} / ${requests.toLocaleString("en-US")} (${formatPercentage(trials, requests)})`;
}

function TrialBreakdown({ ranges }: Readonly<{ ranges: ReadonlyArray<PathRange> }>): JSX.Element {
  return (
    <div className="paywall-table-scroll" data-testid="trial-breakdown" role="region" aria-label="Trial eligibility at checkout" tabIndex={0}>
      <table className="payment-import-status-table">
        <caption>Trial eligibility at requested checkout · people</caption>
        <thead>
          <tr>
            <th scope="col">Range</th>
            <th scope="col">Trial-eligible</th>
            <th scope="col">Standard</th>
            <th scope="col">Unknown</th>
            <th scope="col">Trials / eligible</th>
            <th scope="col">Trials / all requests</th>
          </tr>
        </thead>
        <tbody>
          {ranges.map(({ key, seriesLabel, available, dateRange, counts }) => {
            const offers = available ? counts.offers : null;
            return (
              <tr key={key}>
                <th scope="row">{seriesLabel ?? `${dateRange.from} – ${dateRange.to}`}</th>
                <td>{offers?.eligible.toLocaleString("en-US") ?? "—"}</td>
                <td>{offers?.standard.toLocaleString("en-US") ?? "—"}</td>
                <td>{offers?.unknown.toLocaleString("en-US") ?? "—"}</td>
                <td>{offers === null ? "—" : trialRate(offers.eligibleTrials, offers.eligible)}</td>
                <td>{offers === null ? "—" : trialRate(counts.confirmed, counts.checkout)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TrackingNote({ range }: Readonly<{ range: PathRange }>): JSX.Element | null {
  const { counts: { androidCheckout, checkout }, partialSteps, key, seriesLabel } = range;
  if (partialSteps.length === 0 && checkout === 0) return null;
  return (
    <p className="activity-coverage-note">
      {seriesLabel === null ? "" : `${key.toUpperCase()} · `}
      {partialSteps.length === 0 ? "" : `Partial coverage · ${partialSteps.map((step) => step.label).join(", ")}. `}
      {checkout > 0 ? `${androidCheckout.toLocaleString("en-US")} of ${checkout.toLocaleString("en-US")} requested checkout on Android.` : null}
    </p>
  );
}

function AppOpenBreakdown({ ranges }: Readonly<{ ranges: ReadonlyArray<PaymentRange> }>): JSX.Element | null {
  if (!ranges.some((range) => range.report.appOpen.opened > 0)) return null;
  return (
    <div data-testid="app-open-breakdown">
      <p className="activity-coverage-note">
        Partial coverage. Offer eligibility requires a recorded reservation or a visible price. Older apps didn’t report decisions.
        Trial eligibility is measured separately at checkout.
      </p>
      {ranges.map(({ key, seriesLabel, report: { appOpen } }) => {
        const withoutPrice = appOpen.opened - appOpen.priced;
        return (
          <div key={key} data-testid={`app-open-reasons-${key}`}>
            <p><strong>{seriesLabel === null ? "" : `${seriesLabel} · `}Returned without a recorded price · {withoutPrice.toLocaleString("en-US")}</strong></p>
            {withoutPrice === 0 ? null : appOpen.reasons.map((group) => (
              <div className="funnel-detail-row" key={group.label}>
                <span>
                  {group.label}
                  {group.details.map(({ name, people }) => (
                    <span key={name}> · {name}{group.details.length > 1 ? ` ${people.toLocaleString("en-US")}` : ""}</span>
                  ))}
                </span>
                <strong>{group.total.toLocaleString("en-US")}</strong>
              </div>
            ))}
          </div>
        );
      })}
      <p className="activity-coverage-note">
        One reason per person. The latest granted offer takes priority, then the latest recorded reason.
      </p>
    </div>
  );
}

function PaymentPathChart({ chart, ranges }: Readonly<{
  chart: PaymentChart;
  ranges: ReadonlyArray<ReturnType<typeof rangeCoverage>>;
}>): JSX.Element {
  const styleSettings = chart.anchor.funnelId === "styles";
  const unavailable = styleSettings
    ? "Style settings tracking is unavailable for the selected platforms and dates."
    : "No offer data for the selected platforms and dates.";
  const allViews = ranges.map((range) => {
    const view = chart.buildView(range.report);
    const stages = range.available ? view.stages : view.stages.map((step) => ({ ...step, unavailable: true }));
    return { ...range, ...view, stages };
  });
  const views = allViews.filter((range) => range.available);
  const warnings = views.flatMap((range) => buildFunnelRangeWarnings(range, {
    maturing: buildFunnelMaturingNote(range.maturing, range.entered),
    empty: buildFunnelEmptyRangeNote(views, range),
  }));
  const first = views[0];
  const hasEntries = views.some((range) => range.hasEntries);
  return (
    <section data-testid={`payment-path-${chart.anchor.funnelId}`}>
      <FunnelSectionHeader
        funnelId={chart.anchor.funnelId}
        title={chart.title}
        warnings={warnings}
        onDetailsNavigate={null}
      />
      {styleSettings ? (
        <p className="activity-coverage-note">First style settings opening (UTC) · {coverageDates(ranges[0].report.styleCoverage)}</p>
      ) : null}
      {styleSettings && first !== undefined ? ranges.map((range) => (
        range.available && !range.partial ? null : (
          <p className="activity-coverage-note" key={range.key}>
            {range.seriesLabel === null ? "" : `${range.seriesLabel} · `}
            {range.available ? "Partial coverage. Entries start on each platform’s first recorded opening day." : unavailable}
          </p>
        )
      )) : null}
      {first !== undefined && hasEntries ? (
        <FunnelStepsChart
          anchor={chart.anchor}
          stages={first.stages}
          groups={buildFunnelRangeGroups(allViews)}
          countLabel="People"
          dateRange={allViews[0].dateRange}
        />
      ) : (
        <FunnelStepsEmptyChart
          countLabel="People"
          steps={chart.milestones}
          ranges={allViews}
          note={<strong>{first === undefined ? unavailable : "No entries match these filters."}</strong>}
        />
      )}
      {views.map((range) => <TrackingNote key={range.key} range={range} />)}
      {hasEntries && first?.counts.offers ? <TrialBreakdown ranges={allViews} /> : null}
      {chart.anchor.funnelId === "app-open" ? <AppOpenBreakdown ranges={views} /> : null}
    </section>
  );
}

function PaymentPaths({ ranges, filters }: Readonly<{
  ranges: ReadonlyArray<PaymentRange>;
  filters: AnalyticsFilterState;
}>): JSX.Element {
  const views = ranges.map((range) => offerRangeCoverage(range, filters.eventPlatforms, range.report.coverage));
  const openViews = ranges.map((range) => offerRangeCoverage(range, filters.eventPlatforms, range.report.appOpen.coverage));
  const stylePlatforms = platforms.filter((platform) => filters.eventPlatforms.includes(platform));
  const styleViews = ranges.map((range) => rangeCoverage(range, stylePlatforms.map((platform) => range.report.styleCoverage[platform])));
  const settingsViews = ranges.map((range) => offerRangeCoverage(range, filters.eventPlatforms, range.report.settings.coverage));
  const { coverage, appOpen, settings } = ranges[0].report;
  const notes = [
    { title: "App open", coverage: appOpen.coverage, views: openViews },
    { title: "Settings", coverage: settings.coverage, views: settingsViews },
  ].filter((note) => platforms.some((platform) => coverage[platform] !== note.coverage[platform]));
  notes.push({ title: notes.length ? "Other offers and direct buyers" : "Offers and direct buyers", coverage, views });
  return (
    <>
      <p className="activity-coverage-note">
        {paywallStepWindowDays} days from entry · First preview, hint or offer (UTC). App open also counts offer decisions. Settings also counts taps and openings.
      </p>
      {notes.map((note) => (
        <div key={note.title}>
          <p className="activity-coverage-note">
            {note.title} · {coverageDates(note.coverage)}
          </p>
          {note.views.map((range) => {
            const message = coverageNote(range);
            return message === null ? null : (
              <p className="activity-coverage-note" key={range.key}>
                {range.seriesLabel === null ? "" : `${range.seriesLabel} · `}{message}
              </p>
            );
          })}
        </div>
      ))}
      <p className="activity-coverage-note">
        A paywall can open before prices load. Older apps can report prices without taps or openings.
        “Checkout launched” means Google Play accepted the launch on Android. We can’t tell whether the checkout screen appeared.
        A dash means tracking is unavailable or the counts cannot form a rate.
      </p>
      <div className="level-1-metrics-grid payment-paths">
        {paymentPathCharts.map((chart) => (
          <PaymentPathChart
            key={chart.anchor.funnelId}
            chart={chart}
            ranges={chart.anchor.funnelId === "app-open" ? openViews : chart.anchor.funnelId === "styles" ? styleViews
              : chart.anchor.funnelId === "settings" || chart.anchor.funnelId === "settings-styles" ? settingsViews : views}
          />
        ))}
        <section>
          <h2>Direct Styles buyers</h2>
          <p className="activity-coverage-note">By UTC charge date from Settings, app open or chat offers with no linked Keep request.</p>
          {views.map((range) => (
            <div className="funnel-detail-row" key={range.key}>
              <span>{range.seriesLabel ?? `${range.dateRange.from} – ${range.dateRange.to}`}</span>
              <strong>{range.directAvailable ? range.report.directStylesBuyers.toLocaleString("en-US") : "—"}</strong>
            </div>
          ))}
        </section>
      </div>
      <details className="funnel-explainer">
        <summary>How it&rsquo;s counted</summary>
        <p>Each path counts people once from their first qualifying step in the selected UTC dates. Later steps can fall after the end date. A person can enter several paths.</p>
        <p>Settings taps follow a visit on the same platform. Chat and Settings openings require a matching tap. Price counts are independent of opening tracking. Confirmations count even without a recorded Play launch.</p>
        <p>Each person counts once per path at checkout. The request linked to a confirmed trial takes priority, then the latest request. Only an explicit free trial offer counts as trial-eligible. The all-requests rate includes trials with an unknown offer. The eligible rate excludes them.</p>
        <p>A zero for Settings taps or openings requires a visit at or after the first observed event on that platform and app version. Web builds can share a version, so web visits alone cannot establish a zero.</p>
        <p>Opening any style settings screen counts even without an edit. A preview must start on a platform where the person opened style settings. Keep links that preview to its offer.</p>
        <p>Only the new offers count. Platform filters apply to entry, or to the price view for direct buyers. Refusals without a device count under Unresolved from the earliest rollout.</p>
        <p>AI limits use a recorded refusal or an estimate from monthly app-funded messages and server send records. Study days start at {String(studyDepthDayStartHour).padStart(2, "0")}:00 in the answer’s time zone (UTC if absent). The app may open in a different zone during travel.</p>
        <p>App-open decisions must match the later launch’s platform and session, even when study happened elsewhere. A return from the background counts as a skip only if every later open was from the background.</p>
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
