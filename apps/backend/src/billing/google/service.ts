import { randomUUID } from "node:crypto";
import type { DatabaseExecutor } from "../../database";
import { unsafeTransaction } from "../../database/unsafe";
import {
  GoogleBillingError, GoogleExpiredSubscriptionLookup,
  type GooglePresenter, type GooglePurchaseState, type GoogleStylesState,
} from "./contracts";
import { GoogleProvider } from "./provider";
import { GoogleStylesPendingRefund, syncGoogleStyles } from "./styles";
import { nativeStylesProductId } from "../oneTime/store";
import {
  googleAccountId, googlePredecessorToken, lockGooglePurchaseOwners, lockGooglePurchaseTokens,
  resolveGooglePurchaseEvidence, type LockedGooglePurchase,
  persistGooglePurchase, readGooglePurchase, type GooglePurchaseLink,
  readGoogleNotification, recordGoogleNotification, readGooglePurchaseByToken,
  lockKnownGooglePurchase, revokeGooglePurchase,
  readGoogleNotificationPrevious, expireUnavailableGooglePurchase, type StoredGooglePurchase,
} from "./store";
import { publishGoogleTransition, type GoogleCommittedTransition } from "./facts";
import type { GoogleNotification } from "./notifications";
import type { ProductAnalyticsSubscriptionRevokedReason } from "../../productAnalytics/catalog";

export type GoogleBillingService = Readonly<{
  getOrCreateAccountId: (userId: string) => Promise<Readonly<{ obfuscatedAccountId: string }>>;
  attachPurchase: (userId: string, purchaseToken: string) => Promise<Readonly<{ attached: true }>>;
  reconcilePurchase: (purchaseToken: string) => Promise<Readonly<{ attached: true }>>;
  verifyStylesPurchase: (purchaseToken: string, presenter: GooglePresenter | null) => Promise<Readonly<{ attached: true }>>;
}>;

async function readGooglePredecessor(
  provider: GoogleProvider, token: string, environment: GooglePurchaseState["environment"],
): Promise<GooglePurchaseState | null> {
  let verified: GooglePurchaseState;
  try {
    verified = await provider.currentState(token);
  } catch (error) {
    if (!(error instanceof GoogleBillingError)) throw error;
    // A missing predecessor proves nothing about the successor's expiry.
    if (error.code === "GOOGLE_PROVIDER_FAILED" && (error.httpStatus === 404 || error.httpStatus === 410)) {
      console.info(JSON.stringify({ event: "google_predecessor_unavailable", environment, httpStatus: error.httpStatus }));
      return null;
    }
    throw new GoogleBillingError("GOOGLE_PREDECESSOR_FAILED", true, error.httpStatus,
      `Google predecessor verification failed (${error.code}). ${error.message}`);
  }
  if (verified.environment !== environment) {
    throw new GoogleBillingError("GOOGLE_LINEAGE_ENVIRONMENT_MISMATCH", false, null,
      "Google predecessor belongs to a different purchase environment.");
  }
  return verified;
}

async function discoverGoogleLineage(
  provider: GoogleProvider, state: GooglePurchaseState,
): Promise<ReadonlyArray<GooglePurchaseLink>> {
  return unsafeTransaction(async (executor) => {
    const links: Array<GooglePurchaseLink> = [];
    let token: string | null = state.purchaseToken;
    while (token !== null) {
      if (links.length >= 32 || links.some((link) => link.purchaseToken === token)) {
        throw new GoogleBillingError("GOOGLE_LINEAGE_INVALID", false, null,
          "Google purchase lineage is cyclic or exceeds 32 purchases. Contact support.");
      }
      const stored = await readGooglePurchase(executor, token, state.environment);
      const missingLink: boolean = state.completed && state.deferredBasePlanId !== null && token === state.linkedPurchaseToken
        && stored?.premium_terms_at == null && stored?.linked_from_purchase_id == null;
      const verified: GooglePurchaseState | null = token === state.purchaseToken ? state
        : stored === null || missingLink ? await readGooglePredecessor(provider, token, state.environment) : null;
      const providerLink: string | null = verified === null ? null : googlePredecessorToken(verified);
      if (providerLink !== null && stored?.linked_from_purchase_id != null
        && providerLink !== stored.linked_from_purchase_id) {
        throw new GoogleBillingError("GOOGLE_LINEAGE_INVALID", false, null,
          "Google purchase predecessor conflicts with its stored lineage. Contact support.");
      }
      const predecessorToken: string | null = providerLink ?? stored?.linked_from_purchase_id ?? null;
      links.push({ purchaseToken: token, predecessorToken, state: verified });
      token = predecessorToken;
    }
    return links;
  });
}

