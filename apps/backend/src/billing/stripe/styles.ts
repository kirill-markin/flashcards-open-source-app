import type Stripe from "stripe";
import type { DatabaseExecutor } from "../../database";
import type { PurchasePrice } from "../../productAnalytics/serverFacts/billingFacts";
import { persistStripeRefundInExecutor } from "../history/stripe";
import {
  persistOneTimePurchaseInExecutor, type OneTimeCommittedTransition, type VerifiedOneTimePurchase,
} from "../oneTime/store";
import { stripeCatalog } from "./catalog";
import { describeReservedOffer } from "./checkoutPresentation";
import { StripeBillingError, type StripeCheckoutAttempt } from "./contracts";
import { stripePresentmentSchema } from "./emailProjection";
import { requireStripeCheckoutBinding } from "./identityStore";
import { objectId, type StripeProvider } from "./provider";
import { stripeEventReference, stripeMinorUnitsToMicros, stripeTimestamp } from "./state";
import { recordStripeEventPaymentInExecutor } from "./store";

type PaymentObservation =
  | Readonly<{ outcome: "pending" | "failed" }>
  | Readonly<{ outcome: "confirmed"; purchase: VerifiedOneTimePurchase; charge: Stripe.Charge;
      refunds: ReadonlyArray<Stripe.Refund> }>;

function requirePayment(matches: boolean): asserts matches {
  if (!matches) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
    "Stripe payment does not match the reserved Styles Checkout, customer or captured amount.");
}

function money(amount: number, currency: string): PurchasePrice {
  const amountMicros = stripeMinorUnitsToMicros(amount, currency);
  requirePayment(Number.isSafeInteger(amount) && amount > 0 && Number.isSafeInteger(amountMicros)
    && /^[a-z]{3}$/.test(currency));
  return { amountMicros, currency: currency.toUpperCase() };
}

function chargedPrice(
  session: Stripe.Checkout.Session, intent: Stripe.PaymentIntent, charge: Stripe.Charge,
): PurchasePrice {
  const details = [charge.presentment_details, intent.presentment_details, session.presentment_details]
    .filter((entry) => entry !== undefined);
  if (details.length === 0) return money(charge.amount_captured, charge.currency);
  const parsed = stripePresentmentSchema.safeParse(details[0]);
  requirePayment(parsed.success && details.every((entry) => entry.presentment_amount === parsed.data.presentment_amount
    && entry.presentment_currency === parsed.data.presentment_currency));
  return money(parsed.data.presentment_amount, parsed.data.presentment_currency);
}

function fullRefundPrice(refunds: ReadonlyArray<Stripe.Refund>, charge: Stripe.Charge): PurchasePrice {
  const currency = refunds[0].presentment_details?.presentment_currency;
  if (currency === undefined || refunds.some((refund) => refund.presentment_details === undefined)) {
    // Stripe reports each refund in the integration currency even when no local amount is available.
    return money(charge.amount_captured, charge.currency);
  }
  const total = refunds.reduce((sum, refund) => {
    const details = refund.presentment_details;
    requirePayment(details !== undefined && details.presentment_currency === currency
      && Number.isSafeInteger(details.presentment_amount) && details.presentment_amount > 0);
    return sum + details.presentment_amount;
  }, 0);
  return money(total, currency);
}

function requireCurrentAdjustments(matches: boolean): asserts matches {
  if (!matches) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
    "The Stripe charge, refund or dispute has not caught up with this adjustment. Retry reconciliation.");
}

