import type { DatabaseExecutor } from "../../database";
import { unsafeTransaction } from "../../database/unsafe";
import type { PurchasePrice } from "../../productAnalytics/serverFacts/billingFacts";
import type { GoogleOrder } from "../history/googleClient";
import { publishOneTimeTransition } from "../oneTime/facts";
import {
  nativeStylesProductId, persistOneTimePurchaseInExecutor, type OneTimeCommittedTransition,
  type OneTimePurchaseKey, type VerifiedOneTimePurchase,
} from "../oneTime/store";
import { GoogleBillingError, type GoogleEnvironment, type GooglePresenter, type GoogleStylesState } from "./contracts";
import type { GoogleNotification } from "./notifications";
import type { GoogleProvider } from "./provider";
import { lockGooglePurchaseTokens, readGoogleNotification, recordGoogleNotification } from "./store";

type StylesSource =
  | Readonly<{ presenter: GooglePresenter | null; observed: GoogleStylesState }>
  | Readonly<{ notification: GoogleNotification }>
  | Readonly<{ environment: GoogleEnvironment; purchaseId: string }>;

export class GoogleStylesPendingRefund extends GoogleBillingError {
  readonly #accountId: string | null;

  constructor(readonly purchasedAt: Date, accountId: string | null) {
    super("GOOGLE_ORDER_UNCONFIRMED", true, null, "Google Styles refund is pending. Retry verification.");
    this.#accountId = accountId;
  }

  matches(observed: GoogleStylesState | null): boolean {
    return observed?.providerStatus === "PURCHASED" && observed.orderId !== null && observed.refundableQuantity === 0
      && observed.purchasedAt?.getTime() === this.purchasedAt.getTime()
      && observed.obfuscatedExternalAccountId === this.#accountId;
  }
}

function orderPrice(total: GoogleOrder["total"]): PurchasePrice | null {
  if (total === undefined) return null;
  const units = Number(total.units ?? "0");
  const nanos = total.nanos ?? 0;
  const amountMicros = units * 1_000_000 + Math.round(nanos / 1_000);
  if (units < 0 || nanos < 0 || !Number.isSafeInteger(amountMicros)) {
    throw new GoogleBillingError("GOOGLE_ORDER_AMOUNT_INVALID", false, null,
      "Google Styles order amounts must fit in nonnegative integer micros.");
  }
  return { amountMicros, currency: total.currencyCode };
}

function stylesPurchase(
  state: GoogleStylesState, presenter: GooglePresenter | null, purchasedAt: Date, price: PurchasePrice | null,
) {
  return {
    provider: "google", providerPurchaseId: state.purchaseToken, environment: state.environment,
    productId: nativeStylesProductId, providerStatus: state.providerStatus,
    obfuscatedExternalAccountId: state.obfuscatedExternalAccountId,
    presentingUserId: presenter?.userId ?? null, presentingGuestSessionId: presenter?.guestSessionId ?? null,
    purchasedAt, price,
  } as const;
}

type StoredStylesVerification = Readonly<{
  purchase_id: string; google_latest_order_id: string | null; purchased_at: Date | null;
  google_acknowledgement_state: GoogleStylesState["acknowledgementState"];
  settled: boolean; verified_grant: boolean; verified_revocation: boolean;
}>;

