import Stripe from "stripe";
import { StripeHistoryProvider } from "../history/stripeProvider";
import { requireStripeEmailData, stripeEmailNoticeSchema, stripeTransactionAmount, type StripeEmailNotice } from "./emailProjection";
import { stripeCheckoutCustomText, stripeCheckoutParameters } from "./checkoutPresentation";
import { z } from "zod";
import { loadStripeEnvironmentSecret, parseStripeBillingSecret } from "./config";
import {
  matchesStripeCatalogPrice, matchesStripeStylesCatalogPrice, requireStripePremiumPrice, stripeApiVersion, stripeCatalog,
  stripeSubscriptionReturnUrl, type StripeCatalog,
} from "./catalog";
import {
  StripeBillingError, type StripeCheckoutAttempt, type StripeCustomerIdentity,
  type StripeEnvironment, type StripeEnvironmentSecret, type StripeInvoiceFinancialState,
} from "./contracts";

export type StripeManagedCheckoutAttempt = StripeCheckoutAttempt & Readonly<{
  priceId: string;
  checkoutMode: "managed";
}>;

export type StripeChargeAttribution = Readonly<{
  customerId: string | null;
  paymentIntentId: string | null;
  attemptId: string | null;
}>;

export function objectId(value: string | Readonly<{ id: string }> | null): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

function requireMatch(matches: boolean): void {
  if (!matches) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
    "Stripe object does not match the expected Nibomo customer, catalog or environment.");
}

async function callStripe<Result>(operation: string, callback: () => Promise<Result>): Promise<Result> {
  try {
    return await callback();
  } catch (error) {
    if (error instanceof StripeBillingError) throw error;
    const status = error instanceof Stripe.errors.StripeError ? error.statusCode : undefined;
    const retryable = error instanceof Stripe.errors.StripeConnectionError
      || status === 409 || status === 429 || (status !== undefined && status >= 500);
    // No SDK message, raw response, request parameters or cause: all may echo secret/PII input.
    const diagnostic = status === undefined ? "transport or SDK failure" : `HTTP ${status}`;
    console.warn(JSON.stringify({ event: "stripe_provider_failed", operation, status: status ?? null, retryable }));
    throw new StripeBillingError("STRIPE_PROVIDER_FAILED", retryable,
      `Stripe ${operation} failed (${diagnostic}). Check runtime permissions and provider availability.`);
  }
}

function priceReadOptions(deadlineAtMs: number | undefined): Stripe.RequestOptions | undefined {
  if (deadlineAtMs === undefined) return undefined;
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) throw new StripeBillingError("STRIPE_PROVIDER_FAILED", true, "Stripe price lookup exceeded its deadline.");
  // Allow one SDK retry only when both attempts have at least a second after the first backoff.
  const backoffMs = 500;
  if (remainingMs < 2_000 + backoffMs) return { timeout: remainingMs, maxNetworkRetries: 0 };
  return { timeout: Math.floor((remainingMs - backoffMs) / 2), maxNetworkRetries: 1 };
}

export async function loadStripeProvider(
  environment: StripeEnvironment, quoteDeadlineAtMs?: number,
): Promise<StripeProvider> {
  return StripeProvider.create(environment, await loadStripeEnvironmentSecret(environment), quoteDeadlineAtMs);
}

export class StripeProvider {
  readonly #client: Stripe;
  readonly #signingSecret: string;
  readonly #catalog: StripeCatalog;

