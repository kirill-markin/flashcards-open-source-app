import type Stripe from "stripe";
import { requireStripeOfferAvailable, resolveStripeOffer, resolveStripeStylesOffer,
  type StripeResolvedOffer } from "../regionalPricing/offers";
import { readStripeQuote, requireStripeOfferCountry } from "../regionalPricing/publicOffer";
import { resolveEntitlement, type ResolvedEntitlement } from "../resolver";
import { loadEntitlementResolutionInputsInExecutor } from "../store";
import { publishOneTimeTransition } from "../oneTime/facts";
import type { OneTimeCommittedTransition } from "../oneTime/store";
import { z } from "zod";
import { isConfiguredDemoEmail } from "../../auth/demoEmailAccess";
import type { DatabaseExecutor } from "../../database";
import { unsafeTransaction } from "../../database/unsafe";
import { requireStripePremiumPrice, stripeCatalog } from "./catalog";
import { StripeBillingError, type StripeCheckoutAttempt, type StripeCheckoutProduct, type StripeCustomerIdentity,
  type StripeEnvironment, type StripePremiumPeriod } from "./contracts";
import { describeReservedOffer, stripeHostedLocale, type StripeCheckoutOffer } from "./checkoutPresentation";
import { resolveStripeCopyLocale } from "./copy/catalog";
import { publishStripeTransitions, type StripeCommittedTransition } from "./facts";
import { abandonStripeCheckoutAttemptInExecutor, getOrCreateStripeCustomer,
  hasStripeTrialConsumptionInExecutor,
  listStripeCheckoutAttemptsInExecutor, loadStripeCheckoutAttemptInExecutor,
  lockStripeAccountInExecutor, lockStripePersonIdentitiesInExecutor,
  recordStripeCheckoutSessionInExecutor, recordStripeTrialConsumptionInExecutor,
  requireOwnedStripeCheckout, requireStripeCheckoutPeriod, reserveStripeCheckoutAttemptInExecutor } from "./identityStore";
import { loadStripeProvider, type StripeProvider } from "./provider";
import { reconcileStripeCheckoutsInExecutor, reconcileStripeSubscriptionsInExecutor } from "./service";
import { reconcileStripeStylesInExecutor } from "./styles";

export { requireOwnedStripeCheckout } from "./identityStore";

// Construct only from verified human authentication; never spread a request body into this value.
export type StripeHumanActor = Readonly<{ subject: string; userId: string }>;
export type StripeAccountContext = Readonly<{
  environment: StripeEnvironment;
  locale: string;
  email: string;
  checkoutEnabled: boolean;
  identities: ReadonlyArray<StripeCustomerIdentity>;
}>;
export type StripeCheckoutResult =
  | Readonly<{ outcome: "checkout"; attemptId: string; sessionId: string; url: string;
      expiresAt: string; trialDays: 0 | 7; offer: StripeCheckoutOffer; requoteRequired: boolean }>
  | Readonly<{ outcome: "requote"; attemptId: string; pendingProduct: StripeCheckoutProduct;
      offer: StripeCheckoutOffer | null; requoteRequired: true }>
  | Readonly<{ outcome: "existing_subscription"; identityId: string }>
  | Readonly<{ outcome: "existing_access"; product: StripeCheckoutProduct }>
  | Readonly<{ outcome: "complete"; attemptId: string; sessionId: string; product: StripeCheckoutProduct }>;
export type StripeCheckoutReturn = Readonly<{ attemptId: string; sessionId: string }>;
export type StripeCheckoutReturnResult = Readonly<{
  attemptId: string; sessionId: string; product: StripeCheckoutProduct; status: "open" | "complete" | "expired";
}>;
type PendingAttempt = StripeCheckoutAttempt & Readonly<{ reservedPrice: Stripe.Price | null }>;
type StripeCheckoutView = Readonly<{
  pending: ReadonlyArray<PendingAttempt>;
  unresolvedStylesPayment: StripeCheckoutReturn | null;
}>;
export type StripeCustomerObservation = StripeCheckoutView & Readonly<{
  identity: StripeCustomerIdentity;
  provider: StripeProvider;
  subscriptions: ReadonlyArray<Stripe.Subscription>;
  transitions: ReadonlyArray<StripeCommittedTransition>;
  stylesTransitions: ReadonlyArray<OneTimeCommittedTransition>;
}>;
export type StripeCustomerView = StripeCheckoutView & Readonly<{
  identity: StripeCustomerIdentity;
  subscriptions: ReadonlyArray<Stripe.Subscription>;
  transitions: ReadonlyArray<Pick<StripeCommittedTransition, "purchase" | "state">>;
}>;

