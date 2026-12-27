import { z } from "zod";
import type { ProductAnalyticsCancellationSurveyReason } from "../../productAnalytics/catalog";
import { GoogleHistoryResponseInvalidError, readGoogleOrder, type GoogleOrder } from "../history/googleClient";
import { nativeStylesProductId } from "../oneTime/store";
import { loadGoogleAuthClient } from "./config";
import {
  GoogleBillingError, GoogleResponseInvalidError, googleBasePlanIds, googlePackageName, googleProductId, googleTrialOfferId,
  GoogleExpiredSubscriptionLookup, googleStylesOptionId, type GoogleOfferPhase, type GooglePurchaseState, type GoogleStylesState,
} from "./contracts";

const timestampSchema = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const tokenSchema = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
const accountIdentifiersSchema = z.object({ obfuscatedExternalAccountId: z.string().min(1).max(64).optional() });
const acknowledgementSchema = z.enum(["ACKNOWLEDGEMENT_STATE_PENDING", "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"]);
const stylesSchema = accountIdentifiersSchema.extend({
  kind: z.literal("androidpublisher#productPurchaseV2").optional(),
  packageName: z.literal(googlePackageName).optional(),
  purchaseStateContext: z.object({ purchaseState: z.enum(["PURCHASED", "PENDING", "CANCELLED"]) }),
  testPurchaseContext: z.object({ fopType: z.literal("TEST").optional() }).optional(),
  acknowledgementState: acknowledgementSchema.optional(),
  orderId: z.string().min(1).max(256).regex(/^[\x21-\x7e]+$/).optional(),
  purchaseCompletionTime: timestampSchema.refine((value) =>
    Date.parse(value) > 0 && Date.parse(value) <= Date.now() + 300_000).optional(),
  productLineItem: z.array(z.object({
    productId: z.literal(nativeStylesProductId),
    productOfferDetails: z.object({
      purchaseOptionId: z.literal(googleStylesOptionId),
      quantity: z.literal(1),
      refundableQuantity: z.int().min(0).max(1).optional(),
      consumptionState: z.literal("CONSUMPTION_STATE_YET_TO_BE_CONSUMED").optional(),
      offerId: z.never().optional(),
      rentOfferDetails: z.never().optional(),
      preorderOfferDetails: z.never().optional(),
    }),
  })).length(1),
});
const phaseSchema = z.object({
  freeTrial: z.object({}).optional(),
  basePrice: z.object({}).optional(),
  introductoryPrice: z.object({}).optional(),
  prorationPeriod: z.object({
    originalOfferPhaseType: z.enum(["ORIGINAL_OFFER_PHASE_TYPE_UNSPECIFIED", "BASE", "INTRODUCTORY", "FREE_TRIAL"]).optional(),
  }).optional(),
}).refine((phase) => Object.values(phase).filter((value) => value !== undefined).length === 1);
const moneySchema = z.object({
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  units: z.string().regex(/^\d+$/).optional(),
  nanos: z.number().int().min(0).max(999_999_999).optional(),
});
const subscriptionSchema = z.object({
  kind: z.literal("androidpublisher#subscriptionPurchaseV2"),
  subscriptionState: z.enum([
    "SUBSCRIPTION_STATE_PENDING", "SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_PAUSED",
    "SUBSCRIPTION_STATE_IN_GRACE_PERIOD", "SUBSCRIPTION_STATE_ON_HOLD", "SUBSCRIPTION_STATE_CANCELED",
    "SUBSCRIPTION_STATE_EXPIRED", "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED",
  ]),
  acknowledgementState: acknowledgementSchema,
  startTime: timestampSchema.optional(),
  canceledStateContext: z.object({
    // `cancelSurveyResult.reasonUserInput` is free text and deliberately not read.
    userInitiatedCancellation: z.object({
      cancelSurveyResult: z.object({ reason: z.string().optional() }).optional(),
    }).optional(),
    systemInitiatedCancellation: z.object({}).optional(),
  }).optional(),
  testPurchase: z.object({}).optional(),
  linkedPurchaseToken: tokenSchema.optional(),
  externalAccountIdentifiers: accountIdentifiersSchema.optional(),
  outOfAppPurchaseContext: z.object({
    expiredPurchaseToken: tokenSchema.optional(),
    expiredExternalAccountIdentifiers: accountIdentifiersSchema.optional(),
  }).optional(),
  lineItems: z.array(z.object({
    productId: z.literal(googleProductId),
    expiryTime: timestampSchema.optional(),
    latestSuccessfulOrderId: z.string().min(1).optional(),
    prepaidPlan: z.never().optional(),
    autoRenewingPlan: z.object({
      autoRenewEnabled: z.boolean().optional(), recurringPrice: moneySchema.optional(), installmentDetails: z.never().optional(),
    }),
    offerDetails: z.object({ basePlanId: z.enum(googleBasePlanIds), offerId: z.literal(googleTrialOfferId).optional() }),
    deferredItemReplacement: z.object({ productId: z.literal(googleProductId) }).optional(),
    offerPhase: phaseSchema.optional(),
  }).refine((item) => item.offerPhase?.freeTrial === undefined || item.offerDetails.offerId === googleTrialOfferId,
    { path: ["offerDetails", "offerId"] })).min(1).max(2),
});
type GoogleSubscription = z.infer<typeof subscriptionSchema>;
type GoogleLineItem = GoogleSubscription["lineItems"][number];
// CANCEL_SURVEY_REASON_UNSPECIFIED and any value Play adds later stay unrecorded rather than failing
// the verification the answer rides on.
const cancelSurveyReasons: ReadonlyMap<string, ProductAnalyticsCancellationSurveyReason> = new Map<
  string, ProductAnalyticsCancellationSurveyReason
