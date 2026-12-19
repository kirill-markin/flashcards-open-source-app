import { parseAiUsageStatusResponse } from "../../apiContracts/aiUsage";
import type { AiUsageStatus } from "../../types";
import { parseContractResponse } from "../transport/response";
import { allowAuthRecoveryWithTransientNetworkRetry, requestJson } from "../transport/transport";

type UsageOwner = Readonly<{ userId: string; canonicalAccountId: string; signal: AbortSignal }>;

export async function loadAiUsage(owner?: UsageOwner): Promise<AiUsageStatus> {
  return parseContractResponse(
    await requestJson("/me/ai-usage", {
      method: "GET", cache: "no-store", signal: owner?.signal,
    }, { ...allowAuthRecoveryWithTransientNetworkRetry, expectedUserId: owner?.userId ?? null }, owner?.canonicalAccountId),
    "GET /me/ai-usage",
    (value, endpoint) => parseAiUsageStatusResponse(value, endpoint, owner?.canonicalAccountId),
  );
}
