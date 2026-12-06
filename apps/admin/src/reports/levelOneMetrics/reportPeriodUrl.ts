import { readSingleParam } from "../../filters/analyticsFiltersUrl";
import { defaultReportPeriod, findReportPeriod, type ReportPeriod } from "./reportPeriod";

export const reportPeriodParamName = "period";

export function parseReportPeriodSearchParams(searchParams: URLSearchParams): ReportPeriod {
  const periodParam = readSingleParam(searchParams, reportPeriodParamName);
  return (periodParam === undefined ? undefined : findReportPeriod(periodParam)) ?? defaultReportPeriod;
}

export function withReportPeriodSearchParams(
  searchParams: URLSearchParams,
  period: ReportPeriod,
): URLSearchParams {
  const nextSearchParams = new URLSearchParams(searchParams);
  nextSearchParams.set(reportPeriodParamName, period);
  return nextSearchParams;
}

/** Replaces the current history entry, as the filter selection does, keeping every other parameter. */
export function writeReportPeriodToUrl(period: ReportPeriod): void {
  const searchParams = withReportPeriodSearchParams(
    new URLSearchParams(window.location.search),
    period,
  );
  const nextSearch = `?${searchParams}`;
  if (nextSearch === window.location.search) {
    return;
  }

  window.history.replaceState(null, "", `${window.location.pathname}${nextSearch}${window.location.hash}`);
}
