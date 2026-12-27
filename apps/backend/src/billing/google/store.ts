import { randomUUID } from "node:crypto";
import type pg from "pg";
import { applyUserDatabaseScopeInExecutor, type DatabaseExecutor } from "../../database";
import type { GoogleNotification } from "./notifications";
import type { AccountKind } from "../limits";
import { resolveBillingOwnerInExecutor } from "../identity";
import type { PurchaseStatus } from "../resolver";
import { GoogleBillingError, type GoogleAcknowledgementState, type GoogleEnvironment, type GooglePurchaseState } from "./contracts";

export type GoogleAccount = Readonly<{ userId: string; accountKind: AccountKind }>;
export type StoredGooglePurchase = Readonly<{
  purchase_id: string;
  provider_purchase_id: string;
  user_id: string | null;
  status: PurchaseStatus;
  is_trial: boolean;
  will_renew: boolean;
  linked_from_purchase_id: string | null;
  invalidated_at: Date | null;
  account_deleted_at: Date | null;
  environment: GoogleEnvironment;
  until: Date | null;
  provider_status_raw: string | null;
  google_latest_order_id: string | null;
  google_last_paid_order_id: string | null;
  google_paid_predecessor_order_id: string | null;
  google_resubscribed_after_expiry: boolean;
  google_deferred_base_plan_id: GooglePurchaseState["deferredBasePlanId"];
  premium_terms_at: Date | null;
  google_acknowledgement_state: GoogleAcknowledgementState | null;
  google_verified_at: Date | null;
}>;
export type GooglePurchaseLink = Readonly<{
  purchaseToken: string;
  predecessorToken: string | null;
  state: GooglePurchaseState | null;
}>;
export type LockedGooglePurchase = Readonly<{
  previous: StoredGooglePurchase | null;
  ancestors: ReadonlyArray<StoredGooglePurchase | null>;
  accounts: ReadonlyArray<GoogleAccount>;
  ownerUserId: string | null;
}>;
const purchaseColumns = `purchase_id, provider_purchase_id, auth.canonical_account_id(user_id) AS user_id,
  status, is_trial, will_renew,
  linked_from_purchase_id, invalidated_at, account_deleted_at, environment, until,
  provider_status_raw, google_latest_order_id, google_last_paid_order_id, google_paid_predecessor_order_id,
  google_resubscribed_after_expiry, google_deferred_base_plan_id, premium_terms_at,
  google_acknowledgement_state, google_verified_at`;

export async function lockGoogleAccount(executor: DatabaseExecutor, userId: string): Promise<GoogleAccount | null> {
  await applyUserDatabaseScopeInExecutor(executor, { userId });
  const result = await executor.query<{ email: string | null }>(
    "SELECT email FROM org.user_settings WHERE user_id = $1 FOR UPDATE", [userId],
  );
  const row = result.rows[0];
  return row === undefined ? null : { userId, accountKind: row.email === null ? "guest" : "account" };
}

export async function googleAccountId(executor: DatabaseExecutor, userId: string): Promise<string> {
  if (await lockGoogleAccount(executor, userId) === null) {
    throw new GoogleBillingError("GOOGLE_ACCOUNT_RETIRED", false, null,
      "The purchasing account no longer exists. Authenticate again.");
  }
  const result = await executor.query<{ account_id: string }>(`
    INSERT INTO billing.user_billing_state (user_id, google_obfuscated_account_id)
    VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET
      google_obfuscated_account_id = COALESCE(billing.user_billing_state.google_obfuscated_account_id,
        EXCLUDED.google_obfuscated_account_id), updated_at = now()
    RETURNING google_obfuscated_account_id AS account_id`, [userId, randomUUID()]);
  return result.rows[0].account_id;
}

