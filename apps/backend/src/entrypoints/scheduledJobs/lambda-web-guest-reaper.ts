import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runWebGuestReaper } from "./webGuestReaper";

initializeBackendSentry("web-guest-reaper");

export const handler = wrapBackendHandler(runWebGuestReaper);
