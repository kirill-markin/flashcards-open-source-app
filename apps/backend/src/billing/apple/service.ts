import { z } from "zod";
import { getDatabaseErrorFields } from "../../database/transient";
import { unsafeTransaction } from "../../database/unsafe";
import { persistAppleTransactionInExecutor } from "../history/apple";
import { usesAnnualPremiumTerms } from "../limits";
import { publishOneTimeTransition } from "../oneTime/facts";
import {
  nativeStylesProductId, OneTimePurchaseError, persistOneTimePurchaseInExecutor, type OneTimeCommittedTransition,
} from "../oneTime/store";
import { AppleProvider } from "./provider";
import {
  AppleBillingError, applePremiumProductId, type AppleSigningSecret, type AppleTransactionIdentity, type AppleNotification,
  type ApplePresenter, type ApplePurchaseState, type AppleStylesIdentity,
} from "./contracts";
import {
  accountToken, lockPurchase, recordNotification, persistPurchase, finishNotification, readStylesPurchase,
  readStylesCharge, recordStylesNotification, stylesNotificationProcessed, type StoredApplePurchase,
} from "./store";
import { publishCommittedTransition, type AppleCommittedTransition } from "./facts";

export type AppleBillingService = Readonly<{
  getOrCreateAccountToken: (userId: string) => Promise<Readonly<{ appAccountToken: string }>>;
  attachTransaction: (presenter: ApplePresenter, signedTransaction: string) => Promise<Readonly<{ attached: true }>>;
  reconcileTransaction: (signedTransaction: string) => Promise<Readonly<{ attached: true }>>;
  processNotification: (signedPayload: string) => Promise<void>;
}>;

async function persistStyles(
  provider: AppleProvider, identity: AppleStylesIdentity, presenter: ApplePresenter | null,
  notification: AppleNotification | null,
): Promise<void> {
  const key = { provider: "apple", environment: identity.environment, providerPurchaseId: identity.originalTransactionId } as const;
  if (notification !== null) {
    await unsafeTransaction((executor) => recordStylesNotification(executor, notification, identity));
  }
  let transition: OneTimeCommittedTransition | null;
  try {
    transition = await unsafeTransaction(async (executor) => {
      const result = await persistOneTimePurchaseInExecutor(executor, key, notification, async () => {
        if (notification !== null && await stylesNotificationProcessed(executor, notification.eventId)) return null;
        const state = await provider.currentStylesPurchase(identity, presenter, notification);
        if (state === null) {
          if (notification !== null) return null;
          throw new AppleBillingError("APPLE_PURCHASE_UNPAID", false, "Apple did not confirm an individually purchased styles transaction.");
        }
        if (state.status === "revoked" && state.fullRefund && state.price === null) {
          const refund = await readStylesCharge(executor, identity);
          if (refund !== null) return { ...state, revocation: { ...state.revocation, refund } };
        }
        if (state.price === null && await readStylesPurchase(executor, identity) === null) {
          throw new AppleBillingError("APPLE_PRICE_UNAVAILABLE", true, "Apple revoked styles without a known original charge. Retry.");
        }
        if (state.status === "refund_reversed" && notification !== null) {
          const previous = await readStylesPurchase(executor, identity);
          if (previous?.revoked_at != null && previous.revoked_at >= notification.occurredAt) return null;
        }
        return state;
      });
      if (notification !== null) await finishNotification(executor, notification.eventId);
      return result;
    });
  } catch (error) {
    if (notification !== null) {
      const sqlState = z.string().regex(/^[A-Z0-9]{5}$/).safeParse(getDatabaseErrorFields(error).sqlState);
      const diagnostic = error instanceof AppleBillingError ? error.code
        : error instanceof OneTimePurchaseError ? "APPLE_STYLES_PURCHASE_FAILED"
          : sqlState.success ? sqlState.data : "APPLE_PERSISTENCE_FAILED";
      await unsafeTransaction((executor) => executor.query(`UPDATE billing.provider_events SET processing_error = $2
        WHERE provider = 'apple' AND event_id = $1 AND processed_at IS NULL`, [notification.eventId, diagnostic]));
    }
    throw error;
  }
  if (transition !== null) await publishOneTimeTransition(transition);
}