function verifyAdjustmentNotice(
  event: Stripe.Event, charge: Stripe.Charge, refunds: ReadonlyArray<Stripe.Refund>,
  disputes: ReadonlyArray<Stripe.Dispute>, refunded: number,
): void {
  switch (event.type) {
    case "charge.refunded": {
      const notice = event.data.object;
      requireCurrentAdjustments(notice.amount_refunded > 0 && refunded >= notice.amount_refunded
        && (!notice.refunded || refunded === charge.amount_captured));
      break;
    }
    case "charge.refund.updated": case "refund.created": case "refund.updated": case "refund.failed": {
      const notice = event.data.object;
      const current = refunds.find((refund) => refund.id === notice.id);
      requireCurrentAdjustments(current !== undefined && current.amount === notice.amount && current.currency === notice.currency
        && (notice.status === "pending" || notice.status === "requires_action" || current.status === notice.status)
        && (event.type !== "refund.failed" || current.status === "failed"));
      break;
    }
    case "charge.dispute.created": case "charge.dispute.updated": case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn": case "charge.dispute.funds_reinstated": {
      const notice = event.data.object;
      const current = disputes.find((dispute) => dispute.id === notice.id);
      const closed = ["lost", "won", "warning_closed", "prevented"].includes(notice.status);
      requireCurrentAdjustments(current !== undefined && (!closed || current.status === notice.status)
        && (event.type !== "charge.dispute.closed" || closed));
    }
  }
}

function failedPayment(intent: Stripe.PaymentIntent): boolean {
  const charge = intent.latest_charge;
  return intent.amount_received === 0
    && (charge === null || (typeof charge !== "string" && !charge.paid && charge.status === "failed"))
    && (intent.status === "canceled" || (intent.status === "requires_payment_method"
      && (intent.last_payment_error != null || charge !== null)));
}

export function verifyStripeStylesCheckoutNotice(
  event: Stripe.Event, session: Stripe.Checkout.Session,
): "paid" | "unpaid" | null {
  const expired = event.type === "checkout.session.expired";
  const failed = event.type === "checkout.session.async_payment_failed";
  const paid = event.type === "checkout.session.async_payment_succeeded"
    || (event.type === "checkout.session.completed" && event.data.object.payment_status === "paid");
  if (!expired && !failed && !paid) return null;
  const notice = event.data.object;
  const intent = session.payment_intent;
  const paymentStatus = paid ? "paid" : "unpaid";
  const matchesIntent = intent === null ? expired : typeof intent !== "string"
    && (paid ? intent.status === "succeeded" && intent.amount_received === intent.amount : failedPayment(intent));
  if (!matchesIntent || notice.id !== session.id || notice.mode !== "payment"
    || notice.status !== (expired ? "expired" : "complete") || session.status !== notice.status
    || notice.payment_status !== paymentStatus || session.payment_status !== paymentStatus
    || objectId(notice.payment_intent) !== objectId(intent)) {
    throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
      "The Stripe notification, Styles Checkout and PaymentIntent disagree. Retry the delivery.");
  }
  return paymentStatus;
}

function terminalTime(event: Stripe.Event, observedAt: Date): Date {
  const occurredAt = stripeTimestamp(event.created);
  return occurredAt <= observedAt ? occurredAt : observedAt;
}

// A cumulative refund may have finished on a different delivery. Creation alone does not date settlement.
function fullRefundTime(event: Stripe.Event | null, charge: Stripe.Charge, observedAt: Date): Date {
  if (event?.type === "refund.created" || event?.type === "refund.updated" || event?.type === "charge.refund.updated") {
    const previous = event.data.previous_attributes?.status;
    if (event.data.object.status === "succeeded" && event.data.object.amount === charge.amount_captured
      && (event.type === "refund.created" || previous === "pending" || previous === "requires_action")) {
      return terminalTime(event, observedAt);
    }
  }
  return observedAt;
}

