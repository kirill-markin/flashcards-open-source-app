import {
  allTimeReportRangePreset,
  buildPresetReportRange,
  defaultReportRangePreset,
  reportRangePresets,
} from "../reports/reportValues";
import type { AnalyticsArea } from "../routing";
import type { AnalyticsDateRange, AnalyticsFilterState } from "./analyticsFilters";

type AnalyticsDateRanges = Pick<AnalyticsFilterState, "dateRange" | "comparisonDateRange">;

const analyticsFilterReportLabel = "Analytics filters";
const calendarDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/u;

function isCalendarDate(value: string): boolean {
  const match = calendarDatePattern.exec(value);
  if (match === null) {
    return false;
  }

  const year = Number.parseInt(match[1], 10);
  const monthIndex = Number.parseInt(match[2], 10) - 1;
  const day = Number.parseInt(match[3], 10);
  const parsedDate = new Date(Date.UTC(year, monthIndex, day));

  return parsedDate.getUTCFullYear() === year
    && parsedDate.getUTCMonth() === monthIndex
    && parsedDate.getUTCDate() === day;
}

/** Study depth groups people by first review, so a recent default would show only people with little time to return. */
export function buildAnalyticsAreaDefaultDateRange(
  area: AnalyticsArea,
  availableRange: AnalyticsDateRange,
): AnalyticsDateRange {
  if (area === "user-paths") {
    const week = reportRangePresets.find((preset) => preset.id === "last-7-days");
    if (week === undefined) throw new Error("User paths requires the Last 7 days preset.");
    return buildPresetReportRange(week, availableRange, analyticsFilterReportLabel);
  }
  const preset = area === "study-depth" ? allTimeReportRangePreset : defaultReportRangePreset;
  return buildPresetReportRange(preset, availableRange, analyticsFilterReportLabel);
}

// Start before the app launched so All time covers its history without asking day-by-day
// reports to fill centuries. An older valid link must still open on its requested dates.
export function buildProvisionalDateBounds(
  primary: AnalyticsDateRange | null,
  comparison: AnalyticsDateRange | null,
  todayUtc: string,
): AnalyticsDateRange {
  const from = [primary?.from ?? todayUtc, comparison?.from ?? todayUtc, "2025-01-01", todayUtc].sort()[0];
  return { from, to: todayUtc };
}

export function validateCalendarDateRange(range: AnalyticsDateRange): string | null {
  if (!isCalendarDate(range.from)) return "From date must be a valid calendar date.";
  if (!isCalendarDate(range.to)) return "To date must be a valid calendar date.";
  if (range.from > range.to) return "From date must be on or before To date.";
  return null;
}

function validateRequestedRange(range: AnalyticsDateRange, availableRange: AnalyticsDateRange): string | null {
  const error = validateCalendarDateRange(range);
  if (error !== null) return error;
  if (range.from < availableRange.from) return `From date must be on or after ${availableRange.from}.`;
  if (range.to > availableRange.to) return `To date must be on or before ${availableRange.to}.`;
  return null;
}

export function validateRequestedRanges(requested: AnalyticsDateRanges, availableRange: AnalyticsDateRange): string | null {
  const error = validateRequestedRange(requested.dateRange, availableRange);
  if (error !== null || requested.comparisonDateRange === null) return error;
  const comparisonError = validateRequestedRange(requested.comparisonDateRange, availableRange);
  return comparisonError === null ? null : `Compare with: ${comparisonError}`;
}

// Both ranges already use validated YYYY-MM-DD dates. Clamping keeps old bookmarks usable
// as data ages out and bounds the dates reports must fill.
export function clampRequestedDateRangeToAvailableRange(
  requestedRange: AnalyticsDateRange | null,
  availableRange: AnalyticsDateRange,
): AnalyticsDateRange | null {
  if (requestedRange === null) {
    return null;
  }

  const clampedFrom = requestedRange.from < availableRange.from ? availableRange.from : requestedRange.from;
  const clampedTo = requestedRange.to > availableRange.to ? availableRange.to : requestedRange.to;
  return clampedFrom > clampedTo ? null : { from: clampedFrom, to: clampedTo };
}

export function isSameDateRange(left: AnalyticsDateRange | null, right: AnalyticsDateRange | null): boolean {
  return left?.from === right?.from && left?.to === right?.to;
}

// Preserve unchanged object identities so a bounds lookup alone does not restart reports or option queries.
export function reconcileAnalyticsDateRanges<Selection extends AnalyticsDateRanges>(
  current: Selection,
  provisionalRange: AnalyticsDateRange,
  availableRange: AnalyticsDateRange,
  area: AnalyticsArea,
): Selection {
  function resolveRange(range: AnalyticsDateRange | null): AnalyticsDateRange | null {
    if (isSameDateRange(range, provisionalRange)) return availableRange;
    return clampRequestedDateRangeToAvailableRange(range, availableRange);
  }

  const defaultRange = buildAnalyticsAreaDefaultDateRange(area, availableRange);
  const dateRange = isSameDateRange(current.dateRange, buildAnalyticsAreaDefaultDateRange(area, provisionalRange))
    ? defaultRange
    : resolveRange(current.dateRange) ?? defaultRange;
  const comparisonDateRange = resolveRange(current.comparisonDateRange);
  const sameMain = isSameDateRange(current.dateRange, dateRange);
  const sameComparison = isSameDateRange(current.comparisonDateRange, comparisonDateRange);
  if (sameMain && sameComparison) return current;
  return {
    ...current,
    dateRange: sameMain ? current.dateRange : dateRange,
    comparisonDateRange: sameComparison ? current.comparisonDateRange : comparisonDateRange,
  };
}

// A click can come from the provisional bar while the bounds update is queued. Only the
// ranges changed by that click should replace the ones already reconciled in the queue.
export function applyAnalyticsDateRangeEdits(
  current: AnalyticsDateRanges,
  rendered: AnalyticsDateRanges,
  requested: AnalyticsDateRanges,
  renderedRange: AnalyticsDateRange,
  availableRange: AnalyticsDateRange,
  area: AnalyticsArea,
): AnalyticsDateRanges {
  const resolved = isSameDateRange(renderedRange, availableRange)
    ? requested
    : reconcileAnalyticsDateRanges(requested, renderedRange, availableRange, area);
  return {
    dateRange: isSameDateRange(requested.dateRange, rendered.dateRange) ? current.dateRange : resolved.dateRange,
    comparisonDateRange: isSameDateRange(requested.comparisonDateRange, rendered.comparisonDateRange)
      ? current.comparisonDateRange
      : resolved.comparisonDateRange,
  };
}