async function verifyStylesObservation(
  executor: DatabaseExecutor, provider: GoogleProvider, key: OneTimePurchaseKey,
  source: StylesSource, observed: GoogleStylesState | null,
): Promise<Readonly<{ state: GoogleStylesState; purchase: VerifiedOneTimePurchase | null }>> {
  const state = await provider.currentStylesState(key.providerPurchaseId);
  if (state.environment !== key.environment || state.purchaseToken !== key.providerPurchaseId
    || (observed !== null && observed.purchaseToken !== state.purchaseToken)
    || (observed?.obfuscatedExternalAccountId != null && state.obfuscatedExternalAccountId !== null
      && observed.obfuscatedExternalAccountId !== state.obfuscatedExternalAccountId)) {
    throw new GoogleBillingError("GOOGLE_STYLES_IDENTITY_CHANGED", true, null,
      "Google Styles purchase identity changed during verification. Retry the same purchase.");
  }
  if (state.providerStatus === "PENDING") {
    throw new GoogleBillingError("GOOGLE_PURCHASE_INCOMPLETE", true, null,
      "The Google Styles payment is pending. Retry once payment completes.");
  }
  if (observed?.providerStatus === "CANCELLED" && state.providerStatus === "PURCHASED") {
    throw new GoogleBillingError("GOOGLE_ORDER_UNCONFIRMED", true, null,
      "Google Styles purchase changed from canceled to purchased. Retry verification.");
  }
  const stored = await executor.query<StoredStylesVerification>(`
    SELECT purchase_id, google_latest_order_id, google_acknowledgement_state,
      (one_time_evidence->>'purchasedAt')::timestamptz AS purchased_at,
      google_reconcile_stopped_at IS NOT NULL AS settled,
      (status = 'active' AND invalidated_at IS NULL
        AND google_acknowledgement_state =
          CASE WHEN google_reconcile_stopped_at IS NULL THEN 'pending' ELSE 'acknowledged' END
        AND provider_status_raw = 'PURCHASED' AND google_verified_at IS NOT NULL
        AND one_time_evidence->>'productId' = $3 AND one_time_evidence->'revocation' = 'null'::jsonb) IS TRUE AS verified_grant,
      (status = 'revoked' AND invalidated_at IS NULL AND google_verified_at IS NOT NULL
        AND one_time_evidence->>'productId' = $3
        AND jsonb_typeof(one_time_evidence->'revocation') = 'object') IS TRUE AS verified_revocation
    FROM billing.purchases WHERE provider = 'google' AND provider_purchase_id = $1 AND environment = $2
      AND kind = 'one_time' AND tier = 'styles'`, [state.purchaseToken, state.environment, nativeStylesProductId]);
  const previous = stored.rows[0];
  const voidedOrderId = "notification" in source ? source.notification.revokedOrderId : null;
  const priorSale = state.providerStatus === "CANCELLED" && observed?.providerStatus === "PURCHASED" ? observed : null;
  const orderId = state.orderId ?? previous?.google_latest_order_id ?? voidedOrderId ?? priorSale?.orderId ?? null;
  const completedAt = state.purchasedAt ?? previous?.purchased_at ?? priorSale?.purchasedAt ?? null;
  if ((observed?.orderId != null && observed.orderId !== orderId)
    || (observed?.purchasedAt != null && observed.purchasedAt.getTime() !== completedAt?.getTime())
    || (voidedOrderId !== null && voidedOrderId !== orderId)
    || (previous !== undefined && previous.google_latest_order_id !== orderId)
    || (previous?.purchased_at != null && previous.purchased_at.getTime() !== completedAt?.getTime())) {
    throw new GoogleBillingError("GOOGLE_ORDER_MISMATCH", true, null,
      "Google Styles order or completion time changed during verification. Retry the same purchase.");
  }
  const current = {
    ...state, orderId, purchasedAt: completedAt,
    obfuscatedExternalAccountId: state.obfuscatedExternalAccountId ?? observed?.obfuscatedExternalAccountId ?? null,
  };
  const purchase = await verifyStylesOrder(executor, provider, current, source, previous);
  const previouslyAcknowledged = observed?.acknowledgementState === "acknowledged"
    || previous?.google_acknowledgement_state === "acknowledged";
  // A verified refund or cancellation still revokes access if Play omits or resets acknowledgement.
  if (purchase?.status === "active" && !previous?.verified_revocation
    && previouslyAcknowledged && state.acknowledgementState !== "acknowledged") {
    throw new GoogleBillingError("GOOGLE_ACKNOWLEDGEMENT_UNCONFIRMED", true, null,
      "Google Styles acknowledgement regressed. Retry verification.");
  }
  const acknowledgementState = previouslyAcknowledged ? "acknowledged"
    : state.acknowledgementState ?? observed?.acknowledgementState ?? null;
  return { purchase, state: { ...current, acknowledgementState } };
}

