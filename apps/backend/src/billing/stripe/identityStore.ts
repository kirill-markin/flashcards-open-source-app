import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { isDeletedSubjectInExecutor } from "../../auth/deletedSubjects";
import { loadCognitoIdentityMappingInExecutor, lockCognitoIdentityLifecycleInExecutor, lockAccountLifecyclesInExecutor } from "../../auth/userIdentities";
import { applyUserDatabaseScopeInExecutor, type DatabaseExecutor } from "../../database";
import { unsafeTransaction } from "../../database/unsafe";
import { usesAnnualPremiumTerms } from "../limits";
import { requireStripePremiumPrice, stripeCatalog, stripeTrialDays } from "./catalog";
import { requireStripeOfferAvailable, type StripeResolvedOffer,
  type RegionalPricingBand } from "../regionalPricing/offers";
import { StripeBillingError, type StripeCheckoutAttempt, type StripeCheckoutProduct, type StripeCheckoutStatus,
  type StripeCustomerIdentity, type StripeEnvironment, type StripePremiumPeriod } from "./contracts";
import type { StripeProvider } from "./provider";

type IdentityRow = Readonly<{
  identity_id: string; environment: StripeEnvironment; user_id: string; customer_id: string | null;
  is_primary: boolean; created_at: Date; account_deleted_at: Date | null;
}>;
type CheckoutRow = Readonly<{
  attempt_id: string; identity_id: string; environment: StripeEnvironment; user_id: string;
  customer_id: string; session_id: string | null; status: StripeCheckoutStatus;
  selected_country: string | null; pricing_band: RegionalPricingBand; price_id: string; checkout_mode: "legacy" | "managed";
  product: StripeCheckoutProduct; trial_days: 0 | 7; locale: Stripe.Checkout.SessionCreateParams.Locale;
  expires_at: Date; created_at: Date; account_deleted_at: Date | null;
}>;

function toIdentity(row: IdentityRow): StripeCustomerIdentity {
  return { identityId: row.identity_id, environment: row.environment, userId: row.user_id,
    customerId: row.customer_id, isPrimary: row.is_primary, createdAt: row.created_at,
    accountDeletedAt: row.account_deleted_at };
}

function toCheckout(row: CheckoutRow): StripeCheckoutAttempt {
  return { attemptId: row.attempt_id, identityId: row.identity_id, environment: row.environment,
    userId: row.user_id, customerId: row.customer_id, sessionId: row.session_id, status: row.status,
    selectedCountry: row.selected_country, pricingBand: row.pricing_band, priceId: row.price_id, checkoutMode: row.checkout_mode,
    product: row.product, trialDays: row.trial_days, locale: row.locale, expiresAt: row.expires_at, createdAt: row.created_at,
    accountDeletedAt: row.account_deleted_at };
}

function storageConflict(): never {
  throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
    "Stripe billing ownership or operation state changed. Reconcile the stored identity and retry.");
}

// Order for creation/deletion/merge: Cognito subject lock, account locks, user_settings rows (sorted
// for multi-person work), customer identities, Checkout rows, billing purchases/snapshot rows.
// Hold the transaction across the external creation/cancellation call. A reservation must have
// committed in an earlier transaction. Never acquire the lifecycle lock after locking billing rows.
export async function lockStripeAccountInExecutor(
  executor: DatabaseExecutor, subject: string, userId: string,
): Promise<void> {
  await lockCognitoIdentityLifecycleInExecutor(executor, subject);
  const mapping = await loadCognitoIdentityMappingInExecutor(executor, subject);
  await lockAccountLifecyclesInExecutor(executor, [userId]);
  if (await isDeletedSubjectInExecutor(executor, subject) || mapping?.userId !== userId) {
    throw new StripeBillingError("STRIPE_ACCOUNT_RETIRED", false,
      "Stripe billing requires a current authenticated account. Sign in again.");
  }
  await applyUserDatabaseScopeInExecutor(executor, { userId });
  const result = await executor.query<{ email: string | null }>(
    "SELECT email FROM org.user_settings WHERE user_id = $1 FOR UPDATE", [userId]);
  if (result.rows[0] === undefined) throw new StripeBillingError("STRIPE_ACCOUNT_RETIRED", false,
    "The billing account no longer exists. Sign in again.");
  if (result.rows[0].email === null || result.rows[0].email.trim() === "") {
    throw new StripeBillingError("STRIPE_EMAIL_REQUIRED", false, "Link an email before purchasing through Stripe.");
  }
}

