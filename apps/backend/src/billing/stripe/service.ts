import type Stripe from "stripe";
import { dispatchStripeLifecycleEmails } from "./email";
import { z } from "zod";
import type { DatabaseExecutor } from "../../database";
import { unsafeTransaction } from "../../database/unsafe";
import { publishOneTimeTransition } from "../oneTime/facts";
import type { OneTimeCommittedTransition } from "../oneTime/store";
import {
  StripeBillingError, type StripeCheckoutAttempt, type StripeCustomerIdentity, type StripeEnvironment, type StripeLifecycleResult,
  type StripePurchaseState,
} from "./contracts";
import { loadStripeProvider, objectId, type StripeChargeAttribution, type StripeProvider } from "./provider";
import {
  findStripeEventAttemptInExecutor, listStripeCheckoutAttemptsInExecutor, lockRetiredStripePaymentIdentityInExecutor,
  recordStripeCheckoutSessionInExecutor, requireStripeCheckoutBinding,
} from "./identityStore";
import {
  normalizeStripePurchase, stripeEventReference, stripeTimestamp, type StripeEventReference,
} from "./state";
import {
  failStripeEventInExecutor, finishStripeEventInExecutor, hasOwnedStripeStylesPaymentInExecutor,
  lockStripeEventInExecutor, lockStripeIdentityForLifecycleInExecutor, lockStripePurchasesInExecutor,
  persistStripePurchaseInExecutor, readStripePurchaseInExecutor, retainStripeEventInExecutor,
} from "./store";
import { publishStripeTransitions, type StripeCommittedTransition } from "./facts";
import { reconcileStripeStylesInExecutor, verifyStripeStylesCheckoutNotice } from "./styles";

type StripeEventTarget = Readonly<{
  subscriptionIds: ReadonlyArray<string>;
  checkout: Readonly<{ session: Stripe.Checkout.Session; attempt: StripeCheckoutAttempt }> | null;
}>;

function targetPurchaseId(target: StripeEventTarget): string | null {
  return target.checkout?.session.mode === "payment"
    ? objectId(target.checkout.session.payment_intent) : target.subscriptionIds[0] ?? null;
}

function requireCustomerId(identity: StripeCustomerIdentity): string {
  if (identity.customerId === null || identity.accountDeletedAt !== null) {
    throw new StripeBillingError("STRIPE_ACCOUNT_RETIRED", false,
      "Stripe lifecycle reconciliation requires an existing customer identity.");
  }
  return identity.customerId;
}

async function lockStripeEventIdentity(
  executor: DatabaseExecutor, environment: StripeEnvironment, customerId: string, charge: StripeChargeAttribution | null,
): Promise<StripeCustomerIdentity | null> {
  const locked = await lockStripeIdentityForLifecycleInExecutor(executor, environment, customerId);
  if (locked !== null) return locked.identity;
  if (charge?.paymentIntentId == null) return null;
  return lockRetiredStripePaymentIdentityInExecutor(executor, environment, customerId, charge.paymentIntentId);
}

