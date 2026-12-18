import { z } from "zod";
import { lockAccountLifecyclesInExecutor } from "../../auth/userIdentities";
import { applyUserDatabaseScopeInExecutor, type DatabaseExecutor } from "../../database";
import { activeGuestSessionOwnerPredicateSql } from "../../guestAuth/shared";
import { productAnalyticsEventCatalog } from "../../productAnalytics/catalog";
import type { OneTimePurchaseRevokedFact, PurchasePrice } from "../../productAnalytics/serverFacts/billingFacts";
import { resolveBillingOwnerInExecutor } from "../identity";
import type { AccountKind } from "../limits";
import type { PurchaseEnvironment, PurchaseProvider } from "../resolver";
import { stripeCatalog } from "../stripe/catalog";
import type { StripeCheckoutAttempt } from "../stripe/contracts";

export const nativeStylesProductId = "styles_lifetime";

// Apple originalTransactionId, Google purchaseToken or Stripe PaymentIntent ID.
export type OneTimePurchaseKey = Readonly<{
  provider: PurchaseProvider;
  environment: PurchaseEnvironment;
  providerPurchaseId: string;
}>;

type NativeAttribution = Readonly<{
  productId: typeof nativeStylesProductId;
  // Only an authenticated, explicit purchase or Restore supplies a presenter.
  presentingUserId: string | null;
  presentingGuestSessionId: string | null;
}>;
type Revocation = Pick<OneTimePurchaseRevokedFact, "occurredAt" | "reason" | "refund">;

export type VerifiedOneTimePurchase = OneTimePurchaseKey & Readonly<{
  providerStatus: string;
  purchasedAt: Date;
  price: PurchasePrice | null;
}> & (
  | (NativeAttribution & Readonly<{ provider: "apple"; appAccountToken: string | null }>)
  | (NativeAttribution & Readonly<{ provider: "google"; obfuscatedExternalAccountId: string | null }>)
  | Readonly<{ provider: "stripe"; productId: string; checkout: StripeCheckoutAttempt }>
) & (
  | Readonly<{ status: "active" }>
  | Readonly<{ status: "revoked"; revocation: Revocation }>
  | Readonly<{ provider: "apple"; status: "refund_reversed" }>
);

type ProviderNotification = Readonly<{ eventId: string; eventType: string; occurredAt: Date }>;
type StoredPurchase = Readonly<{
  purchase_id: string;
  user_id: string | null;
  account_deleted_at: Date | null;
  one_time_buyer_id: string | null;
  status: "active" | "revoked";
}>;

export type OneTimeCommittedTransition = Readonly<{
  purchase: StoredPurchase;
  previousUserId: string | null;
  provider: PurchaseProvider;
  environment: PurchaseEnvironment;
  productId: string;
  purchasedAt: Date;
  receivedAt: Date;
  price: PurchasePrice | null;
  revocation: Revocation | null;
}>;

export class OneTimePurchaseError extends Error {
  constructor(readonly retryable: boolean, message: string) {
    super(message);
    this.name = "OneTimePurchaseError";
  }
}

const saleProperties = productAnalyticsEventCatalog.purchase_completed.properties;
const moneySchema = z.object({
  amountMicros: z.int().nonnegative(),
  currency: z.string().regex(saleProperties.price_currency.pattern),
});
const timestampSchema = z.union([z.date(), z.iso.datetime().pipe(z.coerce.date())]);
// Parse both new and stored values through the same allowlist. Erasure retains this JSON.
const evidenceSchema = z.object({
  productId: z.string().regex(saleProperties.product_id.pattern),
  purchasedAt: timestampSchema,
  price: moneySchema.nullable(),
  revocation: z.object({
    occurredAt: timestampSchema,
    receivedAt: timestampSchema,
    reason: z.enum(productAnalyticsEventCatalog.purchase_revoked.properties.reason.values),
    refund: moneySchema.nullable(),
  }).nullable(),
});
type StoredEvidence = z.input<typeof evidenceSchema>;
type PurchaseEvidence = z.output<typeof evidenceSchema>;

