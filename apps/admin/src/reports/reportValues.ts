import {
  reviewEventPlatforms,
  type AdminQueryValue,
  type ReviewEventPlatform,
} from "../adminApi";
import { assertIsString, formatCalendarDate, laterCalendarDate, parseCalendarDate } from "../../../backend/src/levelOneReports/reportValues";
export {
  assertIsString,
  assertValidDateRange,
  formatCalendarDate,
  laterCalendarDate,
  parseActivityCount,
  parseActivityDate,
  parseCalendarDate,
  toInteger,
} from "../../../backend/src/levelOneReports/reportValues";

/** The UTC calendar date `now` falls on, which is the date every available range ends on. */
export function todayUtcCalendarDate(now: Date): string {
  return formatCalendarDate(now);
}

/** `to` back `lookbackDays` days, both ends inclusive. */
export function buildLookbackReportRangeEndingOn(
  to: string,
  lookbackDays: number,
  reportLabel: string,
): Readonly<{ from: string; to: string }> {
  const toDate = parseCalendarDate(to, reportLabel);
  const fromDate = new Date(toDate);
  fromDate.setUTCDate(fromDate.getUTCDate() - lookbackDays);

  return { from: formatCalendarDate(fromDate), to: formatCalendarDate(toDate) };
}

// A lookback window anchored on the last day that carries data rather than on today, clamped up to
// the available first day so the window can never fall outside the range the picker and the range
// validation allow.
function buildLookbackReportRange(
  availableRange: Readonly<{ from: string; to: string }>,
  lookbackDays: number,
  reportLabel: string,
): Readonly<{ from: string; to: string }> {
  const availableFrom = formatCalendarDate(parseCalendarDate(availableRange.from, reportLabel));
  const lookbackRange = buildLookbackReportRangeEndingOn(availableRange.to, lookbackDays, reportLabel);

  return { from: laterCalendarDate(lookbackRange.from, availableFrom), to: lookbackRange.to };
}

type LookbackReportRangePreset = Readonly<{ id: string; label: string; kind: "lookback"; lookbackDays: number }>;

export type ReportRangePreset =
  | LookbackReportRangePreset
  | Readonly<{ id: string; label: string; kind: "all-time" }>;

const lastThreeDaysReportRangePreset: ReportRangePreset = {
  id: "last-3-days",
  label: "Last 3 days",
  kind: "lookback",
  lookbackDays: 3,
};

export const defaultReportRangePreset: LookbackReportRangePreset = {
  id: "last-130-days",
  label: "Last 130 days",
  kind: "lookback",
  lookbackDays: 130,
};

export const allTimeReportRangePreset: ReportRangePreset = { id: "all-time", label: "All time", kind: "all-time" };

// The one-click ranges every time filter offers, in row order.
export const reportRangePresets: ReadonlyArray<ReportRangePreset> = [
  lastThreeDaysReportRangePreset,
  { id: "last-7-days", label: "Last 7 days", kind: "lookback", lookbackDays: 7 },
  { id: "last-30-days", label: "Last 30 days", kind: "lookback", lookbackDays: 30 },
  { id: "last-60-days", label: "Last 60 days", kind: "lookback", lookbackDays: 60 },
  { id: "last-90-days", label: "Last 90 days", kind: "lookback", lookbackDays: 90 },
  defaultReportRangePreset,
  { id: "last-360-days", label: "Last 360 days", kind: "lookback", lookbackDays: 360 },
  allTimeReportRangePreset,
];

export const reportRangePresetLabel = "Report range preset";

export function buildPresetReportRange(
  preset: ReportRangePreset,
  availableRange: Readonly<{ from: string; to: string }>,
  reportLabel: string,
): Readonly<{ from: string; to: string }> {
  if (preset.kind === "all-time") {
    return {
      from: formatCalendarDate(parseCalendarDate(availableRange.from, reportLabel)),
      to: formatCalendarDate(parseCalendarDate(availableRange.to, reportLabel)),
    };
  }

  return buildLookbackReportRange(availableRange, preset.lookbackDays, reportLabel);
}

export function buildRequestedDateRange(
  from: string,
  to: string,
  reportLabel: string,
): ReadonlyArray<string> {
  const startDate = parseCalendarDate(from, reportLabel);
  const endDate = parseCalendarDate(to, reportLabel);
  if (startDate.getTime() > endDate.getTime()) {
    throw new Error(`${reportLabel} date range is invalid: ${from} > ${to}`);
  }

  const dates: Array<string> = [];
  const currentDate = new Date(startDate);
  while (currentDate.getTime() <= endDate.getTime()) {
    dates.push(formatCalendarDate(currentDate));
    currentDate.setUTCDate(currentDate.getUTCDate() + 1);
  }

  return dates;
}

export function assertPlatform(
  value: AdminQueryValue,
  reportLabel: string,
  fieldName: string,
): ReviewEventPlatform {
  const platform = assertIsString(value, reportLabel, fieldName);
  if (reviewEventPlatforms.includes(platform as ReviewEventPlatform) === false) {
    throw new Error(`${reportLabel} field "${fieldName}" must be a supported platform.`);
  }

  return platform as ReviewEventPlatform;
}
