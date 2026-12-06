import type { FirstLaunchFunnelCounts } from "../levelOneReports/firstLaunch";
import { funnelConversionWindowDays } from "../levelOneReports/funnelConversionWindow";

export function isPublicFirstLaunchProvisional(rangeEndUtcDate: string, generatedAtUtc: string): boolean {
  // The last possible launch is at the end of the selected UTC day.
  const observationEnd = new Date(`${rangeEndUtcDate}T00:00:00Z`);
  observationEnd.setUTCDate(observationEnd.getUTCDate() + 1 + funnelConversionWindowDays);
  return Date.parse(generatedAtUtc) < observationEnd.getTime();
}

export const firstLaunchSteps = [
  ["first-launch", "firstLaunchCount"],
  ["review-screen", "reviewScreenCount"],
  ["revealed", "revealedCount"],
  ["one-review", "oneReviewCount"],
  ["review-and-card-added", "reviewAndCardAddedCount"],
  ["two-reviews", "twoReviewsCount"],
  ["two-review-days", "twoReviewDaysCount"],
  ["engaged-returning", "engagedReturningCount"],
] as const satisfies ReadonlyArray<readonly [string, Exclude<keyof FirstLaunchFunnelCounts, "maturingCount">]>;
