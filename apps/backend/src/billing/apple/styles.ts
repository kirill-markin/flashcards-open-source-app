import {
  InAppOwnershipType, NotificationTypeV2, RevocationType, TransactionReason, Type,
  type JWSTransactionDecodedPayload,
} from "@apple/app-store-server-library";
import { z } from "zod";
import { epochSchema } from "../history/store";
import { nativeStylesProductId, type VerifiedOneTimePurchase } from "../oneTime/store";
import {
  appleBundleId, AppleBillingError, type AppleEnvironment, type AppleNotification, type ApplePresenter, type AppleStylesIdentity,
} from "./contracts";

const transactionId = z.string().regex(/^[A-Za-z0-9_-]+$/);
const fullPercentage = 100_000;
const stylesSchema = z.object({
  originalTransactionId: transactionId, transactionId, bundleId: z.literal(appleBundleId),
  productId: z.literal(nativeStylesProductId), type: z.literal(Type.NON_CONSUMABLE),
  environment: z.enum(["Production", "Sandbox"]), appAccountToken: z.uuid().optional(),
  purchaseDate: epochSchema, originalPurchaseDate: epochSchema.optional(), signedDate: epochSchema,
  transactionReason: z.literal(TransactionReason.PURCHASE),
  inAppOwnershipType: z.enum([InAppOwnershipType.PURCHASED, InAppOwnershipType.FAMILY_SHARED]),
  expiresDate: z.never().optional(), quantity: z.literal(1).optional(),
  price: z.int().nonnegative().max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  revocationDate: epochSchema.optional(), revocationReason: z.int().optional(),
  revocationType: z.enum([RevocationType.REFUND_FULL, RevocationType.REFUND_PRORATED, RevocationType.FAMILY_REVOKE]).optional(),
  revocationPercentage: z.int().min(0).max(fullPercentage).optional(),
});
export type AppleStylesTransaction = z.infer<typeof stylesSchema>;
export type AppleStylesPurchase = Extract<VerifiedOneTimePurchase, { provider: "apple" }> & (
  | Readonly<{ status: "active" | "refund_reversed" }>
  | Readonly<{ status: "revoked"; fullRefund: boolean }>
);

export const stylesNotificationTypes: ReadonlySet<string> = new Set([
  NotificationTypeV2.ONE_TIME_CHARGE, NotificationTypeV2.REFUND, NotificationTypeV2.REVOKE,
  NotificationTypeV2.REFUND_REVERSED, NotificationTypeV2.REFUND_DECLINED, NotificationTypeV2.CONSUMPTION_REQUEST,
]);

export function parseStylesTransaction(
  decoded: JWSTransactionDecodedPayload, environment: AppleEnvironment,
): AppleStylesTransaction {
  const parsed = stylesSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.environment.toLowerCase() !== environment
    || parsed.data.purchaseDate > parsed.data.signedDate
    || (parsed.data.originalPurchaseDate ?? parsed.data.purchaseDate) > parsed.data.purchaseDate) {
    throw new AppleBillingError("APPLE_TRANSACTION_INVALID", false,
      "Apple styles transaction must identify a non-consumable purchase for this app and environment.");
  }
  const transaction = parsed.data;
  if (transaction.revocationDate === undefined && (transaction.revocationType !== undefined
    || transaction.revocationReason !== undefined || transaction.revocationPercentage !== undefined)) {
    throw new AppleBillingError("APPLE_TRANSACTION_INVALID", false, "Apple styles revocation has no revocation date.");
  }
  return transaction;
}

export function verifiedStylesPurchase(
  identity: AppleStylesIdentity, current: AppleStylesTransaction, original: AppleStylesTransaction,
  presenter: ApplePresenter | null, notification: AppleNotification | null,
): AppleStylesPurchase | null {
  if (identity.ownership !== InAppOwnershipType.PURCHASED || current.inAppOwnershipType !== InAppOwnershipType.PURCHASED
    || original.inAppOwnershipType !== InAppOwnershipType.PURCHASED || original.price === 0) return null;

  // A restored transaction has its own ID and date. The original charge owns the sale and attribution.
  const price = original.price === undefined || original.currency === undefined ? null
    : { amountMicros: original.price * 1000, currency: original.currency };
  const purchase = {
    provider: "apple", environment: identity.environment, providerPurchaseId: identity.originalTransactionId,
    productId: nativeStylesProductId, appAccountToken: original.appAccountToken ?? current.appAccountToken ?? identity.appAccountToken,
    presentingUserId: presenter?.userId ?? null, presentingGuestSessionId: presenter?.guestSessionId ?? null,
    purchasedAt: new Date(original.originalPurchaseDate ?? original.purchaseDate), price,
  } as const;
  const eventType = notification?.eventType;
  const state = original.revocationDate === undefined ? current : original;
  if (notification?.eventType === NotificationTypeV2.REFUND_REVERSED) {
    const reversedAt = notification.occurredAt.getTime();
    if (current.signedDate < reversedAt || original.signedDate < reversedAt
      || (state.revocationDate !== undefined && state.revocationDate < reversedAt)) {
      throw new AppleBillingError("APPLE_TRANSACTION_STALE", true, "Apple has not confirmed the styles refund reversal. Retry.");
    }
  }
  const family = state.revocationType === RevocationType.FAMILY_REVOKE
    || (state.revocationType === undefined && eventType === NotificationTypeV2.REVOKE);
  const partial = !family && (state.revocationType === RevocationType.REFUND_PRORATED
    || (state.revocationPercentage !== undefined && state.revocationPercentage < fullPercentage));
  if (state.revocationDate === undefined || partial) {
    if (price === null) {
      throw new AppleBillingError("APPLE_PRICE_UNAVAILABLE", true, "Apple did not confirm the original styles amount and currency. Retry.");
    }
    if (partial) return { ...purchase, status: "active", providerStatus: RevocationType.REFUND_PRORATED };
    if (eventType === NotificationTypeV2.REFUND_REVERSED) {
      return { ...purchase, status: "refund_reversed", providerStatus: eventType };
    }
    return { ...purchase, status: "active", providerStatus: original.inAppOwnershipType };
  }
  const refund = state.revocationType === RevocationType.REFUND_FULL || eventType === NotificationTypeV2.REFUND
    || state.revocationReason !== undefined;
  const fullRefund = !family && refund && (state.revocationType === RevocationType.REFUND_FULL
    || state.revocationPercentage === fullPercentage);
  return { ...purchase, status: "revoked", fullRefund, providerStatus: state.revocationType ?? (family ? "REVOKE" : "REVOKED"),
    revocation: {
      occurredAt: new Date(state.revocationDate), reason: family ? "family_removal" : refund ? "refund" : "unknown",
      refund: fullRefund ? price : null,
    } };
}