async function resolveStripeEventTarget(
  executor: DatabaseExecutor, provider: StripeProvider, identity: StripeCustomerIdentity,
  event: Stripe.Event, reference: StripeEventReference, charge: StripeChargeAttribution | null,
): Promise<StripeEventTarget | null> {
  const customerId = identity.customerId;
  if (customerId === null) return null;
  const session = reference.kind === "checkout" ? await provider.retrieveCheckoutSession(reference.objectId)
    : charge?.paymentIntentId == null ? null : await provider.findPaymentCheckout(charge.paymentIntentId);
  // Discovery may see unrelated products. Once any identifier names a reservation, every binding must agree.
  if (session !== null || charge !== null) {
    const ids = [session?.client_reference_id, session?.metadata?.nibomo_checkout_attempt_id, charge?.attemptId]
      .filter((id): id is string => z.uuid().safeParse(id).success);
    const attempt = session === null && ids.length === 0 ? null
      : await findStripeEventAttemptInExecutor(executor, provider.environment, session?.id ?? null, ids);
    if (attempt !== null && (attempt.identityId !== identity.identityId || attempt.userId !== identity.userId
      || attempt.accountDeletedAt?.getTime() !== identity.accountDeletedAt?.getTime()
      || (charge?.attemptId != null && charge.attemptId !== attempt.attemptId))) {
      throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
        "Stripe payment and Checkout reservation ownership do not match.");
    }
    if (session !== null && attempt !== null) {
      const checkout = await provider.validateCheckout(session, customerId, attempt.priceId);
      requireStripeCheckoutBinding(attempt, checkout);
      if (attempt.product === "styles") verifyStripeStylesCheckoutNotice(event, checkout);
      if (charge !== null && (charge.paymentIntentId === null || charge.paymentIntentId !== objectId(checkout.payment_intent))) {
        throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
          "The adjustment does not match the Styles Checkout payment.");
      }
      const subscriptionId = objectId(checkout.subscription);
      if (subscriptionId !== null) await provider.retrieveSubscription(subscriptionId, customerId);
      return { checkout: { session: checkout, attempt }, subscriptionIds: subscriptionId === null ? [] : [subscriptionId] };
    }
    if (identity.accountDeletedAt !== null || attempt?.product === "styles"
      || (charge?.paymentIntentId != null
        && await hasOwnedStripeStylesPaymentInExecutor(executor, identity, charge.paymentIntentId))) {
      throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
        "The Styles charge has no matching Checkout yet. Retry the delivery.");
    }
    if (session !== null) return null;
  }
  try {
    if (reference.kind === "invoice") {
      const invoice = await provider.retrieveInvoice(reference.objectId, customerId);
      const subscriptionId = objectId(invoice.parent?.subscription_details?.subscription ?? null);
      return subscriptionId === null ? null : { checkout: null, subscriptionIds: [subscriptionId] };
    }
    const candidates = reference.kind === "charge"
      ? await provider.retrieveChargeSubscriptionIds(reference.objectId, customerId) : [reference.objectId];
    const subscriptionIds: Array<string> = [];
    for (const id of candidates) {
      try {
        await provider.retrieveSubscription(id, customerId);
        subscriptionIds.push(id);
      } catch (error) {
        // A shared-account charge may fund another product. It must never retain its personal payload.
        if (!(error instanceof StripeBillingError) || error.code !== "STRIPE_IDENTITY_MISMATCH") throw error;
      }
    }
    return subscriptionIds.length === 0 ? null : { checkout: null, subscriptionIds: [...new Set(subscriptionIds)].sort() };
  } catch (error) {
    if (error instanceof StripeBillingError && error.code === "STRIPE_IDENTITY_MISMATCH") return null;
    throw error;
  }
}

async function recordCheckoutTarget(
  executor: DatabaseExecutor, provider: StripeProvider, target: StripeEventTarget, event: Stripe.Event,
): Promise<OneTimeCommittedTransition | null> {
  if (target.checkout === null) return null;
  const { session, attempt } = target.checkout;
  if (attempt.accountDeletedAt === null) await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
  if (attempt.product !== "styles" || event.type === "checkout.session.expired") return null;
  if (session.status !== "complete") throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
    "Stripe has not confirmed the completed Styles Checkout for this delivery. Retry reconciliation.");
  const result = await reconcileStripeStylesInExecutor(executor, provider, attempt, session, event);
  return result.transition;
}

export async function retrieveStableStripePurchaseState(
  provider: StripeProvider, customerId: string, subscriptionId: string,
): Promise<StripePurchaseState> {
  const subscription = await provider.retrieveSubscription(subscriptionId, customerId);
  const financial = await provider.retrieveSubscriptionFinancialState(subscription, customerId);
  const confirmed = await provider.retrieveSubscription(subscriptionId, customerId);
  const item = subscription.items.data[0];
  const confirmedItem = confirmed.items.data[0];
  if (confirmed.status !== subscription.status || objectId(confirmed.latest_invoice) !== objectId(subscription.latest_invoice)
    || confirmedItem.current_period_start !== item.current_period_start
    || confirmedItem.current_period_end !== item.current_period_end
    || confirmed.trial_start !== subscription.trial_start || confirmed.trial_end !== subscription.trial_end
    || confirmed.cancel_at !== subscription.cancel_at || confirmed.cancel_at_period_end !== subscription.cancel_at_period_end
    || confirmed.canceled_at !== subscription.canceled_at) {
    throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
      "Stripe subscription changed while reading its financial state. Retry authoritative reconciliation.");
  }
  return normalizeStripePurchase(subscription, customerId, provider.environment, financial, new Date());
}

