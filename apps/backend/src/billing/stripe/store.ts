import type Stripe from "stripe";
import { applyUserDatabaseScopeInExecutor, type DatabaseExecutor } from "../../database";
import type { AccountKind } from "../limits";
import type { PurchaseStatus } from "../resolver";
import {
  StripeBillingError, type StripeCustomerIdentity, type StripeEnvironment, type StripePurchaseState,
} from "./contracts";
import {
  findStripeCustomerIdentityInExecutor, loadStripeCheckoutAttemptInExecutor, recordStripeTrialConsumptionInExecutor,
} from "./identityStore";

export type LockedStripeIdentity = Readonly<{
  identity: StripeCustomerIdentity;
  accountKind: AccountKind;
}>;
export type StoredStripePurchase = Readonly<{
  purchase_id: string;
  user_id: string | null;
  status: PurchaseStatus;
  will_renew: boolean;
  provider_status_raw: string | null;
  invalidated_at: Date | null;
  account_deleted_at: Date | null;
}>;
export type ComparableStripePurchase = StoredStripePurchase & Readonly<{
  environment: StripeEnvironment;
  provider_purchase_id: string;
  is_trial: boolean;
  until: Date | null;
  grace_until: Date | null;
}>;
export type StoredStripeEvent = Readonly<{
  event_id: string;
  environment: StripeEnvironment;
  provider_purchase_id: string | null;
  received_at: Date;
  processed_at: Date | null;
}>;
const purchaseColumns = "purchase_id, user_id, status, will_renew, provider_status_raw, invalidated_at, account_deleted_at";

function storageConflict(): never {
  throw new StripeBillingError("STRIPE_STORAGE_CONFLICT", true,
    "Stripe lifecycle ownership changed. Retry the same delivery or reconciliation.");
}

// Passive reconciliation never creates an identity. The profile lock alone serializes it with
// deletion/merge; an authenticated caller may already hold the preceding Cognito lifecycle lock.
export async function lockStripeIdentityForLifecycleInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, customerId: string,
): Promise<LockedStripeIdentity | null> {
  const observed = await findStripeCustomerIdentityInExecutor(executor, environment, customerId);
  if (observed === null || observed.accountDeletedAt !== null) return null;
  await applyUserDatabaseScopeInExecutor(executor, { userId: observed.userId });
  const profile = await executor.query<{ email: string | null }>(
    "SELECT email FROM org.user_settings WHERE user_id = $1 FOR UPDATE", [observed.userId]);
  await executor.query(`SELECT identity_id FROM billing.stripe_customer_identities
    WHERE identity_id = $1 AND environment = $2 FOR UPDATE`, [observed.identityId, environment]);
  const identity = await findStripeCustomerIdentityInExecutor(executor, environment, customerId);
  if (identity === null || identity.userId !== observed.userId || identity.accountDeletedAt !== null) {
    return storageConflict();
  }
  if (profile.rows[0] === undefined) return storageConflict();
  await executor.query(`SELECT attempt_id FROM billing.stripe_checkout_attempts
    WHERE identity_id = $1 AND environment = $2 ORDER BY attempt_id FOR UPDATE`, [identity.identityId, environment]);
  return { identity, accountKind: profile.rows[0].email === null ? "guest" : "account" };
}

export async function lockStripePurchasesInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, subscriptionIds: ReadonlyArray<string>,
): Promise<void> {
  for (const id of [...new Set(subscriptionIds)].sort()) {
    await executor.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`stripe:${environment}:${id}`]);
  }
  await executor.query(`SELECT purchase_id FROM billing.purchases WHERE provider = 'stripe' AND kind = 'subscription'
    AND environment = $1 AND provider_purchase_id = ANY($2::text[])
    ORDER BY provider_purchase_id FOR UPDATE`, [environment, subscriptionIds]);
}

export async function readStripePurchaseInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, subscriptionId: string,
): Promise<StoredStripePurchase | null> {
  const result = await executor.query<StoredStripePurchase>(`SELECT ${purchaseColumns}
    FROM billing.purchases WHERE provider = 'stripe' AND kind = 'subscription'
      AND environment = $1 AND provider_purchase_id = $2`,
  [environment, subscriptionId]);
  return result.rows[0] ?? null;
}

export async function listStripePurchasesOfUsersInExecutor(
  executor: DatabaseExecutor, userIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<ComparableStripePurchase>> {
  const result = await executor.query<ComparableStripePurchase>(`SELECT ${purchaseColumns},
    environment, provider_purchase_id, is_trial, until, grace_until FROM billing.purchases
    WHERE provider = 'stripe' AND kind = 'subscription' AND user_id = ANY($1::text[])`, [userIds]);
  return result.rows;
}

export async function hasOwnedStripeStylesPaymentInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity, paymentIntentId: string,
): Promise<boolean> {
  const result = await executor.query(`SELECT 1 FROM billing.purchases
    WHERE provider = 'stripe' AND environment = $1 AND provider_purchase_id = $2 AND user_id = $3
      AND kind = 'one_time' AND tier = 'styles' AND invalidated_at IS NULL AND account_deleted_at IS NULL`,
  [identity.environment, paymentIntentId, identity.userId]);
  return result.rowCount === 1;
}

export async function listActiveStripeStylesPaymentsInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity,
): Promise<ReadonlyMap<string, Readonly<Record<string, string | null>>>> {
  const result = await executor.query<{
    provider_purchase_id: string; refunds: Readonly<Record<string, string | null>>;
  }>(`SELECT purchase.provider_purchase_id,
      COALESCE(jsonb_object_agg(refund.refund_id, refund.status)
        FILTER (WHERE refund.refund_id IS NOT NULL), '{}'::jsonb) AS refunds
    FROM billing.purchases AS purchase
    LEFT JOIN billing.stripe_refunds AS refund ON refund.environment = purchase.environment
      AND refund.payment_intent_id = purchase.provider_purchase_id
    WHERE purchase.provider = 'stripe' AND purchase.environment = $1 AND purchase.user_id = $2
      AND purchase.kind = 'one_time' AND purchase.tier = 'styles' AND purchase.status = 'active'
      AND purchase.invalidated_at IS NULL AND purchase.account_deleted_at IS NULL
    GROUP BY purchase.provider_purchase_id`, [identity.environment, identity.userId]);
  return new Map(result.rows.map((row) => [row.provider_purchase_id, row.refunds]));
}

export async function listEverPurchasedAtInExecutor(
  executor: DatabaseExecutor, userIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, Date>> {
  const result = await executor.query<{ user_id: string; ever_purchased_at: Date }>(`SELECT user_id, ever_purchased_at
    FROM billing.user_billing_state WHERE user_id = ANY($1::text[]) AND ever_purchased_at IS NOT NULL`, [userIds]);
  return new Map(result.rows.map((row) => [row.user_id, row.ever_purchased_at]));
}

export async function persistStripePurchaseInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity, state: StripePurchaseState,
): Promise<StoredStripePurchase> {
  if (identity.accountDeletedAt !== null || identity.environment !== state.environment
    || identity.customerId !== state.customerId) return storageConflict();
  // Checkout can complete after the offer changes, even before its Session webhook arrives.
  const attempt = state.checkoutAttemptId === null ? null
    : await loadStripeCheckoutAttemptInExecutor(executor, state.checkoutAttemptId, state.environment);
  if (state.checkoutAttemptId !== null && (attempt === null || attempt.identityId !== identity.identityId
    || attempt.customerId !== state.customerId || attempt.userId !== identity.userId || attempt.product !== "premium"
    || attempt.status === "abandoned" || attempt.accountDeletedAt !== null
    || (attempt.status === "expired" && state.providerStatus !== "incomplete_expired"))) {
    throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
      "The Stripe subscription does not match an owned Premium Checkout reservation.");
  }
  if (state.trialStartedAt !== null) {
    await recordStripeTrialConsumptionInExecutor(executor, identity.identityId, state.environment,
      state.subscriptionId, state.trialStartedAt);
  }
  const result = await executor.query<StoredStripePurchase>(`INSERT INTO billing.purchases
    (provider, provider_purchase_id, environment, kind, tier, user_id, status, is_trial, will_renew,
     until, grace_until, provider_status_raw, premium_terms_at)
    VALUES ('stripe', $1, $2, 'subscription', 'premium', $3, $4, $5, $6, $7, NULL, $8, $9)
    ON CONFLICT (provider, provider_purchase_id, environment) DO UPDATE SET
      premium_terms_at = COALESCE(billing.purchases.premium_terms_at, EXCLUDED.premium_terms_at),
      status = EXCLUDED.status, is_trial = EXCLUDED.is_trial, will_renew = EXCLUDED.will_renew,
      until = EXCLUDED.until, grace_until = EXCLUDED.grace_until,
      provider_status_raw = EXCLUDED.provider_status_raw, updated_at = now()
    WHERE billing.purchases.kind = 'subscription' AND billing.purchases.user_id = EXCLUDED.user_id
      AND billing.purchases.account_deleted_at IS NULL AND billing.purchases.invalidated_at IS NULL
    RETURNING ${purchaseColumns}`,
  [state.subscriptionId, state.environment, identity.userId, state.status, state.isTrial,
    state.willRenew, state.until, state.providerStatus, attempt?.createdAt ?? state.subscriptionCreatedAt]);
  const purchase = result.rows[0];
  if (purchase === undefined) {
    const existing = await readStripePurchaseInExecutor(executor, state.environment, state.subscriptionId);
    if (existing === null || existing.user_id !== identity.userId) return storageConflict();
    return existing;
  }
  if (state.firstPaidAt !== null) {
    await executor.query(`INSERT INTO billing.user_billing_state (user_id, ever_purchased_at)
      VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET
      ever_purchased_at = LEAST(billing.user_billing_state.ever_purchased_at, EXCLUDED.ever_purchased_at),
      updated_at = now()`, [identity.userId, state.firstPaidAt]);
  }
  return purchase;
}