export async function listStripeCustomerIdentitiesInExecutor(
  executor: DatabaseExecutor, userId: string, environment: StripeEnvironment,
): Promise<ReadonlyArray<StripeCustomerIdentity>> {
  const result = await executor.query<IdentityRow>(`SELECT identity_id, environment, auth.canonical_account_id(user_id) AS user_id, customer_id,
    is_primary, created_at, account_deleted_at FROM billing.stripe_customer_identities
    WHERE user_id = $1 AND environment = $2 ORDER BY identity_id`, [userId, environment]);
  return result.rows.map(toIdentity);
}

export async function findStripeCustomerIdentityInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, customerId: string,
): Promise<StripeCustomerIdentity | null> {
  const result = await executor.query<IdentityRow>(`SELECT identity_id, environment, auth.canonical_account_id(user_id) AS user_id, customer_id,
    is_primary, created_at, account_deleted_at FROM billing.stripe_customer_identities
    WHERE environment = $1 AND customer_id = $2`, [environment, customerId]);
  return result.rows[0] === undefined ? null : toIdentity(result.rows[0]);
}

export async function getOrCreateStripeCustomer(
  subject: string, userId: string, provider: StripeProvider,
): Promise<StripeCustomerIdentity> {
  const identity = await unsafeTransaction(async (executor) => {
    await lockStripeAccountInExecutor(executor, subject, userId);
    await executor.query(`INSERT INTO billing.stripe_customer_identities (identity_id, environment, user_id)
      VALUES ($1, $2, $3) ON CONFLICT (user_id, environment)
      WHERE is_primary AND account_deleted_at IS NULL DO NOTHING`, [randomUUID(), provider.environment, userId]);
    const rows = await listStripeCustomerIdentitiesInExecutor(executor, userId, provider.environment);
    const primary = rows.find((row) => row.isPrimary && row.accountDeletedAt === null);
    if (primary === undefined) return storageConflict();
    return primary;
  });
  return unsafeTransaction(async (executor) => {
    await lockStripeAccountInExecutor(executor, subject, userId);
    const result = await executor.query<IdentityRow>(`SELECT identity_id, environment, auth.canonical_account_id(user_id) AS user_id, customer_id,
      is_primary, created_at, account_deleted_at FROM billing.stripe_customer_identities
      WHERE identity_id = $1 AND environment = $2 FOR UPDATE`, [identity.identityId, provider.environment]);
    const row = result.rows[0];
    if (row === undefined || row.user_id !== userId || row.account_deleted_at !== null || !row.is_primary) {
      return storageConflict();
    }
    const current = toIdentity(row);
    const customer = await provider.createOrRecoverCustomer(current);
    await executor.query(`UPDATE billing.stripe_customer_identities SET customer_id = $2, updated_at = now()
      WHERE identity_id = $1`, [identity.identityId, customer.id]);
    return { ...current, customerId: customer.id };
  });
}

export async function hasStripeTrialConsumptionInExecutor(
  executor: DatabaseExecutor, identityId: string, environment: StripeEnvironment,
): Promise<boolean> {
  const result = await executor.query(`SELECT identity_id FROM billing.stripe_trial_consumptions
    WHERE identity_id = $1 AND environment = $2`, [identityId, environment]);
  return result.rows.length > 0;
}

// Only future offers use the combined account history. Existing frozen offers keep customer semantics.
export async function getStripeAccountTrialEligibilityInExecutor(
  executor: DatabaseExecutor, userId: string, environment: StripeEnvironment,
): Promise<boolean | null> {
  const result = await executor.query<{
    customer_id: string | null; is_primary: boolean; trial_consumed: boolean;
  }>(`SELECT owned.customer_id, owned.is_primary AND owned.account_deleted_at IS NULL AS is_primary,
    consumed.identity_id IS NOT NULL AS trial_consumed
    FROM billing.stripe_customer_identities AS owned
    LEFT JOIN billing.stripe_trial_consumptions AS consumed
      ON consumed.identity_id = owned.identity_id AND consumed.environment = owned.environment
    WHERE auth.canonical_account_id(owned.user_id) = auth.canonical_account_id($1)
      AND owned.environment = $2`, [userId, environment]);
  if (result.rows.some((identity) => identity.trial_consumed)) return false;
  const primary = result.rows.find((identity) => identity.is_primary);
  return primary === undefined ? true : primary.customer_id === null ? null : true;
}