type CheckoutTransition = StripeCommittedTransition | OneTimeCommittedTransition;

export function checkoutTransitions(observations: ReadonlyArray<StripeCustomerObservation>): ReadonlyArray<CheckoutTransition> {
  return observations.flatMap(({ transitions, stylesTransitions }) => [...transitions, ...stylesTransitions]);
}

export async function publishCheckoutTransitions(transitions: ReadonlyArray<CheckoutTransition>): Promise<void> {
  const subscriptions: Array<StripeCommittedTransition> = [];
  for (const transition of transitions) {
    if ("state" in transition) subscriptions.push(transition);
    else await publishOneTimeTransition(transition);
  }
  if (subscriptions.length > 0) await publishStripeTransitions(subscriptions);
}

export function toStripeAccountContext(
  profile: Readonly<{ email: string; locale: string }>, identities: ReadonlyArray<StripeCustomerIdentity>,
): StripeAccountContext {
  const environment = isConfiguredDemoEmail(profile.email) ? "sandbox" : "production";
  return { environment, email: profile.email, locale: resolveStripeCopyLocale(profile.locale),
    checkoutEnabled: environment === "sandbox" || process.env.STRIPE_CHECKOUT_LIVE_ENABLED === "true", identities };
}

export async function lockStripeHumanAccountInExecutor(
  executor: DatabaseExecutor, actor: StripeHumanActor,
): Promise<StripeAccountContext> {
  await lockStripeAccountInExecutor(executor, actor.subject, actor.userId);
  const result = await executor.query<{ email: string; locale: string }>(
    "SELECT email, locale FROM org.user_settings WHERE user_id = $1", [actor.userId]);
  return toStripeAccountContext(result.rows[0], await lockStripePersonIdentitiesInExecutor(executor, [actor.userId]));
}

export function stripeSubscriptionCanBill(subscription: Stripe.Subscription): boolean {
  // Even paused/unpaid/incomplete subscriptions can resume or complete. Manage those in the Portal.
  return subscription.status !== "canceled" && subscription.status !== "incomplete_expired";
}

// Both observation paths have verified the Sessions against their owned attempts.
export function stripeCheckoutView(
  attempts: ReadonlyArray<StripeCheckoutAttempt>, sessions: ReadonlyArray<Stripe.Checkout.Session>,
  releasedStylesSessions: ReadonlySet<string>,
): StripeCheckoutView {
  const pending: Array<PendingAttempt> = [];
  let unresolvedStylesPayment: StripeCheckoutReturn | null = null;
  for (const attempt of attempts) {
    const session = sessions.find((candidate) => candidate.id === attempt.sessionId);
    if (attempt.status === "pending" || attempt.status === "open") {
      pending.push({ ...attempt, reservedPrice: session?.line_items?.data[0]?.price ?? null });
    } else if (attempt.product === "styles" && attempt.status === "complete" && attempt.sessionId !== null
      && !releasedStylesSessions.has(attempt.sessionId)) {
      unresolvedStylesPayment = { attemptId: attempt.attemptId, sessionId: attempt.sessionId };
    }
  }
  return { pending, unresolvedStylesPayment };
}

type CheckoutRestriction = Exclude<StripeCheckoutResult, { outcome: "checkout" | "requote" }>;
type BlockedCheckout<Customer> = Readonly<{ customer: Customer; attempt: PendingAttempt }>;

