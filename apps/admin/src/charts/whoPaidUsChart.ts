import * as d3 from "d3";
import { cancellationsTrackedFrom } from "../reports/whoPaidUs/cancellationsSql";
import {
  cancellationSurveyReasonLabels, getPaymentSeriesTotal, paymentProviderLabels, paymentProviders, paymentEventSeries,
  paymentSeriesLabels, positiveEventSeries, type CancellationsBucket, type PaymentProvider, type PaymentEventSeries, type WhoPaidUsBucket,
  type PayingAccountsReport, type WhoPaidUsReport,
} from "../reports/whoPaidUs/query";
import type { PayingAccountsBucket } from "../../../backend/src/levelOneReports/payingAccounts";
import { buildInProgressChartNote, placeChartNotes, type ChartNote } from "./chartNotes";
import { escapeHtml } from "./formatting";
import type { ChartedReportBucket, ReportBucketComparisonPresenter, ReportBucketRange } from "./reportBucketChart";

export const paymentColors = {
  trial: "#4e79a7", first: "#59a14f", recurring: "#f28e2b", one_time: "#b07aa1", refund: "#ff9da7", cancellations: "#e15759",
} as const;
export const payerSeries = ["subscription", "oneTime", "other"] as const;
export const payerColors = { subscription: paymentColors.first, oneTime: paymentColors.one_time, other: "#4e79a7" } as const;
export const payerLabels = { subscription: "First via subscription", oneTime: "First via one-time purchase", other: "Other payers" } as const;

const formatCount = d3.format(",d");

const unclassifiedPaidPeriods = (entry: WhoPaidUsBucket): number =>
  paymentProviders.reduce((sum, provider) => sum + entry.providers[provider].unclassified, 0);

function describeSeries(entry: WhoPaidUsBucket, series: PaymentEventSeries): string {
  const total = getPaymentSeriesTotal(entry, series);
  if (series === "one_time" || series === "refund") return total === null ? "No amount observed" : formatCount(total);
  const complete = paymentProviders.every((provider) => entry.providers[provider].complete);
  return total === null ? "Unavailable" : `${formatCount(total)}${complete ? "" : " recorded; total incomplete"}`;
}

function describeProviderSeries(
  entry: WhoPaidUsBucket,
  series: PaymentEventSeries,
  providers: ReadonlyArray<PaymentProvider>,
): string {
  return providers.map((provider) => {
    const value = entry.providers[provider].counts[series] ?? null;
    const partial = series !== "one_time" && series !== "refund" && !entry.providers[provider].complete;
    return `${paymentProviderLabels[provider]}: ${value === null ? "unavailable" : formatCount(value)}${partial ? " (partial history)" : ""}`;
  }).join("; ");
}

function describeRecordedTotal(entry: WhoPaidUsBucket): string {
  const classified = positiveEventSeries.reduce((sum, series) => sum + (getPaymentSeriesTotal(entry, series) ?? 0), 0);
  const unclassified = unclassifiedPaidPeriods(entry);
  const nativeRepurchases = paymentProviders.reduce((sum, provider) => sum + entry.providers[provider].nativeRepurchases, 0);
  const total = classified + unclassified;
  return `Recorded trials and purchases: ${total > 0 ? formatCount(total) : "unavailable"}. Merchant history is incomplete.
    Paid periods with unavailable first/recurring classification: ${formatCount(unclassified)}.
    Apple subsequent payments labeled PURCHASE: ${formatCount(nativeRepurchases)} (included in recurring).`;
}

function describeSurveyReasons(cancellations: CancellationsBucket): string {
  return cancellations.surveyReasons.map((entry) => `${cancellationSurveyReasonLabels[entry.reason]}: ${formatCount(entry.count)}`).join(", ");
}

function describeCancellations(cancellations: CancellationsBucket | null): string {
  if (cancellations === null) return `Cancellations: unavailable before ${cancellationsTrackedFrom}.`;
  const surveyed = cancellations.surveyReasons.length > 0 ? `; survey reasons: ${describeSurveyReasons(cancellations)}` : "";
  return `Cancellations: ${formatCount(cancellations.total)} (in trial: ${formatCount(cancellations.trial)}; in a paid period: ${formatCount(cancellations.paid)}${surveyed}).`;
}

function describeBucket(entry: WhoPaidUsBucket, report: WhoPaidUsReport): string {
  return `${entry.bucket.to === report.today ? "In progress through today. " : ""}${paymentEventSeries.map((series) => `${paymentSeriesLabels[series]}: ${describeSeries(entry, series)}. ${describeProviderSeries(entry, series, report.providers)}.`).join(" ")} ${describeRecordedTotal(entry)} ${describeCancellations(entry.cancellations)}`;
}