function mergeEvidence(
  stored: StoredEvidence | null, state: VerifiedOneTimePurchase, receivedAt: Date,
): PurchaseEvidence {
  const prior = stored === null ? null : evidenceSchema.parse(stored);
  const incoming = state.status === "revoked" ? state.revocation : null;
  const revocation = prior?.revocation ?? incoming;
  return evidenceSchema.parse({
    productId: prior?.productId ?? state.productId,
    purchasedAt: prior?.purchasedAt ?? state.purchasedAt,
    price: prior?.price ?? state.price,
    revocation: revocation === null ? null : {
      occurredAt: revocation.occurredAt,
      receivedAt: prior?.revocation?.receivedAt ?? receivedAt,
      reason: revocation.reason,
      refund: revocation.refund ?? incoming?.refund ?? null,
    },
  });
}

export async function readOneTimeEvidenceInExecutor(
  executor: DatabaseExecutor, purchaseId: string,
): Promise<Readonly<{ buyerId: string; buyerDeletedAt: Date | null; receivedAt: Date; evidence: PurchaseEvidence }>> {
  const result = await executor.query<{
    one_time_buyer_id: string | null;
    one_time_buyer_deleted_at: Date | null;
    created_at: Date;
    one_time_evidence: StoredEvidence | null;
  }>(`SELECT one_time_buyer_id, one_time_buyer_deleted_at, created_at, one_time_evidence FROM billing.purchases
    WHERE purchase_id = $1 AND kind = 'one_time' AND tier = 'styles' FOR SHARE`, [purchaseId]);
  const row = result.rows[0];
  if (row?.one_time_buyer_id == null) {
    throw new OneTimePurchaseError(true, "The confirmed styles buyer is missing. Recheck the store transaction.");
  }
  return { buyerId: row.one_time_buyer_id, buyerDeletedAt: row.one_time_buyer_deleted_at,
    receivedAt: row.created_at, evidence: evidenceSchema.parse(row.one_time_evidence) };
}

function requireMoney(price: PurchasePrice | null): void {
  if (price !== null && !moneySchema.safeParse(price).success) {
    throw new OneTimePurchaseError(false, "A styles amount must use whole nonnegative micros and an ISO currency.");
  }
}

function requireVerifiedPurchase(
  key: OneTimePurchaseKey, state: VerifiedOneTimePurchase, notification: ProviderNotification | null,
): void {
  if (state.status !== "active" && state.status !== "revoked"
    && !(state.provider === "apple" && state.status === "refund_reversed")) {
    throw new OneTimePurchaseError(false, "Only a confirmed styles purchase or revocation can be recorded.");
  }
  if (notification !== null && state.provider !== "stripe" && state.presentingUserId !== null) {
    throw new OneTimePurchaseError(false, "A store notification cannot transfer a purchase to a presenter.");
  }
  const productId = state.provider === "stripe" ? stripeCatalog[state.environment].styles.productId : nativeStylesProductId;
  if (state.provider !== key.provider || state.environment !== key.environment
    || state.providerPurchaseId !== key.providerPurchaseId || state.productId !== productId
    || state.providerPurchaseId.trim() === "" || !Number.isFinite(state.purchasedAt.getTime())) {
    throw new OneTimePurchaseError(false, "Verified styles transaction does not match the purchase key or store catalog.");
  }
  if (state.provider === "stripe" && (!/^pi_[A-Za-z0-9]+$/.test(state.providerPurchaseId)
    || state.checkout.product !== "styles" || state.checkout.environment !== state.environment)) {
    throw new OneTimePurchaseError(false, "Stripe styles require a matching Checkout reservation and PaymentIntent.");
  }
  requireMoney(state.price);
  if (state.status === "revoked") {
    if (!Number.isFinite(state.revocation.occurredAt.getTime())) {
      throw new OneTimePurchaseError(false, "The styles revocation requires a valid provider timestamp.");
    }
    requireMoney(state.revocation.refund);
  }
}

