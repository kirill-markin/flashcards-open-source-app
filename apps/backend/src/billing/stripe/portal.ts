import { randomUUID } from "node:crypto";
import { z } from "zod";
import { unsafeTransaction } from "../../database/unsafe";
import type { PurchaseStatus } from "../resolver";
import { resolveEntitlementSnapshotForUser, type EntitlementWire } from "../snapshot";
import { describeStripePrice, type StripeOfferDetails, type StripeOfferPrice } from "../regionalPricing/offers";
import { getStripePremiumTerms, getStripeProductOffers, requireStripeOfferCountry, type StripeStylesOffer } from "../regionalPricing/publicOffer";
import { requireStripePremiumPrice, stripeCatalog } from "./catalog";
import { stripeHostedLocale, type StripeCheckoutOffer } from "./checkoutPresentation";
import { checkoutTransitions, getPendingStripeOffer, lockStripeHumanAccountInExecutor,
  observeStripeAccountInExecutor, publishCheckoutTransitions, stripeCheckoutState,
  type StripeAccountContext, type StripeCustomerView, type StripeHumanActor } from "./checkout";
import { StripeBillingError, type StripeEnvironment, type StripePremiumPeriod } from "./contracts";
import { getStripeAccountTrialEligibilityInExecutor } from "./identityStore";
import { loadStripeProvider } from "./provider";
import { observeUnchangedStripeAccount } from "./unchangedObservation";

type StripeSubscription = Readonly<{
  subscriptionId: string; status: PurchaseStatus; providerStatus: string;
  isTrial: boolean; willRenew: boolean; until: string; trialEnd: string | null;
  cancelAt: string | null; invalidated: boolean; basePrice: StripeOfferPrice;
}>;
export type StripeSubscriptionDetails = Readonly<{
  identityId: string;
  environment: StripeEnvironment;
  managementAvailable: boolean;
  subscriptions: ReadonlyArray<StripeSubscription>;
  annualSubscriptions: ReadonlyArray<StripeSubscription>;
}>;
type PendingStripeCheckout = Readonly<{
  attemptId: string; identityId: string; sessionId: string | null;
  status: "pending" | "open"; expiresAt: string;
}>;
type PricedCheckout = PendingStripeCheckout & Readonly<{ offer: StripeCheckoutOffer; trialDays?: 0 | 7 }>;
type UnpricedCheckout = PendingStripeCheckout & (
  Readonly<{ product: "premium"; period: StripePremiumPeriod }> | Readonly<{ product: "styles" }>
);
type CheckoutUnavailableReason = "purchases_disabled" | "existing_subscription" | "checkout_pending" | "country_unavailable";
export type StripeBillingDetails = Readonly<{
  environment: StripeEnvironment;
  checkoutAvailable: boolean;
  premiumAiMonthlyMessages: number | null;
  premiumPriceUnavailable: boolean;
  checkoutUnavailableReason: CheckoutUnavailableReason | null;
  annualOffer?: StripeOfferDetails | null;
  annualTrialEligible?: boolean | null;
  annualCheckoutAvailable?: boolean;
  annualCheckoutUnavailableReason?: CheckoutUnavailableReason | "price_unavailable" | null;
  basePrice: StripeOfferPrice | null;
  selectedOffer: StripeOfferDetails | null;
  styles: StripeStylesOffer;
  stylesSettlementPending?: boolean;
  trialEligible: boolean | null;
  customers: ReadonlyArray<StripeSubscriptionDetails>;
  pendingCheckouts: ReadonlyArray<PricedCheckout>;
  pendingAnnualCheckouts: ReadonlyArray<PricedCheckout>;
  pendingStylesCheckouts: ReadonlyArray<PricedCheckout>;
  unpricedPendingCheckouts: ReadonlyArray<UnpricedCheckout>;
}>;
export type StripeBillingOffer = Omit<StripeBillingDetails,
  "customers" | "pendingCheckouts" | "pendingAnnualCheckouts" | "pendingStylesCheckouts" | "unpricedPendingCheckouts">;

export type StripePortalResult = Readonly<{ url: string }>;

type StripeOfferAccount = Readonly<{
  context: Pick<StripeAccountContext, "environment" | "checkoutEnabled">;
  trialEligible: boolean | null;
  customers: ReadonlyArray<StripeCustomerView>;
  access: Pick<EntitlementWire, "ownsStyles" | "hasPremiumAi" | "tier"> | null;
}>;

