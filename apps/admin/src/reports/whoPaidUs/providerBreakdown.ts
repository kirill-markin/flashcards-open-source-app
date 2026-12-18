import { liveSourceBarFreshness, type BreakdownBucket, type BreakdownReport } from "../levelOneMetrics/breakdownReport";
import {
  getPaymentSeriesTotal, paymentProviderLabels, paymentProviders, positiveEventSeries,
  type PaymentProvider, type WhoPaidUsBucket, type WhoPaidUsReport,
} from "./query";

export function formatPaymentProvider(value: string): string {
  const provider = paymentProviders.find((entry) => entry === value);
  if (provider === undefined) throw new Error(`Who paid us by provider has no label for value ${value}.`);
  return paymentProviderLabels[provider];
}

function sumProviderEvents(entry: WhoPaidUsBucket, provider: PaymentProvider): number {
  return positiveEventSeries.reduce((sum, series) => sum + (entry.providers[provider].counts[series] ?? 0), 0);
}

function buildProviderBucket(entry: WhoPaidUsBucket, providers: ReadonlyArray<PaymentProvider>): BreakdownBucket {
  return {
    bucket: entry.bucket,
    countsByValue: positiveEventSeries.every((series) => getPaymentSeriesTotal(entry, series) === null)
      ? null
      : new Map<string, number>(providers.map((provider) => [provider, sumProviderEvents(entry, provider)])),
    freshness: liveSourceBarFreshness(entry.bucket),
  };
}

export function buildWhoPaidUsProviderBreakdownReport(report: WhoPaidUsReport): BreakdownReport {
  return {
    generatedAtUtc: report.generatedAtUtc,
    period: report.period,
    today: report.today,
    values: report.providers,
    valueLabels: null,
    buckets: report.buckets.map((entry) => buildProviderBucket(entry, report.providers)),
  };
}
