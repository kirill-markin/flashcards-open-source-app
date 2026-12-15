import { isCardEligibleForReview } from "../../../appData/domain";
import { deriveDueAtMillis } from "../../../appData/domain/dueAt";
import type { Card } from "../../../types";
import {
  closeDatabaseAfter,
  runReadwrite,
  type CanonicalCardStatus,
  type DatabaseStores,
  type StoredCard,
} from "../../core/database";
import { requestReviewDeferral, reviewModeScope } from "../../reviews/reviewModes";
import {
  compareCardOutboxRecords,
  isCardUpsertOutboxRecord,
  isPendingReviewDeferral,
  isScheduleRelevantCardOutboxRecord,
  requestWorkspaceOutboxRecords,
  type CardUpsertOutboxRecord,
  type PersistedOutboxRecord,
} from "../../sync/outbox";
import { requestStoredCard } from "../cards";
import { withSyncCacheOwner, type SyncCacheOwner } from "../../sync/cloudSettings";

export type CardStatusChanges = Readonly<{
  didApplyRemoteChanges: boolean;
  didChangeReviewSchedule: boolean;
}>;

export type CardStatusReceiptRecovery = ReadonlyMap<string, ReadonlySet<string>>;

export type CanonicalReceiptRecovery = Readonly<{
  cards: CardStatusReceiptRecovery;
  decks: ReadonlyMap<string, ReadonlySet<string>>;
}>;

export function indexPendingCardWrites(
  records: ReadonlyArray<PersistedOutboxRecord>,
): ReadonlyMap<string, ReadonlyArray<CardUpsertOutboxRecord>> {
  const writes = new Map<string, Array<CardUpsertOutboxRecord>>();
  for (const record of records.filter(isCardUpsertOutboxRecord).sort(compareCardOutboxRecords)) {
    const cardId = record.operation.entityId;
    const previous = writes.get(cardId);
    if (previous === undefined) {
      writes.set(cardId, [record]);
    } else {
      previous.push(record);
    }
  }
  return writes;
}

export function canonicalCardStatus(card: Card, hotChangeId: number): CanonicalCardStatus {
  return { status: card.status, deletedAt: card.deletedAt, hotChangeId };
}

export function visibleCardStatus(
  canonical: CanonicalCardStatus,
  statusWrite: CardUpsertOutboxRecord | undefined,
): Card["status"] {
  return (canonical.deletedAt === null ? statusWrite?.operation.payload.status : undefined) ?? canonical.status;
}

export function overlayPendingCardStatus(
  card: Card,
  canonical: CanonicalCardStatus,
  statusWrite: CardUpsertOutboxRecord | undefined,
): Card {
  const explicitStatus = canonical.deletedAt === null ? statusWrite?.operation.payload : undefined;
  const status = visibleCardStatus(canonical, statusWrite);
  const demo = card.metadata.onboardingDemo;
  const metadata = demo !== undefined && !demo.wasEdited && explicitStatus?.metadata?.onboardingDemo?.wasEdited === true
    ? { ...card.metadata, onboardingDemo: { ...demo, wasEdited: true } }
    : card.metadata;
  return { ...card, status, deletedAt: canonical.deletedAt, metadata };
}

