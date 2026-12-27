import type { Handler } from "aws-lambda";
import { createBackendObservationScope, initializeBackendSentry, wrapBackendHandler } from "../../observability/sentry";
import { runStoreImportJob } from "./storeImportSupport";

initializeBackendSentry("apple-ads-import");

const run: Handler<Record<string, never>, { configured: boolean; rows: number }> = async (_event, context) => {
  const scope = createBackendObservationScope("apple-ads-import", context.awsRequestId ?? null,
    null, null, null, null, null, null, null, null, null);
  return runStoreImportJob(scope, "store_analytics.apple_ads", async signal => {
    const { importAppleAds } = await import("../../storeAnalytics/appleAdsImport");
    return importAppleAds(signal);
  });
};

export const handler = wrapBackendHandler(run);