export function stripeCheckoutState<Customer extends StripeCustomerView>(
  environment: StripeEnvironment, customers: ReadonlyArray<Customer>,
  access: Pick<ResolvedEntitlement, "hasPremiumAi" | "ownsStyles" | "tier"> | null,
): Readonly<{
  restrictions: Readonly<Record<StripeCheckoutProduct, CheckoutRestriction | null>>;
  pending: ReadonlyArray<PendingAttempt>;
  blocked: ReadonlyArray<BlockedCheckout<Customer>>;
}> {
  const subscriber = customers.find((customer) => customer.subscriptions.some(stripeSubscriptionCanBill));
  // Tagging the shared Customer for Managed Checkout would also subject a resumable legacy renewal to Radar.
  const legacy = customers.find(({ identity, subscriptions, pending }) => identity.environment === environment
    && (identity.isPrimary || pending.some((attempt) => attempt.product === "styles"))
    && subscriptions.some((subscription) => stripeSubscriptionCanBill(subscription) && subscription.managed_payments?.enabled !== true));
  const hasPremium = access?.hasPremiumAi || access?.tier === "lifetime";
  const payment = customers.find((customer) => customer.unresolvedStylesPayment !== null)?.unresolvedStylesPayment;
  const restrictions: Record<StripeCheckoutProduct, CheckoutRestriction | null> = {
    premium: subscriber !== undefined ? { outcome: "existing_subscription", identityId: subscriber.identity.identityId }
      : hasPremium ? { outcome: "existing_access", product: "premium" } : null,
    styles: access?.ownsStyles || hasPremium ? { outcome: "existing_access", product: "styles" }
      : payment ? { outcome: "complete", product: "styles", ...payment }
        : legacy !== undefined ? { outcome: "existing_subscription", identityId: legacy.identity.identityId } : null,
  };
  const pending: Array<PendingAttempt> = [];
  const blocked: Array<BlockedCheckout<Customer>> = [];
  for (const customer of customers) {
    for (const attempt of customer.pending) {
      if (restrictions[attempt.product] !== null) {
        blocked.push({ customer, attempt });
        // Only a known Session can be expired under lock. An ambiguous creation still blocks both offers.
        if (attempt.sessionId !== null) continue;
      }
      pending.push(attempt);
    }
  }
  return { restrictions, pending, blocked };
}

export function requireOwnedStripeCustomer(identity: StripeCustomerIdentity, customer: Stripe.Customer): void {
  if (customer.metadata.nibomo_identity_id !== identity.identityId) {
    throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false, "Stripe customer ownership could not be confirmed.");
  }
}

export async function observeStripeCustomerInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity, provider: StripeProvider,
): Promise<StripeCustomerObservation> {
  if (identity.customerId === null) throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
    "The Stripe customer reservation has not finished. Retry its original operation.");
  requireOwnedStripeCustomer(identity, await provider.retrieveCustomer(identity.customerId));
  const attempts = await listStripeCheckoutAttemptsInExecutor(executor, identity);
  const sessions = await provider.listCheckouts(identity.customerId);
  const { stylesTransitions, released } = await reconcileStripeCheckoutsInExecutor(
    executor, provider, identity, attempts, sessions);
  for (const attempt of attempts) {
    if (sessions.some((session) => session.client_reference_id === attempt.attemptId)) continue;
    if (attempt.status === "open" || (attempt.product === "styles" && attempt.status === "complete")) {
      throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
        "A reserved Checkout could not be found at Stripe. Retry reconciliation before purchasing.");
    }
    if (attempt.status === "pending" && attempt.expiresAt.getTime() <= Date.now()) {
      await abandonStripeCheckoutAttemptInExecutor(executor, attempt);
    }
  }
  const trial = await provider.retrieveFirstCustomerTrial(identity.customerId);
  if (trial !== null) await recordStripeTrialConsumptionInExecutor(executor, identity.identityId, identity.environment,
    trial.subscriptionId, trial.consumedAt);
  const current = await listStripeCheckoutAttemptsInExecutor(executor, identity);
  if (await hasStripeTrialConsumptionInExecutor(executor, identity.identityId, identity.environment)) {
    for (const attempt of current) {
      if (attempt.trialDays !== 7 || (attempt.status !== "pending" && attempt.status !== "open")) continue;
      if (attempt.sessionId === null) throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
        "Trial eligibility changed during Checkout creation. Wait for its reservation to expire before retrying.");
      const session = await provider.expireCheckout(attempt.sessionId, attempt.customerId);
      await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
      if (session.status !== "expired" && session.status !== "complete") throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
        "Checkout completed during trial reconciliation. Refresh Subscription settings.");
    }
  }
  const subscriptions = await provider.listSubscriptions(identity.customerId);
  const transitions = await reconcileStripeSubscriptionsInExecutor(executor, provider, identity,
    subscriptions.map((subscription) => subscription.id), new Date());
  const reconciledAttempts = await listStripeCheckoutAttemptsInExecutor(executor, identity);
  return { identity, provider, subscriptions, transitions, stylesTransitions,
    ...stripeCheckoutView(reconciledAttempts, sessions, released) };
}

