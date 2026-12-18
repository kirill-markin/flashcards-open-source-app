import { readStandaloneAccountAiMonthlyMessages } from "../deployment/standalone";
import { tierIncludesPremiumAi, type EntitlementTier } from "./tiers";

/**
 * `guest` is an account property rather than a tier: a guest can hold any tier, and a free guest and
 * a free signed-in person can carry different limits without either becoming a tier.
 */
export type AccountKind = "account" | "guest";

export type EntitlementLimits = Readonly<{
  /**
   * The monthly AI allowance in in-app chat messages, counted by the metering module
   * (apps/backend/src/aiUsage/cap.ts). `null` means no monthly AI cap is enforced for this combination,
   * and it is not a missing value.
   */
  aiMonthlyMessages: number | null;
  /**
   * Always `null`: weighted tokens are metered and watched, never refused. The field stays because the
   * sync pull already publishes it to released clients.
   */
  aiMonthlyWeightedTokens: null;
}>;

const freeAiMonthlyMessages: Readonly<Record<AccountKind, number>> = {
  guest: 3,
  account: 7,
};
const premiumAiMonthlyMessages = 1000;

export function resolveEntitlementLimits(
  tier: EntitlementTier,
  accountKind: AccountKind,
): EntitlementLimits {
  return {
    aiMonthlyMessages: tierIncludesPremiumAi(tier) ? premiumAiMonthlyMessages : freeAiMonthlyMessages[accountKind],
    aiMonthlyWeightedTokens: null,
  };
}

/**
 * The limits of a standalone self-host, where no tier table applies. A guest gets no platform-key AI
 * messages, so a public server cannot spend the operator's key on anonymous visitors; its own key
 * still works.
 */
export function resolveStandaloneEntitlementLimits(accountKind: AccountKind): EntitlementLimits {
  return {
    aiMonthlyMessages: accountKind === "guest" ? 0 : readStandaloneAccountAiMonthlyMessages(),
    aiMonthlyWeightedTokens: null,
  };
}