// Only a verified provider trial start consumes the trial; an abandoned Checkout never does.
export async function recordStripeTrialConsumptionInExecutor(
  executor: DatabaseExecutor, identityId: string, environment: StripeEnvironment,
  subscriptionId: string, consumedAt: Date,
): Promise<void> {
  await executor.query(`INSERT INTO billing.stripe_trial_consumptions
    (identity_id, environment, subscription_id, consumed_at) VALUES ($1, $2, $3, $4)
    ON CONFLICT (identity_id, environment) DO NOTHING`, [identityId, environment, subscriptionId, consumedAt]);
}

const checkoutColumns = `attempt.attempt_id, attempt.identity_id, attempt.environment,
  auth.canonical_account_id(attempt.user_id) AS user_id,
  identity.customer_id, attempt.session_id, attempt.status, attempt.product, attempt.trial_days, attempt.locale,
  attempt.expires_at, attempt.created_at, attempt.account_deleted_at,
  attempt.selected_country, attempt.pricing_band, attempt.price_id, attempt.checkout_mode`;

export async function loadStripeCheckoutAttemptInExecutor(
  executor: DatabaseExecutor, attemptId: string, environment: StripeEnvironment,
): Promise<StripeCheckoutAttempt | null> {
  const result = await executor.query<CheckoutRow>(`SELECT ${checkoutColumns}
    FROM billing.stripe_checkout_attempts AS attempt JOIN billing.stripe_customer_identities AS identity
      USING (identity_id, environment)
    WHERE attempt.attempt_id = $1 AND attempt.environment = $2`, [attemptId, environment]);
  return result.rows[0] === undefined ? null : toCheckout(result.rows[0]);
}

export async function findStripeEventAttemptInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, sessionId: string | null, attemptIds: ReadonlyArray<string>,
): Promise<StripeCheckoutAttempt | null> {
  const result = await executor.query<CheckoutRow>(`SELECT ${checkoutColumns}
    FROM billing.stripe_checkout_attempts AS attempt JOIN billing.stripe_customer_identities AS identity
      USING (identity_id, environment)
    WHERE attempt.environment = $1 AND (attempt.session_id = $2 OR attempt.attempt_id = ANY($3::uuid[]))`,
  [environment, sessionId, attemptIds]);
  if (result.rows.length > 1) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
    "The Stripe Session and payment identify different Checkout reservations.");
  return result.rows[0] === undefined ? null : toCheckout(result.rows[0]);
}

// Only an existing erased purchase can admit a financial adjustment without a live profile.
export async function lockRetiredStripePaymentIdentityInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, customerId: string, paymentIntentId: string,
): Promise<StripeCustomerIdentity | null> {
  const result = await executor.query<IdentityRow>(`SELECT identity.* FROM billing.stripe_customer_identities AS identity
    JOIN billing.purchases AS purchase ON purchase.environment = identity.environment AND purchase.user_id = identity.user_id
    WHERE identity.environment = $1 AND identity.customer_id = $2 AND identity.account_deleted_at IS NOT NULL
      AND purchase.provider = 'stripe' AND purchase.provider_purchase_id = $3
      AND purchase.kind = 'one_time' AND purchase.tier = 'styles' AND purchase.invalidated_at IS NULL
      AND purchase.account_deleted_at IS NOT NULL AND purchase.one_time_buyer_id = identity.user_id
      AND purchase.one_time_buyer_deleted_at IS NOT NULL AND purchase.one_time_evidence IS NOT NULL
    FOR UPDATE OF identity`, [environment, customerId, paymentIntentId]);
  const row = result.rows[0];
  if (row === undefined) return null;
  await executor.query(`SELECT attempt_id FROM billing.stripe_checkout_attempts
    WHERE identity_id = $1 AND environment = $2 ORDER BY attempt_id FOR UPDATE`, [row.identity_id, environment]);
  return toIdentity(row);
}

export async function listRevokedStripeStylesPaymentsInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity, attempts: ReadonlyArray<StripeCheckoutAttempt>,
): Promise<ReadonlySet<string>> {
  if (!attempts.some((attempt) => attempt.product === "styles" && attempt.status === "complete")) return new Set();
  const result = await executor.query<{ provider_purchase_id: string }>(`SELECT provider_purchase_id FROM billing.purchases
    WHERE provider = 'stripe' AND environment = $1 AND user_id = $2
      AND kind = 'one_time' AND tier = 'styles' AND status = 'revoked' AND account_deleted_at IS NULL`,
  [identity.environment, identity.userId]);
  return new Set(result.rows.map((row) => row.provider_purchase_id));
}

export function requireStripeCheckoutPeriod(
  offer: Pick<StripeResolvedOffer, "environment" | "product" | "priceId">, period: StripePremiumPeriod | undefined, termsAt: Date,
): void {
  if (offer.product === "premium" && period === undefined && (usesAnnualPremiumTerms(offer.environment, termsAt)
    || requireStripePremiumPrice(stripeCatalog[offer.environment], offer.priceId).period === "annual")) {
    throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", false,
      "Premium terms changed. Reload the page and confirm the monthly AI allowance and billing period before continuing.");
  }
}

