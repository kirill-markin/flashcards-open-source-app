import type { StripeOffer, StripePrice } from "../../apiContracts/stripeBilling";
import type { StripeBilling } from "../../premium/useStripeBilling";
import type { AiUsageStatus } from "../../types";
import type { EntitlementSnapshot } from "../../types/entitlement";

export type TestScenario = "one-left" | "guest-limit" | "free-limit" | "premium-limit" | "cards-created"
  | "trial" | "no-trial" | "styles-owner" | "subscription" | "active-preview" | "expired-preview" | "buy-styles";

const premiumAllowance = 1_000;
const monthlyPrice: StripePrice = { currency: "usd", unitAmount: 699, interval: "month", taxBehavior: "inclusive" };

function unavailableInPreview(): never {
  throw new Error("Live billing is unavailable in a Test preview.");
}

function previewBilling(entitlement: EntitlementSnapshot, trialEligible: boolean): StripeBilling {
  const subscribed = entitlement.hasPremiumAi === true;
  const offer: StripeOffer = {
    environment: "sandbox",
    checkoutAvailable: !subscribed,
    checkoutUnavailableReason: subscribed ? "existing_subscription" : null,
    premiumAiMonthlyMessages: premiumAllowance,
    premiumPriceUnavailable: false,
    basePrice: monthlyPrice,
    selectedOffer: {
      selectedCountry: "US", pricingBand: "full", priceId: "test-monthly", checkoutMode: "managed", basePrice: monthlyPrice,
    },
    trialEligible,
    styles: subscribed || entitlement.ownsStyles ? null : {
      price: { currency: "usd", unitAmount: 999, taxBehavior: "inclusive" },
      salesAvailable: true, salesUnavailableReason: null,
    },
  };
  return {
    offer,
    details: entitlement.until === null ? null : {
      ...offer,
      customers: [{
        identityId: "test-customer", environment: "sandbox", managementAvailable: false,
        subscriptions: [{
          subscriptionId: "test-monthly", status: "active", providerStatus: "active", isTrial: false,
          willRenew: true, until: entitlement.until, trialEnd: null, cancelAt: null, invalidated: false, basePrice: monthlyPrice,
        }],
      }],
      pendingCheckouts: [], pendingStylesCheckouts: [], unpricedPendingCheckouts: [],
    },
    regional: {
      country: "US", quote: null, loading: false, error: null,
      select: unavailableInPreview, restore: unavailableInPreview, retry: unavailableInPreview,
    },
    verifiedPrices: { offer: null, reservation: false },
    status: "idle", busy: false, accountChanged: false, offerPending: false, error: null,
    selection: null, replacement: null, reservation: null, recoveries: [], retryCheckout: null,
    prepareGuestDraft: { current: null }, canLeaveChat: { current: null },
    beginAccountCheck: unavailableInPreview, checkTrial: unavailableInPreview, confirmRecovery: unavailableInPreview,
    dismissCheckout: unavailableInPreview, requote: unavailableInPreview, resumeCheckout: unavailableInPreview,
    continueAfterSignIn: unavailableInPreview, refresh: unavailableInPreview, resumePremiumContinuation: unavailableInPreview,
    purchase: unavailableInPreview, manage: unavailableInPreview,
  };
}

export function createTestOfferState(scenario: TestScenario, now: Date): Readonly<{
  entitlement: EntitlementSnapshot;
  usage: AiUsageStatus;
  billing: StripeBilling;
  premiumAllowance: number;
}> {
  const premium = scenario === "premium-limit" || scenario === "subscription";
  const ownsStyles = scenario === "styles-owner";
  const limit = premium ? premiumAllowance : 7;
  const used = scenario === "one-left" ? limit - 1
    : scenario === "premium-limit" || scenario === "free-limit" ? limit : premium ? 42 : 2;
  const entitlement: EntitlementSnapshot = {
    tier: premium ? "premium" : ownsStyles ? "styles" : "free",
    tierDisplayName: premium ? "Premium" : ownsStyles ? "Styles" : "Free",
    tierRank: premium || ownsStyles ? 20 : 10,
    status: premium || ownsStyles ? "active" : "none",
    ownsStyles, hasPremiumAi: premium, isTrial: false, willRenew: premium,
    until: premium ? new Date(now.getTime() + 14 * 86_400_000).toISOString() : null,
    limits: { aiMonthlyMessages: limit, aiMonthlyWeightedTokens: null },
  };
  const monthEndsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return {
    entitlement, premiumAllowance,
    billing: previewBilling(entitlement, !premium && scenario !== "no-trial"),
    usage: {
      accountKind: "account", entitlement, premiumAiMonthlyMessages: premiumAllowance, browserGuestAiTrial: null,
      usage: { monthEndsAt, usedMessages: used, remainingMessages: limit - used, ownKeyMessages: 0 },
    },
  };
}