// Caller holds profile -> identity -> Checkout locks. Returned facts must be published only after
// its transaction commits. This lets Checkout/deletion orchestration share the same purchase writer.
export async function reconcileStripeSubscriptionsInExecutor(
  executor: DatabaseExecutor, provider: StripeProvider, identity: StripeCustomerIdentity,
  subscriptionIds: ReadonlyArray<string>, receivedAt: Date,
): Promise<ReadonlyArray<StripeCommittedTransition>> {
  const customerId = requireCustomerId(identity);
  if (identity.environment !== provider.environment) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
    "Stripe reconciliation environment differs from the stored customer identity.");
  await lockStripePurchasesInExecutor(executor, provider.environment, subscriptionIds);
  const transitions: Array<StripeCommittedTransition> = [];
  for (const subscriptionId of [...new Set(subscriptionIds)].sort()) {
    const state = await retrieveStableStripePurchaseState(provider, customerId, subscriptionId);
    const previous = await readStripePurchaseInExecutor(executor, provider.environment, subscriptionId);
    const purchase = await persistStripePurchaseInExecutor(executor, identity, state);
    transitions.push({ previous, purchase, state, receivedAt });
  }
  return transitions;
}

export async function reconcileStripeCheckoutsInExecutor(
  executor: DatabaseExecutor, provider: StripeProvider, identity: StripeCustomerIdentity,
  attempts: ReadonlyArray<StripeCheckoutAttempt>, sessions: ReadonlyArray<Stripe.Checkout.Session>,
): Promise<Readonly<{ stylesTransitions: ReadonlyArray<OneTimeCommittedTransition>; released: ReadonlySet<string> }>> {
  const stylesTransitions: Array<OneTimeCommittedTransition> = [];
  const released = new Set<string>();
  for (const session of sessions) {
    const attempt = attempts.find((candidate) => candidate.attemptId === session.client_reference_id);
    if (attempt === undefined || attempt.userId !== identity.userId || attempt.identityId !== identity.identityId) {
      throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", false,
        "A Nibomo Checkout has no owned reservation. Contact support before starting another purchase.");
    }
    await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
    if (attempt.product !== "styles" || session.status !== "complete") continue;
    const payment = await reconcileStripeStylesInExecutor(executor, provider, attempt, session, null);
    if (payment.transition !== null) stylesTransitions.push(payment.transition);
    if (payment.status === "revoked" || payment.status === "failed") released.add(session.id);
  }
  return { stylesTransitions, released };
}

export async function reconcileStripeCustomer(
  provider: StripeProvider, customerId: string,
): Promise<ReadonlyArray<StripeCommittedTransition>> {
  const { transitions, stylesTransitions } = await unsafeTransaction(async (executor) => {
    const locked = await lockStripeIdentityForLifecycleInExecutor(executor, provider.environment, customerId);
    if (locked === null) throw new StripeBillingError("STRIPE_ACCOUNT_RETIRED", false,
      "Stripe customer is unowned or retired. Reconcile the account identity before refreshing.");
    const attempts = await listStripeCheckoutAttemptsInExecutor(executor, locked.identity);
    const sessions = attempts.some((attempt) => attempt.product === "styles")
      ? (await provider.listCheckouts(customerId)).filter((session) => session.mode === "payment") : [];
    const { stylesTransitions } = await reconcileStripeCheckoutsInExecutor(
      executor, provider, locked.identity, attempts, sessions);
    const subscriptions = await provider.listSubscriptions(customerId);
    const transitions = await reconcileStripeSubscriptionsInExecutor(executor, provider, locked.identity,
      subscriptions.map((subscription) => subscription.id), new Date());
    return { transitions, stylesTransitions };
  });
  for (const transition of stylesTransitions) await publishOneTimeTransition(transition);
  await publishStripeTransitions(transitions);
  return transitions;
}