async function verifyDeferredPredecessor(
  provider: GoogleProvider, state: GooglePurchaseState, lineage: ReadonlyArray<GooglePurchaseLink>,
  locked: LockedGooglePurchase,
): Promise<ReadonlyArray<GooglePurchaseLink>> {
  const link = lineage[1];
  const stored = locked.ancestors[0];
  if (link === undefined || (stored === null && link.state === null)
    || resolveGooglePurchaseEvidence(state, locked, stored) !== null) return lineage;
  const verified = await readGooglePredecessor(provider, link.purchaseToken, state.environment);
  const predecessor = verified === null ? null : googlePredecessorToken(verified);
  if (predecessor !== null && predecessor !== link.predecessorToken) {
    throw new GoogleBillingError("GOOGLE_LINEAGE_CHANGED", true, null,
      "Google purchase lineage changed during verification. Retry the same purchase.");
  }
  const current = verified?.completed && verified.basePlanId === state.basePlanId ? verified : null;
  return [lineage[0], { ...link, state: current }, ...lineage.slice(2)];
}

type GoogleVerifiedTransition = GoogleCommittedTransition & Readonly<{ state: GooglePurchaseState }>;

async function commitGoogleCurrentState(
  provider: GoogleProvider, purchaseToken: string, presentingUserId: string | null,
  notification: GoogleNotification | null,
): Promise<GoogleVerifiedTransition | null> {
  const receivedAt = new Date();
  const observed = await provider.currentState(purchaseToken);
  const lineage = await discoverGoogleLineage(provider, observed);
  const transition = await unsafeTransaction(async (executor): Promise<GoogleVerifiedTransition | null> => {
    await lockGooglePurchaseTokens(executor, lineage, observed.environment);
    if (notification !== null && await readGoogleNotification(executor, notification)) return null;
    const latest = await provider.currentState(purchaseToken);
    // A voided renewal must match the current successful order, never an older period.
    const terminal = notification?.kind === "revoked" || (notification?.kind === "voided"
      && notification.revokedOrderId === latest.latestSuccessfulOrderId);
    const state = terminal ? { ...latest, status: "revoked" as const, willRenew: false, paid: false,
      isTrial: false, graceUntil: null } : latest;
    const predecessor = googlePredecessorToken(state);
    if (state.environment !== observed.environment
      || (predecessor !== null && predecessor !== lineage[0].predecessorToken)) {
      throw new GoogleBillingError("GOOGLE_LINEAGE_CHANGED", true, null,
        "Google purchase lineage changed during verification. Retry the same purchase.");
    }
    // Preserve the pre-acknowledgement context if another verified acknowledgement removed it.
    const attributedState = { ...state, linkedPurchaseToken: state.linkedPurchaseToken ?? observed.linkedPurchaseToken,
      outOfAppPurchaseContext: state.outOfAppPurchaseContext ?? observed.outOfAppPurchaseContext };
    const locked = await lockGooglePurchaseOwners(executor, attributedState, lineage, presentingUserId);
    const verifiedLineage = await verifyDeferredPredecessor(provider, attributedState, lineage, locked);
    const purchase = await persistGooglePurchase(executor, attributedState, verifiedLineage, locked, presentingUserId);
    let previous = locked.previous;
    if (notification !== null) {
      await recordGoogleNotification(executor, notification, purchase, previous);
      const recorded = await readGoogleNotificationPrevious(executor, notification.eventId);
      if (previous !== null && recorded.willRenew !== null) previous = { ...previous, will_renew: recorded.willRenew };
      if (previous !== null && recorded.isTrial !== null) {
        previous = { ...previous, is_trial: recorded.isTrial, provider_status_raw: recorded.providerStatus };
      }
    }
    return { previous, purchase, state: attributedState, receivedAt,
      eventId: notification?.eventId ?? randomUUID(), revokedReason: terminal ? notificationRevokedReason(notification) : "unknown",
      affectedUserIds: locked.accounts.map((account) => account.userId) };
  });
  if (transition === null) return null;
  console.info(JSON.stringify({ event: "google_purchase_persisted", purchaseId: transition.purchase.purchase_id,
    environment: transition.state.environment, status: transition.purchase.status,
    outcome: transition.purchase.invalidated_at !== null ? "superseded"
      : transition.purchase.account_deleted_at !== null ? "deleted_owner"
        : transition.purchase.user_id === null ? "unowned" : "attached",
    intent: presentingUserId === null ? "passive" : "explicit" }));
  return transition;
}