  private constructor(readonly environment: StripeEnvironment, secret: StripeEnvironmentSecret) {
    this.#catalog = stripeCatalog[environment];
    this.#signingSecret = secret.webhookSigningSecret;
    this.#client = new Stripe(secret.apiKey, {
      // @ts-expect-error Stripe types only its latest API version. Use the deployed webhook version.
      apiVersion: stripeApiVersion,
      maxNetworkRetries: 2, timeout: 10_000,
      telemetry: false, emitEventBodies: false, appInfo: { name: "Nibomo" },
    });
    this.#client.on("response", (response: Stripe.ResponseEvent) => {
      if (response.status === 409 || response.status === 429 || response.status >= 500) {
        console.warn(JSON.stringify({ event: "stripe_provider_retryable_response", status: response.status,
          environment: this.environment }));
      }
    });
  }

  static async create(
    environment: StripeEnvironment, secret: StripeEnvironmentSecret, quoteDeadlineAtMs?: number,
  ): Promise<StripeProvider> {
    parseStripeBillingSecret(JSON.stringify({ [environment]: secret }));
    const provider = new StripeProvider(environment, secret);
    const account = await callStripe("verify account", () => provider.#client.accounts.retrieve(
      null, {}, priceReadOptions(quoteDeadlineAtMs)));
    requireMatch(account.id === stripeCatalog[environment].accountId);
    return provider;
  }

  historyReader(deadlineAtMs: number, signal: AbortSignal): StripeHistoryProvider {
    return new StripeHistoryProvider(this.#client, this.environment, this.#catalog, callStripe, deadlineAtMs, signal);
  }

  private requireEnvironment(value: Readonly<{ livemode: boolean }>): void {
    requireMatch(value.livemode === this.#catalog.livemode);
  }

  private requirePrice(price: Stripe.Price): void {
    requireMatch(matchesStripeCatalogPrice(this.#catalog, price));
  }

  async retrieveReservedPrice(priceId: string, deadlineAtMs?: number): Promise<Stripe.Price> {
    const premium = this.#catalog.premiumPrices.some((price) => price.priceId === priceId);
    requireMatch(premium || Object.values(this.#catalog.styles.prices).some((price) => price.priceId === priceId));
    const price = await callStripe("retrieve price", () => this.#client.prices.retrieve(priceId, {},
      priceReadOptions(deadlineAtMs)));
    requireMatch(price.id === priceId);
    if (premium) this.requirePrice(price);
    else this.requireStylesPrice(price);
    return price;
  }

  private requireStylesPrice(price: Stripe.Price): void {
    requireMatch(matchesStripeStylesCatalogPrice(this.#catalog, "full", price)
      || matchesStripeStylesCatalogPrice(this.#catalog, "discounted", price));
  }

  async retrieveCheckoutPrice(priceId: string, deadlineAtMs?: number): Promise<Stripe.Price> {
    const price = await this.retrieveReservedPrice(priceId, deadlineAtMs);
    if (!price.active) throw new StripeBillingError("STRIPE_BILLING_UNAVAILABLE", false,
      "The selected Stripe price is no longer available. Refresh the offer before purchasing.");
    return price;
  }

  async retrieveKnownPrice(): Promise<Stripe.Price> {
    return this.retrieveCheckoutPrice(this.#catalog.priceId);
  }

  async retrieveCustomer(customerId: string): Promise<Stripe.Customer> {
    const customer = await callStripe("retrieve customer", () => this.#client.customers.retrieve(customerId));
    if (customer.deleted) throw new StripeBillingError("STRIPE_ACCOUNT_RETIRED", false,
      "The Stripe customer was deleted; reconcile its durable billing identity before purchasing.");
    this.requireEnvironment(customer);
    requireMatch(customer.id === customerId && customer.metadata.application === "nibomo");
    return customer;
  }

  // The identity reservation must already be committed; the lifecycle lock stays held across this call.
  async createOrRecoverCustomer(identity: StripeCustomerIdentity): Promise<Stripe.Customer> {
    requireMatch(identity.environment === this.environment && identity.accountDeletedAt === null
      && z.uuid().safeParse(identity.identityId).success);
    if (identity.customerId !== null) {
      const customer = await this.retrieveCustomer(identity.customerId);
      requireMatch(customer.metadata.nibomo_identity_id === identity.identityId);
      return customer;
    }
    // Stripe may prune idempotency keys after 24 hours. Never POST an old unresolved reservation.
    if (Date.now() - identity.createdAt.getTime() >= 23 * 60 * 60 * 1000) {
      const result = await callStripe("recover customer", () => this.#client.customers.search({
        query: `metadata['nibomo_identity_id']:'${identity.identityId}' AND metadata['application']:'nibomo'`, limit: 2,
      }));
      if (result.data.length !== 1 || result.has_more) {
        throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", false,
          "The Stripe customer creation window expired. Reconcile the reserved identity before another creation attempt.");
      }
      const customer = result.data[0];
      this.requireEnvironment(customer);
      requireMatch(customer.metadata.nibomo_identity_id === identity.identityId && customer.metadata.application === "nibomo");
      return customer;
    }
    const customer = await callStripe("create customer", () => this.#client.customers.create({
      metadata: { application: "nibomo", nibomo_identity_id: identity.identityId },
    }, { idempotencyKey: `nibomo:customer:${this.environment}:${identity.identityId}` }));
    this.requireEnvironment(customer);
    requireMatch(customer.metadata.nibomo_identity_id === identity.identityId && customer.metadata.application === "nibomo");
    return customer;
  }

  async validateCheckout(
    session: Stripe.Checkout.Session, customerId: string, expectedPriceId: string | null,
  ): Promise<Stripe.Checkout.Session> {
    this.requireEnvironment(session);
    requireMatch(objectId(session.customer) === customerId
      && session.metadata?.application === "nibomo");
    const lines = await callStripe("retrieve checkout lines", () =>
      this.#client.checkout.sessions.listLineItems(session.id, { limit: 2 }));
    requireMatch(!lines.has_more && lines.data.length === 1 && lines.data[0].quantity === 1);
    const price = lines.data[0].price;
    if (price === null) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
      "Stripe Checkout returned no price.");
    requireMatch(expectedPriceId === null || price.id === expectedPriceId);
    if (session.mode === "payment") {
      requireMatch(session.managed_payments?.enabled === true && session.subscription === null);
      this.requireStylesPrice(price);
    } else {
      requireMatch(session.mode === "subscription");
      this.requirePrice(price);
      if (session.status === "complete" && session.subscription === null) {
        throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
          "Stripe has not identified the completed Premium subscription. Retry Checkout reconciliation.");
      }
      if (session.subscription !== null) {
        const subscription = typeof session.subscription === "string"
          ? await this.retrieveSubscription(session.subscription, customerId)
          : this.validateSubscription(session.subscription, customerId);
        requireMatch(subscription.items.data[0].price.id === price.id
          && (subscription.managed_payments?.enabled === true) === (session.managed_payments?.enabled === true));
      }
    }
    return { ...session, line_items: lines };
  }

  async retrieveCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session> {
    const session = await callStripe("retrieve checkout", () =>
      this.#client.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] }));
    requireMatch(session.id === sessionId);
    return session;
  }

  async retrieveCheckout(sessionId: string, customerId: string): Promise<Stripe.Checkout.Session> {
    return this.validateCheckout(await this.retrieveCheckoutSession(sessionId), customerId, null);
  }

  async findPaymentCheckout(paymentIntentId: string): Promise<Stripe.Checkout.Session | null> {
    const sessions = await callStripe("find checkout for payment", () =>
      this.#client.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 2 }));
    if (sessions.data.length === 0) return null;
    const session = sessions.data[0];
    requireMatch(!sessions.has_more && sessions.data.length === 1 && session.mode === "payment"
      && objectId(session.payment_intent) === paymentIntentId);
    return session;
  }

  async retrieveStylesCheckout(sessionId: string): Promise<Stripe.Checkout.Session> {
    const session = await callStripe("verify checkout payment and charge", () =>
      this.#client.checkout.sessions.retrieve(sessionId, {
        expand: ["customer", "line_items", "payment_intent.latest_charge"],
      }));
    this.requireEnvironment(session);
    requireMatch(session.id === sessionId && session.mode === "payment");
    return session;
  }

  async listCheckouts(customerId: string): Promise<ReadonlyArray<Stripe.Checkout.Session>> {
    const sessions = await callStripe("list checkouts", async () => {
      const result: Array<Stripe.Checkout.Session> = [];
      for await (const session of this.#client.checkout.sessions.list({
        customer: customerId, limit: 100, expand: ["data.subscription"],
      })) {
        this.requireEnvironment(session);
        if (session.metadata?.application === "nibomo") result.push(session);
      }
      return result;
    });
    const result: Array<Stripe.Checkout.Session> = [];
    for (const session of sessions) result.push(await this.validateCheckout(session, customerId, null));
    return result;
  }

  async createCheckout(attempt: StripeCheckoutAttempt, verifiedAccountEmail: string): Promise<Stripe.Checkout.Session> {
    requireMatch(attempt.product === "premium" && attempt.checkoutMode === "legacy" && attempt.priceId === this.#catalog.priceId);
    const session = await this.createCheckoutSession(attempt, verifiedAccountEmail, {
      ...stripeCheckoutParameters(attempt, this.#catalog),
      custom_text: stripeCheckoutCustomText(attempt.locale),
      automatic_tax: { enabled: true }, adaptive_pricing: { enabled: true },
      payment_method_collection: "always", customer_update: { address: "auto", name: "auto" },
    });
    requireMatch(session.managed_payments?.enabled !== true);
    return session;
  }

  async createManagedCheckout(
    attempt: StripeManagedCheckoutAttempt, verifiedAccountEmail: string,
  ): Promise<Stripe.Checkout.Session> {
    requireMatch(attempt.checkoutMode === "managed" && (attempt.product === "styles"
      ? attempt.trialDays === 0 && attempt.priceId === this.#catalog.styles.prices[attempt.pricingBand].priceId
      : requireStripePremiumPrice(this.#catalog, attempt.priceId).pricingBand === attempt.pricingBand));
    const session = await this.createCheckoutSession(attempt, verifiedAccountEmail, stripeCheckoutParameters(attempt, this.#catalog));
    requireMatch(session.managed_payments?.enabled === true);
    return session;
  }

  async retrieveManagedCheckout(
    sessionId: string, customerId: string, priceId: string,
  ): Promise<Stripe.Checkout.Session> {
    const session = await callStripe("retrieve checkout", () => this.#client.checkout.sessions.retrieve(sessionId));
    requireMatch(session.id === sessionId && session.managed_payments?.enabled === true);
    return this.validateCheckout(session, customerId, priceId);
  }

  private async createCheckoutSession(
    attempt: StripeCheckoutAttempt, verifiedAccountEmail: string,
    params: Stripe.Checkout.SessionCreateParams,
  ): Promise<Stripe.Checkout.Session> {
    requireMatch(attempt.environment === this.environment && attempt.accountDeletedAt === null
      && attempt.status !== "abandoned" && z.uuid().safeParse(attempt.attemptId).success
      && (attempt.trialDays === 0 || attempt.trialDays === 7));
    if (attempt.sessionId !== null) {
      const session = await callStripe("retrieve checkout", () =>
        this.#client.checkout.sessions.retrieve(attempt.sessionId!));
      requireMatch(session.client_reference_id === attempt.attemptId);
      return this.validateCheckout(session, attempt.customerId, attempt.priceId);
    }
    // The absolute expiry and frozen parameters are reused on every POST, including an ambiguous retry.
    if (attempt.expiresAt.getTime() <= Date.now() + 30 * 60 * 1000) {
      const matches = (await this.listCheckouts(attempt.customerId))
        .filter((session) => session.client_reference_id === attempt.attemptId);
      if (matches.length === 1) return this.validateCheckout(matches[0], attempt.customerId, attempt.priceId);
      throw new StripeBillingError("STRIPE_RECOVERY_REQUIRED", false,
        "The Checkout creation window expired. Reconcile this attempt before reserving another.");
    }
    // The Price was verified before reservation. A later deactivation must not block replay of an ambiguous POST.
    const customer = await this.retrieveCustomer(attempt.customerId);
    requireMatch(customer.metadata.nibomo_identity_id === attempt.identityId);
    if (!z.email().safeParse(verifiedAccountEmail).success) throw new StripeBillingError("STRIPE_EMAIL_REQUIRED", false,
      "The verified account email is invalid. Sign in again before purchasing.");
    if (customer.email !== verifiedAccountEmail) {
      const updated = await callStripe("update customer email", () => this.#client.customers.update(attempt.customerId,
        { email: verifiedAccountEmail }));
      this.requireEnvironment(updated);
      requireMatch(updated.id === attempt.customerId && updated.metadata.application === "nibomo"
        && updated.metadata.nibomo_identity_id === attempt.identityId && updated.email === verifiedAccountEmail);
    }
    if (attempt.checkoutMode === "managed") {
      // Customer metadata is the Radar attribute that also reaches subscription renewals.
      const marked = customer.metadata.nibomo_tax_coverage_required === "true" ? customer
        : await callStripe("mark managed customer tax coverage", () => this.#client.customers.update(attempt.customerId,
          { metadata: { nibomo_tax_coverage_required: "true" } }));
      this.requireEnvironment(marked);
      requireMatch(marked.id === attempt.customerId && marked.metadata.application === "nibomo"
        && marked.metadata.nibomo_identity_id === attempt.identityId
        && marked.metadata.nibomo_tax_coverage_required === "true");
    }
    const session = await callStripe("create checkout", () => this.#client.checkout.sessions.create(params,
      { idempotencyKey: `nibomo:checkout:${this.environment}:${attempt.attemptId}` }));
    requireMatch(session.client_reference_id === attempt.attemptId);
    return this.validateCheckout(session, attempt.customerId, attempt.priceId);
  }

  async expireCheckout(sessionId: string, customerId: string): Promise<Stripe.Checkout.Session> {
    const session = await this.retrieveCheckout(sessionId, customerId);
    if (session.status !== "open") return session;
    try {
      const expired = await callStripe("expire checkout", () => this.#client.checkout.sessions.expire(sessionId, {},
        { idempotencyKey: `nibomo:expire:${this.environment}:${sessionId}` }));
      requireMatch(expired.id === sessionId);
      return this.validateCheckout(expired, customerId, null);
    } catch (error) {
      if (!(error instanceof StripeBillingError) || error.code !== "STRIPE_PROVIDER_FAILED") throw error;
      // Payment may have won the race with expiration, including after an ambiguous POST.
      const current = await this.retrieveCheckout(sessionId, customerId);
      if (current.status !== "complete" && current.status !== "expired") throw error;
      return current;
    }
  }

  async createPortal(
    customerId: string, operationId: string, locale: Stripe.BillingPortal.SessionCreateParams.Locale,
  ): Promise<Stripe.BillingPortal.Session> {
    requireMatch(z.uuid().safeParse(operationId).success);
    await this.retrieveCustomer(customerId);
    // Named explicitly: the live Nibomo portal configuration is not the account's shared default.
    const session = await callStripe("create portal", () => this.#client.billingPortal.sessions.create({
      customer: customerId, configuration: this.#catalog.portalConfigurationId, locale,
      return_url: `${stripeSubscriptionReturnUrl}?portal=returned`,
    }, { idempotencyKey: `nibomo:portal:${this.environment}:${operationId}` }));
    requireMatch(session.customer === customerId && objectId(session.configuration) === this.#catalog.portalConfigurationId);
    return session;
  }

  private validateSubscription(subscription: Stripe.Subscription, customerId: string): Stripe.Subscription {
    this.requireEnvironment(subscription);
    requireMatch(objectId(subscription.customer) === customerId && !subscription.items.has_more
      && subscription.items.data.length === 1 && subscription.items.data[0].quantity === 1);
    this.requirePrice(subscription.items.data[0].price);
    // API 2026-09-30.endive exposes the paid-through date on the item, not the subscription.
    requireMatch(Number.isSafeInteger(subscription.items.data[0].current_period_end));
    return subscription;
  }

  async retrieveSubscription(subscriptionId: string, customerId: string): Promise<Stripe.Subscription> {
    const subscription = await callStripe("retrieve subscription", () => this.#client.subscriptions.retrieve(subscriptionId));
    requireMatch(subscription.id === subscriptionId);
    return this.validateSubscription(subscription, customerId);
  }

  async listSubscriptions(customerId: string): Promise<ReadonlyArray<Stripe.Subscription>> {
    return callStripe("list subscriptions", async () => {
      const result: Array<Stripe.Subscription> = [];
      for await (const subscription of this.#client.subscriptions.list({ customer: customerId, status: "all", limit: 100 })) {
        this.requireEnvironment(subscription);
        if (subscription.items.data.some((item) => this.#catalog.premiumPrices.some((price) => price.priceId === item.price.id)
          || objectId(item.price.product) === this.#catalog.productId)) {
          result.push(this.validateSubscription(subscription, customerId));
        }
      }
      return result;
    });
  }

  // Trial eligibility belongs to the customer, even if another product once granted its trial.
  async retrieveFirstCustomerTrial(
    customerId: string,
  ): Promise<Readonly<{ subscriptionId: string; consumedAt: Date }> | null> {
    return callStripe("retrieve customer trial history", async () => {
      let earliest: Readonly<{ subscriptionId: string; consumedAt: Date }> | null = null;
      for await (const subscription of this.#client.subscriptions.list({ customer: customerId, status: "all", limit: 100 })) {
        this.requireEnvironment(subscription);
        requireMatch(objectId(subscription.customer) === customerId);
        const start = subscription.trial_start;
        const end = subscription.trial_end;
        if (start === null || end === null || end <= start || start * 1000 > Date.now()) continue;
        requireMatch(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0);
        const consumedAt = new Date(start * 1000);
        if (earliest === null || consumedAt.getTime() < earliest.consumedAt.getTime()) {
          earliest = { subscriptionId: subscription.id, consumedAt };
        }
      }
      return earliest;
    });
  }

  async cancelSubscription(subscriptionId: string, customerId: string): Promise<Stripe.Subscription> {
    const subscription = await this.retrieveSubscription(subscriptionId, customerId);
    if (subscription.status === "canceled") return subscription;
    const canceled = await callStripe("cancel subscription", () => this.#client.subscriptions.cancel(subscriptionId,
      { invoice_now: false, prorate: false }));
    return this.validateSubscription(canceled, customerId);
  }

  async retrieveInvoice(invoiceId: string, customerId: string): Promise<Stripe.Invoice> {
    const invoice = await callStripe("retrieve invoice", () => this.#client.invoices.retrieve(invoiceId));
    this.requireEnvironment(invoice);
    requireMatch(invoice.id === invoiceId && objectId(invoice.customer) === customerId);
    const subscriptionId = objectId(invoice.parent?.subscription_details?.subscription ?? null);
    if (subscriptionId === null) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "Stripe invoice is not linked to a Nibomo subscription.");
    await this.retrieveSubscription(subscriptionId, customerId);
    return invoice;
  }

  async retrieveCharge(chargeId: string, customerId: string): Promise<Stripe.Charge> {
    const charge = await callStripe("retrieve charge", () => this.#client.charges.retrieve(chargeId));
    this.requireEnvironment(charge);
    requireMatch(objectId(charge.customer) === customerId);
    const paymentIntent = objectId(charge.payment_intent);
    if (paymentIntent === null) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "Stripe charge has no subscription invoice payment intent.");
    const payments = await callStripe("list invoice payments", async () => {
      const result: Array<Stripe.InvoicePayment> = [];
      for await (const payment of this.#client.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: paymentIntent }, limit: 100,
      })) result.push(payment);
      return result;
    });
    requireMatch(payments.length > 0);
    for (const payment of payments) {
      this.requireEnvironment(payment);
      const invoiceId = objectId(payment.invoice);
      requireMatch(invoiceId !== null);
      if (invoiceId !== null) await this.retrieveInvoice(invoiceId, customerId);
    }
    return charge;
  }

  async retrieveChargeAttribution(chargeId: string): Promise<StripeChargeAttribution> {
    const charge = await callStripe("attribute charge", () => this.#client.charges.retrieve(chargeId));
    this.requireEnvironment(charge);
    requireMatch(charge.id === chargeId);
    const attempt = charge.metadata.application === "nibomo" ? charge.metadata.nibomo_checkout_attempt_id : null;
    return { customerId: objectId(charge.customer), paymentIntentId: objectId(charge.payment_intent),
      attemptId: z.uuid().safeParse(attempt).data ?? null };
  }

  async retrieveChargeSubscriptionIds(chargeId: string, customerId: string): Promise<ReadonlyArray<string>> {
    const charge = await callStripe("retrieve charge attribution", () => this.#client.charges.retrieve(chargeId));
    this.requireEnvironment(charge);
    requireMatch(objectId(charge.customer) === customerId);
    const paymentIntentId = objectId(charge.payment_intent);
    if (paymentIntentId === null) {
      return callStripe("list direct charge subscriptions", async () => {
        const ids = new Set<string>();
        for await (const invoice of this.#client.invoices.list({ customer: customerId, limit: 100 })) {
          this.requireEnvironment(invoice);
          requireMatch(objectId(invoice.customer) === customerId);
          const subscriptionId = objectId(invoice.parent?.subscription_details?.subscription ?? null);
          if (subscriptionId === null) continue;
          for await (const payment of this.#client.invoicePayments.list({ invoice: invoice.id, limit: 100 })) {
            this.requireEnvironment(payment);
            requireMatch(objectId(payment.invoice) === invoice.id);
            if (objectId(payment.payment.charge ?? null) === chargeId) ids.add(subscriptionId);
          }
        }
        return [...ids];
      });
    }
    return callStripe("list charge subscriptions", async () => {
      const ids = new Set<string>();
      for await (const payment of this.#client.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: paymentIntentId }, limit: 100,
      })) {
        this.requireEnvironment(payment);
        const invoiceId = objectId(payment.invoice);
        if (invoiceId === null) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
          "Stripe invoice payment has no invoice identifier.");
        const invoice = await this.#client.invoices.retrieve(invoiceId);
        this.requireEnvironment(invoice);
        requireMatch(objectId(invoice.customer) === customerId);
        const subscriptionId = objectId(invoice.parent?.subscription_details?.subscription ?? null);
        if (subscriptionId !== null) ids.add(subscriptionId);
      }
      return [...ids];
    });
  }

  async retrieveChargeAdjustments(charge: Stripe.Charge): Promise<Readonly<{
    refunds: ReadonlyArray<Stripe.Refund>; disputes: ReadonlyArray<Stripe.Dispute>;
  }>> {
    return callStripe("retrieve charge refunds and disputes", async () => {
      const refunds: Array<Stripe.Refund> = [];
      for await (const refund of this.#client.refunds.list({ charge: charge.id, limit: 100 })) {
        requireMatch(objectId(refund.charge) === charge.id && refund.currency === charge.currency
          && Number.isSafeInteger(refund.amount) && refund.amount >= 0);
        refunds.push(refund);
      }
      const disputes: Array<Stripe.Dispute> = [];
      for await (const dispute of this.#client.disputes.list({ charge: charge.id, limit: 100 })) {
        this.requireEnvironment(dispute);
        requireMatch(objectId(dispute.charge) === charge.id);
        disputes.push(dispute);
      }
      return { refunds, disputes };
    });
  }

  async retrieveSubscriptionFinancialState(
    subscription: Stripe.Subscription, customerId: string,
  ): Promise<StripeInvoiceFinancialState> {
    this.validateSubscription(subscription, customerId);
    return callStripe("retrieve subscription financial state", async () => {
      const item = subscription.items.data[0];
      let currentInvoice: Stripe.Invoice | null = null;
      let firstPaidAt: Date | null = null;
      let firstPaidInvoiceId: string | null = null;
      for await (const invoice of this.#client.invoices.list({ subscription: subscription.id, limit: 100 })) {
        this.requireEnvironment(invoice);
        requireMatch(objectId(invoice.customer) === customerId
          && objectId(invoice.parent?.subscription_details?.subscription ?? null) === subscription.id);
        const lines: Array<Stripe.InvoiceLineItem> = [];
        if (invoice.lines.has_more) {
          for await (const line of this.#client.invoices.listLineItems(invoice.id, { limit: 100 })) lines.push(line);
        } else lines.push(...invoice.lines.data);
        const recurring = lines.filter((line) => line.parent?.subscription_item_details?.subscription_item === item.id
          && !line.parent.subscription_item_details.proration);
        if (recurring.length === 0) continue;
        for (const line of recurring) {
          const details = line.pricing?.price_details;
          requireMatch(details != null && objectId(details.price) === item.price.id
            && details.product === this.#catalog.productId);
        }
        if (invoice.status === "paid" && invoice.amount_paid > 0 && invoice.status_transitions.paid_at !== null) {
          requireMatch(Number.isSafeInteger(invoice.status_transitions.paid_at) && invoice.status_transitions.paid_at > 0);
          const paidAt = new Date(invoice.status_transitions.paid_at * 1000);
          if (firstPaidAt === null || paidAt < firstPaidAt) {
            firstPaidAt = paidAt;
            firstPaidInvoiceId = invoice.id;
          }
        }
        if (recurring.some((line) => line.period.start === item.current_period_start
          && line.period.end === item.current_period_end)
          && (currentInvoice === null || invoice.created > currentInvoice.created)) {
          currentInvoice = invoice;
        }
      }
      const payments: Array<StripeInvoiceFinancialState["payments"][number]> = [];
      if (currentInvoice !== null) {
        requireMatch(Number.isSafeInteger(currentInvoice.amount_paid) && currentInvoice.amount_paid >= 0);
        for await (const payment of this.#client.invoicePayments.list({
          invoice: currentInvoice.id, status: "paid", limit: 100,
        })) {
          this.requireEnvironment(payment);
          requireMatch(objectId(payment.invoice) === currentInvoice.id && payment.currency === currentInvoice.currency
            && payment.status === "paid" && Number.isSafeInteger(payment.amount_paid) && payment.amount_paid !== null
            && payment.amount_paid >= 0);
          if (payment.amount_paid === 0) continue;
          const charges: Array<Stripe.Charge> = [];
          const paymentIntentId = objectId(payment.payment.payment_intent ?? null);
          if (payment.payment.type === "payment_intent" && paymentIntentId !== null) {
            // Charges read permission is sufficient; no PaymentIntents runtime permission is needed.
            for await (const charge of this.#client.charges.list({
              customer: customerId, payment_intent: paymentIntentId, limit: 100,
            })) {
              if (charge.paid && charge.status === "succeeded") charges.push(charge);
            }
          } else if (payment.payment.type === "charge" && payment.payment.charge !== undefined) {
            const chargeId = objectId(payment.payment.charge);
            if (chargeId === null) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
              "Stripe invoice payment has no charge identifier.");
            charges.push(await this.#client.charges.retrieve(chargeId));
          } else {
            throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
              "Stripe invoice uses an unsupported payment rail. Reconcile this invoice before granting access.");
          }
          requireMatch(charges.length === 1);
          const charge = charges[0];
          this.requireEnvironment(charge);
          requireMatch(objectId(charge.customer) === customerId && charge.paid
            && charge.currency === payment.currency && charge.amount_captured === payment.amount_paid);
          payments.push({ payment, charge, ...await this.retrieveChargeAdjustments(charge) });
        }
      }
      return { invoice: currentInvoice, firstPaidAt, firstPaidInvoiceId, payments };
    });
  }

  async retrieveBillingEmail(customerId: string): Promise<string> {
    const customer = await this.retrieveCustomer(customerId);
    const email = z.email().safeParse(customer.email);
    requireStripeEmailData(email.success);
    return email.data;
  }

  async retrievePaymentNotice(invoiceId: string, customerId: string): Promise<StripeEmailNotice | null> {
    const invoice = await this.retrieveInvoice(invoiceId, customerId);
    if (invoice.status !== "paid" || invoice.amount_paid === 0) return null;
    const subscriptionId = objectId(invoice.parent?.subscription_details?.subscription ?? null);
    requireStripeEmailData(subscriptionId !== null && Number.isSafeInteger(invoice.amount_paid)
      && invoice.amount_paid > 0 && invoice.status_transitions.paid_at !== null);
    const subscription = await this.retrieveSubscription(subscriptionId, customerId);
    requireStripeEmailData(!invoice.lines.has_more && invoice.lines.data.length > 0
      && invoice.lines.data.every((line) => line.parent?.subscription_item_details?.subscription_item
        === subscription.items.data[0].id));
    const amounts = await callStripe("retrieve payment receipt amounts", async () => {
      const amounts: Array<Readonly<{ amount: number; currency: string }>> = [];
      let accountedAmount = 0;
      for await (const payment of this.#client.invoicePayments.list({ invoice: invoice.id, status: "paid", limit: 100 })) {
        this.requireEnvironment(payment);
        requireStripeEmailData(objectId(payment.invoice) === invoice.id && payment.status === "paid"
          && Number.isSafeInteger(payment.amount_paid) && payment.amount_paid !== null && payment.amount_paid >= 0
          && payment.currency === invoice.currency);
        if (payment.amount_paid === 0) continue;
        const charges: Array<Stripe.Charge> = [];
        const intentId = objectId(payment.payment.payment_intent ?? null);
        const chargeId = objectId(payment.payment.charge ?? null);
        if (payment.payment.type === "payment_intent" && intentId !== null) {
          for await (const charge of this.#client.charges.list({ customer: customerId, payment_intent: intentId, limit: 100 })) {
            if (charge.paid && charge.status === "succeeded") charges.push(charge);
          }
        } else if (payment.payment.type === "charge" && chargeId !== null) {
          charges.push(await this.#client.charges.retrieve(chargeId));
        }
        requireStripeEmailData(charges.length === 1);
        const charge = charges[0];
        this.requireEnvironment(charge);
        requireStripeEmailData(objectId(charge.customer) === customerId && charge.paid && charge.status === "succeeded"
          && charge.captured && charge.amount === charge.amount_captured && charge.amount_captured === payment.amount_paid
          && charge.currency === invoice.currency);
        const expectedCurrency = subscription.presentment_details?.presentment_currency ?? invoice.currency;
        requireStripeEmailData(expectedCurrency === charge.currency || charge.presentment_details !== undefined);
        accountedAmount += payment.amount_paid;
        amounts.push(stripeTransactionAmount(charge.amount_captured, charge.currency, charge.presentment_details));
      }
      requireStripeEmailData(accountedAmount === invoice.amount_paid && amounts.length > 0
        && amounts.every((amount) => amount.currency === amounts[0].currency));
      return amounts;
    });
    const notice = stripeEmailNoticeSchema.safeParse({
      kind: "payment", entityId: invoice.id, subscriptionId,
      period: requireStripePremiumPrice(this.#catalog, subscription.items.data[0].price.id).period,
      amount: amounts.reduce((sum, value) => sum + value.amount, 0), currency: amounts[0].currency,
      url: invoice.hosted_invoice_url, trialEnd: null,
    });
    requireStripeEmailData(notice.success);
    return notice.data;
  }

  async retrieveRefundNotices(chargeId: string, customerId: string): Promise<ReadonlyArray<StripeEmailNotice>> {
    const subscriptionIds = await this.retrieveChargeSubscriptionIds(chargeId, customerId);
    requireStripeEmailData(subscriptionIds.length === 1);
    const subscription = await this.retrieveSubscription(subscriptionIds[0], customerId);
    const { period } = requireStripePremiumPrice(this.#catalog, subscription.items.data[0].price.id);
    return callStripe("retrieve refund receipt amounts", async () => {
      const charge = await this.#client.charges.retrieve(chargeId);
      this.requireEnvironment(charge);
      requireStripeEmailData(objectId(charge.customer) === customerId && charge.paid && charge.status === "succeeded");
      const notices: Array<StripeEmailNotice> = [];
      for await (const refund of this.#client.refunds.list({ charge: charge.id, limit: 100 })) {
        requireStripeEmailData(objectId(refund.charge) === charge.id && refund.currency === charge.currency
          && Number.isSafeInteger(refund.amount) && refund.amount > 0);
        if (refund.status !== "succeeded") continue;
        // Never reconstruct partial-refund FX from the original charge or an exchange-rate estimate.
        requireStripeEmailData(charge.presentment_details === undefined || refund.presentment_details !== undefined);
        const amount = stripeTransactionAmount(refund.amount, refund.currency, refund.presentment_details);
        const notice = stripeEmailNoticeSchema.safeParse({ kind: "refund", entityId: refund.id,
          subscriptionId: subscriptionIds[0], period, ...amount, url: charge.receipt_url, trialEnd: null });
        requireStripeEmailData(notice.success && notice.data.amount > 0);
        notices.push(notice.data);
      }
      return notices;
    });
  }

  async retrieveTrialNotice(subscriptionId: string, customerId: string): Promise<StripeEmailNotice | null> {
    const subscription = await this.retrieveSubscription(subscriptionId, customerId);
    if (subscription.status !== "trialing" || subscription.trial_end === null
      || subscription.trial_end * 1000 <= Date.now() || subscription.cancel_at_period_end
      || subscription.cancel_at !== null || subscription.pause_collection !== null) return null;
    const latestInvoiceId = objectId(subscription.latest_invoice);
    requireStripeEmailData(latestInvoiceId !== null);
    const latest = await this.retrieveInvoice(latestInvoiceId, customerId);
    requireStripeEmailData(Number.isSafeInteger(latest.amount_paid) && latest.amount_paid >= 0
      && Number.isSafeInteger(latest.amount_due) && latest.amount_due >= 0
      && Number.isSafeInteger(latest.total));
    if (latest.status !== "paid" || latest.amount_paid > 0 || latest.amount_due > 0 || latest.total !== 0) return null;
    // The free trial invoice is normally paid at zero. A collected invoice must not trigger a future-charge reminder.
    const price = subscription.items.data[0].price;
    requireStripeEmailData(Number.isSafeInteger(subscription.trial_start) && subscription.trial_start !== null
      && subscription.trial_start > 0 && subscription.trial_start < subscription.trial_end);
    const confirmed = await this.retrieveSubscription(subscription.id, customerId);
    if (confirmed.status !== "trialing" || confirmed.trial_end !== subscription.trial_end
      || confirmed.trial_end * 1000 <= Date.now() || confirmed.cancel_at_period_end
      || confirmed.cancel_at !== null || confirmed.pause_collection !== null
      || confirmed.trial_start !== subscription.trial_start || objectId(confirmed.latest_invoice) !== latestInvoiceId) return null;
    requireStripeEmailData(confirmed.items.data[0].price.id === price.id);
    const notice = stripeEmailNoticeSchema.safeParse({ kind: "trial",
      entityId: `${subscription.id}:${subscription.trial_start}`, subscriptionId: subscription.id,
      period: requireStripePremiumPrice(this.#catalog, price.id).period,
      amount: price.unit_amount, currency: price.currency, url: stripeSubscriptionReturnUrl, trialEnd: subscription.trial_end });
    requireStripeEmailData(notice.success);
    return notice.data;
  }

  async retrieveRefund(refundId: string, customerId: string): Promise<Stripe.Refund> {
    const refund = await callStripe("retrieve refund", () => this.#client.refunds.retrieve(refundId));
    const chargeId = objectId(refund.charge);
    if (chargeId === null) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "Stripe refund has no subscription charge.");
    await this.retrieveCharge(chargeId, customerId);
    return refund;
  }

  async retrieveDispute(disputeId: string, customerId: string): Promise<Stripe.Dispute> {
    const dispute = await callStripe("retrieve dispute", () => this.#client.disputes.retrieve(disputeId));
    this.requireEnvironment(dispute);
    const chargeId = objectId(dispute.charge);
    if (chargeId === null) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "Stripe dispute has no subscription charge.");
    await this.retrieveCharge(chargeId, customerId);
    return dispute;
  }

  // Signature verification authenticates an envelope only; lifecycle handlers still retrieve and
  // validate its customer/product/price through the methods above before attributing any state.
  verifyWebhook(rawBody: Buffer, signature: string): Stripe.Event {
    let event: Stripe.Event;
    try {
      event = this.#client.webhooks.constructEvent(rawBody, signature, this.#signingSecret, 300);
    } catch {
      throw new StripeBillingError("STRIPE_SIGNATURE_INVALID", false,
        "Stripe webhook signature is invalid. Verify the endpoint signing secret and preserve the raw request bytes.");
    }
    this.requireEnvironment(event);
    requireMatch(event.account === undefined || event.account === this.#catalog.accountId);
    requireMatch(event.api_version === stripeApiVersion);
    return event;
  }
}
