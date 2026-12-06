import { z } from "zod";
import type { AnalyticsDateRange } from "../levelOneReports/reportFilters";
import { formatCalendarDate, parseCalendarDate } from "../levelOneReports/reportValues";
import { firstLaunchSteps } from "./levelOneFunnelSteps";

const publicWindowDays = 130;
const calendarDate = z.iso.date();
const label = "Public Level 1 dashboard";
const millisecondsPerDay = 86_400_000;

export const levelOneWeeklyCountIncrement = 25;
export const levelOneFunnelCountIncrement = 50;
export const levelOnePaymentMinimumAgeDays = 14;

const funnelStepIds = firstLaunchSteps.map(([id]) => id);

function weeklyCountsSchema<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.array(z.strictObject({
    from: calendarDate,
    to: calendarDate,
    counts: z.strictObject(shape),
  }));
}

function countSchema(increment: number) {
  return z.union([
    z.strictObject({
      status: z.enum(["final", "provisional"]),
      value: z.int().min(increment).multipleOf(increment),
    }),
    z.strictObject({
      status: z.enum(["unavailable", "withheld"]),
      value: z.null(),
    }),
  ]);
}

function firstLaunchSchema<Count extends z.ZodType>(count: Count) {
  return z.strictObject({
    from: calendarDate,
    to: calendarDate,
    isProvisional: z.boolean(),
    steps: z.array(z.strictObject({ id: z.enum(funnelStepIds), count })),
  });
}

function peopleCountsSchema<Count extends z.ZodType>(count: Count) {
  return weeklyCountsSchema({ new: count, returning: count });
}

function visitorCountsSchema<Count extends z.ZodType>(count: Count) {
  return weeklyCountsSchema({ "web-engaged": count, "app-store": count, "google-play": count });
}

const weeklyCount = countSchema(levelOneWeeklyCountIncrement);
const peopleCounts = peopleCountsSchema(weeklyCount);
const levelOneSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  generatedAtUtc: z.iso.datetime(),
  from: calendarDate,
  to: calendarDate,
  period: z.literal("week"),
  firstLaunch: firstLaunchSchema(countSchema(levelOneFunnelCountIncrement)),
  whoPaidUs: weeklyCountsSchema({
    trial: weeklyCount,
    first: weeklyCount,
    recurring: weeklyCount,
    cancellations: weeklyCount,
  }),
  whoStudied: peopleCounts,
  whoOpenedTheApp: peopleCounts,
  whoSawUs: visitorCountsSchema(weeklyCount),
});

const exactCount = z.union([
  z.strictObject({ status: z.enum(["final", "provisional"]), value: z.int().nonnegative() }),
  z.strictObject({ status: z.literal("unavailable"), value: z.null() }),
]);
const exactPeopleCounts = peopleCountsSchema(exactCount);
const levelOneSnapshotV2Schema = levelOneSnapshotSchema.extend({
  schemaVersion: z.literal(2),
  firstLaunch: firstLaunchSchema(exactCount),
  whoPaidUs: weeklyCountsSchema({ payers: exactCount }),
  whoStudied: exactPeopleCounts,
  whoOpenedTheApp: exactPeopleCounts,
  whoSawUs: visitorCountsSchema(exactCount),
});

const numericCount = z.int().nonnegative().nullable();
const numericPeopleCounts = peopleCountsSchema(numericCount);
const levelOneSnapshotV3Schema = levelOneSnapshotSchema.extend({
  schemaVersion: z.literal(3),
  firstLaunch: firstLaunchSchema(numericCount).omit({ isProvisional: true }),
  whoPaidUs: weeklyCountsSchema({
    trial: numericCount,
    first: numericCount,
    recurring: numericCount,
    cancellations: numericCount,
  }),
  whoStudied: numericPeopleCounts,
  whoOpenedTheApp: numericPeopleCounts,
  whoSawUs: visitorCountsSchema(numericCount),
});

export type LevelOneDashboardSnapshot = z.infer<typeof levelOneSnapshotSchema>;
export type LevelOnePublishedCount = z.infer<typeof weeklyCount>;
export type LevelOneDashboardSnapshotV2 = z.infer<typeof levelOneSnapshotV2Schema>;
export type LevelOnePublishedExactCount = z.infer<typeof exactCount>;
export type LevelOneDashboardSnapshotV3 = z.infer<typeof levelOneSnapshotV3Schema>;
type LevelOneSnapshot = LevelOneDashboardSnapshot | LevelOneDashboardSnapshotV2 | LevelOneDashboardSnapshotV3;

