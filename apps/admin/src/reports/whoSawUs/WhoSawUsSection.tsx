import { useCallback, useMemo, type JSX, type ReactNode } from "react";
import * as d3 from "d3";
import type { ChartAnnotationTargetKey } from "../../../../backend/src/admin/chartAnnotationContract";
import { productEventDeviceTypes, type ProductEventDeviceType, type ReviewEventPlatform } from "../../adminApi";
import { ChartColorKey } from "../../charts/ChartLegends";
import { buildInProgressChartNote, placeChartNotes, type ChartNote } from "../../charts/chartNotes";
import { escapeHtml, formatGeneratedAt } from "../../charts/formatting";
import type { ReportBucketRange } from "../../charts/reportBucketChart";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import type { AnalyticsDateRange, SiteVisitorFilterState } from "../../filters/analyticsFilters";
import type { BarFreshness } from "../levelOneMetrics/breakdownReport";
import {
  LevelOneMetricDetailsButton,
  type LevelOneMetricDetailsLink,
} from "../levelOneMetrics/LevelOneMetricDetailsLink";
import { ReportBucketChart } from "../levelOneMetrics/ReportBucketChart";
import type { ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { useReportRange } from "../levelOneMetrics/useReportRange";
import { engagedRuleSwitchLabel } from "./engagedVisitorsQuery";
import {
  loadWhoSawUsReport,
  whoSawUsSeriesKeys,
  whoSawUsStoreSeriesKeys,
  type WhoSawUsReport,
  type WhoSawUsSeriesKey,
  type WhoSawUsStoreSeriesKey,
} from "./query";
import { buildStoreNotFinalChartNote, getStoreBarFreshness, storeNotFinalDayCounts } from "./storeDataFreshness";

export const whoSawUsSeriesLabels: Readonly<Record<WhoSawUsSeriesKey, string>> = {
  web: "Web engaged",
  "app-store": "App Store",
  "google-play": "Google Play",
};

export const whoSawUsSeriesColors: Readonly<Record<WhoSawUsSeriesKey, string>> = {
  web: "#4e79a7",
  "app-store": "#f28e2b",
  "google-play": "#59a14f",
};

/** The platform each series is seen on; agent and unattributed have none. */
const whoSawUsSeriesPlatforms: Readonly<Record<WhoSawUsSeriesKey, ReviewEventPlatform>> = {
  web: "web",
  "app-store": "ios",
  "google-play": "android",
};

/**
 * The main Level 1 chart stacks the series of the selected platforms, given as that selection; a
 * dataset page draws its own one alone.
 */
export type WhoSawUsChartSeries = ReadonlyArray<ReviewEventPlatform> | WhoSawUsSeriesKey;

function getDrawnSeriesKeys(series: WhoSawUsChartSeries): ReadonlyArray<WhoSawUsSeriesKey> {
  return typeof series === "string"
    ? [series]
    : whoSawUsSeriesKeys.filter((key) => series.includes(whoSawUsSeriesPlatforms[key]));
}

const noDrawnSeriesNote = "No Who saw us series exists for the selected platforms: Web engaged is web, App Store is iOS and Google Play is Android.";

export function chartAnnotationTargetForSeries(seriesKey: WhoSawUsSeriesKey): ChartAnnotationTargetKey {
  return seriesKey === "web" ? "web-engaged" : seriesKey;
}

const numberFormatter = d3.format(",");

function formatStoreValue(value: number | null, freshness: BarFreshness): string {
  if (value !== null) return `${numberFormatter(value)} · ${freshness === "final" ? "final" : "not final"}`;
  switch (freshness) {
    case "not-arrived":
      return "Not arrived yet";
    case "not-final":
      return "No data · not final";
    case "final":
      return "No data";
  }
}

function buildWhoSawUsChartRange(
  report: WhoSawUsReport,
  seriesKeys: ReadonlyArray<WhoSawUsSeriesKey>,
  annotationNotes: ReadonlyArray<ChartNote>,
): ReportBucketRange {
  const { today } = report.storeDelivery;
  return {
    buckets: report.buckets.map(({ bucket, visitorsBySeries }) => {
      const inProgress = bucket.to === today;
      const metrics = seriesKeys.map((key) => {
        const count = visitorsBySeries[key];
        const storeKey = findStoreSeriesKey(key);
        const freshness = storeKey === undefined ? "final" : getStoreBarFreshness(storeKey, report.storeDelivery, bucket);
        return {
          count,
          color: whoSawUsSeriesColors[key],
          notFinal: inProgress || freshness !== "final",
          label: whoSawUsSeriesLabels[key],
          valueText: storeKey === undefined ? (count === null ? "No data" : numberFormatter(count)) : formatStoreValue(count, freshness),
        };
      });
      const total = metrics.every((metric) => metric.count === null) ? null : d3.sum(metrics, (metric) => metric.count ?? 0);
      const rows = metrics.map(({ label, valueText }) => [label, valueText]);
      if (metrics.length > 1) {
        const totalLabel = metrics.some((metric) => metric.count === null) ? "Available total" : "Total";
        rows.push([totalLabel, total === null ? "No data" : numberFormatter(total)]);
      }
      const progress = inProgress ? "In progress through today." : "";
      return {
        bucket,
        values: metrics,
        description: [progress, ...rows.map(([label, value]) => `${label}: ${value}.`)].filter(Boolean).join(" "),
        tooltipHtml: [
          inProgress ? `<p class="tooltip-hint">${progress}</p>` : "",
          ...rows.map(([label, value]) => `<div class="tooltip-metric"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`),
          !inProgress && metrics.some((metric) => metric.notFinal)
            ? '<p class="tooltip-hint">Not final: store numbers for these days can still arrive or change.</p>'
            : "",
        ].join(""),
      };
    }),
    notes: placeChartNotes(
      [
        buildInProgressChartNote(today),
        ...seriesKeys.flatMap((key) => key === "web" ? [] : [buildStoreNotFinalChartNote(key, today)]),
        ...annotationNotes,
      ],
      report.buckets.map((entry) => entry.bucket),
    ),
  };
}

function findStoreSeriesKey(key: WhoSawUsSeriesKey): WhoSawUsStoreSeriesKey | undefined {
  return whoSawUsStoreSeriesKeys.find((store) => store === key);
}

const whoSawUsSeriesDescriptions: Readonly<Record<WhoSawUsSeriesKey, ReactNode>> = {
  web: <>
    site visitors engaged on a day: identified visitors after the shared exclusions, plus cookieless visitors (only automated traffic is dropped)
    <ul>
      <li>So an admin browsing without consent still counts</li>
      <li>Engaged on a day = 2+ page views, or 1+ page view and 1+ site action, such as a page read (10+ seconds on one page with a scroll, click or key press), a click, a deck install click, a catalog search, a copy, an answered language suggestion or a cookie consent grant</li>
      <li>Impressions are not actions: an app button, store QR code, language suggestion or cookie banner shown, a declined banner, or collection switched on or off</li>
      <li>Before {engagedRuleSwitchLabel}, the site did not send page reads yet, so 1+ page view and 1+ other site event counts, impressions included</li>
      <li>A bar with site visitors but no engaged one is 0; no site visitor at all is No data</li>
    </ul>
  </>,
  "app-store": "product page views by unique count, plus apps.apple.com browser views (Apple reports those without a unique count)",
  "google-play": "store listing visitors",
};

/** The (i) items of the main chart, which stacks every series. */
const allSeriesExplanation = <>
  <li>
    <strong>What it shows:</strong> approximate unique visitors per surface, stacked, per UTC day, week or month
    <ul>
      {whoSawUsSeriesKeys.map((key) => (
        <li key={key}><strong>{whoSawUsSeriesLabels[key]}:</strong> {whoSawUsSeriesDescriptions[key]}</li>
      ))}
      <li><strong>Platform filter:</strong> draws only the series of the selected platforms: Web engaged for web, App Store for iOS and Google Play for Android; Agent API and Unresolved have none</li>
      <li><strong>Device filter:</strong> not applied, because site and store visitors carry no device class</li>
      <li><strong>App version filter:</strong> not applied, because site and store visitors carry no app version</li>
      <li><strong>Weeks and months:</strong> an identified Web engaged visitor counts once per bar, engaged on any of its days; cookieless engaged visitors and store visitors are summed over the bar's days, because the cookieless id changes every day and the stores send no visitor ids</li>
    </ul>
  </li>
  <li>
    <strong>Caveats</strong>
    <ul>
      <li>Stores count per breakdown row, and the three surfaces overlap, so one person can be counted more than once</li>
      <li>Someone who opens a store page from our website, by a store badge or the site's QR code, can count in both Web engaged and App Store or Google Play; removing this overlap is a planned follow-up</li>
      <li>
        Faded store segment, or any segment of the bar holding today, = not final: its numbers can still arrive or change
        <ul>
          <li>App Store for {storeNotFinalDayCounts["app-store"]} days, Google Play for {storeNotFinalDayCounts["google-play"]} days, since Google posts daily data within 3 to 7 days</li>
          <li>Also a week or month that runs past the store's newest delivered day</li>
        </ul>
      </li>
      <li>No store segment, tooltip Not arrived yet = the store has delivered none of the bar's days, judged by its newest delivered day, so a stalled import never reads as zero or No data</li>
      <li>No store segment, tooltip No data = the store has no row on any of the bar's days, not zero</li>
    </ul>
  </li>
</>;

const oneSeriesWeeksAndMonthsTexts: Readonly<Record<WhoSawUsSeriesKey, string>> = {
  web: "Web engaged = identified visitors engaged on any of the bar's days, each once + cookieless engaged visitors summed over the bar's days, because the cookieless id changes every day",
  "app-store": "visitors are summed over the bar's days, because Apple sends no visitor ids",
  "google-play": "visitors are summed over the bar's days, because Google sends no visitor ids",
};

const storeNotFinalWindowTexts: Readonly<Record<WhoSawUsStoreSeriesKey, string>> = {
  "app-store": `For ${storeNotFinalDayCounts["app-store"]} days`,
  "google-play": `For ${storeNotFinalDayCounts["google-play"]} days, since Google posts daily data within 3 to 7 days`,
};

function renderStoreSeriesCaveats(storeKey: WhoSawUsStoreSeriesKey): JSX.Element {
  const label = whoSawUsSeriesLabels[storeKey];
  return (
    <li>
      <strong>Caveats</strong>
      <ul>
        <li>{label} counts per breakdown row, so one person can be counted more than once</li>
        <li>
          Faded bar = not final: its numbers can still arrive or change
          <ul>
            <li>{storeNotFinalWindowTexts[storeKey]}</li>
            <li>Also a week or month that runs past {label}'s newest delivered day</li>
          </ul>
        </li>
        <li>No bar, tooltip Not arrived yet = {label} has delivered none of the bar's days, judged by its newest delivered day, so a stalled import never reads as zero or No data</li>
        <li>No bar, tooltip No data = {label} has no row on any of the bar's days, not zero</li>
      </ul>
    </li>
  );
}

/** The (i) items of one series drawn alone on its dataset page. */
function renderOneSeriesExplanation(seriesKey: WhoSawUsSeriesKey): JSX.Element {
  const storeKey = findStoreSeriesKey(seriesKey);
  return (
    <>
      <li>
        <strong>What it shows:</strong> approximate unique {whoSawUsSeriesLabels[seriesKey]} visitors per UTC day, week or month
        <ul>
          <li>{whoSawUsSeriesDescriptions[seriesKey]}</li>
          <li><strong>Weeks and months:</strong> {oneSeriesWeeksAndMonthsTexts[seriesKey]}</li>
        </ul>
      </li>
      {storeKey === undefined ? null : renderStoreSeriesCaveats(storeKey)}
    </>
  );
}

export function WhoSawUsSection(
  props: Readonly<{
    config: AdminAppConfig;
    dateRange: AnalyticsDateRange;
    comparisonDateRange?: AnalyticsDateRange | null;
    period: ReportPeriod;
    series: WhoSawUsChartSeries;
    /** Never narrows the chart; a narrowed selection only shows that it does not. */
    eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>;
    /** Never narrows the chart; a non-empty selection only shows that it does not. */
    appVersions: ReadonlyArray<string>;
    /** Narrows the `web` series alone; a chart that draws a store series passes the default. */
    siteFilters: SiteVisitorFilterState;
    detailsLink: LevelOneMetricDetailsLink | null;
    onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
  }>,
): JSX.Element {
  const { config, dateRange, onTerminalAdminError, period, siteFilters } = props;
  const comparisonDateRange = props.comparisonDateRange ?? null;
  const loadRange = useCallback((range: AnalyticsDateRange, signal: AbortSignal) =>
    loadWhoSawUsReport(config, range, period, siteFilters, signal),
  [config, period, siteFilters]);
  const primary = useReportRange(config, dateRange, "Who saw us", loadRange, onTerminalAdminError);
  const comparison = useReportRange(config, comparisonDateRange, "Who saw us", loadRange, onTerminalAdminError);
  const seriesKeys = useMemo(() => getDrawnSeriesKeys(props.series), [props.series]);
  const buildRange = useCallback((report: WhoSawUsReport, annotationNotes: ReadonlyArray<ChartNote>) =>
    buildWhoSawUsChartRange(report, seriesKeys, annotationNotes), [seriesKeys]);
  const loadState = primary.state;

  return (
    <section className="dashboard-section" data-testid="who-saw-us-section">
      <header className="dashboard-section-header level-1-metric-section-header">
        <div className="explained-heading-row">
          <h2>Who saw us</h2>
          <ExplanationTip label="What Who saw us shows" explanationId="who-saw-us-explanation">
            <ul>
              {typeof props.series === "string" ? renderOneSeriesExplanation(props.series) : allSeriesExplanation}
              {loadState.status === "ready" ? <li>Generated {formatGeneratedAt(loadState.report.generatedAtUtc)}.</li> : null}
            </ul>
          </ExplanationTip>
        </div>
        {props.detailsLink !== null ? <LevelOneMetricDetailsButton link={props.detailsLink} /> : null}
      </header>

      {props.eventDeviceTypes.length !== productEventDeviceTypes.length ? (
        <p className="activity-coverage-note" data-testid="who-saw-us-device-note">
          Not filtered by device: site and store visitors carry no device class.
        </p>
      ) : null}

      {props.appVersions.length > 0 ? (
        <p className="activity-coverage-note" data-testid="who-saw-us-app-version-note">
          Not filtered by app version: site and store visitors carry no app version.
        </p>
      ) : null}

      <ReportBucketChart
        primary={primary}
        comparison={comparisonDateRange === null ? null : { primaryDateRange: dateRange, dateRange: comparisonDateRange, load: comparison }}
        buildRange={buildRange}
        annotationTargets={seriesKeys.map(chartAnnotationTargetForSeries)}
        title="Who saw us"
        period={period}
        yLabel="Visitors"
        metaLabel={`Visitors per ${period} · UTC`}
        colorKey={<ChartColorKey ariaLabel="Who saw us color key" keys={seriesKeys}
          getColor={(key) => whoSawUsSeriesColors[key]} getLabel={(key) => whoSawUsSeriesLabels[key]} />}
        showZeroLine={false}
        sharedPeak={null}
        emptyNote={seriesKeys.length === 0 ? noDrawnSeriesNote : null}
      />
    </section>
  );
}