export async function readGooglePurchase(
  executor: DatabaseExecutor, purchaseToken: string, environment: GoogleEnvironment,
): Promise<StoredGooglePurchase | null> {
  const result = await executor.query<StoredGooglePurchase>(`SELECT ${purchaseColumns}
    FROM billing.purchases WHERE provider = 'google' AND provider_purchase_id = $1 AND environment = $2`,
  [purchaseToken, environment]);
  return result.rows[0] ?? null;
}

export function googlePredecessorToken(state: GooglePurchaseState): string | null {
  const linked = state.linkedPurchaseToken;
  const expired = state.outOfAppPurchaseContext?.expiredPurchaseToken ?? null;
  if (linked !== null && expired !== null && linked !== expired) {
    throw new GoogleBillingError("GOOGLE_LINEAGE_INVALID", false, null,
      "Google purchase names conflicting predecessors. Contact support to reconcile this purchase.");
  }
  return linked ?? expired;
}

async function mappedGoogleOwner(executor: DatabaseExecutor, state: GooglePurchaseState): Promise<string | null> {
  const accountId = state.obfuscatedExternalAccountId
    ?? state.outOfAppPurchaseContext?.expiredObfuscatedExternalAccountId ?? null;
  if (accountId === null) return null;
  const result = await executor.query<{ user_id: string }>(`
    SELECT user_id FROM billing.user_billing_state
    WHERE google_obfuscated_account_id = $1`, [accountId]);
  const originalUserId = result.rows[0]?.user_id;
  return originalUserId === undefined ? null : resolveBillingOwnerInExecutor(executor, originalUserId);
}

export async function lockGooglePurchaseTokens(
  executor: DatabaseExecutor, lineage: ReadonlyArray<GooglePurchaseLink>, environment: GoogleEnvironment,
): Promise<void> {
  for (const token of lineage.map((link) => link.purchaseToken).sort()) {
    await executor.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`google:${environment}:${token}`]);
  }
}

export async function lockGooglePurchaseOwners(
  executor: DatabaseExecutor, state: GooglePurchaseState, lineage: ReadonlyArray<GooglePurchaseLink>,
  presentingUserId: string | null,
): Promise<LockedGooglePurchase> {
  const observed: Array<StoredGooglePurchase | null> = [];
  for (const link of lineage) {
    const row = await readGooglePurchase(executor, link.purchaseToken, state.environment);
    if (row?.linked_from_purchase_id != null && row.linked_from_purchase_id !== link.predecessorToken) {
      throw new GoogleBillingError("GOOGLE_LINEAGE_CHANGED", true, null,
        "Google purchase lineage changed during verification. Retry the same purchase.");
    }
    observed.push(row);
  }
  const mappedOwner = await mappedGoogleOwner(executor, state);
  const userIds = [...new Set([...observed.map((row) => row?.user_id ?? null), presentingUserId, mappedOwner]
    .filter((id): id is string => id !== null))].sort((left, right) => left.localeCompare(right));
  const accounts: Array<GoogleAccount> = [];
  // Account deletion and guest upgrade lock profiles before any billing rows.
  for (const userId of userIds) {
    const account = await lockGoogleAccount(executor, userId);
    if (account !== null) accounts.push(account);
    else if (userId === presentingUserId) {
      throw new GoogleBillingError("GOOGLE_ACCOUNT_RETIRED", false, null,
        "The purchasing account no longer exists. Authenticate again.");
    }
  }
  await executor.query(`SELECT purchase_id FROM billing.purchases
    WHERE provider = 'google' AND environment = $1 AND provider_purchase_id = ANY($2::text[])
    ORDER BY provider_purchase_id FOR UPDATE`, [state.environment, lineage.map((link) => link.purchaseToken)]);
  const rows: Array<StoredGooglePurchase | null> = [];
  for (let index = 0; index < lineage.length; index += 1) {
    const row = await readGooglePurchase(executor, lineage[index].purchaseToken, state.environment);
    if (row?.user_id !== observed[index]?.user_id) {
      throw new GoogleBillingError("GOOGLE_OWNER_CHANGED", true, null,
        "Purchase ownership changed during account upgrade or deletion. Retry the same purchase.");
    }
    rows.push(row);
  }
  if (mappedOwner !== await mappedGoogleOwner(executor, state)) {
    throw new GoogleBillingError("GOOGLE_OWNER_CHANGED", true, null,
      "Purchase attribution changed during account upgrade or deletion. Retry the same purchase.");
  }
  const previous = rows[0];
  const ancestors = rows.slice(1);
  const live = (userId: string | null): boolean => accounts.some((account) => account.userId === userId);
  const predecessor = ancestors.find((row) => row !== null
    && (row.account_deleted_at !== null || live(row.user_id)));
  // Erased ownership stops passive inheritance from older owners and the original store mapping.
  const inheritedOwner = predecessor?.account_deleted_at != null ? null
    : predecessor?.user_id ?? (live(mappedOwner) ? mappedOwner : null);
  // Attached purchases, including erased ownership, are never reclaimed by passive attribution.
  const ownerUserId = presentingUserId ?? previous?.user_id
    ?? inheritedOwner;
  return { previous, ancestors, accounts, ownerUserId };
}