export async function persistGoogleCurrentState(
  provider: GoogleProvider, purchaseToken: string, presentingUserId: string | null,
): Promise<GoogleVerifiedTransition> {
  const transition = await commitGoogleCurrentState(provider, purchaseToken, presentingUserId, null);
  if (transition === null) {
    throw new GoogleBillingError("GOOGLE_TRANSITION_MISSING", true, null, "Google purchase was not persisted.");
  }
  await publishGoogleTransition(transition);
  return transition;
}

export async function persistGoogleNotification(
  provider: GoogleProvider, notification: GoogleNotification,
): Promise<GoogleCommittedTransition | null> {
  if (notification.purchaseToken === null) {
    throw new GoogleBillingError("GOOGLE_NOTIFICATION_TOKEN_MISSING", false, null,
      "Purchase notification requires a token.");
  }
  return commitGoogleCurrentState(provider, notification.purchaseToken, null, notification);
}

async function readLockedGooglePurchaseByToken(
  executor: DatabaseExecutor, purchaseToken: string,
): Promise<StoredGooglePurchase | null> {
  // Without a fresh environment, an insert on either side could change an absent or unique match.
  const link = { purchaseToken, predecessorToken: null, state: null };
  await lockGooglePurchaseTokens(executor, [link], "production");
  await lockGooglePurchaseTokens(executor, [link], "sandbox");
  return readGooglePurchaseByToken(executor, purchaseToken);
}

async function lockKnownSubscription(
  executor: DatabaseExecutor, purchaseToken: string,
): Promise<Awaited<ReturnType<typeof lockKnownGooglePurchase>> | "absent" | null> {
  const observed = await readLockedGooglePurchaseByToken(executor, purchaseToken);
  if (observed === null) return "absent";
  // Token-only subscription fallbacks have no fresh product proof and cannot settle an INAPP row.
  const subscription = await executor.query(
    "SELECT 1 FROM billing.purchases WHERE purchase_id = $1 AND kind = 'subscription' AND tier = 'premium'", [observed.purchase_id]);
  return subscription.rowCount === 1 ? lockKnownGooglePurchase(executor, observed) : null;
}

export async function revokeKnownGoogleNotification(
  notification: GoogleNotification,
): Promise<GoogleCommittedTransition | null> {
  const purchaseToken = notification.purchaseToken;
  if (purchaseToken === null || (notification.kind !== "revoked" && notification.kind !== "voided")) return null;
  return unsafeTransaction(async (executor) => {
    const locked = await lockKnownSubscription(executor, purchaseToken);
    if (locked === null || locked === "absent") return null;
    if (await readGoogleNotification(executor, notification)) return null;
    if (notification.kind === "voided" && notification.revokedOrderId !== locked.purchase.google_latest_order_id) return null;
    const purchase = await revokeGooglePurchase(executor, locked.purchase);
    await recordGoogleNotification(executor, notification, purchase, locked.purchase);
    // Only terminal denial is reconstructed from the correlated token; no provider access,
    // trial, payment, or renewal state is inferred from notification delivery.
    return storedTerminalTransition(locked.purchase, purchase, notification.occurredAt, notification.eventId,
      notificationRevokedReason(notification), locked.accounts.map((account) => account.userId));
  });
}

