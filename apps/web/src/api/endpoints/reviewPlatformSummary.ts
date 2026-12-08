import {
  parseMobileAppPromoClaimResponse,
  parseReviewPlatformSummaryResponse,
} from "../../apiContracts/reviewPlatformSummary";
import type { MobileAppPromoClaim, ReviewPlatformSummary } from "../../types";
import { parseContractResponse } from "../transport/response";
import {
  allowAuthRecoveryWithTransientNetworkRetry,
  requestAccountCleanup,
  requestJson,
  skipAuthRecoveryWithTransientNetworkRetry,
} from "../transport/transport";

const mobileAppPromoClaimPath = "/me/mobile-app-promo-claim";

export async function loadReviewPlatformSummary(): Promise<ReviewPlatformSummary> {
  return parseContractResponse(
    await requestJson("/me/review-platform-summary", {
      method: "GET",
    }, allowAuthRecoveryWithTransientNetworkRetry),
    "GET /me/review-platform-summary",
    parseReviewPlatformSummaryResponse,
  );
}

export async function claimMobileAppPromo(accountId: string): Promise<MobileAppPromoClaim> {
  return parseContractResponse(
    await requestJson(mobileAppPromoClaimPath, { method: "POST" }, {
      ...skipAuthRecoveryWithTransientNetworkRetry,
      networkRetryMode: "none",
    }, accountId),
    `POST ${mobileAppPromoClaimPath}`,
    parseMobileAppPromoClaimResponse,
  );
}

export async function releaseMobileAppPromoClaim(accountId: string, claimId: string): Promise<void> {
  await requestAccountCleanup(
    `/me/mobile-app-promo-claim/${encodeURIComponent(claimId)}/release`,
    accountId,
    { kind: "registered" },
    undefined,
  );
}