export async function retainStripeEventInExecutor(
  executor: DatabaseExecutor, identity: StripeCustomerIdentity, event: Stripe.Event,
  rawBody: Buffer, providerPurchaseId: string | null,
): Promise<StoredStripeEvent> {
  const erased = identity.accountDeletedAt !== null;
  if (erased && !providerPurchaseId?.startsWith("pi_")) return storageConflict();
  await executor.query(`INSERT INTO billing.provider_events AS stored
    (provider, event_id, event_type, occurred_at, payload_raw, payload, user_id, provider_purchase_id, environment)
    VALUES ('stripe', $1, $2, $3, $4, $5::jsonb, $6, $7, $8)
    ON CONFLICT (provider, event_id) DO UPDATE SET provider_purchase_id = EXCLUDED.provider_purchase_id
    WHERE stored.provider_purchase_id IS NULL AND EXCLUDED.provider_purchase_id IS NOT NULL
      AND stored.environment = EXCLUDED.environment AND stored.event_type = EXCLUDED.event_type
      AND stored.occurred_at = EXCLUDED.occurred_at
      AND stored.payload #>> '{data,object,id}' = EXCLUDED.payload #>> '{data,object,id}'`,
  [event.id, event.type, new Date(event.created * 1000), erased ? "" : rawBody.toString("utf8"),
    erased ? null : JSON.stringify(event), identity.userId, providerPurchaseId, identity.environment]);
  const result = await executor.query<StoredStripeEvent>(`SELECT event_id, environment,
    provider_purchase_id, received_at, processed_at FROM billing.provider_events
    WHERE provider = 'stripe' AND event_id = $1 AND event_type = $2 AND occurred_at = $3
      AND ($4::text IS NULL OR (user_id = $4 AND payload IS NULL AND payload_raw = ''))`,
  [event.id, event.type, new Date(event.created * 1000), erased ? identity.userId : null]);
  const row = result.rows[0];
  if (row === undefined || row.environment !== identity.environment || row.provider_purchase_id !== providerPurchaseId) {
    return storageConflict();
  }
  return row;
}

export async function recordStripeEventPaymentInExecutor(
  executor: DatabaseExecutor, environment: StripeEnvironment, eventId: string,
  binding: Readonly<{ attemptId: string; sessionId: string; paymentIntentId: string; chargeId: string }>,
): Promise<void> {
  // Keep the signed bytes intact and never repopulate an erased event.
  const result = await executor.query(`UPDATE billing.provider_events
    SET payload = jsonb_set(payload, '{verifiedPayment}', $4::jsonb)
    WHERE provider = 'stripe' AND environment = $1 AND event_id = $2 AND provider_purchase_id = $3
      AND payload IS NOT NULL AND (payload->'verifiedPayment' IS NULL OR payload->'verifiedPayment' = $4::jsonb)`,
  [environment, eventId, binding.paymentIntentId, JSON.stringify(binding)]);
  if (result.rowCount !== 1) storageConflict();
}

export async function lockStripeEventInExecutor(
  executor: DatabaseExecutor, eventId: string, environment: StripeEnvironment,
): Promise<StoredStripeEvent> {
  const result = await executor.query<StoredStripeEvent>(`SELECT event_id, environment,
    provider_purchase_id, received_at, processed_at FROM billing.provider_events
    WHERE provider = 'stripe' AND event_id = $1 AND environment = $2 FOR UPDATE`, [eventId, environment]);
  return result.rows[0] ?? storageConflict();
}

export async function finishStripeEventInExecutor(
  executor: DatabaseExecutor, eventId: string, environment: StripeEnvironment,
): Promise<void> {
  await executor.query(`UPDATE billing.provider_events SET processed_at = now(), processing_error = NULL
    WHERE provider = 'stripe' AND event_id = $1 AND environment = $2`, [eventId, environment]);
}

export async function failStripeEventInExecutor(
  executor: DatabaseExecutor, eventId: string, environment: StripeEnvironment, errorCode: string,
): Promise<void> {
  await executor.query(`UPDATE billing.provider_events SET processing_error = $3
    WHERE provider = 'stripe' AND event_id = $1 AND environment = $2 AND processed_at IS NULL`,
  [eventId, environment, errorCode]);
}