export async function settleUnavailableGoogleToken(
  purchaseToken: string, failedAt: Date, httpStatus: number, notification: GoogleNotification | null,
): Promise<GoogleCommittedTransition | "absent" | null> {
  return unsafeTransaction(async (executor) => {
    const locked = await lockKnownSubscription(executor, purchaseToken);
    if (locked === null || locked === "absent") return locked;
    const previous = locked.purchase;
    if (previous.google_verified_at !== null && previous.google_verified_at.getTime() >= failedAt.getTime()) return null;
    const lookupExpired = previous.until !== null && previous.until.getTime() < failedAt.getTime() - 60 * 86_400_000;
    if (httpStatus !== 410 && !(httpStatus === 404 && lookupExpired)) return null;
    const purchase = await expireUnavailableGooglePurchase(executor, previous);
    if (notification !== null) await recordGoogleNotification(executor, notification, purchase, previous);
    return storedTerminalTransition(previous, purchase, failedAt, notification?.eventId ?? randomUUID(),
      "unknown", locked.accounts.map((account) => account.userId));
  });
}

// A voided order is a refund: Play's voided notification names no chargeback, and an RTDN revoke no cause.
function notificationRevokedReason(notification: GoogleNotification | null): ProductAnalyticsSubscriptionRevokedReason {
  return notification?.kind === "voided" ? "refund" : "unknown";
}

function storedTerminalTransition(
  previous: StoredGooglePurchase, purchase: StoredGooglePurchase, occurredAt: Date, eventId: string,
  revokedReason: ProductAnalyticsSubscriptionRevokedReason, affectedUserIds: ReadonlyArray<string>,
): GoogleCommittedTransition {
  const state = { basePlanId: null, verifiedAt: occurredAt };
  return { previous, purchase, state, eventId, revokedReason, receivedAt: new Date(), affectedUserIds };
}

export async function acknowledgeGoogleTransition(
  provider: GoogleProvider, transition: GoogleCommittedTransition,
): Promise<void> {
  if (transition.state.basePlanId === null || !transition.state.completed || transition.purchase.status === "revoked"
    || transition.purchase.invalidated_at !== null || transition.state.acknowledgementState !== "pending") return;
  try {
    await provider.acknowledge(transition.state.purchaseToken);
    await unsafeTransaction(async (executor) => {
      const locked = await lockKnownGooglePurchase(executor, transition.purchase);
      await executor.query(`UPDATE billing.purchases SET google_acknowledgement_state = 'acknowledged'
        WHERE purchase_id = $1`, [locked.purchase.purchase_id]);
    });
    console.info(JSON.stringify({ event: "google_purchase_acknowledged", purchaseId: transition.purchase.purchase_id,
      environment: transition.state.environment }));
  } catch (error) {
    console.warn(JSON.stringify({ event: "google_purchase_acknowledgement_failed",
      purchaseId: transition.purchase.purchase_id, environment: transition.state.environment,
      errorCode: error instanceof GoogleBillingError ? error.code : "GOOGLE_ACKNOWLEDGEMENT_FAILED" }));
    throw error;
  }
}