export function reconcilePendingCardWrites(
  outbox: IDBObjectStore,
  records: ReadonlyArray<CardUpsertOutboxRecord>,
  canonical: CanonicalCardStatus | undefined,
  recoveredReceiptIds: ReadonlySet<string> | undefined,
  preservePendingSnapshots: boolean,
  observedSnapshotHotChangeId?: number,
): Readonly<{
  latestStatusWrite: CardUpsertOutboxRecord | undefined;
  latestSnapshotWrite: CardUpsertOutboxRecord | undefined;
  remainingRecords: ReadonlyArray<CardUpsertOutboxRecord>;
  didChangeReviewSchedule: boolean;
  didRetireStatusReceipt: boolean;
}> {
  let latestStatusWrite: CardUpsertOutboxRecord | undefined;
  let latestSnapshotWrite: CardUpsertOutboxRecord | undefined;
  const remainingRecords = records.filter((record) => {
    const receipt = record.statusReceipt;
    const observedHotChangeId = receipt?.snapshot === true ? observedSnapshotHotChangeId : canonical?.hotChangeId;
    const hasCanonicalReceipt = receipt?.hotChangeId != null && observedHotChangeId !== undefined
      && observedHotChangeId >= receipt.hotChangeId;
    if (receipt !== undefined && (hasCanonicalReceipt || recoveredReceiptIds?.has(record.operationId))) {
      outbox.delete([record.workspaceId, record.operationId]);
      return false;
    }
    if (record.operation.payload.status !== undefined) latestStatusWrite = record;
    if (receipt === undefined && record.operation.statusOnly !== true) latestSnapshotWrite = record;
    return true;
  });

  const firstScheduleWrite = remainingRecords.find(isScheduleRelevantCardOutboxRecord);
  const wasReviewEligible = canonical === undefined ? undefined : isCardEligibleForReview(canonical);
  const didRebaseEligibility = firstScheduleWrite !== undefined && wasReviewEligible !== undefined
    && firstScheduleWrite.wasReviewEligible !== wasReviewEligible;
  const canonicalCardDeleted = canonical !== undefined && canonical.deletedAt !== null;
  let didChangeCanonicalDelete = false;
  for (const record of remainingRecords) {
    const markPendingSnapshot = preservePendingSnapshots && record.statusReceipt === undefined
      && record.operation.statusOnly !== true && record.recoverySnapshotPending !== true;
    const rebase = didRebaseEligibility && record === firstScheduleWrite;
    const updateCanonicalDelete = canonical !== undefined
      && (record.canonicalCardDeleted ?? false) !== canonicalCardDeleted;
    didChangeCanonicalDelete ||= updateCanonicalDelete;
    if (markPendingSnapshot || rebase || updateCanonicalDelete) {
      outbox.put({
        ...record,
        ...(markPendingSnapshot ? { recoverySnapshotPending: true } : {}),
        ...(rebase ? { wasReviewEligible } : {}),
        ...(updateCanonicalDelete ? { canonicalCardDeleted } : {}),
      } satisfies PersistedOutboxRecord);
    }
  }

  const didRetireStatusReceipt = remainingRecords.length !== records.length;
  return {
    latestStatusWrite,
    latestSnapshotWrite,
    remainingRecords,
    didChangeReviewSchedule: didRebaseEligibility || didChangeCanonicalDelete || didRetireStatusReceipt,
    didRetireStatusReceipt,
  };
}

export function overlayPendingCardWrites(
  remote: Card,
  stored: StoredCard | undefined,
  canonical: CanonicalCardStatus,
  pending: ReturnType<typeof reconcilePendingCardWrites>,
): Card {
  const snapshot = pending.latestSnapshotWrite?.operation;
  if (snapshot === undefined || snapshot.operationId === remote.lastOperationId || canonical.deletedAt !== null) {
    return overlayPendingCardStatus(remote, canonical, pending.latestStatusWrite);
  }

  const { payload } = snapshot;
  const localCard: Card = {
    ...remote,
    ...payload,
    cardType: payload.cardType ?? remote.cardType,
    metadata: payload.metadata ?? remote.metadata,
    clientUpdatedAt: snapshot.clientUpdatedAt,
    lastOperationId: snapshot.operationId,
    lastModifiedByReplicaId: stored?.lastModifiedByReplicaId ?? remote.lastModifiedByReplicaId,
    updatedAt: snapshot.clientUpdatedAt,
  };
  return {
    ...overlayPendingCardStatus(localCard, canonical, pending.latestStatusWrite),
    deletedAt: payload.deletedAt,
  };
}

