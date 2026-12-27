import {
  firstLaunchFunnelStepIds,
  type FirstLaunchFunnelStepId,
} from "../../../../backend/src/levelOneReports/firstLaunchSteps";
import type { FunnelAnchor } from "../funnels/funnelAnchorUrl";

export type { FirstLaunchFunnelStepId };

export const firstLaunchFunnelAnchor: FunnelAnchor<FirstLaunchFunnelStepId> = {
  funnelId: "first-launch",
  stepIds: firstLaunchFunnelStepIds,
};