export function buildLevelOneSnapshotRange(now: Date): AnalyticsDateRange {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCDate(cutoff.getUTCDate() - 1);
  // Use the most recently completed UTC Sunday so public cohorts change once a week.
  cutoff.setUTCDate(cutoff.getUTCDate() - cutoff.getUTCDay());
  const to = formatCalendarDate(cutoff);
  cutoff.setUTCDate(cutoff.getUTCDate() - publicWindowDays + 1);
  return { from: formatCalendarDate(cutoff), to };
}

export function levelOneWeekMeetsPaymentAge(weekEnd: string, generatedAtUtc: string): boolean {
  const today = parseCalendarDate(generatedAtUtc.slice(0, 10), label);
  const end = parseCalendarDate(weekEnd, label);
  return today.getTime() - end.getTime() >= levelOnePaymentMinimumAgeDays * millisecondsPerDay;
}

function buildLevelOneWeeks(range: AnalyticsDateRange): AnalyticsDateRange[] {
  const weeks: AnalyticsDateRange[] = [];
  const day = parseCalendarDate(range.from, label);
  while (formatCalendarDate(day) <= range.to) {
    const from = formatCalendarDate(day);
    day.setUTCDate(day.getUTCDate() + (7 - day.getUTCDay()) % 7);
    const sunday = formatCalendarDate(day);
    weeks.push({ from, to: sunday > range.to ? range.to : sunday });
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return weeks;
}

function assertSnapshotBounds(snapshot: LevelOneSnapshot): void {
  const { from, to, generatedAtUtc, firstLaunch, whoPaidUs, whoStudied, whoOpenedTheApp, whoSawUs } = snapshot;
  const lastDate = parseCalendarDate(to, label);
  if (
    lastDate.getUTCDay() !== 0
    || to !== buildLevelOneSnapshotRange(new Date(generatedAtUtc)).to
    || lastDate.getTime() - parseCalendarDate(from, label).getTime() !== (publicWindowDays - 1) * millisecondsPerDay
    || firstLaunch.from !== from || firstLaunch.to !== to
    || firstLaunch.steps.length !== funnelStepIds.length
    || firstLaunch.steps.some(({ id }, index) => id !== funnelStepIds[index])
  ) {
    throw new Error("Public Level 1 snapshot has invalid UTC bounds or funnel steps.");
  }

  const weeks = buildLevelOneWeeks({ from, to });
  for (const chart of [whoPaidUs, whoStudied, whoOpenedTheApp, whoSawUs]) {
    if (chart.length !== weeks.length || weeks.some((week, index) => (
      chart[index]?.from !== week.from || chart[index]?.to !== week.to
    ))) {
      throw new Error("Public Level 1 snapshot has invalid weekly chart bounds.");
    }
  }
}

function assertV1DisclosurePolicy(snapshot: LevelOneDashboardSnapshot): void {
  const { generatedAtUtc, whoPaidUs, whoStudied, whoOpenedTheApp, whoSawUs } = snapshot;
  for (const chart of [whoPaidUs, whoStudied, whoOpenedTheApp, whoSawUs]) {
    if (Object.values(chart[0].counts).some((count: LevelOnePublishedCount) => count.value !== null)) {
      throw new Error("Public Level 1 snapshot exposes a clipped week.");
    }
  }
  if (whoPaidUs.some((week) => (
    !levelOneWeekMeetsPaymentAge(week.to, generatedAtUtc)
    && Object.values(week.counts).some((count) => count.value !== null)
  ))) {
    throw new Error("Public Level 1 snapshot exposes a recent payment week.");
  }
}

function parseSnapshotJson<Snapshot extends LevelOneSnapshot>(
  body: string,
  schema: z.ZodType<Snapshot>,
  version: Snapshot["schemaVersion"],
): Snapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Public Level 1 snapshot is not valid JSON.");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Public Level 1 snapshot does not match the v${version} aggregate schema.`);
  }
  assertSnapshotBounds(result.data);
  return result.data;
}

export function parseLevelOneDashboardSnapshotJson(body: string): LevelOneDashboardSnapshot {
  const snapshot = parseSnapshotJson(body, levelOneSnapshotSchema, 1);
  assertV1DisclosurePolicy(snapshot);
  return snapshot;
}

export function parseLevelOneDashboardSnapshotV2Json(body: string): LevelOneDashboardSnapshotV2 {
  return parseSnapshotJson(body, levelOneSnapshotV2Schema, 2);
}

export function parseLevelOneDashboardSnapshotV3Json(body: string): LevelOneDashboardSnapshotV3 {
  return parseSnapshotJson(body, levelOneSnapshotV3Schema, 3);
}