export async function observeStripeAccountInExecutor(
  executor: DatabaseExecutor, context: StripeAccountContext,
): Promise<ReadonlyArray<StripeCustomerObservation>> {
  const providers = new Map<StripeEnvironment, StripeProvider>();
  const observations: Array<StripeCustomerObservation> = [];
  for (const identity of context.identities) {
    if (identity.customerId === null) continue;
    let provider = providers.get(identity.environment);
    if (provider === undefined) {
      provider = await loadStripeProvider(identity.environment);
      providers.set(identity.environment, provider);
    }
    observations.push(await observeStripeCustomerInExecutor(executor, identity, provider));
  }
  return observations;
}

function resolveCheckoutOffer(
  environment: StripeEnvironment, country: string | null, product: StripeCheckoutProduct, period: StripePremiumPeriod | undefined,
): StripeResolvedOffer {
  return product === "styles" ? resolveStripeStylesOffer(environment, country)
    : resolveStripeOffer(environment, country, period ?? "monthly");
}

export function getPendingStripeOffer(attempt: PendingAttempt, quoteDeadlineAtMs?: number): Promise<StripeCheckoutOffer | null> {
  const deadline = attempt.reservedPrice === null ? quoteDeadlineAtMs : undefined;
  return readStripeQuote(attempt.environment, attempt.product, deadline, async (deadlineAtMs) => {
    const price = attempt.reservedPrice
      ?? await (await loadStripeProvider(attempt.environment)).retrieveReservedPrice(attempt.priceId, deadlineAtMs);
    return describeReservedOffer(attempt, price);
  });
}

function matchesCheckoutOffer(attempt: StripeCheckoutAttempt, requested: StripeResolvedOffer): boolean {
  return attempt.environment === requested.environment && attempt.product === requested.product
    && attempt.selectedCountry === requested.selectedCountry && attempt.pricingBand === requested.pricingBand
    && attempt.priceId === requested.priceId;
}

export function legacyCheckoutConflict(): StripeBillingError {
  return new StripeBillingError("STRIPE_STORAGE_CONFLICT", false,
    "The account already has access or another product in Checkout. Refresh Subscription settings before purchasing.");
}

function isAnnualPremiumCheckout(attempt: StripeCheckoutAttempt): boolean {
  return attempt.product === "premium"
    && requireStripePremiumPrice(stripeCatalog[attempt.environment], attempt.priceId).period === "annual";
}

function requireCompatibleCheckout(
  attempt: StripeCheckoutAttempt, requestedProduct: StripeCheckoutProduct | undefined, period: StripePremiumPeriod | undefined,
): void {
  if (attempt.product === "styles") {
    if (requestedProduct === undefined && period === undefined) throw legacyCheckoutConflict();
  } else if (requestedProduct !== "styles" && (attempt.status === "pending" || attempt.status === "open")) {
    requireStripeCheckoutPeriod(attempt, period, attempt.createdAt);
  }
}

function requireCheckoutEnabled(context: StripeAccountContext): void {
  if (!context.checkoutEnabled) throw new StripeBillingError("STRIPE_BILLING_UNAVAILABLE", false,
    "New Stripe purchases are unavailable. Existing subscriptions can still be managed in Subscription settings.");
}

function checkoutResult(
  attempt: StripeCheckoutAttempt, session: Stripe.Checkout.Session, requested: StripeResolvedOffer | null,
): StripeCheckoutResult {
  if (session.status === "complete") return { outcome: "complete", product: attempt.product,
    attemptId: attempt.attemptId, sessionId: session.id };
  if (session.status !== "open" || session.url === null) throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
    "Checkout is no longer open. Refresh Subscription settings before starting another purchase.");
  const price = session.line_items?.data[0]?.price;
  if (price === null || price === undefined) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
    "Stripe returned no verified price for the reserved Checkout.");
  return { outcome: "checkout", attemptId: attempt.attemptId, sessionId: session.id, url: session.url,
    expiresAt: new Date(session.expires_at * 1000).toISOString(), trialDays: attempt.trialDays,
    offer: describeReservedOffer(attempt, price), requoteRequired: requested !== null && !matchesCheckoutOffer(attempt, requested) };
}