async function getStripeOffer(
  account: StripeOfferAccount, country: string | null, quoteDeadlineAtMs: number,
): Promise<Readonly<{ offer: StripeBillingOffer; pending: StripeCustomerView["pending"] }>> {
  const { context: { environment, checkoutEnabled }, customers, access, trialEligible } = account;
  if (country !== null) requireStripeOfferCountry(country);
  const { restrictions, pending } = stripeCheckoutState(environment, customers, access);
  const hasPending = pending.length > 0;
  const stylesSettlementPending = restrictions.styles?.outcome === "complete";
  const stylesRestriction = access?.ownsStyles || access?.tier === "lifetime" ? "already_owned"
    : stylesSettlementPending ? "checkout_pending"
      : restrictions.styles !== null ? "existing_subscription" : hasPending ? "checkout_pending" : null;
  const quotes = checkoutEnabled
    ? await getStripeProductOffers(environment, country, stylesRestriction, quoteDeadlineAtMs) : null;
  const terms = quotes?.terms ?? getStripePremiumTerms(environment);
  const selectedOffer = quotes?.selectedOffer ?? null;
  const annualOffer = quotes?.annualOffer ?? null;
  const premiumPriceUnavailable = checkoutEnabled && selectedOffer === null;
  const restriction = !checkoutEnabled || access?.tier === "lifetime" ? "purchases_disabled"
    : restrictions.premium !== null ? "existing_subscription" : hasPending ? "checkout_pending"
      : quotes?.region.salesAvailable ? null : "country_unavailable";
  // Released clients only accept the original reason codes. Report a failed monthly quote independently.
  const checkoutUnavailableReason = restriction ?? (premiumPriceUnavailable ? "purchases_disabled" : null);
  const annualCheckoutUnavailableReason = restriction ?? (annualOffer === null ? "price_unavailable" : null);
  const offer: StripeBillingOffer = {
    environment, checkoutAvailable: checkoutUnavailableReason === null, checkoutUnavailableReason, premiumPriceUnavailable,
    premiumAiMonthlyMessages: terms.premiumAiMonthlyMessages,
    basePrice: selectedOffer?.basePrice ?? null, selectedOffer, trialEligible: terms.annualEnabled ? false : trialEligible,
    ...(terms.annualEnabled ? {
      annualOffer, annualTrialEligible: restrictions.premium === null ? trialEligible : false, annualCheckoutUnavailableReason,
      annualCheckoutAvailable: annualCheckoutUnavailableReason === null,
    } : {}),
    stylesSettlementPending,
    styles: quotes?.styles ?? { price: null, salesAvailable: false, salesUnavailableReason: "purchases_disabled" },
  };
  return { offer, pending };
}

export async function getStripeGuestOffer(country: string | undefined, quoteDeadlineAtMs: number): Promise<StripeBillingOffer> {
  const { offer } = await getStripeOffer({
    context: { environment: "production", checkoutEnabled: process.env.STRIPE_CHECKOUT_LIVE_ENABLED === "true" },
    customers: [], access: null, trialEligible: null,
  }, country ?? null, quoteDeadlineAtMs);
  return offer;
}

