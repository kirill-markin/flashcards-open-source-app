import type { FunnelAnchor } from "../funnels/funnelAnchorUrl";

const funnelStepIds = [
  "first-launch",
  "review-screen",
  "revealed",
  "one-review",
  "review-and-card-added",
  "two-reviews",
  "two-review-days",
  "engaged-returning",
] as const;

export type FirstLaunchFunnelStepId = (typeof funnelStepIds)[number];

export const firstLaunchFunnelAnchor: FunnelAnchor<FirstLaunchFunnelStepId> = {
  funnelId: "first-launch",
  stepIds: funnelStepIds,
};
