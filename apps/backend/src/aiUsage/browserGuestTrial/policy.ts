import { isStandaloneDeployment } from "../../deployment/standalone";
import type { RequestContext } from "../../server/requestContext";

export function isBrowserGuestAiTrialEnabled(): boolean {
  return !isStandaloneDeployment();
}
export const browserGuestAiTrialFeatures = ["chat", "dictation", "images"] as const;
export type BrowserGuestAiTrialFeature = typeof browserGuestAiTrialFeatures[number];
export type BrowserGuestAiTrialScope = "guest" | "shared";
export type BrowserGuestTrialContext = Pick<RequestContext,
  "userId" | "transport" | "guestSessionId" | "guestPlatform" | "guestSessionPurpose" | "guestCredentialSource">;
