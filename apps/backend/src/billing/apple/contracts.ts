import { z } from "zod";
import type {
  ProductAnalyticsAutorenewDisabledReason, ProductAnalyticsSubscriptionRevokedReason,
} from "../../productAnalytics/catalog";
import type { PurchasePrice } from "../../productAnalytics/serverFacts/billingFacts";
import type { AppleTransactionHistory } from "../history/apple";
import type { nativeStylesProductId } from "../oneTime/store";
import type { PurchaseStatus } from "../resolver";

export const appleAppId = 6760538964;
export const appleBundleId = "com.flashcards-open-source-app.app";
export const applePremiumProductId = z.enum({ monthly: "premium_monthly", annual: "premium_annual" } as const);
type ApplePremiumProductId = z.infer<typeof applePremiumProductId>;
export type AppleEnvironment = "production" | "sandbox";
export type AppleSigningSecret = Readonly<{ privateKey: string; keyId: string; issuerId: string }>;
export type ApplePresenter = Readonly<{ userId: string; guestSessionId: string | null }>;
export type ApplePurchaseIdentity = Readonly<{
  originalTransactionId: string;
  appAccountToken: string | null;
  environment: AppleEnvironment;
}>;
export type AppleStylesIdentity = ApplePurchaseIdentity & Readonly<{
  productId: typeof nativeStylesProductId;
  transactionId: string;
  signedDate: number;
  ownership: "PURCHASED" | "FAMILY_SHARED";
}>;
export type AppleTransactionIdentity =
  | (ApplePurchaseIdentity & Readonly<{ productId: ApplePremiumProductId }>)
  | AppleStylesIdentity;
export type ApplePurchaseState = ApplePurchaseIdentity & Readonly<{
  transactionId: string;
  productId: ApplePremiumProductId;
  // The transaction's configured price; null when Apple reports no price or currency.
  price: PurchasePrice | null;
  // null when Apple reports no reason, which never counts as a customer's purchase.
  transactionReason: "PURCHASE" | "RENEWAL" | null;
  status: PurchaseStatus;
  providerStatus: string;
  isTrial: boolean;
  willRenew: boolean;
  // Read only once renewal is off, which Apple defines as the customer turning it off.
  autorenewDisabledReason: ProductAnalyticsAutorenewDisabledReason;
  // null unless Apple reports the subscription revoked.
  revokedReason: ProductAnalyticsSubscriptionRevokedReason | null;
  until: Date;
  graceUntil: Date | null;
  purchasedAt: Date;
  signedAt: Date;
  revokedAt: Date | null;
  paid: boolean;
}>;
export type AppleNotification = Readonly<{
  eventId: string;
  eventType: string;
  occurredAt: Date;
  environment: AppleEnvironment;
  identity: AppleTransactionIdentity | null;
  signedPayload: string;
  historyTransaction?: AppleTransactionHistory;
}>;
export class AppleBillingError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, message: string) {
    super(message);
    this.name = "AppleBillingError";
  }
}