async function lockCanonicalOwner(executor: DatabaseExecutor, originalUserId: string): Promise<string> {
  let userId = await resolveBillingOwnerInExecutor(executor, originalUserId);
  for (;;) {
    // Guest upgrades and account retirement take the exclusive writer fence before any lifecycle locks.
    await executor.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('auth.account_writer:' || $1::text, 2))",
      [userId]);
    const current = await resolveBillingOwnerInExecutor(executor, originalUserId);
    if (current === userId) return current;
    userId = current;
  }
}

// An analytics-only link gives the destination erasure rights, never the guest's purchase.
export async function lockOneTimeOwnersInExecutor(
  executor: DatabaseExecutor, originalIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  if (originalIds.length === 0) return [];
  const owners: Array<string> = [];
  for (const id of originalIds) owners.push(await lockCanonicalOwner(executor, id));
  const links = await executor.query<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM analytics.identity_links
      WHERE anonymous_id = ANY($1::uuid[]) AND source = 'server_derived' ORDER BY user_id`,
    [owners.filter((id) => z.regexes.guid.test(id))],
  );
  const linkedOwners: Array<string> = [];
  for (const link of links.rows) linkedOwners.push(await lockCanonicalOwner(executor, link.user_id));
  await lockAccountLifecyclesInExecutor(executor, [...owners, ...linkedOwners]);
  return owners;
}

export async function lockOneTimeAccountInExecutor(
  executor: DatabaseExecutor, userId: string,
): Promise<AccountKind | null> {
  await applyUserDatabaseScopeInExecutor(executor, { userId });
  const result = await executor.query<{ email: string | null }>(
    "SELECT email FROM org.user_settings WHERE user_id = $1 FOR UPDATE", [userId]);
  const profile = result.rows[0];
  return profile === undefined ? null : profile.email === null ? "guest" : "account";
}

type NativeBuyer = Readonly<{ user_id: string; account_deleted_at: Date | null }>;
type Attribution = Readonly<{ userId: string | null; buyerId: string | null; buyerDeletedAt: Date | null }>;

async function mappedNativeBuyer(
  executor: DatabaseExecutor, state: Exclude<VerifiedOneTimePurchase, { provider: "stripe" }>,
): Promise<NativeBuyer | null> {
  const handle = state.provider === "apple" ? state.appAccountToken : state.obfuscatedExternalAccountId;
  if (handle === null) return null;
  const match = state.provider === "apple" ? "apple_app_account_token = $1::uuid" : "google_obfuscated_account_id = $1";
  const result = await executor.query<NativeBuyer>(
    `SELECT billing.canonical_owner_id(user_id) AS user_id, account_deleted_at
      FROM billing.user_billing_state WHERE ${match}`, [handle]);
  return result.rows[0] ?? null;
}

async function lockAttribution(
  executor: DatabaseExecutor, state: VerifiedOneTimePurchase, previous: StoredPurchase | null,
): Promise<Attribution> {
  const attached = previous?.user_id ?? null;
  const buyer = previous?.one_time_buyer_id ?? attached;
  if (state.provider === "stripe") {
    // The Stripe rail holds the profile, customer and frozen Checkout locks before the payment lock.
    if ((attached !== null && attached !== state.checkout.userId)
      || (previous?.account_deleted_at != null) !== (state.checkout.accountDeletedAt !== null)) {
      throw new OneTimePurchaseError(false, "The Stripe styles payment and Checkout have different owners.");
    }
    return { userId: state.checkout.userId, buyerId: buyer ?? state.checkout.userId,
      buyerDeletedAt: state.checkout.accountDeletedAt };
  }
  // Restore may be the first delivery. Its presenter receives access even when another person paid.
  const presenter = state.presentingUserId;
  const guestSessionId = state.presentingGuestSessionId;
  if (guestSessionId !== null && (presenter === null || !z.regexes.guid.test(guestSessionId))) {
    throw new OneTimePurchaseError(false, "A guest session requires a valid session ID and an explicit presenter.");
  }
  const mapped = buyer === null ? await mappedNativeBuyer(executor, state) : null;
  const candidate = mapped?.account_deleted_at === null ? mapped.user_id : null;
  const ids = [...new Set([attached, presenter, candidate].filter((id): id is string => id !== null))].sort();
  const owners = await lockOneTimeOwnersInExecutor(executor, ids);
  if (owners.some((owner, index) => owner !== ids[index])) {
    throw new OneTimePurchaseError(true, "Store account ownership changed. Retry the purchase.");
  }
  let liveMapped: string | null = null;
  for (const id of ids) {
    const account = await lockOneTimeAccountInExecutor(executor, id);
    if (account !== null && id === candidate) liveMapped = id;
    if (id !== presenter) continue;
    if (account === null) {
      throw new OneTimePurchaseError(false, "The purchasing account is no longer active. Sign in again.");
    }
    if (account === "guest" && guestSessionId === null) {
      throw new OneTimePurchaseError(false, "A guest purchase or Restore requires an authenticated guest session.");
    }
    if (guestSessionId !== null) {
      const session = await executor.query(
        `SELECT session_id FROM auth.guest_sessions WHERE ${activeGuestSessionOwnerPredicateSql} FOR SHARE`,
        [guestSessionId, id],
      );
      if (session.rowCount !== 1) {
        throw new OneTimePurchaseError(false, "The guest session is no longer valid for this account. Sign in again.");
      }
    }
  }
  if (buyer === null) {
    const current = await mappedNativeBuyer(executor, state);
    if (current?.user_id !== mapped?.user_id
      || current?.account_deleted_at?.getTime() !== mapped?.account_deleted_at?.getTime()) {
      throw new OneTimePurchaseError(true, "Store account attribution changed. Retry the purchase.");
    }
  }
  return { userId: presenter ?? attached ?? liveMapped, buyerId: buyer ?? mapped?.user_id ?? presenter,
    buyerDeletedAt: mapped?.account_deleted_at ?? null };
}

async function attributeNotification(
  executor: DatabaseExecutor, key: OneTimePurchaseKey, event: ProviderNotification, userId: string | null,
): Promise<void> {
  // Providers own payload retention and completion. Never replace a prior attribution or a scrubbed payload.
  const result = await executor.query(`INSERT INTO billing.provider_events AS stored
    (provider, event_id, event_type, occurred_at, payload_raw, user_id, provider_purchase_id, environment)
    VALUES ($1, $2, $3, $4, '', $5, $6, $7)
    ON CONFLICT (provider, event_id) DO UPDATE SET
      user_id = COALESCE(stored.user_id, EXCLUDED.user_id),
      provider_purchase_id = EXCLUDED.provider_purchase_id, environment = EXCLUDED.environment
    WHERE (stored.provider_purchase_id IS NULL OR stored.provider_purchase_id = EXCLUDED.provider_purchase_id)
      AND (stored.environment IS NULL OR stored.environment = EXCLUDED.environment)
      AND stored.event_type = EXCLUDED.event_type AND stored.occurred_at = EXCLUDED.occurred_at`,
  [key.provider, event.eventId, event.eventType, event.occurredAt, userId, key.providerPurchaseId, key.environment]);
  if (result.rowCount !== 1) {
    throw new OneTimePurchaseError(false, "Store event ID already identifies a different notification.");
  }
}

// Re-read current provider evidence under the same lock as the write. Pending or unpaid returns null.
export async function persistOneTimePurchaseInExecutor(
  executor: DatabaseExecutor, key: OneTimePurchaseKey, notification: ProviderNotification | null,
  readCurrent: () => Promise<VerifiedOneTimePurchase | null>,
): Promise<OneTimeCommittedTransition | null> {
  const receivedAt = new Date();
  await executor.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`${key.provider}:${key.environment}:${key.providerPurchaseId}`]);
  const state = await readCurrent();
  if (state === null) return null;
  requireVerifiedPurchase(key, state, notification);
  const observed = await executor.query<StoredPurchase & { one_time_evidence: StoredEvidence | null }>(`
    SELECT purchase_id, user_id, account_deleted_at, status, one_time_buyer_id, one_time_evidence
    FROM billing.purchases WHERE provider = $1 AND provider_purchase_id = $2 AND environment = $3
      AND kind = 'one_time' AND tier = 'styles'`, [key.provider, key.providerPurchaseId, key.environment]);
  const previous = observed.rows[0] ?? null;
  const { userId, buyerId, buyerDeletedAt } = await lockAttribution(executor, state, previous);
  const evidence = mergeEvidence(previous?.one_time_evidence ?? null, state, receivedAt);
  const explicit = state.provider !== "stripe" && state.presentingUserId !== null;
  const result = await executor.query<StoredPurchase>(`INSERT INTO billing.purchases AS stored
    (provider, provider_purchase_id, environment, kind, tier, user_id, status, provider_status_raw,
      one_time_buyer_id, one_time_buyer_deleted_at, one_time_evidence)
    VALUES ($1, $2, $3, 'one_time', 'styles', $4, $5, $6, $11, $12, $13::jsonb)
    ON CONFLICT (provider, provider_purchase_id, environment) DO UPDATE SET
      one_time_buyer_id = COALESCE(stored.one_time_buyer_id, EXCLUDED.one_time_buyer_id),
      one_time_buyer_deleted_at = CASE WHEN stored.one_time_buyer_id IS NULL
        THEN COALESCE(stored.account_deleted_at, EXCLUDED.one_time_buyer_deleted_at) ELSE stored.one_time_buyer_deleted_at END,
      one_time_evidence = EXCLUDED.one_time_evidence,
      previous_user_id = CASE WHEN stored.user_id IS DISTINCT FROM EXCLUDED.user_id
        THEN stored.user_id ELSE stored.previous_user_id END,
      user_id = EXCLUDED.user_id, account_deleted_at = CASE WHEN $7 THEN NULL ELSE stored.account_deleted_at END,
      status = CASE WHEN stored.status = 'revoked' AND NOT $8 THEN 'revoked' ELSE EXCLUDED.status END,
      provider_status_raw = CASE WHEN stored.status = 'revoked' AND NOT $8 AND EXCLUDED.status = 'active'
        THEN stored.provider_status_raw ELSE EXCLUDED.provider_status_raw END,
      is_trial = false, will_renew = false, until = NULL, grace_until = NULL, updated_at = now()
    WHERE stored.kind = 'one_time' AND stored.tier = 'styles' AND stored.invalidated_at IS NULL
      AND stored.user_id IS NOT DISTINCT FROM $9 AND (stored.account_deleted_at IS NOT NULL) = $10
    RETURNING purchase_id, user_id, account_deleted_at, status, one_time_buyer_id`,
  [key.provider, key.providerPurchaseId, key.environment, userId, state.status === "revoked" ? "revoked" : "active",
    state.providerStatus, explicit, state.status === "refund_reversed", previous?.user_id ?? null,
    previous?.account_deleted_at != null, buyerId, buyerDeletedAt, JSON.stringify(evidence)]);
  const purchase = result.rows[0];
  if (purchase === undefined) {
    throw new OneTimePurchaseError(true, "Styles purchase kind or ownership changed. Recheck the store transaction.");
  }
  if (notification !== null) await attributeNotification(executor, key, notification, purchase.user_id);
  const paidAccounts = new Set<string>();
  if (purchase.user_id !== null && purchase.account_deleted_at === null) paidAccounts.add(purchase.user_id);
  if (previous?.user_id == null && previous?.one_time_buyer_id == null && buyerId !== null && buyerDeletedAt === null) {
    paidAccounts.add(buyerId);
  }
  if (paidAccounts.size > 0) {
    await executor.query(`INSERT INTO billing.user_billing_state AS stored (user_id, ever_purchased_at)
      SELECT user_id, $2::timestamptz FROM unnest($1::text[]) AS accounts(user_id) ORDER BY user_id
      ON CONFLICT (user_id) DO UPDATE SET
        ever_purchased_at = LEAST(stored.ever_purchased_at, EXCLUDED.ever_purchased_at), updated_at = now()`,
    [[...paidAccounts], evidence.purchasedAt]);
  }
  return { purchase, previousUserId: previous?.account_deleted_at === null ? previous.user_id : null,
    provider: state.provider, environment: state.environment, receivedAt, ...evidence };
}