function buildCancellationTooltipRows(cancellations: CancellationsBucket | null): string {
  const rows: ReadonlyArray<readonly [string, number | null]> = [
    ["Cancellations", cancellations?.total ?? null],
    ["· in trial", cancellations?.trial ?? null],
    ["· in a paid period", cancellations?.paid ?? null],
    ...(cancellations?.surveyReasons ?? []).map((entry) => [`· survey: ${cancellationSurveyReasonLabels[entry.reason]}`, entry.count] as const),
  ];
  return rows.map(([label, count]) => `<tr><th scope="row">${escapeHtml(label)}</th><td>${formatNullableCount(count)}</td></tr>`).join("");
}

function formatNullableCount(count: number | null): string {
  return count === null ? "—" : formatCount(count);
}

export function buildWhoPaidUsChartRange(
  report: WhoPaidUsReport,
  annotationNotes: ReadonlyArray<ChartNote>,
): ReportBucketRange {
  return {
    buckets: report.buckets.map((entry) => {
      const notFinal = entry.bucket.to === report.today;
      const unclassified = unclassifiedPaidPeriods(entry);
      const cancellations = entry.cancellations === null ? null : -entry.cancellations.total;
      return {
        bucket: entry.bucket,
        values: [
          ...paymentEventSeries.map((series) => {
            const count = getPaymentSeriesTotal(entry, series);
            return { count: series === "refund" && count !== null ? -count : count, color: paymentColors[series], notFinal };
          }),
          { count: cancellations, color: paymentColors.cancellations, notFinal },
        ],
        description: describeBucket(entry, report),
        tooltipHtml: `${notFinal ? '<p class="tooltip-hint">In progress through today.</p>' : ""}
          <table class="payment-tooltip-table"><thead><tr><th scope="col">Events</th><th scope="col">Recorded</th></tr></thead>
          <tbody>${paymentEventSeries.map((series) => `<tr><th scope="row">${paymentSeriesLabels[series]}</th><td>${formatNullableCount(getPaymentSeriesTotal(entry, series))}</td></tr>`).join("")}${buildCancellationTooltipRows(entry.cancellations)}</tbody></table>
          ${unclassified > 0 ? `<p class="payment-tooltip-note">Unclassified paid periods: ${formatCount(unclassified)}</p>` : ""}
          ${entry.cancellations !== null && entry.bucket.from < cancellationsTrackedFrom ? `<p class="payment-tooltip-note">Cancellations count from ${cancellationsTrackedFrom}.</p>` : ""}
          <p class="payment-tooltip-note">Partial history; — means unavailable.</p>`,
      };
    }),
    notes: placeChartNotes([buildInProgressChartNote(report.today), ...annotationNotes], report.buckets.map((entry) => entry.bucket)),
  };
}

function getComparisonBucket(
  bucketsByKey: ReadonlyMap<string, WhoPaidUsBucket>,
  charted: ChartedReportBucket | null,
): WhoPaidUsBucket | null {
  if (charted === null) return null;
  const entry = bucketsByKey.get(charted.bucket.key);
  if (entry === undefined) throw new Error(`Payment comparison has no data for bucket ${charted.bucket.key}.`);
  return entry;
}

function buildPaymentComparisonHeading(range: string, entry: WhoPaidUsBucket | null, today: string): string {
  if (entry === null) return `<th scope="col">${range}<span>Outside selected range</span></th>`;
  const { from, to } = entry.bucket;
  const dates = from === to ? escapeHtml(from) : `${escapeHtml(from)}<br>– ${escapeHtml(to)}`;
  return `<th scope="col">${range} · UTC<span>${dates}</span>${to === today ? "<span>In progress</span>" : ""}</th>`;
}

function buildPaymentComparisonRow(label: string, a: number | null, b: number | null): string {
  return `<tr><th scope="row">${escapeHtml(label)}</th><td>${formatNullableCount(a)}</td><td>${formatNullableCount(b)}</td></tr>`;
}