async function verifyStylesOrder(
  executor: DatabaseExecutor, provider: GoogleProvider, state: GoogleStylesState, source: StylesSource,
  previous: StoredStylesVerification | undefined,
): Promise<VerifiedOneTimePurchase | null> {
  const notification = "notification" in source ? source.notification : null;
  const presenter = "presenter" in source ? source.presenter : null;
  const voidedOrderId = notification?.revokedOrderId ?? null;
  const { orderId, purchasedAt: completedAt } = state;
  if ("purchaseId" in source) {
    if (previous?.purchase_id === source.purchaseId && previous.settled
      && (state.providerStatus !== "CANCELLED" || !previous.verified_grant)) return null;
    if (previous?.purchase_id !== source.purchaseId || !previous.verified_grant || previous.purchased_at === null) {
      throw new GoogleBillingError("GOOGLE_TRANSITION_MISSING", true, null,
        "Google Styles acknowledgement requires the matching verified grant. Retry verification.");
    }
    // A scheduled retry can use the committed sale. Deliveries and refund signals still check the order.
    if (state.providerStatus === "PURCHASED" && state.refundableQuantity !== 0) {
      return { ...stylesPurchase(state, null, previous.purchased_at, null), status: "active" };
    }
  }
  const order = orderId === null ? null : await provider.stylesOrder(state.purchaseToken, orderId);
  const processedAt = order?.orderHistory?.processedEvent?.eventTime;
  const purchasedAt = completedAt ?? (processedAt === undefined ? null : new Date(processedAt));
  // A canceled pending payment has no sale, payer or refund to publish.
  if (state.providerStatus === "CANCELLED" && purchasedAt === null && previous === undefined
    && voidedOrderId === null && (order === null || order.state === "CANCELED")) {
    if (notification !== null) await recordGoogleNotification(executor, notification, null, null);
    return null;
  }
  const canceledSale = state.providerStatus === "CANCELLED" && order?.state === "CANCELED"
    && previous?.purchased_at != null && (previous.verified_grant || previous.verified_revocation);
  if (order === null || order.lastEventTime === undefined || purchasedAt === null
    || purchasedAt.getTime() <= 0 || purchasedAt.getTime() > Date.now() + 300_000
    || (!canceledSale && !["PROCESSED", "REFUNDED", "PENDING_REFUND", "PARTIALLY_REFUNDED"].includes(order.state))) {
    throw new GoogleBillingError("GOOGLE_ORDER_UNCONFIRMED", true, null,
      "Google has not confirmed a completed Styles order. Retry the purchase.");
  }
  const purchase = stylesPurchase(state, presenter, purchasedAt, canceledSale ? null : orderPrice(order.total));
  const refund = order.orderHistory?.refundEvent;
  const refunded = order.state === "REFUNDED" || refund !== undefined;
  if (refunded || state.providerStatus === "CANCELLED" || voidedOrderId !== null) {
    const canceledAt = canceledSale ? order.orderHistory?.cancellationEvent?.eventTime ?? order.lastEventTime : null;
    const eventTime = refund?.eventTime ?? (refunded ? order.lastEventTime : canceledAt);
    const occurredAt = eventTime !== null ? new Date(eventTime)
      : notification?.kind === "styles-canceled" || notification?.kind === "styles-voided" ? notification.occurredAt : new Date();
    return { ...purchase, status: "revoked", revocation: {
      occurredAt, reason: refunded ? "refund" : "unknown", refund: orderPrice(refund?.refundDetails?.total),
    } };
  }
  if ("presenter" in source && order.state === "PENDING_REFUND" && state.refundableQuantity === 0
    && previous?.purchased_at?.getTime() === purchasedAt.getTime()) {
    throw new GoogleStylesPendingRefund(purchasedAt, state.obfuscatedExternalAccountId);
  }
  if (notification?.kind === "styles-canceled" || state.refundableQuantity === 0) {
    throw new GoogleBillingError("GOOGLE_ORDER_UNCONFIRMED", true, null,
      "Google Styles cancellation and order state disagree. Retry verification.");
  }
  return { ...purchase, status: "active" };
}

async function recordStylesVerification(
  executor: DatabaseExecutor, transition: OneTimeCommittedTransition, state: GoogleStylesState,
): Promise<void> {
  await executor.query(`UPDATE billing.purchases SET
    google_latest_order_id = COALESCE(google_latest_order_id, $2),
    google_acknowledgement_state = COALESCE($3, google_acknowledgement_state),
    google_verified_at = now(), google_last_attempt_at = now(),
    google_reconcile_stopped_at = CASE WHEN status = 'active' AND $3 = 'pending' THEN NULL ELSE now() END
    WHERE purchase_id = $1`,
  [transition.purchase.purchase_id, state.orderId, state.acknowledgementState]);
}

