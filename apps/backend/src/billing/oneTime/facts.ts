import type { DatabaseExecutor } from "../../database";
import { getDatabaseErrorFields } from "../../database/transient";
import { unsafeTransaction } from "../../database/unsafe";
import {
  recordOneTimePurchaseRevokedAnalytics, recordPurchaseCompletedAnalytics,
} from "../../productAnalytics/serverFacts/billingFacts";
import { resolveBillingOwnerInExecutor } from "../identity";
import type { AccountKind } from "../limits";
import { refreshEntitlementSnapshotInExecutor } from "../snapshot";
import {
  lockOneTimeAccountInExecutor, lockOneTimeOwnersInExecutor, OneTimePurchaseError,
  readOneTimeEvidenceInExecutor, type OneTimeCommittedTransition,
} from "./store";

type LiveAccount = Readonly<{ userId: string; accountKind: AccountKind }>;

async function publishPurchaseFacts(
  executor: DatabaseExecutor, transition: OneTimeCommittedTransition, originalBuyerId: string,
): Promise<void> {
  const { purchase, provider, environment } = transition;
  const purchaseId = purchase.purchase_id;
  const [canonicalBuyer] = await lockOneTimeOwnersInExecutor(executor, [originalBuyerId]);
  const accountKind = await lockOneTimeAccountInExecutor(executor, canonicalBuyer);
  const { buyerId, buyerDeletedAt, receivedAt, evidence } = await readOneTimeEvidenceInExecutor(executor, purchaseId);
  const userId = buyerDeletedAt === null ? await resolveBillingOwnerInExecutor(executor, buyerId) : buyerId;
  if (buyerDeletedAt === null && (accountKind === null || userId !== canonicalBuyer)) {
    throw new OneTimePurchaseError(true, "Cannot confirm the active styles buyer. Resolve the identity before publishing.");
  }
  const fact = {
    userId, purchaseId, tier: "styles", provider, environment, productId: evidence.productId,
    identityState: buyerDeletedAt === null ? undefined : "anonymized",
  } as const;
  await recordPurchaseCompletedAnalytics({ ...fact, occurredAt: evidence.purchasedAt, receivedAt,
    kind: "one_time", period: null, resubscribeTransactionId: null, price: evidence.price });
  if (evidence.revocation !== null) {
    await recordOneTimePurchaseRevokedAnalytics({ ...fact, ...evidence.revocation });
  }
}

async function lockAffectedAccount(
  executor: DatabaseExecutor, purchaseId: string, originalUserId: string,
): Promise<LiveAccount | null> {
  const [userId] = await lockOneTimeOwnersInExecutor(executor, [originalUserId]);
  const accountKind = await lockOneTimeAccountInExecutor(executor, userId);
  if (accountKind === null) return null;
  // Erasure removes the guest's billing identity even if its profile survives. A prior holder
  // can be more than one transfer behind by the time this refresh runs.
  const current = await executor.query(`SELECT 1 FROM billing.purchases
    WHERE purchase_id = $1 AND ((user_id = $2 AND account_deleted_at IS NULL) OR previous_user_id = $2
      OR EXISTS (SELECT 1 FROM billing.user_billing_state
        WHERE user_id = $2 AND account_deleted_at IS NULL AND ever_purchased_at IS NOT NULL))`,
  [purchaseId, userId]);
  return current.rowCount === 1 ? { userId, accountKind } : null;
}

// Call only after the provider transaction commits. The purchase ID deduplicates retries and Restore.
export async function publishOneTimeTransition(transition: OneTimeCommittedTransition): Promise<void> {
  const { purchase, previousUserId, provider, environment } = transition;
  const purchaseId = purchase.purchase_id;
  const buyer = purchase.one_time_buyer_id;
  if (environment === "production" && buyer !== null) {
    try {
      await unsafeTransaction((executor) => publishPurchaseFacts(executor, transition, buyer));
    } catch (error) {
      console.warn(JSON.stringify({ event: "one_time_post_commit_facts_failed",
        purchaseId, provider, environment, ...getDatabaseErrorFields(error) }));
    }
  }
  const refreshed = new Set<string>();
  for (const id of new Set([previousUserId, purchase.account_deleted_at === null ? purchase.user_id : null])) {
    if (id === null) continue;
    try {
      const refresh = await unsafeTransaction(async (executor) => {
        const account = await lockAffectedAccount(executor, purchaseId, id);
        if (account === null || refreshed.has(account.userId)) return null;
        const publishChange = await refreshEntitlementSnapshotInExecutor(
          executor, account.userId, account.accountKind, new Date());
        return { userId: account.userId, publishChange };
      });
      if (refresh === null) continue;
      const { userId, publishChange } = refresh;
      refreshed.add(userId);
      if (publishChange !== null) {
        // Deletion may have won the interval between snapshot commit and publication.
        await unsafeTransaction(async (executor) => {
          const current = await lockAffectedAccount(executor, purchaseId, userId);
          if (current?.userId === userId) await publishChange();
        });
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: "one_time_post_commit_snapshot_refresh_failed",
        userId: id, purchaseId, provider, environment, ...getDatabaseErrorFields(error) }));
    }
  }
}