export function reconcileMissingCardStatusReceipts(
  transaction: IDBTransaction,
  workspaceId: string,
  cardId: string,
  stored: StoredCard | undefined,
  writes: ReadonlyArray<CardUpsertOutboxRecord>,
  receiptIds: ReadonlySet<string>,
): CardStatusChanges {
  const outbox = transaction.objectStore("outbox");
  const pending = reconcilePendingCardWrites(outbox, writes, undefined, receiptIds, false);
  if (stored === undefined || !pending.didRetireStatusReceipt) {
    return { didApplyRemoteChanges: false, didChangeReviewSchedule: pending.didChangeReviewSchedule };
  }

  const cards = transaction.objectStore("cards");
  if (pending.remainingRecords.some((record) => record.statusReceipt !== undefined)) {
    return { didApplyRemoteChanges: false, didChangeReviewSchedule: pending.didChangeReviewSchedule };
  }

  if (pending.latestSnapshotWrite === undefined) {
    cards.delete([workspaceId, cardId]);
    transaction.objectStore("cardTags").delete(IDBKeyRange.bound([workspaceId, cardId], [workspaceId, cardId, []]));
    return { didApplyRemoteChanges: stored.deletedAt === null, didChangeReviewSchedule: true };
  }

  const status = pending.latestStatusWrite?.operation.payload.status ?? "active";
  cards.put({ ...stored, status, canonicalStatus: undefined } satisfies StoredCard);
  return {
    didApplyRemoteChanges: stored.deletedAt === null && (stored.status ?? "active") !== status,
    didChangeReviewSchedule: pending.didChangeReviewSchedule,
  };
}

export type OutboxOperationOutcome =
  | string
  | Readonly<{ rejectedPracticeError: string }>
  | Readonly<{ cardId: string; appliedDeferralChangeId: number }>
  | Readonly<{ hotChangeId: number | null; checkDeferredSnapshot: boolean }>
  | null;