type GooglePurchaseEvidence = Readonly<{
  resubscribed: boolean; predecessorOrderId: string | null; paidOrderId: string | null;
  termsAt: Date | null; deferredBasePlanId: GooglePurchaseState["deferredBasePlanId"];
}>;

function googlePurchaseEvidence(
  state: GooglePurchaseState, previous: StoredGooglePurchase | null, predecessor: StoredGooglePurchase | null,
): GooglePurchaseEvidence {
  // Acknowledgement removes the expired-purchase context, but can leave the ownership link.
  const resubscribed = state.outOfAppPurchaseContext !== null || previous?.google_resubscribed_after_expiry === true;
  // An ownership link alone cannot reclassify an established first payment as a renewal.
  const priorOrder = previous?.google_last_paid_order_id != null ? null
    : predecessor?.google_last_paid_order_id ?? predecessor?.google_paid_predecessor_order_id ?? null;
  const predecessorOrderId = resubscribed ? null : previous?.google_paid_predecessor_order_id
    ?? (state.linkedPurchaseToken !== null || previous?.google_latest_order_id === priorOrder ? priorOrder : null);
  const paidOrderId = state.paid && state.latestSuccessfulOrderId !== predecessorOrderId
    ? state.latestSuccessfulOrderId : null;

  // Play starts the replacement token at agreement time, while the old period is still in force.
  const switched = state.completed && state.basePlanId === previous?.google_deferred_base_plan_id;
  const deferredBasePlanId = switched ? null : state.deferredBasePlanId ?? previous?.google_deferred_base_plan_id ?? null;
  // The predecessor may have switched plans since its last reconciliation.
  const inheritedTerms = predecessor?.google_deferred_base_plan_id === state.basePlanId
    ? null : predecessor?.premium_terms_at ?? null;
  const periodTerms = deferredBasePlanId !== null && !resubscribed ? inheritedTerms : state.startedAt;
  const termsAt = switched ? state.startedAt
    : previous?.premium_terms_at ?? (state.completed ? periodTerms : null);
  return { resubscribed, predecessorOrderId, paidOrderId, termsAt, deferredBasePlanId };
}

export function resolveGooglePurchaseEvidence(
  state: GooglePurchaseState, locked: LockedGooglePurchase, predecessor: StoredGooglePurchase | null,
): GooglePurchaseEvidence | null {
  const { previous } = locked;
  const evidence = googlePurchaseEvidence(state, previous, predecessor);
  if (evidence.deferredBasePlanId === null || (state.status !== "active" && state.status !== "in_grace")
    || previous?.status === "revoked" || previous?.invalidated_at != null) return evidence;

  // A second replacement can arrive before we recorded the first switch. Any terms
  // inherited before that switch belong to the previous period.
  if (locked.ancestors[0]?.google_deferred_base_plan_id === state.basePlanId) {
    if (predecessor?.google_deferred_base_plan_id != null || predecessor?.premium_terms_at == null) return null;
    return { ...evidence, termsAt: predecessor.premium_terms_at };
  }
  return evidence.termsAt === null ? null : evidence;
}

