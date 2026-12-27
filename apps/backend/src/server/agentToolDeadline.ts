import type { AppEnv } from "./appEnv";
import { directImageIngestionResponseMarginMs, publicRestApiIntegrationTimeoutMs } from "./mediaRequests/directImageIngestionRequestTiming";
import { readMultipartCompletionIngressAtMs } from "./mediaRequests/multipartCompletionRequestTiming";

export function agentToolDeadlineAtMs(env: AppEnv["Bindings"] | undefined): number | null {
  const lambda = env?.lambdaContext;
  const ingress = readMultipartCompletionIngressAtMs(env?.event);
  if (lambda === undefined && ingress === null) return null;
  const now = Date.now();
  // Without a gateway timestamp on Lambda, there is no proven time left for analytics.
  if (ingress === null) return now;
  return Math.min(
    Math.min(ingress, now) + publicRestApiIntegrationTimeoutMs,
    now + (lambda?.getRemainingTimeInMillis() ?? publicRestApiIntegrationTimeoutMs),
  ) - directImageIngestionResponseMarginMs;
}
