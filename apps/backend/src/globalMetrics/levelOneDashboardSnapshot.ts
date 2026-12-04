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

const weeklyCount = countSchema(levelOneWeeklyCountIncrement);
const peopleCounts = weeklyCountsSchema({ new: weeklyCount, returning: weeklyCount });
const levelOneSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  generatedAtUtc: z.iso.datetime(),
  from: calendarDate,
  to: calendarDate,
  period: z.literal("week"),
  firstLaunch: z.strictObject({
    from: calendarDate,
    to: calendarDate,
    isProvisional: z.boolean(),
    steps: z.array(z.strictObject({
      id: z.enum(funnelStepIds),
      count: countSchema(levelOneFunnelCountIncrement),
    })),
  }),
  whoPaidUs: weeklyCountsSchema({
    trial: weeklyCount,
    first: weeklyCount,
    recurring: weeklyCount,
    cancellations: weeklyCount,
  }),
  whoStudied: peopleCounts,
  whoOpenedTheApp: peopleCounts,
  whoSawUs: weeklyCountsSchema({
    "web-engaged": weeklyCount,
    "app-store": weeklyCount,
    "google-play": weeklyCount,
  }),
});

export type LevelOneDashboardSnapshot = z.infer<typeof levelOneSnapshotSchema>;
export type LevelOnePublishedCount = z.infer<typeof weeklyCount>;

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

function assertSnapshotPolicy(snapshot: LevelOneDashboardSnapshot): void {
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

export function parseLevelOneDashboardSnapshotJson(body: string): LevelOneDashboardSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Public Level 1 snapshot is not valid JSON.");
  }
  const result = levelOneSnapshotSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error("Public Level 1 snapshot does not match the v1 aggregate schema.");
  }
  assertSnapshotPolicy(result.data);
  return result.data;
}