async function invalidateGoogleAncestors(
  executor: DatabaseExecutor, state: GooglePurchaseState, lineage: ReadonlyArray<GooglePurchaseLink>,
  ancestors: LockedGooglePurchase["ancestors"],
): Promise<StoredGooglePurchase | null> {
  let predecessor: StoredGooglePurchase | null = null;
  for (let index = lineage.length - 1; index > 0; index -= 1) {
    const link = lineage[index];
    const previous = ancestors[index - 1];
    // A competing writer may have reconciled this period after discovery.
    const ancestor = previous?.premium_terms_at != null && previous.google_deferred_base_plan_id === null
      ? null : link.state;
    const evidence = ancestor === null ? null : googlePurchaseEvidence(ancestor, previous, predecessor);
    // A predecessor beyond Play's lookup window still needs a durable invalidation marker.
    const result: pg.QueryResult<StoredGooglePurchase> = await executor.query(`INSERT INTO billing.purchases
        (provider, provider_purchase_id, environment, kind, tier, status, is_trial, will_renew,
         until, grace_until, provider_status_raw, linked_from_purchase_id, invalidated_at,
         google_last_paid_order_id, google_paid_predecessor_order_id, premium_terms_at,
         google_deferred_base_plan_id, google_resubscribed_after_expiry)
        VALUES ('google', $1, $2, 'subscription', 'premium', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (provider, provider_purchase_id, environment) DO UPDATE SET
          google_last_paid_order_id = COALESCE(billing.purchases.google_last_paid_order_id,
            NULLIF(EXCLUDED.google_last_paid_order_id, billing.purchases.google_paid_predecessor_order_id)),
          linked_from_purchase_id = COALESCE(billing.purchases.linked_from_purchase_id, EXCLUDED.linked_from_purchase_id),
          premium_terms_at = EXCLUDED.premium_terms_at,
          google_deferred_base_plan_id = EXCLUDED.google_deferred_base_plan_id,
          invalidated_at = COALESCE(billing.purchases.invalidated_at, EXCLUDED.invalidated_at), updated_at = now()
        RETURNING ${purchaseColumns}`,
    [link.purchaseToken, state.environment, ancestor?.status ?? "expired", ancestor?.isTrial ?? false,
      ancestor?.willRenew ?? false, ancestor?.until ?? null, ancestor?.graceUntil ?? null,
      ancestor?.providerStatus ?? null, link.predecessorToken, state.verifiedAt,
      evidence?.paidOrderId ?? null, evidence?.predecessorOrderId ?? null,
      evidence?.termsAt ?? previous?.premium_terms_at ?? null,
      evidence === null ? previous?.google_deferred_base_plan_id ?? null : evidence.deferredBasePlanId,
      evidence?.resubscribed ?? false]);
    predecessor = result.rows[0];
  }
  return predecessor;
}