async function acknowledgeStyles(
  provider: GoogleProvider, state: GoogleStylesState, transition: OneTimeCommittedTransition,
  notification: GoogleNotification | null,
): Promise<"acknowledged" | "revoked"> {
  const purchaseId = transition.purchase.purchase_id;
  const environment = transition.environment;
  try {
    const result = await unsafeTransaction(async (executor) => {
      // Reacquire the receipt lock after commit so another delivery cannot race the Play call.
      await lockGooglePurchaseTokens(executor, [{
        purchaseToken: state.purchaseToken, predecessorToken: null, state: null,
      }], environment);
      const current = await executor.query<{ status: string; google_acknowledgement_state: string | null }>(`
        SELECT status, google_acknowledgement_state FROM billing.purchases
        WHERE purchase_id = $1 AND kind = 'one_time' AND tier = 'styles' AND provider = 'google'
          AND provider_purchase_id = $2 AND environment = $3 AND google_latest_order_id = $4
          AND invalidated_at IS NULL AND one_time_evidence->>'productId' = $5`,
      [purchaseId, state.purchaseToken, environment, state.orderId, nativeStylesProductId]);
      const row = current.rows[0];
      if (row?.status === "revoked") return "revoked";
      if (row?.google_acknowledgement_state === "acknowledged") return "already_acknowledged";
      if (row?.status !== "active" || row.google_acknowledgement_state !== "pending") {
        throw new GoogleBillingError("GOOGLE_TRANSITION_MISSING", true, null,
          "The pending Google Styles grant could not be confirmed. Retry verification.");
      }
      const after = await provider.acknowledgeStyles(state);
      const canceled = after.providerStatus === "CANCELLED";
      const hasNewAccountId = state.obfuscatedExternalAccountId === null && after.obfuscatedExternalAccountId !== null;
      if (canceled || (hasNewAccountId && transition.purchase.one_time_buyer_id === null)) {
        const key = { provider: "google", environment, providerPurchaseId: state.purchaseToken } as const;
        const purchase = stylesPurchase(after, null, transition.purchasedAt, transition.price);
        const updated = await persistOneTimePurchaseInExecutor(executor, key, notification, async () => canceled
          ? { ...purchase, status: "revoked", revocation: { occurredAt: new Date(), reason: "unknown", refund: null } }
          : { ...purchase, status: "active" });
        if (updated === null) throw new GoogleBillingError("GOOGLE_TRANSITION_MISSING", true, null,
          "The verified Google Styles acknowledgement readback was not persisted. Retry verification.");
        await recordStylesVerification(executor, updated, after);
        return updated;
      }
      await executor.query(`UPDATE billing.purchases SET google_acknowledgement_state = 'acknowledged',
        google_reconcile_stopped_at = now(), google_verified_at = now() WHERE purchase_id = $1`, [purchaseId]);
      return "acknowledged";
    });
    if (result === "revoked") return "revoked";
    if (result === "already_acknowledged") return "acknowledged";
    if (typeof result === "object") {
      await publishOneTimeTransition(result);
      if (result.purchase.status === "revoked") return "revoked";
    }
    console.info(JSON.stringify({ event: "google_purchase_acknowledged", purchaseId, environment }));
    return "acknowledged";
  } catch (error) {
    console.warn(JSON.stringify({ event: "google_purchase_acknowledgement_failed", purchaseId, environment,
      errorCode: error instanceof GoogleBillingError ? error.code : "GOOGLE_ACKNOWLEDGEMENT_FAILED" }));
    throw error;
  }
}

export async function syncGoogleStyles(
  provider: GoogleProvider, purchaseToken: string, source: StylesSource,
): Promise<OneTimeCommittedTransition | null> {
  const notification = "notification" in source ? source.notification : null;
  const presenter = "presenter" in source ? source.presenter : null;
  const initial = "observed" in source ? source.observed
    : "notification" in source ? await provider.currentStylesState(purchaseToken) : source;
  const { environment } = initial;
  const observed = "purchaseToken" in initial ? initial : null;
  const key = { provider: "google", environment, providerPurchaseId: purchaseToken } as const;
  const result = await unsafeTransaction(async (executor) => {
    let current: GoogleStylesState | null = null;
    const transition = await persistOneTimePurchaseInExecutor(executor, key, notification, async () => {
      if (notification !== null && await readGoogleNotification(executor, notification)) return null;
      const verified = await verifyStylesObservation(executor, provider, key, source, observed);
      current = verified.state;
      return verified.purchase;
    });
    if (transition === null) return null;
    if (current === null) throw new GoogleBillingError("GOOGLE_TRANSITION_MISSING", true, null,
      "Google Styles verification did not return a purchase.");
    const state: GoogleStylesState = current;
    await recordStylesVerification(executor, transition, state);
    return { transition, state };
  });
  if (result === null) return null;
  const { transition, state } = result;
  console.info(JSON.stringify({ event: "google_purchase_persisted", purchaseId: transition.purchase.purchase_id,
    environment, status: transition.purchase.status, productId: transition.productId,
    intent: presenter === null ? "passive" : "explicit" }));
  await publishOneTimeTransition(transition);
  if (transition.purchase.status === "active" && state.acknowledgementState === "pending") {
    if (await acknowledgeStyles(provider, state, transition, notification) === "revoked") return null;
  }
  return transition;
}