// Caller holds lockStripeAccountInExecutor and commits this reservation before calling Stripe.
// Reconciliation must close the prior attempt and record any consumed trial before reserving again.
export async function reserveStripeCheckoutAttemptInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity, locale: Stripe.Checkout.SessionCreateParams.Locale,
  offer: StripeResolvedOffer, requestedPeriod: StripePremiumPeriod | undefined,
): Promise<StripeCheckoutAttempt> {
  const identities = await executor.query<IdentityRow>(`SELECT identity_id, environment, auth.canonical_account_id(user_id) AS user_id, customer_id,
    is_primary, created_at, account_deleted_at FROM billing.stripe_customer_identities
    WHERE identity_id = $1 AND environment = $2 FOR UPDATE`, [identity.identityId, identity.environment]);
  const row = identities.rows[0];
  if (row === undefined || row.customer_id === null || row.user_id !== identity.userId
    || row.account_deleted_at !== null || !row.is_primary) return storageConflict();
  if (offer.environment !== identity.environment) return storageConflict();
  const pending = await executor.query<{ attempt_id: string }>(`SELECT attempt_id FROM billing.stripe_checkout_attempts
    WHERE identity_id = $1 AND environment = $2 AND status IN ('pending', 'open')
      AND account_deleted_at IS NULL FOR UPDATE`, [identity.identityId, identity.environment]);
  if (pending.rows[0] !== undefined) {
    const attempt = await loadStripeCheckoutAttemptInExecutor(executor, pending.rows[0].attempt_id, identity.environment);
    if (attempt === null || attempt.product !== offer.product) return storageConflict();
    requireStripeCheckoutPeriod(attempt, requestedPeriod, attempt.createdAt);
    return attempt;
  }
  const attemptId = randomUUID();
  requireStripeOfferAvailable(offer);
  const period = offer.product === "premium"
    ? requireStripePremiumPrice(stripeCatalog[identity.environment], offer.priceId).period : null;
  const eligible = period !== null && await getStripeAccountTrialEligibilityInExecutor(executor, identity.userId, identity.environment);
  // PostgreSQL now() predates reconciliation. Persist the same instant that selects the purchased terms.
  const createdAt = new Date();
  requireStripeCheckoutPeriod(offer, requestedPeriod, createdAt);
  const annualEnabled = usesAnnualPremiumTerms(identity.environment, createdAt);
  if (period === "annual" && !annualEnabled) throw new StripeBillingError(
    "STRIPE_BILLING_UNAVAILABLE", false, "Annual Premium is unavailable. Refresh the offer.");
  const trialDays = eligible && period === (annualEnabled ? "annual" : "monthly") ? stripeTrialDays : 0;
  await executor.query(`INSERT INTO billing.stripe_checkout_attempts
    (attempt_id, identity_id, environment, user_id, trial_days, locale, created_at, updated_at, expires_at,
      selected_country, pricing_band, price_id, checkout_mode, product)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7::timestamptz + interval '1 hour', $8, $9, $10, $11, $12)`,
  [attemptId, identity.identityId, identity.environment, identity.userId, trialDays, locale, createdAt,
    offer.selectedCountry, offer.pricingBand, offer.priceId, offer.checkoutMode, offer.product]);
  return await loadStripeCheckoutAttemptInExecutor(executor, attemptId, identity.environment) ?? storageConflict();
}

export function requireOwnedStripeCheckout(attempt: StripeCheckoutAttempt, session: Stripe.Checkout.Session): void {
  if (attempt.accountDeletedAt !== null) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
    "This Checkout belongs to a deleted account.");
  requireStripeCheckoutBinding(attempt, session);
}

export function requireStripeCheckoutBinding(attempt: StripeCheckoutAttempt, session: Stripe.Checkout.Session): void {
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if ((attempt.accountDeletedAt !== null && (attempt.product !== "styles" || attempt.status !== "complete"
    || attempt.sessionId !== session.id || session.status !== "complete"))
    || session.client_reference_id !== attempt.attemptId
    || session.metadata?.nibomo_checkout_attempt_id !== attempt.attemptId || session.metadata.application !== "nibomo"
    || session.mode !== (attempt.product === "styles" ? "payment" : "subscription")
    || (attempt.product === "styles" && (session.subscription !== null || attempt.trialDays !== 0 || attempt.checkoutMode !== "managed"))
    || customerId !== attempt.customerId || session.livemode !== (attempt.environment === "production")
    || (session.managed_payments?.enabled === true) !== (attempt.checkoutMode === "managed")
    || session.line_items?.has_more !== false || session.line_items.data.length !== 1
    || session.line_items.data[0].quantity !== 1 || session.line_items.data[0].price?.id !== attempt.priceId
    || (attempt.sessionId !== null && attempt.sessionId !== session.id)) {
    throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "Checkout does not belong to this account and operation. Open Subscription settings for the current account.");
  }
}