export async function persistGooglePurchase(
  executor: DatabaseExecutor, state: GooglePurchaseState, lineage: ReadonlyArray<GooglePurchaseLink>,
  locked: LockedGooglePurchase, presentingUserId: string | null,
): Promise<StoredGooglePurchase> {
  const predecessor = state.completed ? await invalidateGoogleAncestors(executor, state, lineage, locked.ancestors)
    : locked.ancestors[0] ?? null;
  const evidence = resolveGooglePurchaseEvidence(state, locked, predecessor);
  if (evidence === null) {
    throw new GoogleBillingError("GOOGLE_DEFERRED_TERMS_UNRESOLVED", true, null,
      "Google Play has not confirmed the current period of the previous subscription. Retry the same purchase.");
  }
  const { paidOrderId, predecessorOrderId, termsAt, deferredBasePlanId, resubscribed } = evidence;
  const result = await executor.query<StoredGooglePurchase>(`
    INSERT INTO billing.purchases
      (provider, provider_purchase_id, environment, kind, tier, user_id, status, is_trial,
       will_renew, until, grace_until, provider_status_raw, linked_from_purchase_id,
       google_verified_at, google_last_attempt_at, google_acknowledgement_state, google_latest_order_id,
       google_last_paid_order_id, premium_terms_at, google_paid_predecessor_order_id,
       google_deferred_base_plan_id, google_resubscribed_after_expiry)
    VALUES ('google', $1, $2, 'subscription', 'premium', $3, $4, $5, $6, $7, $8, $9, $10, $12, $12, $13, $14, $15, $16, $17, $18, $19)
    ON CONFLICT (provider, provider_purchase_id, environment) DO UPDATE SET
      previous_user_id = CASE WHEN billing.purchases.user_id IS DISTINCT FROM EXCLUDED.user_id
        THEN billing.purchases.user_id ELSE billing.purchases.previous_user_id END,
      user_id = EXCLUDED.user_id,
      status = CASE WHEN billing.purchases.status = 'revoked' THEN 'revoked' ELSE EXCLUDED.status END,
      is_trial = CASE WHEN billing.purchases.status = 'revoked' THEN false ELSE EXCLUDED.is_trial END,
      will_renew = CASE WHEN billing.purchases.status = 'revoked' THEN false ELSE EXCLUDED.will_renew END,
      until = EXCLUDED.until, grace_until = EXCLUDED.grace_until,
      provider_status_raw = EXCLUDED.provider_status_raw,
      linked_from_purchase_id = EXCLUDED.linked_from_purchase_id,
      account_deleted_at = CASE WHEN $11::text IS NOT NULL THEN NULL ELSE billing.purchases.account_deleted_at END,
      premium_terms_at = EXCLUDED.premium_terms_at,
      google_deferred_base_plan_id = EXCLUDED.google_deferred_base_plan_id,
      google_resubscribed_after_expiry = EXCLUDED.google_resubscribed_after_expiry,
      google_verified_at = EXCLUDED.google_verified_at,
      google_last_attempt_at = EXCLUDED.google_last_attempt_at,
      google_acknowledgement_state = EXCLUDED.google_acknowledgement_state,
      google_latest_order_id = EXCLUDED.google_latest_order_id,
      google_last_paid_order_id = COALESCE(EXCLUDED.google_last_paid_order_id, billing.purchases.google_last_paid_order_id),
      google_paid_predecessor_order_id = EXCLUDED.google_paid_predecessor_order_id,
      google_reconcile_stopped_at = NULL,
      updated_at = now()
    RETURNING ${purchaseColumns}`,
  [state.purchaseToken, state.environment, locked.ownerUserId, state.status, state.isTrial, state.willRenew,
    state.until, state.graceUntil, state.providerStatus, lineage[0].predecessorToken, presentingUserId,
    state.verifiedAt, state.acknowledgementState, state.latestSuccessfulOrderId,
    paidOrderId, termsAt, predecessorOrderId, deferredBasePlanId, resubscribed]);
  const purchase = result.rows[0];
  if (state.completed && purchase.invalidated_at === null && purchase.status !== "revoked"
    && purchase.account_deleted_at === null && locked.accounts.some((account) => account.userId === purchase.user_id)) {
    await executor.query(`INSERT INTO billing.user_billing_state
      (user_id, trial_consumed_at, trial_provider, ever_purchased_at)
      VALUES ($1, $2, CASE WHEN $2::timestamptz IS NULL THEN NULL ELSE 'google' END, $3)
      ON CONFLICT (user_id) DO UPDATE SET
        trial_provider = CASE WHEN EXCLUDED.trial_consumed_at < billing.user_billing_state.trial_consumed_at
          OR billing.user_billing_state.trial_consumed_at IS NULL THEN EXCLUDED.trial_provider
          ELSE billing.user_billing_state.trial_provider END,
        trial_consumed_at = LEAST(billing.user_billing_state.trial_consumed_at, EXCLUDED.trial_consumed_at),
        ever_purchased_at = LEAST(billing.user_billing_state.ever_purchased_at, EXCLUDED.ever_purchased_at),
        updated_at = now()`,
    [purchase.user_id, state.isTrial && state.deferredBasePlanId === null ? state.startedAt ?? state.verifiedAt : null,
      paidOrderId === null ? null : state.verifiedAt]);
  }
  return purchase;
}

