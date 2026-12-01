import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runDailyVisitorHashSaltExpiry } from "./dailyVisitorHashSaltExpiry";

initializeBackendSentry("daily-visitor-hash-salt-expiry");

export const handler = wrapBackendHandler(runDailyVisitorHashSaltExpiry);