export const buildWhoPaidUsComparisonPresentation: ReportBucketComparisonPresenter<WhoPaidUsReport> = (reportA, reportB) => {
  const bucketsA = new Map(reportA.buckets.map((entry) => [entry.bucket.key, entry]));
  const bucketsB = new Map(reportB.buckets.map((entry) => [entry.bucket.key, entry]));
  return (pair) => {
    const a = getComparisonBucket(bucketsA, pair.a);
    const b = getComparisonBucket(bucketsB, pair.b);
    const headers = buildPaymentComparisonHeading("A", a, reportA.today) + buildPaymentComparisonHeading("B", b, reportB.today);
    const cancellationsA = a?.cancellations ?? null;
    const cancellationsB = b?.cancellations ?? null;
    const totals = [
      ...paymentEventSeries.map((series) => buildPaymentComparisonRow(paymentSeriesLabels[series],
        a === null ? null : getPaymentSeriesTotal(a, series), b === null ? null : getPaymentSeriesTotal(b, series))),
      buildPaymentComparisonRow("Cancellations", cancellationsA?.total ?? null, cancellationsB?.total ?? null),
    ].join("");
    const reasonsA = new Map(cancellationsA?.surveyReasons.map(({ reason, count }) => [reason, count]));
    const reasonsB = new Map(cancellationsB?.surveyReasons.map(({ reason, count }) => [reason, count]));
    const unclassifiedA = a === null ? null : unclassifiedPaidPeriods(a);
    const unclassifiedB = b === null ? null : unclassifiedPaidPeriods(b);
    const details = [
      buildPaymentComparisonRow("· in trial", cancellationsA?.trial ?? null, cancellationsB?.trial ?? null),
      buildPaymentComparisonRow("· in a paid period", cancellationsA?.paid ?? null, cancellationsB?.paid ?? null),
      ...Array.from(new Set([...reasonsA.keys(), ...reasonsB.keys()]), (reason) =>
        buildPaymentComparisonRow(`· survey: ${cancellationSurveyReasonLabels[reason]}`,
          cancellationsA === null ? null : reasonsA.get(reason) ?? 0, cancellationsB === null ? null : reasonsB.get(reason) ?? 0)),
      (unclassifiedA ?? 0) > 0 || (unclassifiedB ?? 0) > 0
        ? buildPaymentComparisonRow("Unclassified paid periods", unclassifiedA, unclassifiedB) : "",
    ].join("");
    const coverageNotes = [["A", a], ["B", b]] as const;
    const coverage = coverageNotes.map(([range, entry]) =>
      entry !== null && entry.cancellations !== null && entry.bucket.from < cancellationsTrackedFrom
        ? `<p class="payment-tooltip-note">${range} · Cancellations count from ${cancellationsTrackedFrom}.</p>`
        : "").join("");
    const table = (rows: string): string => `<table class="payment-tooltip-table payment-comparison-table">
      <thead><tr><th scope="col">Events</th>${headers}</tr></thead><tbody>${rows}</tbody></table>`;
    const note = '<p class="payment-tooltip-note">Partial history; — means unavailable.</p>';
    return {
      summaryHtml: `<div class="payment-comparison-tooltip" aria-hidden="true">${table(totals)}${note}</div>`,
      detailsHtml: `${table(totals + details)}${coverage}${note}`,
    };
  };
};

function describePayingAccountsCoverage(entry: PayingAccountsBucket): string {
  if (entry.coverage === "partial") return "Partial records";
  if (entry.coverage === "unavailable") return "Unavailable";
  return "Complete coverage";
}

export function buildPayingAccountsChartRange(
  report: PayingAccountsReport,
  annotationNotes: ReadonlyArray<ChartNote>,
): ReportBucketRange {
  const buckets = report.payingAccounts.map((entry) => {
    const notFinal = entry.bucket.to === report.today;
    const count = formatNullableCount(entry.payers);
    const coverage = describePayingAccountsCoverage(entry);
    const first = entry.firstPayments;
    const firstCount = first === undefined ? 0 : first.subscription + first.oneTime;
    const counts = { subscription: first?.subscription ?? null, oneTime: first?.oneTime ?? null,
      other: entry.payers === null ? null : entry.payers - firstCount };
    const breakdown = first === undefined ? "" : `First observed payments: ${formatCount(firstCount)}. ${payerSeries
      .map((key) => `${payerLabels[key]}: ${formatNullableCount(counts[key])}.`).join(" ")}`;
    return {
      bucket: entry.bucket,
      values: payerSeries.map((key) => ({ count: counts[key], color: payerColors[key], notFinal })),
      description: `Paying accounts: ${count}. ${breakdown} ${coverage}.${notFinal ? " In progress through today." : ""}`,
      tooltipHtml: `<p>Paying accounts <strong>${count}</strong></p>${breakdown ? `<p>${breakdown}</p>` : ""}<p class="payment-tooltip-note">${coverage}.${notFinal ? " In progress through today." : ""}</p>`,
    };
  });
  return { buckets, notes: placeChartNotes([buildInProgressChartNote(report.today), ...annotationNotes], buckets.map(({ bucket }) => bucket)) };
}