export async function readGooglePurchaseByToken(
  executor: DatabaseExecutor, purchaseToken: string,
): Promise<StoredGooglePurchase | null> {
  const result = await executor.query<StoredGooglePurchase>(`SELECT ${purchaseColumns}
    FROM billing.purchases WHERE provider = 'google' AND provider_purchase_id = $1`, [purchaseToken]);
  if (result.rows.length > 1) {
    throw new GoogleBillingError("GOOGLE_TOKEN_ENVIRONMENT_AMBIGUOUS", false, null,
      "Google token identifies more than one purchase environment. Contact support.");
  }
  return result.rows[0] ?? null;
}

export async function readGoogleNotification(
  executor: DatabaseExecutor, notification: GoogleNotification,
): Promise<boolean> {
  const result = await executor.query<{
    processed_at: Date | null; provider_purchase_id: string | null; event_type: string; occurred_at: Date;
  }>(`SELECT processed_at, provider_purchase_id, event_type, occurred_at FROM billing.provider_events
    WHERE provider = 'google' AND event_id = $1`, [notification.eventId]);
  const event = result.rows[0];
  if (event === undefined) return false;
  if (event.provider_purchase_id !== notification.purchaseToken || event.event_type !== notification.eventType
    || event.occurred_at.getTime() !== notification.occurredAt.getTime()) {
    throw new GoogleBillingError("GOOGLE_EVENT_IDENTITY_MISMATCH", false, null,
      "Google message ID already identifies a different notification.");
  }
  return event.processed_at !== null;
}

export async function recordGoogleNotification(
  executor: DatabaseExecutor, notification: GoogleNotification, purchase: StoredGooglePurchase | null,
  previous: StoredGooglePurchase | null,
): Promise<void> {
  // Keep only attributed accounting metadata. Raw push bodies, JWTs and personal provider
  // payloads are never persisted, including on undecodable, unowned and erased purchases.
  await executor.query(`INSERT INTO billing.provider_events
    (provider, event_id, event_type, occurred_at, payload_raw, user_id, provider_purchase_id, environment, payload)
    VALUES ('google', $1, $2, $3, '', $4, $5, $6, $7::jsonb) ON CONFLICT (provider, event_id) DO NOTHING`,
  [notification.eventId, notification.eventType, notification.occurredAt, purchase?.user_id ?? null,
    notification.purchaseToken, purchase?.environment ?? null,
    notification.revokedOrderId !== null || (purchase?.user_id != null && purchase.account_deleted_at === null)
      ? JSON.stringify({ revokedOrderId: notification.revokedOrderId,
        ...(purchase?.user_id != null && purchase.account_deleted_at === null ? {
          previousWillRenew: previous?.will_renew ?? null, previousProviderStatus: previous?.provider_status_raw ?? null,
          previousIsTrial: previous?.is_trial ?? null,
        } : {}),
      }) : null]);
  await executor.query(`SELECT event_id FROM billing.provider_events
    WHERE provider = 'google' AND event_id = $1 FOR UPDATE`, [notification.eventId]);
  await readGoogleNotification(executor, notification);
  // A retry may follow deletion or transfer; never restore a scrubbed payload.
  await executor.query(`UPDATE billing.provider_events SET user_id = $2, environment = $3
    WHERE provider = 'google' AND event_id = $1 AND processed_at IS NULL`,
  [notification.eventId, purchase?.user_id ?? null, purchase?.environment ?? null]);
}