export async function settleOutboxBatch(
  workspaceId: string,
  outcomes: ReadonlyMap<string, OutboxOperationOutcome>,
  owner: SyncCacheOwner,
  requireCurrentSync: () => void,
): Promise<CardStatusChanges & Readonly<{
  didStoreCanonicalReceipt: boolean;
  changedDeferralCardIds: ReadonlyArray<string>;
}>> {
  const changedDeferralCardIds: Array<string> = [];
  let didApplyRemoteChanges = false;
  let didChangeReviewSchedule = false;
  let didStoreCanonicalReceipt = false;
  const results = [...outcomes.values()];
  const hasReceiptCandidate = results.some((outcome) =>
    outcome !== null && typeof outcome === "object" && "hotChangeId" in outcome);
  const stores: Array<DatabaseStores> = ["cards", "outbox", "meta"];
  if (results.some((outcome) => outcome !== null && typeof outcome === "object" && "appliedDeferralChangeId" in outcome)) {
    stores.push("reviewDeferrals");
  }
  await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, continueRequest) => {
    requireCurrentSync();
    const outbox = transaction.objectStore("outbox");
    function persistOutcome(
      record: PersistedOutboxRecord,
      outcome: Exclude<OutboxOperationOutcome, null>,
    ): PersistedOutboxRecord | null {
      if (record.statusReceipt !== undefined || record.practiceAnswerRejected) return record;
      if (typeof outcome === "string" || "rejectedPracticeError" in outcome) {
        const next: PersistedOutboxRecord = {
          ...record,
          attemptCount: record.attemptCount + 1,
          lastError: typeof outcome === "string" ? outcome : outcome.rejectedPracticeError,
          ...(typeof outcome === "string" ? {} : { practiceAnswerRejected: true }),
        };
        outbox.put(next);
        return next;
      }

      if ("appliedDeferralChangeId" in outcome) {
        const scope = reviewModeScope(workspaceId, owner);
        if (!isPendingReviewDeferral(record, scope, outcome.cardId)) return record;
        outbox.delete([workspaceId, record.operationId]);
        continueRequest(requestReviewDeferral(transaction, scope, outcome.cardId), (stored) => {
          requireCurrentSync();
          if (stored?.lastOperationId !== record.operationId || stored.lastSyncHotChangeId !== undefined) return;
          const deferrals = transaction.objectStore("reviewDeferrals");
          const syncAccountId = owner.syncAccount?.canonicalAccountId ?? owner.userId;
          const confirmed = record.confirmedDeferral;
          if (confirmed?.lastSyncHotChangeId !== undefined && confirmed.lastSyncHotChangeId > outcome.appliedDeferralChangeId
            && (confirmed.syncAccountId ?? owner.userId) === syncAccountId) {
            deferrals.put(confirmed);
            const now = Date.now();
            const wasActive = (stored.activeUntilMillis ?? 0) > now;
            const isActive = (confirmed.activeUntilMillis ?? 0) > now;
            if (wasActive !== isActive || (isActive && (stored.activeUntilMillis !== confirmed.activeUntilMillis
              || stored.maintenanceRevision !== confirmed.maintenanceRevision
              || deriveDueAtMillis(stored.fsrsLastReviewedAt) !== deriveDueAtMillis(confirmed.fsrsLastReviewedAt)))) {
              changedDeferralCardIds.push(outcome.cardId);
            }
            return;
          }
          // Until the canonical pull arrives, an older replay can have a later clock than the accepted tap.
          deferrals.put({
            ...stored, lastSyncHotChangeId: outcome.appliedDeferralChangeId,
            ...(syncAccountId !== owner.userId ? { syncAccountId } : {}),
          });
        });
        return null;
      }

      const snapshot = outcome.checkDeferredSnapshot && record.recoverySnapshotPending === true;
      const hasStatus = isCardUpsertOutboxRecord(record) && record.operation.payload.status !== undefined;
      if (!snapshot && !hasStatus) {
        outbox.delete([workspaceId, record.operationId]);
        return null;
      }

      const next: PersistedOutboxRecord = {
        ...record,
        statusReceipt: { hotChangeId: outcome.hotChangeId, ...(snapshot ? { snapshot: true } : {}) },
      };
      outbox.put(next);
      didStoreCanonicalReceipt = true;
      return next;
    }

    withSyncCacheOwner(transaction, continueRequest, owner, () => {
      requireCurrentSync();
      for (const [operationId, outcome] of outcomes) {
        const key = [workspaceId, operationId];
        if (outcome === null) {
          outbox.delete(key);
        } else if (!hasReceiptCandidate) {
          continueRequest(outbox.get(key) as IDBRequest<PersistedOutboxRecord | undefined>, (record) => {
            requireCurrentSync();
            if (record !== undefined) persistOutcome(record, outcome);
          });
        }
      }
      if (!hasReceiptCandidate) return;

      const cards = transaction.objectStore("cards");
      continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), (records) => {
        requireCurrentSync();
        const affectedCardIds = new Set<string>();
        const settledRecords = records.flatMap((record) => {
          const outcome = outcomes.get(record.operationId);
          if (outcome === undefined || outcome === null) return [record];
          const next = persistOutcome(record, outcome);
          if (next === null) return [];
          if (record !== next && next.statusReceipt !== undefined && next.statusReceipt.snapshot !== true
            && record.operation.entityType === "card") affectedCardIds.add(record.operation.entityId);
          return [next];
        });
        for (const [cardId, writes] of indexPendingCardWrites(settledRecords)) {
          if (!affectedCardIds.has(cardId)) continue;

          continueRequest(requestStoredCard(cards, workspaceId, cardId), (stored) => {
            requireCurrentSync();
            const canonical = stored?.canonicalStatus;
            const pending = reconcilePendingCardWrites(outbox, writes, canonical, undefined, false);
            didChangeReviewSchedule ||= pending.didChangeReviewSchedule;
            if (stored === undefined || canonical === undefined || !pending.didRetireStatusReceipt) return;
            const status = visibleCardStatus(canonical, pending.latestStatusWrite);
            if (stored.status !== status) {
              cards.put({ ...stored, status } satisfies StoredCard);
              didApplyRemoteChanges = true;
              didChangeReviewSchedule ||= stored.deletedAt === null;
            }
          });
        }
      });
    });
    return null;
  }));
  return { didApplyRemoteChanges, didChangeReviewSchedule, didStoreCanonicalReceipt, changedDeferralCardIds };
}