// Caller holds the account/identity locks and passes the provider-validated session for this attempt.
export async function recordStripeCheckoutSessionInExecutor(
  executor: DatabaseExecutor, attempt: StripeCheckoutAttempt, session: Stripe.Checkout.Session,
): Promise<void> {
  requireOwnedStripeCheckout(attempt, session);
  if (session.status !== "open" && session.status !== "complete" && session.status !== "expired") return storageConflict();
  const result = await executor.query(`UPDATE billing.stripe_checkout_attempts
    SET session_id = $3, status = $4, updated_at = now()
    WHERE attempt_id = $1 AND environment = $2 AND user_id = $5 AND identity_id = $6
      AND account_deleted_at IS NULL
      AND (session_id IS NULL OR session_id = $3)
      AND (status IN ('pending', 'open') OR status = $4)`,
  [attempt.attemptId, attempt.environment, session.id, session.status, attempt.userId, attempt.identityId]);
  if (result.rowCount !== 1) storageConflict();
}

// Under the account/identity locks, the caller must first list every provider session for this
// customer and prove none names the attempt. Only then may a never-created reservation retire.
export async function abandonStripeCheckoutAttemptInExecutor(
  executor: DatabaseExecutor, attempt: StripeCheckoutAttempt,
): Promise<void> {
  const result = await executor.query(`UPDATE billing.stripe_checkout_attempts
    SET status = 'abandoned', updated_at = now()
    WHERE attempt_id = $1 AND environment = $2 AND user_id = $3 AND account_deleted_at IS NULL
      AND status = 'pending' AND session_id IS NULL AND expires_at <= now()`,
  [attempt.attemptId, attempt.environment, attempt.userId]);
  if (result.rowCount !== 1) storageConflict();
}

// Caller has locked every live profile before entering the identity/Checkout portion of the order.
export async function lockStripePersonIdentitiesInExecutor(
  executor: DatabaseExecutor, userIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<StripeCustomerIdentity>> {
  const identities = await executor.query<IdentityRow>(`SELECT identity_id, environment, auth.canonical_account_id(user_id) AS user_id, customer_id,
    is_primary, created_at, account_deleted_at FROM billing.stripe_customer_identities
    WHERE user_id = ANY($1::text[]) AND account_deleted_at IS NULL
    ORDER BY identity_id FOR UPDATE`, [userIds]);
  if (identities.rows.length === 0) return [];
  await executor.query(`SELECT attempt_id FROM billing.stripe_checkout_attempts
    WHERE identity_id = ANY($1::uuid[]) ORDER BY attempt_id FOR UPDATE`,
  [identities.rows.map((identity) => identity.identity_id)]);
  return identities.rows.map(toIdentity);
}

// The unlocked read of lockStripePersonIdentitiesInExecutor; a caller acts on it only when nothing differs.
export async function listStripePersonIdentitiesInExecutor(
  executor: DatabaseExecutor, userId: string,
): Promise<ReadonlyArray<StripeCustomerIdentity>> {
  const identities = await executor.query<IdentityRow>(`SELECT identity_id, environment, auth.canonical_account_id(user_id) AS user_id, customer_id,
    is_primary, created_at, account_deleted_at FROM billing.stripe_customer_identities
    WHERE user_id = $1 AND account_deleted_at IS NULL ORDER BY identity_id`, [userId]);
  return identities.rows.map(toIdentity);
}

export async function listStripeCheckoutAttemptsInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity,
): Promise<ReadonlyArray<StripeCheckoutAttempt>> {
  const result = await executor.query<CheckoutRow>(`SELECT ${checkoutColumns}
    FROM billing.stripe_checkout_attempts AS attempt JOIN billing.stripe_customer_identities AS identity
      USING (identity_id, environment)
    WHERE attempt.identity_id = $1 AND attempt.environment = $2 AND attempt.account_deleted_at IS NULL
    ORDER BY attempt.created_at, attempt.attempt_id`, [identity.identityId, identity.environment]);
  return result.rows.map(toCheckout);
}