async function prepareStripeCheckoutInExecutor(
  executor: DatabaseExecutor, actor: StripeHumanActor, product: StripeCheckoutProduct,
): Promise<Readonly<{
  context: StripeAccountContext;
  existing: StripeCheckoutResult | null;
  attempt: PendingAttempt | null;
  transitions: ReadonlyArray<CheckoutTransition>;
}>> {
  const context = await lockStripeHumanAccountInExecutor(executor, actor);
  const observe = async () => {
    const observations = await observeStripeAccountInExecutor(executor, context);
    const { purchases, grants } = await loadEntitlementResolutionInputsInExecutor(executor, actor.userId);
    const access = resolveEntitlement(purchases, grants, "account", new Date());
    return { ...stripeCheckoutState(context.environment, observations, access), transitions: checkoutTransitions(observations) };
  };
  const initial = await observe();
  let completed = false;
  for (const { customer, attempt } of initial.blocked) {
    if (attempt.sessionId === null) throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
      "A prior Checkout is still being confirmed. Refresh its status before purchasing again.");
    const session = await customer.provider.expireCheckout(attempt.sessionId, attempt.customerId);
    await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
    if (session.status === "complete") completed = true;
    else if (session.status !== "expired") throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
      "Stripe has not confirmed the previous Checkout expiration. Retry reconciliation.");
  }
  const current = completed ? await observe() : initial;
  const transitions = completed ? [...initial.transitions, ...current.transitions] : initial.transitions;
  const { restrictions, pending } = current;
  const existing = restrictions[product];
  if (existing !== null) return { context, existing, attempt: null, transitions };
  if (pending.length > 1) throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", false,
    "Multiple historical Checkout operations need reconciliation. Contact support before another purchase.");
  return { context, existing: null, attempt: pending[0] ?? null, transitions };
}

