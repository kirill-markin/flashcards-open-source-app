import type { MobileAppPromoClaim, ReviewPlatformSummary } from "../types";
import {
  parseBoolean,
  parseNullableString,
  parseObject,
  parseRequiredField,
} from "./core";

export function parseReviewPlatformSummaryResponse(value: unknown, endpoint: string): ReviewPlatformSummary {
  const objectValue = parseObject(value, endpoint, "");

  return {
    hasMobileReviewEvent: parseRequiredField(objectValue, "hasMobileReviewEvent", endpoint, "", parseBoolean),
    hasAgentReviewEvent: parseRequiredField(objectValue, "hasAgentReviewEvent", endpoint, "", parseBoolean),
  };
}

export function parseMobileAppPromoClaimResponse(value: unknown, endpoint: string): MobileAppPromoClaim {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ...parseReviewPlatformSummaryResponse(objectValue, endpoint),
    claimId: parseRequiredField(objectValue, "claimId", endpoint, "", parseNullableString),
  };
}
