import { initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runMultipartCompletionReconciliation } from "./multipartCompletionReconciliation";

initializeBackendSentry("multipart-completion-reconciliation");

export const handler = wrapBackendHandler(runMultipartCompletionReconciliation);