export async function createStripeCheckout(
  actor: StripeHumanActor, country: string | undefined, requestedProduct: StripeCheckoutProduct | undefined,
  period: StripePremiumPeriod | undefined,
): Promise<StripeCheckoutResult> {
  const product = requestedProduct ?? "premium";
  if (country !== undefined) requireStripeOfferCountry(country);
  const prepared = await unsafeTransaction((executor) => prepareStripeCheckoutInExecutor(executor, actor, product));
  await publishCheckoutTransitions(prepared.transitions);
  if (prepared.existing !== null) return prepared.existing;
  let reservedAttempt: StripeCheckoutAttempt | null = prepared.attempt;
  if (reservedAttempt === null) {
    requireCheckoutEnabled(prepared.context);
    const offer = resolveCheckoutOffer(prepared.context.environment, country ?? null, product, period);
    requireStripeCheckoutPeriod(offer, period, new Date());
    requireStripeOfferAvailable(offer);
    const provider = await loadStripeProvider(offer.environment);
    await provider.retrieveCheckoutPrice(offer.priceId);
    const primary = prepared.context.identities.find((identity) => identity.environment === offer.environment
      && identity.isPrimary && identity.customerId !== null);
    const identity = primary ?? await getOrCreateStripeCustomer(actor.subject, actor.userId, provider);
    const reserved = await unsafeTransaction(async (executor) => {
      const current = await prepareStripeCheckoutInExecutor(executor, actor, product);
      if (current.existing !== null || current.attempt !== null) return current;
      requireCheckoutEnabled(current.context);
      if (current.context.environment !== identity.environment) throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
        "Billing account eligibility changed. Refresh Subscription settings.");
      return { ...current, attempt: await reserveStripeCheckoutAttemptInExecutor(executor, identity,
        stripeHostedLocale(current.context.locale), offer, period) };
    });
    await publishCheckoutTransitions(reserved.transitions);
    if (reserved.existing !== null) return reserved.existing;
    reservedAttempt = reserved.attempt;
  }
  if (reservedAttempt === null) throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
    "Checkout reservation did not commit. Retry the purchase request.");
  const { attemptId, environment } = reservedAttempt;
  // The reservation has committed. Keep lifecycle/profile/identity locks across the provider request.
  const created = await unsafeTransaction(async (executor) => {
    const current = await prepareStripeCheckoutInExecutor(executor, actor, product);
    if (current.existing !== null) return { result: current.existing, transitions: current.transitions };
    const attempt = await loadStripeCheckoutAttemptInExecutor(executor, attemptId, environment);
    if (attempt === null || attempt.userId !== actor.userId || attempt.accountDeletedAt !== null
      || !current.context.identities.some((candidate) => candidate.identityId === attempt.identityId)) {
      throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false, "Checkout ownership changed. Sign in again.");
    }
    if (current.context.environment !== attempt.environment) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "The pending Checkout environment is no longer eligible for new purchases.");
    if (attempt.status === "expired" || attempt.status === "abandoned") throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", false,
      "The Checkout expired or was replaced. Refresh its offer before purchasing.");
    if (attempt.sessionId === null) requireCheckoutEnabled(current.context);
    requireCompatibleCheckout(attempt, requestedProduct, period);
    const requested = country === undefined && period === undefined ? null
      : resolveCheckoutOffer(environment, country ?? attempt.selectedCountry, product, period);
    if (attempt.product !== product) {
      if (current.attempt?.attemptId !== attemptId) throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", false,
        "Checkout changed while switching products. Refresh Subscription settings.");
      // Released Styles clients only accept monthly Premium prices in a requote.
      const offer = isAnnualPremiumCheckout(attempt) ? null : await getPendingStripeOffer(current.attempt);
      const result: StripeCheckoutResult = { outcome: "requote", attemptId, requoteRequired: true,
        pendingProduct: attempt.product, offer };
      return { result, transitions: current.transitions };
    }
    const provider = await loadStripeProvider(environment);
    const session = attempt.checkoutMode === "managed"
      ? await provider.createManagedCheckout({ ...attempt, checkoutMode: "managed" }, current.context.email)
      : await provider.createCheckout(attempt, current.context.email);
    await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
    const identity = current.context.identities.find((candidate) => candidate.identityId === attempt.identityId);
    if (identity === undefined) throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
      "Checkout identity changed during completion. Refresh Subscription settings.");
    const completed = session.status === "complete"
      ? await observeStripeCustomerInExecutor(executor, identity, provider) : null;
    return { result: checkoutResult(attempt, session, requested),
      transitions: [...current.transitions, ...(completed === null ? [] : checkoutTransitions([completed]))] };
  });
  await publishCheckoutTransitions(created.transitions);
  return created.result;
}