// What the first attempt's stored row said, so a redelivery after a post-commit failure compares
// against it instead of against that attempt's own write. `isTrial` is null when no row was recorded.
export type GoogleNotificationPrevious = Readonly<{
  willRenew: boolean | null;
  providerStatus: string | null;
  isTrial: boolean | null;
}>;

export async function readGoogleNotificationPrevious(
  executor: DatabaseExecutor, eventId: string,
): Promise<GoogleNotificationPrevious> {
  const result = await executor.query<{
    previous_will_renew: boolean | null; previous_provider_status: string | null; previous_is_trial: boolean | null;
  }>(`
    SELECT (payload->>'previousWillRenew')::boolean AS previous_will_renew,
      payload->>'previousProviderStatus' AS previous_provider_status,
      (payload->>'previousIsTrial')::boolean AS previous_is_trial
    FROM billing.provider_events WHERE provider = 'google' AND event_id = $1`, [eventId]);
  const row = result.rows[0];
  return { willRenew: row?.previous_will_renew ?? null, providerStatus: row?.previous_provider_status ?? null,
    isTrial: row?.previous_is_trial ?? null };
}

export async function finishGoogleNotification(executor: DatabaseExecutor, eventId: string): Promise<void> {
  await executor.query(`UPDATE billing.provider_events SET processed_at = now(), processing_error = NULL
    WHERE provider = 'google' AND event_id = $1 AND processed_at IS NULL`, [eventId]);
}

export async function lockKnownGooglePurchase(
  executor: DatabaseExecutor, observed: StoredGooglePurchase,
): Promise<Readonly<{ purchase: StoredGooglePurchase; accounts: ReadonlyArray<GoogleAccount> }>> {
  await lockGooglePurchaseTokens(executor, [{
    purchaseToken: observed.provider_purchase_id, predecessorToken: observed.linked_from_purchase_id, state: null,
  }], observed.environment);
  const before = await readGooglePurchase(executor, observed.provider_purchase_id, observed.environment);
  const account = before?.user_id == null ? null : await lockGoogleAccount(executor, before.user_id);
  await executor.query("SELECT purchase_id FROM billing.purchases WHERE purchase_id = $1 FOR UPDATE",
    [observed.purchase_id]);
  const purchase = await readGooglePurchase(executor, observed.provider_purchase_id, observed.environment);
  if (purchase === null || purchase.user_id !== before?.user_id) {
    throw new GoogleBillingError("GOOGLE_OWNER_CHANGED", true, null,
      "Google purchase ownership changed during reconciliation. Retry.");
  }
  return { purchase, accounts: account === null ? [] : [account] };
}

export async function revokeGooglePurchase(
  executor: DatabaseExecutor, purchase: StoredGooglePurchase,
): Promise<StoredGooglePurchase> {
  const result = await executor.query<StoredGooglePurchase>(`UPDATE billing.purchases
    SET status = 'revoked', will_renew = false, is_trial = false, grace_until = NULL,
      google_reconcile_stopped_at = now(), updated_at = now()
    WHERE purchase_id = $1 RETURNING ${purchaseColumns}`, [purchase.purchase_id]);
  return result.rows[0];
}

export async function expireUnavailableGooglePurchase(
  executor: DatabaseExecutor, purchase: StoredGooglePurchase,
): Promise<StoredGooglePurchase> {
  const result = await executor.query<StoredGooglePurchase>(`UPDATE billing.purchases
    SET status = CASE WHEN status = 'revoked' THEN 'revoked' ELSE 'expired' END,
      will_renew = false, is_trial = false, grace_until = NULL,
      google_reconcile_stopped_at = now(), updated_at = now()
    WHERE purchase_id = $1 RETURNING ${purchaseColumns}`, [purchase.purchase_id]);
  return result.rows[0];
}
