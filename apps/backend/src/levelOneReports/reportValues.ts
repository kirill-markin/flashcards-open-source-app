import type { AdminQueryObject, AdminQueryValue } from "../admin/queryContract";

export const defaultReportLookbackDays = 130;

export function parseCalendarDate(date: string, reportLabel: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (match === null) {
    throw new Error(`${reportLabel} date must use YYYY-MM-DD: ${date}`);
  }

  const year = Number.parseInt(match[1], 10);
  const monthIndex = Number.parseInt(match[2], 10) - 1;
  const day = Number.parseInt(match[3], 10);
  const parsedDate = new Date(Date.UTC(year, monthIndex, day));

  if (
    Number.isNaN(parsedDate.getTime())
    || parsedDate.getUTCFullYear() !== year
    || parsedDate.getUTCMonth() !== monthIndex
    || parsedDate.getUTCDate() !== day
  ) {
    throw new Error(`${reportLabel} date is invalid: ${date}`);
  }

  return parsedDate;
}

/** The later of two `YYYY-MM-DD` dates, which sort lexically. */
export function laterCalendarDate(left: string, right: string): string {
  return left > right ? left : right;
}

export function formatCalendarDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = `${date.getUTCMonth() + 1}`.padStart(2, "0");
  const day = `${date.getUTCDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** `to` back `lookbackDays` days, both ends inclusive. */
export function buildLookbackReportRangeEndingOn(
  to: string,
  lookbackDays: number,
  reportLabel: string,
): Readonly<{ from: string; to: string }> {
  const fromDate = parseCalendarDate(to, reportLabel);
  fromDate.setUTCDate(fromDate.getUTCDate() - lookbackDays);
  return { from: formatCalendarDate(fromDate), to };
}

export function assertValidDateRange<Range extends Readonly<{ from: string; to: string }>>(
  range: Range,
  reportLabel: string,
): Range {
  const fromDate = parseCalendarDate(range.from, reportLabel);
  const toDate = parseCalendarDate(range.to, reportLabel);
  if (fromDate.getTime() > toDate.getTime()) {
    throw new Error(`${reportLabel} date range is invalid: ${range.from} > ${range.to}`);
  }

  return range;
}

export function assertIsString(
  value: AdminQueryValue,
  reportLabel: string,
  fieldName: string,
): string {
  if (typeof value !== "string") {
    throw new Error(`${reportLabel} field "${fieldName}" must be a string.`);
  }

  return value;
}

export function toInteger(
  value: AdminQueryValue,
  reportLabel: string,
  fieldName: string,
): number {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }

  if (typeof value === "string" && /^-?\d+$/u.test(value)) {
    return Number.parseInt(value, 10);
  }

  throw new Error(`${reportLabel} field "${fieldName}" must be an integer.`);
}

export function parseActivityDate(value: AdminQueryValue, label: string, field: string): string {
  const date = assertIsString(value, label, field);
  parseCalendarDate(date, label);
  return date;
}

export function parseActivityCount(value: AdminQueryValue, label: string, field: string): number | null {
  if (value === null) return null;
  const count = toInteger(value, label, field);
  if (count < 0 || !Number.isSafeInteger(count)) {
    throw new Error(`${label} field "${field}" must be a non-negative safe integer.`);
  }
  return count;
}

export function isObjectValue(value: AdminQueryValue | undefined): value is AdminQueryObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