export async function readStripeStylesPayment(
  provider: StripeProvider, attempt: StripeCheckoutAttempt, sessionId: string, paymentIntentId: string,
  event: Stripe.Event | null, observedAt: Date,
): Promise<PaymentObservation> {
  const reference = event === null ? null : stripeEventReference(event);
  requirePayment(attempt.accountDeletedAt === null || reference?.kind === "charge");
  const session = await provider.retrieveStylesCheckout(sessionId);
  requireStripeCheckoutBinding(attempt, session);
  const paidNotice = event !== null && verifyStripeStylesCheckoutNotice(event, session) === "paid";
  const customer = session.customer;
  const line = session.line_items?.data[0];
  const intent = session.payment_intent;
  requirePayment(provider.environment === attempt.environment && attempt.product === "styles"
    && session.id === sessionId && session.status === "complete" && session.expires_at === Math.floor(attempt.expiresAt.getTime() / 1000)
    && customer !== null && typeof customer !== "string" && !customer.deleted
    && customer.livemode === session.livemode && customer.metadata.application === "nibomo"
    && customer.metadata.nibomo_identity_id === attempt.identityId && line?.price != null
    && intent !== null && typeof intent !== "string" && intent.id === paymentIntentId
    && intent.livemode === session.livemode && objectId(intent.customer) === customer.id
    && intent.managed_payments?.enabled === true && intent.metadata.application === "nibomo"
    && intent.metadata.nibomo_checkout_attempt_id === attempt.attemptId);
  const { basePrice } = describeReservedOffer(attempt, line.price);
  requirePayment(session.currency === basePrice.currency && line.currency === session.currency
    && intent.currency === session.currency && session.amount_total === basePrice.unitAmount
    && line.amount_total === session.amount_total && intent.amount === session.amount_total);
  const charge = intent.latest_charge;
  requirePayment(charge === null || (typeof charge !== "string" && charge.livemode === session.livemode
    && objectId(charge.customer) === customer.id && objectId(charge.payment_intent) === intent.id));
  if (session.payment_status === "unpaid" && intent.status !== "succeeded" && intent.amount_received === 0
    && reference?.kind !== "charge") {
    return { outcome: failedPayment(intent) ? "failed" : "pending" };
  }
  if (session.payment_status !== "paid" || intent.status !== "succeeded") {
    throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
      "Stripe Checkout and PaymentIntent have not confirmed the same payment. Retry reconciliation.");
  }
  requirePayment(intent.amount_received === intent.amount && charge !== null
    && charge.status === "succeeded" && charge.paid && charge.captured
    && charge.currency === intent.currency && charge.amount === intent.amount && charge.amount_captured === intent.amount_received
    && (reference?.kind !== "charge" || reference.objectId === charge.id));
  const { refunds, disputes } = await provider.retrieveChargeAdjustments(charge);
  requirePayment(new Set(refunds.map((refund) => refund.id)).size === refunds.length
    && new Set(disputes.map((dispute) => dispute.id)).size === disputes.length
    && refunds.every((refund) => objectId(refund.payment_intent) === intent.id && refund.amount > 0
      && (refund.customer == null || objectId(refund.customer) === customer.id))
    && disputes.every((dispute) => objectId(dispute.payment_intent) === intent.id));
  const succeeded = refunds.filter((refund) => refund.status === "succeeded");
  const refunded = succeeded.reduce((sum, refund) => sum + refund.amount, 0);
  requireCurrentAdjustments(refunded <= charge.amount_captured && charge.amount_refunded === refunded
    && charge.refunded === (refunded === charge.amount_captured) && (!charge.disputed || disputes.length > 0));
  if (event !== null) verifyAdjustmentNotice(event, charge, refunds, disputes, refunded);
  const lost = disputes.find((dispute) => dispute.status === "lost");
  const revocation = refunded === charge.amount_captured
    ? { reason: "refund", occurredAt: fullRefundTime(event, charge, observedAt),
      refund: fullRefundPrice(succeeded, charge) } as const
    : lost !== undefined ? { reason: "chargeback", refund: null,
      occurredAt: event?.type === "charge.dispute.closed" && event.data.object.id === lost.id
        ? terminalTime(event, observedAt) : observedAt } as const : null;
  const purchase: VerifiedOneTimePurchase = {
    provider: "stripe", environment: provider.environment, providerPurchaseId: intent.id,
    productId: stripeCatalog[provider.environment].styles.productId, checkout: attempt,
    // A revocation can be the first evidence of a sale. The sale happened no later than that event.
    purchasedAt: paidNotice ? terminalTime(event, observedAt) : revocation?.occurredAt ?? observedAt,
    price: chargedPrice(session, intent, charge),
    providerStatus: revocation?.reason === "chargeback" ? "lost" : intent.status,
    ...(revocation === null ? { status: "active" } : { status: "revoked", revocation }),
  };
  return { outcome: "confirmed", purchase, charge, refunds };
}