export async function requoteStripeCheckout(
  actor: StripeHumanActor, attemptId: string, country: string, requestedProduct: StripeCheckoutProduct | undefined,
  period: StripePremiumPeriod | undefined,
): Promise<StripeCheckoutResult> {
  const product = requestedProduct ?? "premium";
  const expired = await unsafeTransaction(async (executor) => {
    const current = await prepareStripeCheckoutInExecutor(executor, actor, product);
    const attempt = await loadStripeCheckoutAttemptInExecutor(executor, attemptId, current.context.environment);
    if (attempt === null || attempt.userId !== actor.userId || attempt.accountDeletedAt !== null
      || !current.context.identities.some((identity) => identity.identityId === attempt.identityId)) {
      throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false, "The Checkout to replace is not owned by this account.");
    }
    requireCompatibleCheckout(attempt, requestedProduct, period);
    if (current.existing !== null) return { existing: current.existing, transitions: current.transitions };
    requireCheckoutEnabled(current.context);
    const requested = resolveCheckoutOffer(current.context.environment, country, product, period);
    requireStripeOfferAvailable(requested);
    if (current.attempt !== null && current.attempt.attemptId !== attemptId) {
      if ((attempt.status === "expired" || attempt.status === "abandoned")
        && current.attempt.checkoutMode === "managed" && matchesCheckoutOffer(current.attempt, requested)) {
        return { existing: null, transitions: current.transitions };
      }
      throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", false,
        "Another Checkout is pending. Refresh its offer before replacing it.");
    }
    if (attempt.status === "pending" || attempt.status === "open") {
      if (matchesCheckoutOffer(attempt, requested)) return { existing: null, transitions: current.transitions };
      // Expiration is irreversible. Cover the full BackendHandler invocation through replacement reservation.
      const backendLambdaTimeoutMs = 15 * 60_000;
      requireStripeCheckoutPeriod(requested, period, new Date(Date.now() + backendLambdaTimeoutMs));
      const provider = await loadStripeProvider(attempt.environment);
      await provider.retrieveCheckoutPrice(requested.priceId);
      const recovered = attempt.checkoutMode === "managed"
        ? await provider.createManagedCheckout({ ...attempt, checkoutMode: "managed" }, current.context.email)
        : await provider.createCheckout(attempt, current.context.email);
      requireOwnedStripeCheckout(attempt, recovered);
      const session = await provider.expireCheckout(recovered.id, attempt.customerId);
      await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
      if (session.status === "complete") {
        const fresh = await prepareStripeCheckoutInExecutor(executor, actor, attempt.product);
        const existing: StripeCheckoutResult = fresh.existing ?? { outcome: "complete", attemptId,
          sessionId: session.id, product: attempt.product };
        return { existing, transitions: [...current.transitions, ...fresh.transitions] };
      }
      if (session.status !== "expired") throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", true,
        "Stripe has not confirmed the previous Checkout expiration. Retry reconciliation.");
    } else if (attempt.status === "complete" && attempt.sessionId !== null) {
      const existing: StripeCheckoutResult = { outcome: "complete", attemptId,
        sessionId: attempt.sessionId, product: attempt.product };
      return { existing, transitions: current.transitions };
    } else if (attempt.status !== "expired" && attempt.status !== "abandoned") {
      throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", false,
        "A completed Checkout cannot be requoted. Refresh Subscription settings.");
    }
    return { existing: null, transitions: current.transitions };
  });
  await publishCheckoutTransitions(expired.transitions);
  return expired.existing ?? createStripeCheckout(actor, country, requestedProduct, period);
}

export async function reconcileStripeCheckoutReturn(
  actor: StripeHumanActor, input: StripeCheckoutReturn & Readonly<{ product?: StripeCheckoutProduct }>,
): Promise<StripeCheckoutReturnResult> {
  if (!z.uuid().safeParse(input.attemptId).success || !/^cs_[A-Za-z0-9_]+$/.test(input.sessionId)) {
    throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false, "Checkout return identifiers are invalid.");
  }
  const reconciled = await unsafeTransaction(async (executor) => {
    const context = await lockStripeHumanAccountInExecutor(executor, actor);
    for (const identity of context.identities) {
      const attempt = await loadStripeCheckoutAttemptInExecutor(executor, input.attemptId, identity.environment);
      if (attempt === null || attempt.identityId !== identity.identityId || attempt.userId !== actor.userId) continue;
      if (attempt.product !== (input.product ?? "premium")) {
        if (input.product === undefined) throw legacyCheckoutConflict();
        throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false, "The Checkout belongs to a different product.");
      }
      const provider = await loadStripeProvider(identity.environment);
      const session = await provider.retrieveCheckout(input.sessionId, attempt.customerId);
      await recordStripeCheckoutSessionInExecutor(executor, attempt, session);
      if (attempt.product === "styles" && session.status === "complete") {
        const payment = await reconcileStripeStylesInExecutor(executor, provider, attempt, session, null);
        const result: StripeCheckoutReturnResult = { attemptId: attempt.attemptId, sessionId: session.id,
          product: attempt.product, status: "complete" };
        return { result, transitions: payment.transition === null ? [] : [payment.transition] };
      }
      const observation = await observeStripeCustomerInExecutor(executor, identity, provider);
      const confirmed = await loadStripeCheckoutAttemptInExecutor(executor, attempt.attemptId, identity.environment);
      if (confirmed === null || (confirmed.status !== "open" && confirmed.status !== "complete"
        && confirmed.status !== "expired")) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
        "Stripe returned no confirmed Checkout status. Retry confirmation.");
      const result: StripeCheckoutReturnResult = {
        attemptId: attempt.attemptId, sessionId: session.id, product: attempt.product, status: confirmed.status,
      };
      return { result, transitions: checkoutTransitions([observation]) };
    }
    throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "Checkout does not belong to the current account. Open its Subscription settings.");
  });
  await publishCheckoutTransitions(reconciled.transitions);
  return reconciled.result;
}