>([
  ["CANCEL_SURVEY_REASON_NOT_ENOUGH_USAGE", "unused"],
  ["CANCEL_SURVEY_REASON_TECHNICAL_ISSUES", "technical_issues"],
  ["CANCEL_SURVEY_REASON_COST_RELATED", "too_expensive"],
  ["CANCEL_SURVEY_REASON_FOUND_BETTER_APP", "switched_service"],
  ["CANCEL_SURVEY_REASON_OTHERS", "other"],
]);
const providerFailureSchema = z.object({
  response: z.object({ status: z.number().int().min(100).max(599) }).optional(),
});
const expiredSubscriptionLookupSchema = z.object({
  response: z.object({
    status: z.literal(410),
    data: z.object({ error: z.object({ errors: z.array(z.object({
      reason: z.enum(["subscriptionExpired", "subscriptionNoLongerAvailable"]),
    })).min(1) }) }),
  }),
});
const transportFailureSchema = z.object({
  code: z.enum([
    "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_SOCKET", "TimeoutError", "AbortError",
  ]),
});
// Built-in fetch rejects socket failures as TypeError("fetch failed") whose cause carries the system code.
const fetchFailureSchema = z.object({ cause: z.object({ cause: transportFailureSchema }) });

function requirePurchaseToken(purchaseToken: string): string {
  const token = tokenSchema.safeParse(purchaseToken);
  if (!token.success) {
    throw new GoogleBillingError("GOOGLE_PURCHASE_TOKEN_INVALID", false, null,
      "Google purchase token must be a nonempty printable token of at most 4096 characters.");
  }
  return token.data;
}

async function callGoogle<Result>(operation: string, callback: () => Promise<Result>): Promise<Result> {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof GoogleBillingError) throw error;
    if (error instanceof GoogleHistoryResponseInvalidError) {
      throw new GoogleResponseInvalidError(error.invalidFields, "Google Styles order validation failed.");
    }
    // SDK errors carry credentials, purchase URLs and provider payloads; never retain their cause.
    if (operation === "subscriptionsv2.get" && expiredSubscriptionLookupSchema.safeParse(error).success) {
      throw new GoogleExpiredSubscriptionLookup();
    }
    const failure = providerFailureSchema.safeParse(error);
    const transportFailure = transportFailureSchema.safeParse(error);
    const fetchFailure = fetchFailureSchema.safeParse(error);
    const httpStatus = failure.success ? failure.data.response?.status ?? null : null;
    const transportCode = transportFailure.success ? transportFailure.data.code
      : fetchFailure.success ? fetchFailure.data.cause.cause.code : undefined;
    const retryable = httpStatus === 408 || httpStatus === 409 || httpStatus === 429
      || (httpStatus !== null && httpStatus >= 500) || (httpStatus === null && transportCode !== undefined);
    throw new GoogleBillingError("GOOGLE_PROVIDER_FAILED", retryable, httpStatus,
      `Google ${operation} failed: ${httpStatus === null ? transportCode ?? "authentication or transport failure" : `HTTP ${httpStatus}`}. Check Play permissions, AWS federation and provider availability.`);
  }
}