async function buildStripeBillingDetails(
  account: StripeOfferAccount, country: string | null, quoteDeadlineAtMs: number,
): Promise<StripeBillingDetails> {
  const { customers: observations } = account;
  const { offer, pending } = await getStripeOffer(account, country, quoteDeadlineAtMs);
  const pendingCheckouts: Array<PricedCheckout> = [];
  const pendingAnnualCheckouts: Array<PricedCheckout> = [];
  const pendingStylesCheckouts: Array<PricedCheckout> = [];
  const unpricedPendingCheckouts: Array<UnpricedCheckout> = [];
  for (const attempt of pending) {
    const details: PendingStripeCheckout = { attemptId: attempt.attemptId, identityId: attempt.identityId,
      sessionId: attempt.sessionId, status: attempt.status === "open" ? "open" : "pending",
      expiresAt: attempt.expiresAt.toISOString() };
    const reserved = await getPendingStripeOffer(attempt, quoteDeadlineAtMs);
    // Released clients require a monthly interval in pendingCheckouts and customers[].subscriptions.
    if (reserved === null) {
      unpricedPendingCheckouts.push(attempt.product === "styles" ? { ...details, product: "styles" }
        : { ...details, product: "premium", period: requireStripePremiumPrice(stripeCatalog[attempt.environment], attempt.priceId).period });
    } else if (reserved.product === "styles") {
      pendingStylesCheckouts.push({ ...details, offer: reserved });
    } else {
      const checkouts = reserved.basePrice.interval === "year" ? pendingAnnualCheckouts : pendingCheckouts;
      checkouts.push({ ...details, offer: reserved, trialDays: attempt.trialDays });
    }
  }
  const customers = observations.map((customer): StripeSubscriptionDetails => {
    const { identityId, environment } = customer.identity;
    const purchases = customer.transitions.map((transition): StripeSubscription => {
      const subscription = customer.subscriptions.find((candidate) => candidate.id === transition.state.subscriptionId);
      if (subscription === undefined || subscription.items.data[0].price.id !== transition.state.priceId) {
        throw new StripeBillingError("STRIPE_RESPONSE_INVALID", true,
          "Stripe subscription details changed during reconciliation. Refresh the subscription.");
      }
      return { subscriptionId: subscription.id, status: transition.purchase.status,
        providerStatus: transition.state.providerStatus, isTrial: transition.state.isTrial,
        willRenew: transition.state.willRenew, until: transition.state.until.toISOString(),
        trialEnd: subscription.trial_end === null ? null : new Date(subscription.trial_end * 1000).toISOString(),
        cancelAt: subscription.cancel_at === null ? null : new Date(subscription.cancel_at * 1000).toISOString(),
        invalidated: transition.purchase.invalidated_at !== null,
        basePrice: describeStripePrice(environment, subscription.items.data[0].price) };
    });
    return { identityId, environment, managementAvailable: true,
      subscriptions: purchases.filter(({ basePrice }) => basePrice.interval === "month"),
      annualSubscriptions: purchases.filter(({ basePrice }) => basePrice.interval === "year") };
  });
  return { ...offer, customers, pendingCheckouts, pendingAnnualCheckouts, pendingStylesCheckouts, unpricedPendingCheckouts };
}

// Session loads must not queue the account's other requests behind Stripe calls, so the locks are
// taken only when Stripe differs from the stored rows. Nothing changed, so there is nothing to publish.
export async function getStripeBillingDetails(
  actor: StripeHumanActor, country: string | undefined, quoteDeadlineAtMs: number,
): Promise<StripeBillingDetails> {
  let account = await observeUnchangedStripeAccount(actor);
  if (account === null) {
    const observed = await unsafeTransaction(async (executor) => {
      const context = await lockStripeHumanAccountInExecutor(executor, actor);
      const customers = await observeStripeAccountInExecutor(executor, context);
      const trialEligible = await getStripeAccountTrialEligibilityInExecutor(executor, actor.userId, context.environment);
      return { context, trialEligible, customers };
    });
    await publishCheckoutTransitions(checkoutTransitions(observed.customers));
    account = observed;
  }
  const access = await resolveEntitlementSnapshotForUser(actor.userId, "account", new Date());
  return buildStripeBillingDetails({ ...account, access }, country ?? null, quoteDeadlineAtMs);
}

// identityId selects only an owned historical mapping, never an arbitrary provider customer.
export async function createStripePortal(actor: StripeHumanActor, identityId: string): Promise<StripePortalResult> {
  if (!z.uuid().safeParse(identityId).success) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
    "The selected subscription identity is invalid.");
  return unsafeTransaction(async (executor) => {
    const context = await lockStripeHumanAccountInExecutor(executor, actor);
    const identity = context.identities.find((candidate) => candidate.identityId === identityId);
    if (identity === undefined || identity.customerId === null) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "The subscription identity does not belong to this account. Refresh Subscription settings.");
    const provider = await loadStripeProvider(identity.environment);
    const customer = await provider.retrieveCustomer(identity.customerId);
    if (customer.metadata.nibomo_identity_id !== identity.identityId) throw new StripeBillingError(
      "STRIPE_IDENTITY_MISMATCH", false, "Stripe customer ownership could not be confirmed.");
    const session = await provider.createPortal(identity.customerId, randomUUID(), stripeHostedLocale(context.locale));
    return { url: session.url };
  });
}
