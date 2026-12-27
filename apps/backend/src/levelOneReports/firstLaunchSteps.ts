import type { FirstLaunchFunnelCounts } from "./firstLaunch";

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

export type FirstLaunchFunnelStepId = (typeof firstLaunchSteps)[number][0];

const [firstStep, ...remainingSteps] = firstLaunchSteps;
export const firstLaunchFunnelStepIds: readonly [FirstLaunchFunnelStepId, ...FirstLaunchFunnelStepId[]] = [
  firstStep[0],
  ...remainingSteps.map(([id]) => id),
];
