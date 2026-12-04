import type { FirstLaunchFunnelCounts } from "../levelOneReports/firstLaunch";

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
