import { z } from "zod";
import {
  recordTrialStartedAnalytics, recordPurchaseCompletedAnalytics,
  recordSubscriptionRevokedAnalytics, recordAutorenewDisabledAnalytics, recordAutorenewEnabledAnalytics,
  recordBillingIssueStartedAnalytics, recordSubscriptionRenewedAnalytics,
} from "../../productAnalytics/serverFacts/billingFacts";
import { unsafeTransaction } from "../../database/unsafe";
import { getDatabaseErrorFields } from "../../database/transient";
import { resolveEntitlementSnapshotForUser } from "../snapshot";
import { lockGoogleAccount, readGooglePurchase, type StoredGooglePurchase } from "./store";
import type { ProductAnalyticsSubscriptionRevokedReason } from "../../productAnalytics/catalog";
import type { GooglePurchaseState } from "./contracts";

export type GoogleCommittedTransition = Readonly<{
  previous: StoredGooglePurchase | null;
  purchase: StoredGooglePurchase;
  state: GooglePurchaseState | Readonly<{ basePlanId: null; verifiedAt: Date }>;
  eventId: string;
  revokedReason: ProductAnalyticsSubscriptionRevokedReason;
  receivedAt: Date;
  affectedUserIds: ReadonlyArray<string>;
}>;

function inBillingIssue(providerStatus: string | null): boolean {
  return providerStatus === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" || providerStatus === "SUBSCRIPTION_STATE_ON_HOLD";
}

export async function publishGoogleTransition(transition: GoogleCommittedTransition): Promise<void> {
  // Profile locks keep a concurrent erasure from finishing before these post-commit facts.
  await unsafeTransaction(async (executor) => {
    for (const userId of [...transition.affectedUserIds].sort((left, right) => left.localeCompare(right))) {
      const account = await lockGoogleAccount(executor, userId);
      if (account === null) continue;
      try {
        await resolveEntitlementSnapshotForUser(userId, account.accountKind, new Date());
      } catch (error) {
        const diagnostic = z.string().regex(/^[A-Z0-9_]{1,64}$/).safeParse(getDatabaseErrorFields(error).errorCode);
        console.warn(JSON.stringify({ event: "google_post_commit_snapshot_refresh_failed", userId,
          purchaseId: transition.purchase.purchase_id, environment: transition.purchase.environment,
          errorCode: diagnostic.success ? diagnostic.data : null }));
      }
      if (userId !== transition.purchase.user_id || transition.purchase.environment !== "production") continue;
      const current = await readGooglePurchase(executor, transition.purchase.provider_purchase_id, transition.purchase.environment);
      if (current === null || current.user_id !== userId || current.account_deleted_at !== null
        || current.invalidated_at !== null) continue;
      const { state, previous, purchase, receivedAt } = transition;
      const fact = { userId, purchaseId: purchase.purchase_id, tier: "premium" as const,
        provider: "google" as const, occurredAt: state.verifiedAt, receivedAt };
      if (purchase.status === "revoked") {
        await recordSubscriptionRevokedAnalytics({ ...fact, reason: transition.revokedReason });
      }
      if (state.basePlanId === null || current.status === "revoked" || !state.completed) continue;
      if (state.isTrial && state.deferredBasePlanId === null) {
        const trial = { ...fact, period: state.basePlanId, occurredAt: state.startedAt ?? state.verifiedAt };
        await recordTrialStartedAnalytics(trial);
      }
      if (state.paid && state.latestSuccessfulOrderId !== null) {
        const sale = { ...fact, kind: "subscription" as const, period: state.basePlanId,
          productId: state.productId, price: state.price };
        // A replacement gets a new purchase ID. Replay its renewals by order ID, even on first attachment.
        if (purchase.google_paid_predecessor_order_id === null) {
          await recordPurchaseCompletedAnalytics({ ...sale, resubscribeTransactionId: null });
        }
        const priorPaidOrderId = purchase.google_paid_predecessor_order_id ?? previous?.google_last_paid_order_id;
        if (priorPaidOrderId != null && priorPaidOrderId !== state.latestSuccessfulOrderId) {
          await recordSubscriptionRenewedAnalytics({ ...sale, renewalTransactionId: state.latestSuccessfulOrderId });
        }
      }
      if (previous?.will_renew === true && !purchase.will_renew) {
        await recordAutorenewDisabledAnalytics({ ...fact, providerEventId: transition.eventId,
          reason: state.autorenewDisabledReason, periodType: state.isTrial ? "trial" : "paid",
          surveyReason: state.cancellationSurveyReason });
      }
      if (previous?.will_renew === false && purchase.will_renew
        && (previous.status === "active" || previous.status === "in_grace")) {
        await recordAutorenewEnabledAnalytics({ ...fact, providerEventId: transition.eventId });
      }
      // Play may already report the base-price phase while the first post-trial charge is failing,
      // so the period that failed to renew is the one the stored row last described.
      if (previous !== null && !inBillingIssue(previous.provider_status_raw) && inBillingIssue(state.providerStatus)) {
        await recordBillingIssueStartedAnalytics({ ...fact, providerEventId: transition.eventId,
          periodType: previous.is_trial ? "trial" : "paid" });
      }
    }
  });
}