// The caller holds the profile, customer and Checkout locks. The shared writer adds the PaymentIntent lock.
export async function reconcileStripeStylesInExecutor(
  executor: DatabaseExecutor, provider: StripeProvider, attempt: StripeCheckoutAttempt,
  session: Stripe.Checkout.Session, event: Stripe.Event | null,
): Promise<Readonly<{ status: "failed" | "pending" | "active" | "revoked"; transition: OneTimeCommittedTransition | null }>> {
  const paymentIntentId = objectId(session.payment_intent);
  requirePayment(paymentIntentId !== null && /^pi_[A-Za-z0-9]+$/.test(paymentIntentId));
  const key = { provider: "stripe", environment: provider.environment, providerPurchaseId: paymentIntentId } as const;
  const notification = event === null ? null :
    { eventId: event.id, eventType: event.type, occurredAt: stripeTimestamp(event.created) };
  // The sale receipt uses billing.purchases.created_at, which defaults to the transaction timestamp.
  const clock = await executor.query<{ observed_at: Date }>("SELECT transaction_timestamp() AS observed_at", []);
  const saleReceiptAt = new Date(Math.min(clock.rows[0].observed_at.getTime(), Date.now()));
  let unpaid: "failed" | "pending" = "pending";
  const transition = await persistOneTimePurchaseInExecutor(executor, key, notification, async () => {
    const state = await readStripeStylesPayment(provider, attempt, session.id, paymentIntentId, event, saleReceiptAt);
    if (state.outcome !== "confirmed") {
      unpaid = state.outcome;
      return null;
    }
    const observation = { environment: provider.environment, observedAt: new Date() };
    if (event !== null && attempt.accountDeletedAt === null) {
      await recordStripeEventPaymentInExecutor(executor, provider.environment, event.id,
        { attemptId: attempt.attemptId, sessionId: session.id, paymentIntentId, chargeId: state.charge.id });
    }
    for (const refund of state.refunds) {
      const result = await persistStripeRefundInExecutor(executor, { object: "charge", id: state.charge.id,
        customer: attempt.customerId, payment_intent: paymentIntentId, livemode: state.charge.livemode }, refund, observation);
      if (result === "stale") throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
        "A newer Stripe refund observation exists. Retry payment reconciliation.");
    }
    const { purchase } = state;
    if (purchase.status !== "revoked") return purchase;
    // Stripe's whole-second events and transactions started before a lock wait can predate the recorded sale.
    const stored = await executor.query<{ purchased_at: Date }>(`
      SELECT (one_time_evidence ->> 'purchasedAt')::timestamptz AS purchased_at
      FROM billing.purchases WHERE provider = 'stripe' AND environment = $1 AND provider_purchase_id = $2
        AND kind = 'one_time' AND tier = 'styles' AND one_time_evidence -> 'revocation' = 'null'::jsonb`,
    [key.environment, key.providerPurchaseId]);
    const purchasedAt = stored.rows[0]?.purchased_at;
    if (purchasedAt !== undefined && purchase.revocation.occurredAt < purchasedAt) {
      return { ...purchase, revocation: { ...purchase.revocation, occurredAt: purchasedAt } };
    }
    return purchase;
  });
  return { status: transition?.purchase.status ?? unpaid, transition };
}
