import type {
  ProductAnalyticsAutorenewDisabledReason, ProductAnalyticsCancellationSurveyReason,
} from "../../productAnalytics/catalog";
import type { PurchasePrice } from "../../productAnalytics/serverFacts/billingFacts";
import type { PurchaseStatus } from "../resolver";

export const googlePackageName = "com.flashcardsopensourceapp.app";
export const googleProductId = "premium";
export const googleBasePlanIds = ["monthly", "annual"] as const;
export const googleTrialOfferId = "free-trial-7d";
export const googleStylesOptionId = "buy";
export type GoogleEnvironment = "production" | "sandbox";
export type GoogleOfferPhase = "free_trial" | "base_price" | "introductory_price" | "proration" | "unknown";
export type GoogleAcknowledgementState = "pending" | "acknowledged";
export type GooglePresenter = Readonly<{ userId: string; guestSessionId: string | null }>;
export type GoogleStylesState = Readonly<{
  purchaseToken: string;
  environment: GoogleEnvironment;
  providerStatus: "PURCHASED" | "PENDING" | "CANCELLED";
  orderId: string | null;
  purchasedAt: Date | null;
  acknowledgementState: GoogleAcknowledgementState | null;
  obfuscatedExternalAccountId: string | null;
  refundableQuantity: number | null;
}>;
export type GoogleOutOfAppPurchaseContext = Readonly<{
  expiredPurchaseToken: string | null;
  expiredObfuscatedExternalAccountId: string | null;
}>;
export type GooglePurchaseState = Readonly<{
  purchaseToken: string;
  productId: typeof googleProductId;
  basePlanId: typeof googleBasePlanIds[number];
  deferredBasePlanId: typeof googleBasePlanIds[number] | null;
  offerId: typeof googleTrialOfferId | null;
  // The base plan's regional recurring price, not the amount of any one order.
  price: PurchasePrice | null;
  status: PurchaseStatus;
  providerStatus: string;
  environment: GoogleEnvironment;
  currentPhase: GoogleOfferPhase;
  isTrial: boolean;
  willRenew: boolean;
  // Read only once renewal is off; `unknown` when Play reports no cancellation context.
  autorenewDisabledReason: ProductAnalyticsAutorenewDisabledReason;
  // Play's cancel-survey answer; null when the person skipped it or Play reports no cancellation.
  cancellationSurveyReason: ProductAnalyticsCancellationSurveyReason | null;
  // Evidence of current production paid access, not an exact charge time or amount.
  paid: boolean;
  completed: boolean;
  until: Date | null;
  graceUntil: Date | null;
  // Original subscription signup, not the time of its most recent paid renewal.
  startedAt: Date | null;
  verifiedAt: Date;
  latestSuccessfulOrderId: string | null;
  linkedPurchaseToken: string | null;
  acknowledgementState: GoogleAcknowledgementState;
  obfuscatedExternalAccountId: string | null;
  outOfAppPurchaseContext: GoogleOutOfAppPurchaseContext | null;
}>;

export class GoogleBillingError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly httpStatus: number | null, message: string) {
    super(message);
    this.name = "GoogleBillingError";
  }
}

// A provider lookup failure stays distinct from the client receipt until the stored token is settled.
export class GoogleExpiredSubscriptionLookup extends GoogleBillingError {
  constructor() {
    super("GOOGLE_PROVIDER_FAILED", false, 410, "Google Play no longer serves this expired subscription.");
  }
}

// Names fields only: Play payload values can carry purchase tokens.
export class GoogleResponseInvalidError extends GoogleBillingError {
  constructor(readonly invalidFields: ReadonlyArray<string>, message: string) {
    super("GOOGLE_RESPONSE_INVALID", false, null, `${message} Invalid fields: ${invalidFields.join(", ")}.`);
  }
}
