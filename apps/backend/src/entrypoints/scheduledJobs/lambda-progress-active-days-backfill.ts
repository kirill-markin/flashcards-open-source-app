import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runProgressActiveDaysBackfill } from "./progressActiveDaysBackfill";

initializeBackendSentry("progress-active-days-backfill");

export const handler = wrapBackendHandler(runProgressActiveDaysBackfill);