function subscriptionItems(subscription: GoogleSubscription, verifiedAt: Date): Readonly<{
  item: GoogleLineItem; deferred: GoogleLineItem | null;
}> {
  const [first, second] = subscription.lineItems;
  if (second === undefined) return { item: first, deferred: null };

  // A deferred switch transfers the current period to a new token. Play can keep both
  // lines after the switch, with the old line expired. Their order has no significance.
  if (subscription.linkedPurchaseToken !== undefined && first.offerDetails.basePlanId !== second.offerDetails.basePlanId) {
    for (const [current, other] of [[first, second], [second, first]]) {
      if (current.expiryTime === undefined || other.deferredItemReplacement !== undefined) continue;
      if (current.deferredItemReplacement !== undefined && other.expiryTime === undefined
        && other.latestSuccessfulOrderId === undefined) {
        return { item: current, deferred: other };
      }
      if (current.deferredItemReplacement === undefined && other.expiryTime !== undefined
        && Date.parse(other.expiryTime) <= verifiedAt.getTime() && Date.parse(other.expiryTime) < Date.parse(current.expiryTime)) {
        return { item: current, deferred: null };
      }
    }
  }
  throw new GoogleResponseInvalidError(["lineItems"], "Google Premium replacement has no unambiguous current period.");
}

function offerPhase(phase: GoogleLineItem["offerPhase"]): GoogleOfferPhase {
  if (phase?.freeTrial !== undefined) return "free_trial";
  if (phase?.basePrice !== undefined) return "base_price";
  if (phase?.introductoryPrice !== undefined) return "introductory_price";
  if (phase?.prorationPeriod !== undefined) return "proration";
  return "unknown";
}

function purchaseState(purchaseToken: string, subscription: GoogleSubscription, verifiedAt: Date): GooglePurchaseState {
  const { item, deferred } = subscriptionItems(subscription, verifiedAt);
  const providerStatus = subscription.subscriptionState;
  const completed = providerStatus !== "SUBSCRIPTION_STATE_PENDING"
    && providerStatus !== "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED";
  const until = item.expiryTime === undefined ? null : new Date(item.expiryTime);
  const currentPhase = offerPhase(item.offerPhase);
  if (completed && (until === null || subscription.startTime === undefined)) {
    throw new GoogleBillingError("GOOGLE_RESPONSE_INVALID", false, null,
      "Google completed subscription is missing startTime or expiryTime.");
  }
  const grantsAccess = providerStatus === "SUBSCRIPTION_STATE_ACTIVE"
    || providerStatus === "SUBSCRIPTION_STATE_CANCELED" || providerStatus === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
  if (grantsAccess && currentPhase === "unknown") {
    throw new GoogleBillingError("GOOGLE_OFFER_PHASE_MISSING", false, null,
      "Google subscription is missing its current offer phase; trial and paid access cannot be classified.");
  }
  const inGrace = providerStatus === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
  const active = (providerStatus === "SUBSCRIPTION_STATE_ACTIVE" || providerStatus === "SUBSCRIPTION_STATE_CANCELED")
    && until !== null && until.getTime() > verifiedAt.getTime();
  const environment = subscription.testPurchase === undefined ? "production" : "sandbox";
  const price = item.autoRenewingPlan.recurringPrice;
  const positivePrice = price !== undefined && (BigInt(price.units ?? "0") > 0n || (price.nanos ?? 0) > 0);
  const outOfApp = subscription.outOfAppPurchaseContext;
  const canceled = subscription.canceledStateContext;
  const surveyReason = canceled?.userInitiatedCancellation?.cancelSurveyResult?.reason;
  return {
    purchaseToken, productId: item.productId, basePlanId: item.offerDetails.basePlanId,
    deferredBasePlanId: deferred?.offerDetails.basePlanId ?? null, offerId: item.offerDetails.offerId ?? null,
    price: price === undefined ? null : {
      amountMicros: Number(price.units ?? "0") * 1_000_000 + Math.round((price.nanos ?? 0) / 1000),
      currency: price.currencyCode,
    },
    status: inGrace ? "in_grace" : active ? "active" : "expired", providerStatus, environment, currentPhase,
    isTrial: currentPhase === "free_trial",
    // Play omits default values, so a missing autoRenewEnabled is false.
    willRenew: (deferred ?? item).autoRenewingPlan.autoRenewEnabled === true && providerStatus !== "SUBSCRIPTION_STATE_CANCELED",
    autorenewDisabledReason: canceled?.userInitiatedCancellation !== undefined ? "voluntary"
      : canceled?.systemInitiatedCancellation !== undefined ? "billing_error" : "unknown",
    cancellationSurveyReason: surveyReason === undefined ? null : cancelSurveyReasons.get(surveyReason) ?? null,
    // A failed first post-trial charge can enter grace with the trial's last successful order.
    paid: environment === "production" && active && deferred === null && currentPhase === "base_price"
      && positivePrice && item.latestSuccessfulOrderId !== undefined,
    completed, until, graceUntil: inGrace ? until : null,
    startedAt: subscription.startTime === undefined ? null : new Date(subscription.startTime), verifiedAt,
    latestSuccessfulOrderId: item.latestSuccessfulOrderId ?? null,
    linkedPurchaseToken: subscription.linkedPurchaseToken ?? null,
    acknowledgementState: subscription.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" ? "acknowledged" : "pending",
    obfuscatedExternalAccountId: subscription.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
    outOfAppPurchaseContext: outOfApp === undefined ? null : {
      expiredPurchaseToken: outOfApp.expiredPurchaseToken ?? null,
      expiredObfuscatedExternalAccountId: outOfApp.expiredExternalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
    },
  };
}

const purchasesUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${googlePackageName}/purchases`;

export class GoogleProvider {
  async currentStylesState(purchaseToken: string): Promise<GoogleStylesState> {
    const token = requirePurchaseToken(purchaseToken);
    const response = await callGoogle("productsv2.getproductpurchasev2", async () =>
      (await loadGoogleAuthClient()).request<unknown>({
        url: `${purchasesUrl}/productsv2/tokens/${encodeURIComponent(token)}`, method: "GET",
      }));
    const result = stylesSchema.safeParse(response.data);
    if (!result.success) {
      throw new GoogleResponseInvalidError(result.error.issues.map((issue) => issue.path.join(".")),
        "Expected a single Google Play Lifetime Styles Buy purchase.");
    }
    const value = result.data;
    const providerStatus = value.purchaseStateContext.purchaseState;
    if (providerStatus === "PURCHASED" && (value.orderId === undefined
      || value.purchaseCompletionTime === undefined || value.acknowledgementState === undefined)) {
      throw new GoogleBillingError("GOOGLE_RESPONSE_INVALID", false, null,
        "Google Styles purchase requires an order, completion time and acknowledgement state.");
    }
    return {
      purchaseToken: token, providerStatus, environment: value.testPurchaseContext === undefined ? "production" : "sandbox",
      orderId: value.orderId ?? null, obfuscatedExternalAccountId: value.obfuscatedExternalAccountId ?? null,
      purchasedAt: value.purchaseCompletionTime === undefined ? null : new Date(value.purchaseCompletionTime),
      acknowledgementState: value.acknowledgementState === undefined ? null
        : value.acknowledgementState === "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED" ? "acknowledged" : "pending",
      refundableQuantity: value.productLineItem[0].productOfferDetails.refundableQuantity ?? null,
    };
  }

  async stylesOrder(purchaseToken: string, orderId: string): Promise<GoogleOrder> {
    // The HTTP backend uses the billing identity. Only the history importer has the reports role.
    const receipt = await callGoogle("orders.get", async () => {
      const client = await loadGoogleAuthClient();
      return readGoogleOrder(orderId, async (url) => (await client.request<unknown>({ url, method: "GET" })).data);
    });
    const item = receipt.order.lineItems[0];
    const details = item.oneTimePurchaseDetails;
    if (receipt.purchaseToken !== purchaseToken || receipt.order.lineItems.length !== 1
      || item.productId !== nativeStylesProductId || item.subscriptionDetails !== undefined || details === undefined
      || details.offerId !== undefined || (details.quantity !== undefined && details.quantity !== 1)
      || (details.purchaseOptionId !== undefined && details.purchaseOptionId !== googleStylesOptionId)) {
      throw new GoogleBillingError("GOOGLE_ORDER_MISMATCH", false, null,
        "Google order does not match the Lifetime Styles purchase token, product or Buy option.");
    }
    return receipt.order;
  }

  async acknowledgeStyles(state: GoogleStylesState): Promise<GoogleStylesState> {
    const token = requirePurchaseToken(state.purchaseToken);
    if (state.providerStatus !== "PURCHASED" || state.acknowledgementState !== "pending"
      || state.orderId === null || state.refundableQuantity === 0) {
      throw new GoogleBillingError("GOOGLE_PURCHASE_INCOMPLETE", false, null,
        "Google Styles acknowledgement requires a completed, unacknowledged purchase.");
    }
    let failure: GoogleBillingError | null = null;
    try {
      await callGoogle("products.acknowledge", async () => (await loadGoogleAuthClient()).request({
        url: `${purchasesUrl}/products/${nativeStylesProductId}/tokens/${encodeURIComponent(token)}:acknowledge`,
        method: "POST", data: {},
      }));
    } catch (error) {
      if (!(error instanceof GoogleBillingError) || error.code !== "GOOGLE_PROVIDER_FAILED") throw error;
      // Play may have committed the acknowledgement before the response was lost.
      failure = error;
    }
    const after = await this.currentStylesState(token);
    const canceledWithoutOrder = after.providerStatus === "CANCELLED" && after.orderId === null;
    if (after.purchaseToken !== token || after.environment !== state.environment
      || (!canceledWithoutOrder && after.orderId !== state.orderId)
      || (after.purchasedAt !== null && after.purchasedAt.getTime() !== state.purchasedAt?.getTime())
      || (after.obfuscatedExternalAccountId !== null && state.obfuscatedExternalAccountId !== null
        && after.obfuscatedExternalAccountId !== state.obfuscatedExternalAccountId)) {
      throw new GoogleBillingError("GOOGLE_STYLES_IDENTITY_CHANGED", true, null,
        "Google Styles acknowledgement readback does not match the verified purchase.");
    }
    if (after.providerStatus === "CANCELLED") return after;
    if (after.providerStatus !== "PURCHASED" || after.refundableQuantity === 0 || after.acknowledgementState !== "acknowledged") {
      throw failure ?? new GoogleBillingError("GOOGLE_ACKNOWLEDGEMENT_UNCONFIRMED", true, null,
        "Google Styles acknowledgement could not be confirmed. Retry verification.");
    }
    return after;
  }

  async currentState(purchaseToken: string): Promise<GooglePurchaseState> {
    const token = requirePurchaseToken(purchaseToken);
    const response = await callGoogle("subscriptionsv2.get", async () => (await loadGoogleAuthClient()).request<unknown>({
      url: `${purchasesUrl}/subscriptionsv2/tokens/${encodeURIComponent(token)}`, method: "GET",
    }));
    const subscription = subscriptionSchema.safeParse(response.data);
    if (!subscription.success) {
      throw new GoogleResponseInvalidError(subscription.error.issues.map((issue) => issue.path.join(".")),
        "Expected an auto-renewing monthly or annual Google Premium subscription with valid state, acknowledgement and offer fields.");
    }
    return purchaseState(token, subscription.data, new Date());
  }

  async acknowledge(purchaseToken: string): Promise<GooglePurchaseState> {
    const before = await this.currentState(purchaseToken);
    if (!before.completed) {
      throw new GoogleBillingError("GOOGLE_PURCHASE_INCOMPLETE", false, null,
        "Google subscription cannot be acknowledged while its initial payment is pending or canceled.");
    }
    if (before.acknowledgementState === "acknowledged") return before;
    try {
      await callGoogle("subscriptions.acknowledge", async () => (await loadGoogleAuthClient()).request({
        url: `${purchasesUrl}/subscriptions/${googleProductId}/tokens/${encodeURIComponent(before.purchaseToken)}:acknowledge`,
        method: "POST", data: {},
      }));
    } catch (error) {
      if (!(error instanceof GoogleBillingError) || error.code !== "GOOGLE_PROVIDER_FAILED") throw error;
      const after = await this.currentState(before.purchaseToken);
      if (after.acknowledgementState !== "acknowledged") throw error;
      return { ...after, outOfAppPurchaseContext: before.outOfAppPurchaseContext ?? after.outOfAppPurchaseContext };
    }
    const after = await this.currentState(before.purchaseToken);
    if (after.acknowledgementState !== "acknowledged") {
      throw new GoogleBillingError("GOOGLE_ACKNOWLEDGEMENT_UNCONFIRMED", true, null,
        "Google acknowledgement has not appeared in subscription readback; retry verification.");
    }
    // Play removes this context after acknowledgement; persistence needs the verified attribution.
    return { ...after, outOfAppPurchaseContext: before.outOfAppPurchaseContext ?? after.outOfAppPurchaseContext };
  }
}