export async function handleStripeWebhook(
  environment: StripeEnvironment, rawBody: Buffer, signature: string,
): Promise<StripeLifecycleResult> {
  const provider = await loadStripeProvider(environment);
  const event = provider.verifyWebhook(rawBody, signature);
  stripeTimestamp(event.created);
  const reference = stripeEventReference(event);
  if (reference === null) return { outcome: "ignored", subscriptionIds: [] };
  const charge = reference.kind === "charge" ? await provider.retrieveChargeAttribution(reference.objectId) : null;
  const customerId = charge?.customerId ?? reference.customerId;
  if (customerId === null) return { outcome: "ignored", subscriptionIds: [] };
  const receipt = await unsafeTransaction(async (executor) => {
    const identity = await lockStripeEventIdentity(executor, environment, customerId, charge);
    if (identity === null) return null;
    const target = await resolveStripeEventTarget(executor, provider, identity, event, reference, charge);
    if (target === null) return null;
    return retainStripeEventInExecutor(executor, identity, event, rawBody, targetPurchaseId(target));
  });
  if (receipt === null) return { outcome: "ignored", subscriptionIds: [] };
  try {
    const { transitions, styles } = await unsafeTransaction(async (executor) => {
      const identity = await lockStripeEventIdentity(executor, environment, customerId, charge);
      if (identity === null) {
        if (charge?.paymentIntentId != null && receipt.provider_purchase_id === charge.paymentIntentId) {
          throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
            "The retained Styles payment could not be verified after deletion. Retry the delivery.");
        }
        await finishStripeEventInExecutor(executor, event.id, environment);
        return { transitions: [], styles: null };
      }
      await lockStripeEventInExecutor(executor, event.id, environment);
      // Repeat Checkout retrieval after the durable receipt; it may have completed in the meantime.
      const target = await resolveStripeEventTarget(executor, provider, identity, event, reference, charge);
      if (target === null || targetPurchaseId(target) !== receipt.provider_purchase_id) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
        "Stripe lifecycle target no longer matches the retained delivery.");
      const styles = await recordCheckoutTarget(executor, provider, target, event);
      const transitions = target.subscriptionIds.length === 0 ? [] : await reconcileStripeSubscriptionsInExecutor(
        executor, provider, identity, target.subscriptionIds, receipt.received_at);
      await finishStripeEventInExecutor(executor, event.id, environment);
      return { transitions, styles };
    });
    if (styles !== null) await publishOneTimeTransition(styles);
    const outcome = receipt.processed_at === null ? "processed" : "duplicate";
    if (transitions.length === 0) return { outcome, subscriptionIds: [] };
    await publishStripeTransitions(transitions);
    try {
      await dispatchStripeLifecycleEmails(provider, customerId, event.type, reference,
        transitions.map((transition) => transition.state.subscriptionId));
    } catch (error) {
      const errorCode = error instanceof StripeBillingError ? error.code : "STRIPE_EMAIL_FAILED";
      await unsafeTransaction((executor) => executor.query(`UPDATE billing.provider_events SET processing_error = $3
        WHERE provider = 'stripe' AND event_id = $1 AND environment = $2`, [event.id, environment, errorCode]));
      throw error;
    }
    return { outcome, subscriptionIds: transitions.map((transition) => transition.state.subscriptionId) };
  } catch (error) {
    const errorCode = error instanceof StripeBillingError ? error.code : "STRIPE_LIFECYCLE_FAILED";
    console.warn(JSON.stringify({ event: "stripe_lifecycle_failed", environment, errorCode }));
    await unsafeTransaction((executor) => failStripeEventInExecutor(executor, event.id, environment, errorCode));
    if (error instanceof StripeBillingError) throw error;
    throw new StripeBillingError("STRIPE_PROVIDER_FAILED", true,
      "Stripe lifecycle persistence or snapshot refresh failed. Retry the same delivery.");
  }
}
