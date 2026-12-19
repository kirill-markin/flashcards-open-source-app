import type { PaywallClaimReason, PaywallState } from "../../apiContracts/paywallState";
import type { EntitlementSnapshot } from "../../types/entitlement";

const paywallCooldownMs = 168 * 60 * 60 * 1000;

export function isKnownFreeEntitlement(entitlement: EntitlementSnapshot | null): boolean {
  return entitlement !== null && entitlement.status === "none" && !entitlement.isTrial && entitlement.tierRank < 20;
}

export function canShowAutomaticPaywall(entitlement: EntitlementSnapshot | null): boolean {
  return entitlement?.tier === "free" && isKnownFreeEntitlement(entitlement)
    && entitlement.ownsStyles !== true && entitlement.hasPremiumAi !== true;
}

export function isAutomaticPaywallDue(reason: PaywallClaimReason, state: PaywallState, now: Date): boolean {
  if (state.lastShownAt !== null && now.getTime() - Date.parse(state.lastShownAt) < paywallCooldownMs) return false;
  if (reason.trigger === "chat_result") return reason.createdCardCount >= 5 && state.chatResultShownAt === null;
  return !reason.hasCurrentChatResult;
}