async function verifyAndAcknowledge(
  provider: GoogleProvider, purchaseToken: string, presentingUserId: string | null,
): Promise<Readonly<{ attached: true }>> {
  const lookupStartedAt = new Date();
  let transition: GoogleVerifiedTransition;
  try {
    transition = await persistGoogleCurrentState(provider, purchaseToken, presentingUserId);
  } catch (error) {
    if (!(error instanceof GoogleExpiredSubscriptionLookup)) throw error;
    const expired = await settleUnavailableGoogleToken(purchaseToken, lookupStartedAt, 410, null);
    if (expired === null) throw error;
    if (expired !== "absent") await publishGoogleTransition(expired);
    throw new GoogleBillingError("GOOGLE_SUBSCRIPTION_EXPIRED", false, 410,
      "Google Play confirmed this subscription has expired.");
  }
  if (!transition.state.completed) {
    throw new GoogleBillingError("GOOGLE_PURCHASE_INCOMPLETE", false, null,
      "Google purchase is pending or its initial payment was canceled. Complete payment in Google Play.");
  }
  if (transition.state.providerStatus === "SUBSCRIPTION_STATE_EXPIRED" && transition.state.until !== null
    && transition.state.until.getTime() <= transition.state.verifiedAt.getTime()) {
    throw new GoogleBillingError("GOOGLE_SUBSCRIPTION_EXPIRED", false, null,
      "Google Play confirmed this subscription has expired.");
  }
  await acknowledgeGoogleTransition(provider, transition);
  return { attached: true };
}

async function hasVerifiedStylesRevocation(purchaseToken: string, observed: GoogleStylesState | null): Promise<boolean> {
  return unsafeTransaction(async (executor) => {
    let purchase: StoredGooglePurchase | null;
    try {
      purchase = await readLockedGooglePurchaseByToken(executor, purchaseToken);
    } catch (error) {
      if (error instanceof GoogleBillingError && error.code === "GOOGLE_TOKEN_ENVIRONMENT_AMBIGUOUS") return false;
      throw error;
    }
    if (purchase?.status !== "revoked" || purchase.invalidated_at !== null || purchase.google_verified_at === null
      || purchase.google_latest_order_id === null) return false;
    if (observed !== null && (observed.providerStatus === "PENDING" || observed.purchaseToken !== purchaseToken
      || observed.environment !== purchase.environment
      || (observed.orderId !== null && observed.orderId !== purchase.google_latest_order_id))) return false;
    const evidence = await executor.query(`SELECT 1 FROM billing.purchases
      WHERE purchase_id = $1 AND kind = 'one_time' AND tier = 'styles'
        AND one_time_evidence->>'productId' = $2 AND jsonb_typeof(one_time_evidence->'revocation') = 'object'
        AND ($3::timestamptz IS NULL OR (one_time_evidence->>'purchasedAt')::timestamptz = $3)`,
    [purchase.purchase_id, nativeStylesProductId, observed?.purchasedAt ?? null]);
    return evidence.rowCount === 1;
  });
}

export function createGoogleBillingService(): GoogleBillingService {
  const provider = new GoogleProvider();
  return {
    async getOrCreateAccountId(userId) {
      return { obfuscatedAccountId: await unsafeTransaction((executor) => googleAccountId(executor, userId)) };
    },
    async attachPurchase(userId, purchaseToken) {
      return verifyAndAcknowledge(provider, purchaseToken, userId);
    },
    async reconcilePurchase(purchaseToken) {
      return verifyAndAcknowledge(provider, purchaseToken, null);
    },
    async verifyStylesPurchase(purchaseToken, presenter) {
      let observed: GoogleStylesState | null = null;
      try {
        observed = await provider.currentStylesState(purchaseToken);
        const transition = await syncGoogleStyles(provider, purchaseToken, { presenter, observed });
        if (transition?.purchase.status === "active") return { attached: true };
      } catch (error) {
        const pendingRefund = error instanceof GoogleStylesPendingRefund && error.matches(observed);
        if (!(error instanceof GoogleBillingError) || (error.code !== "GOOGLE_PROVIDER_FAILED" && !pendingRefund)
          || !await hasVerifiedStylesRevocation(purchaseToken, observed)) throw error;
      }
      throw new GoogleBillingError("GOOGLE_STYLES_REVOKED", false, null,
        "Google Play confirmed this Styles purchase was canceled or revoked.");
    },
  };
}
