import { readStandaloneAccountAiMonthlyMessages } from "../deployment/standalone";
import type { PurchaseEnvironment, WinningPurchase } from "./resolver";
import type { EntitlementTier } from "./tiers";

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
const legacyPremiumAiMonthlyMessages = 1000;
const newPremiumAiMonthlyMessages = 100;

// Set once at public release with Date.UTC(...). Purchase provenance depends on this exact instant.
const annualPremiumProductionStartsAt: number | null = null;

export function usesAnnualPremiumTerms(environment: PurchaseEnvironment, agreedAt: Date): boolean {
  return environment === "sandbox"
    || (annualPremiumProductionStartsAt !== null && agreedAt.getTime() >= annualPremiumProductionStartsAt);
}

export function isAnnualPremiumEnabled(environment: PurchaseEnvironment): boolean {
  return usesAnnualPremiumTerms(environment, new Date());
}

export function getPremiumOfferAiMonthlyMessages(environment: PurchaseEnvironment): number {
  return isAnnualPremiumEnabled(environment) ? newPremiumAiMonthlyMessages : legacyPremiumAiMonthlyMessages;
}

export function resolveFreeEntitlementLimits(accountKind: AccountKind): EntitlementLimits {
  return { aiMonthlyMessages: freeAiMonthlyMessages[accountKind], aiMonthlyWeightedTokens: null };
}

export function resolvePremiumEntitlementLimits(
  candidates: ReadonlyArray<Readonly<{
    tier: EntitlementTier;
    winningPurchase: WinningPurchase | null;
    termsAt: Date;
  }>>,
): EntitlementLimits {
  // A second subscription must never reduce the allowance of a still-valid one.
  const protectedAccess = candidates.some(({ tier, winningPurchase, termsAt }) =>
    tier === "lifetime" || !usesAnnualPremiumTerms(winningPurchase?.environment ?? "production", termsAt));
  return {
    aiMonthlyMessages: protectedAccess ? legacyPremiumAiMonthlyMessages : newPremiumAiMonthlyMessages,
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