// Apple can reuse an original transaction ID for a new purchase after a lapse.
async function applePremiumTermsAt(
  provider: AppleProvider, state: ApplePurchaseState, previous: StoredApplePurchase | null,
): Promise<Date> {
  if (state.productId !== applePremiumProductId.enum.monthly || state.transactionReason === "PURCHASE"
    || state.transactionId === state.originalTransactionId) {
    return state.purchasedAt;
  }
  if (state.transactionReason === "RENEWAL" && previous?.until != null
    && previous.until >= state.purchasedAt && (previous.status === "active" || previous.status === "in_grace")) {
    return previous.terms_at;
  }
  if (state.environment === "sandbox" || !usesAnnualPremiumTerms(state.environment, state.purchasedAt)
    || state.status === "expired" || state.status === "revoked") return state.purchasedAt;

  // A restore can skip the transaction that restarted service. Only verified history can
  // distinguish that case from missed renewals. Apple's recentSubscriptionStartDate ignores short lapses.
  let revision: string | null = null;
  let latestPurchase: Date | null = null;
  let unknownAfterCutover = false;
  let foundCurrent = false;
  const to = new Date();
  do {
    const page = await provider.transactionHistoryPage(state.environment, state.originalTransactionId, revision, new Date(0), to);
    for (const transaction of page.transactions) {
      if (transaction.originalTransactionId !== state.originalTransactionId
        || transaction.purchaseDate > state.purchasedAt.getTime()) continue;
      if (transaction.transactionId === state.transactionId) foundCurrent = true;
      const purchasedAt = new Date(transaction.purchaseDate);
      if (transaction.productId !== applePremiumProductId.enum.monthly || transaction.transactionReason === "PURCHASE"
        || transaction.transactionId === state.originalTransactionId) {
        if (latestPurchase === null || purchasedAt > latestPurchase) latestPurchase = purchasedAt;
      } else if (transaction.transactionReason !== "RENEWAL" && usesAnnualPremiumTerms(state.environment, purchasedAt)) {
        unknownAfterCutover = true;
      }
    }
    revision = page.hasMore ? page.revision : null;
  } while (revision !== null);
  if (!foundCurrent || latestPurchase === null
    || (unknownAfterCutover && !usesAnnualPremiumTerms(state.environment, latestPurchase))) {
    throw new AppleBillingError("APPLE_HISTORY_INCOMPLETE", true,
      "Apple did not confirm the purchase that began this subscription. Retry verification.");
  }
  return latestPurchase;
}

async function persistCurrentState(
  provider: AppleProvider, identity: AppleTransactionIdentity, presenter: ApplePresenter | null,
  notification: AppleNotification | null,
): Promise<void> {
  if (identity.productId === nativeStylesProductId) return persistStyles(provider, identity, presenter, notification);
  const presentingUserId = presenter?.userId ?? null;
  const receivedAt = new Date();
  const outcome = await unsafeTransaction(async (executor): Promise<AppleCommittedTransition | AppleBillingError | null> => {
    const { previous, accounts, ownerUserId } = await lockPurchase(executor, identity, presentingUserId);
    if (notification !== null && await recordNotification(executor, notification, previous, accounts, ownerUserId)) return null;
    if (notification?.historyTransaction !== undefined) {
      await persistAppleTransactionInExecutor(executor, notification.historyTransaction,
        { environment: notification.environment, observedAt: notification.occurredAt });
    }
    // The fetch belongs inside the original-transaction lock, never before it.
    await executor.query("SAVEPOINT apple_purchase", []);
    try {
      const state = await provider.currentState(identity);
      const termsAt = await applePremiumTermsAt(provider, state, previous);
      const purchase = await persistPurchase(executor, state, termsAt,
        presentingUserId ?? (previous?.user_id == null ? ownerUserId : null), previous, accounts);
      if (notification !== null) await finishNotification(executor, notification.eventId);
      return { previous, purchase, state, receivedAt,
        eventId: notification?.eventId ?? `${state.environment}:${state.transactionId}:${state.signedAt.toISOString()}`,
        affectedUserIds: accounts.map((account) => account.userId) };
    } catch (error) {
      await executor.query("ROLLBACK TO SAVEPOINT apple_purchase", []);
      if (notification === null) throw error;
      const databaseCode = z.object({ code: z.string().regex(/^[A-Z0-9]{5}$/) }).safeParse(error);
      const diagnostic = error instanceof AppleBillingError ? error.message
        : `Apple purchase persistence failed (${databaseCode.success ? databaseCode.data.code : "database boundary error"}); retry delivery.`;
      await executor.query(`UPDATE billing.provider_events SET processing_error = $2
        WHERE provider = 'apple' AND event_id = $1`, [notification.eventId, diagnostic]);
      if (error instanceof AppleBillingError) return error;
      return new AppleBillingError("APPLE_PERSISTENCE_FAILED", true, diagnostic);
    }
  });
  if (outcome instanceof AppleBillingError) throw outcome;
  if (outcome !== null) await publishCommittedTransition(outcome);
}

export function createAppleBillingService(loadSecret: () => Promise<AppleSigningSecret>): AppleBillingService {
  // Instantiating or importing this service never reads secrets or constructs SDK clients.
  const provider = async (): Promise<AppleProvider> => new AppleProvider(await loadSecret());
  return {
    async getOrCreateAccountToken(userId) {
      return { appAccountToken: await unsafeTransaction((executor) => accountToken(executor, userId)) };
    },
    async attachTransaction(presenter, signedTransaction) {
      const apple = await provider();
      const identity = await apple.verifyTransaction(signedTransaction);
      await persistCurrentState(apple, identity, presenter, null);
      return { attached: true };
    },
    async reconcileTransaction(signedTransaction) {
      const apple = await provider();
      const identity = await apple.verifyTransaction(signedTransaction);
      await persistCurrentState(apple, identity, null, null);
      return { attached: true };
    },
    async processNotification(signedPayload) {
      const apple = await provider();
      const notification = await apple.verifyNotification(signedPayload);
      if (notification.identity === null) {
        await unsafeTransaction(async (executor) => {
          if (!await recordNotification(executor, notification, null, [], null)) {
            await finishNotification(executor, notification.eventId);
          }
        });
        return;
      }
      await persistCurrentState(apple, notification.identity, null, notification);
    },
  };
}
