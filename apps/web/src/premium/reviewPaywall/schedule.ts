import type { PaywallClaimReason, PaywallState } from "../../apiContracts/paywallState";
import { reviewDayInTimeZone } from "../../screens/review/prompts/reviewPromptCounters";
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
  const latest = reason.previousReviewDays.at(-1);
  if (reason.hasCurrentChatResult || latest === undefined || latest >= reviewDayInTimeZone(now, reason.timeZone)) return false;
  if (state.appOpenShownAt === null) return reason.previousReviewDays.length >= 2;
  return state.lastShownAt !== null && latest > reviewDayInTimeZone(new Date(state.lastShownAt), reason.timeZone);
}
