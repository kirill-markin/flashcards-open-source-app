import { isCardEligibleForReview } from "../../../appData/domain";
import { rebaseTagDraft } from "../../../appData/domain/cardTags";
import { deriveDueAtMillis } from "../../../appData/domain/dueAt";
import type { Card } from "../../../types";
import {
  closeDatabaseAfter,
  runReadwrite,
  type CanonicalCardStatus,
  type ContinueReadwriteRequest,
  type DatabaseStores,
  type ReviewModeScope,
  type StoredCard,
} from "../../core/database";
import { retainLegacyReview } from "../../progress/effectiveHistory";
import { invalidateLeaderboardEvidence } from "../../progress/leaderboardRevision";
import { emptyStudyState, requestStudyState, type StudyState } from "../../reviews/studyState";
import { applicableDeferralUntilMillis } from "../../reviews/reviewSchedule";
import { requestReviewDeferral, reviewModeScope } from "../../reviews/reviewModes";
import {
  compareCardOutboxRecords,
  forgetDeferralSnapshotInTransaction,
  isCardUpsertOutboxRecord,
  isPendingCardInactivation,
  isPendingReviewDeferral,
  isScheduleRelevantCardOutboxRecord,
  requestWorkspaceOutboxRecords,
  type CardUpsertOutboxRecord,
  type PersistedOutboxRecord,
} from "../../sync/outbox";
import { StudySyncChangedError } from "../../sync/studySync";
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

function pendingCardMetadata(card: Card, pending: Card["metadata"] | undefined): Card["metadata"] {
  const demo = card.metadata.onboardingDemo;
  return demo && !demo.wasEdited && pending?.onboardingDemo?.wasEdited
    ? { ...card.metadata, onboardingDemo: { ...demo, wasEdited: true } }
    : card.metadata;
}

export function overlayPendingCardStatus(
  card: Card,
  canonical: CanonicalCardStatus,
  statusWrite: CardUpsertOutboxRecord | undefined,
): Card {
  const explicitStatus = canonical.deletedAt === null ? statusWrite?.operation.payload : undefined;
  const status = visibleCardStatus(canonical, statusWrite);
  const metadata = pendingCardMetadata(card, explicitStatus?.metadata);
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
  // A revision can cover both a grade and tag removals. Replay only authored tag changes on the new basis.
  const tags = snapshot.contentOnly && payload.metadata?.maintenanceRevision !== remote.metadata.maintenanceRevision
    ? pending.remainingRecords.reduce((current, write) =>
      write.previousTags && !write.statusReceipt && write.operation.contentOnly
        ? rebaseTagDraft(write.previousTags, current, write.operation.payload.tags) : current, remote.tags)
    : payload.tags;
  const localCard: Card = {
    ...remote,
    ...(snapshot.contentOnly ? {
      frontText: payload.frontText, backText: payload.backText, tags, deletedAt: payload.deletedAt,
    } : payload),
    cardType: payload.cardType ?? remote.cardType,
    metadata: snapshot.contentOnly ? pendingCardMetadata(remote, payload.metadata) : payload.metadata ?? remote.metadata,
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

type DeferralObservation =
  | Readonly<{ kind: "receipt"; cardIds: ReadonlySet<string> }>
  | Readonly<{
    kind: "page";
    cardIds: ReadonlySet<string>;
    holdOperations: ReadonlyMap<string, string>;
    onReleased: (cardId: string) => void;
  }>
  | Readonly<{ kind: "snapshot"; studyGeneration?: number; onReleased: (cardId: string) => void }>;

export function reconcileDeferralRecovery(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  observation: DeferralObservation,
): void {
  next(requestStudyState(transaction, scope), (stored) => {
    const state = stored ?? emptyStudyState(scope);
    if (observation.kind === "snapshot" && observation.studyGeneration !== undefined
      && observation.studyGeneration !== state.generation) {
      throw new StudySyncChangedError(`Review deferral snapshot superseded for workspace ${scope.workspaceId}. Retry sync.`);
    }
    const recovery = new Set(state.recoveryCardIds);
    const ids = observation.kind === "receipt" ? [...observation.cardIds] : [...recovery].filter((id) =>
      observation.kind === "snapshot" || observation.cardIds.has(id) || observation.holdOperations.has(id));
    if (ids.length === 0 || (state.needsBootstrap && observation.kind !== "receipt")) return;

    const awaiting = new Map(state.awaitingCardHolds);
    const now = Date.now();
    const cards = transaction.objectStore("cards");
    let changed = false;
    for (const cardId of ids) {
      const request = requestStoredCard(cards, scope.workspaceId, cardId);
      next(requestReviewDeferral(transaction, scope, cardId), (hold) => {
        const card = request.result;
        const active = (hold?.activeUntilMillis ?? 0) > now;
        const applicable = card && applicableDeferralUntilMillis(card, hold) !== null;
        const syncedId = hold?.lastSyncHotChangeId === undefined ? undefined : hold.lastOperationId;
        const previous = awaiting.get(cardId);
        // Only a confirmed hold awaiting its own card basis can be resolved by a card alone.
        const observedHold = observation.kind === "snapshot" || (observation.kind === "page"
          && syncedId !== undefined && observation.holdOperations.get(cardId) === syncedId);
        const expectedId = observation.kind === "receipt" ? state.confirmedReceiptHoldId : previous;
        const confirmed = observedHold || (syncedId !== undefined && syncedId === expectedId);
        if (observation.kind === "receipt") {
          if (!confirmed || !active || !applicable) recovery.add(cardId);
        } else if (observedHold ? !active || applicable : observation.cardIds.has(cardId) && confirmed && applicable) {
          recovery.delete(cardId);
          observation.onReleased(cardId);
        }
        if (confirmed && active && !applicable && syncedId !== undefined) awaiting.set(cardId, syncedId);
        else awaiting.delete(cardId);
        changed ||= previous !== awaiting.get(cardId);
        if (cardId === ids.at(-1) && (changed || recovery.size !== (state.recoveryCardIds?.length ?? 0))) {
          transaction.objectStore("studyState").put({
            ...state, recoveryCardIds: [...recovery], awaitingCardHolds: awaiting,
          } satisfies StudyState);
        }
      });
    }
  });
}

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
  if (results.includes(null)) stores.push("reviewEvents");
  if (hasReceiptCandidate) stores.push("studyState");
  if (hasReceiptCandidate || results.some((outcome) => outcome !== null && typeof outcome === "object" && "appliedDeferralChangeId" in outcome)) {
    stores.push("reviewDeferrals");
  }
  await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, continueRequest) => {
    requireCurrentSync();
    const outbox = transaction.objectStore("outbox");
    const scope = reviewModeScope(workspaceId, owner);
    const inactivated = new Set<string>();
    function persistOutcome(
      record: PersistedOutboxRecord,
      outcome: OutboxOperationOutcome,
    ): PersistedOutboxRecord | null {
      if (outcome === null) {
        retainLegacyReview(transaction, continueRequest, scope, record);
        outbox.delete([workspaceId, record.operationId]);
        return null;
      }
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

      if (isPendingCardInactivation(record)) inactivated.add(record.operation.entityId);
      const snapshot = (isCardUpsertOutboxRecord(record) && record.operation.contentOnly === true)
        || (outcome.checkDeferredSnapshot && record.recoverySnapshotPending === true);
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
      if (outcomes.size > 0) invalidateLeaderboardEvidence(transaction, workspaceId);
      if (!hasReceiptCandidate) {
        for (const [operationId, outcome] of outcomes) {
          const key = [workspaceId, operationId];
          continueRequest(outbox.get(key) as IDBRequest<PersistedOutboxRecord | undefined>, (record) => {
            requireCurrentSync();
            if (record !== undefined) persistOutcome(record, outcome);
          });
        }
        return;
      }

      const cards = transaction.objectStore("cards");
      continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), (records) => {
        requireCurrentSync();
        const affectedCardIds = new Set<string>();
        const settledRecords = records.flatMap((record) => {
          const outcome = outcomes.get(record.operationId);
          if (outcome === undefined) return [record];
          const next = persistOutcome(record, outcome);
          if (next === null) return [];
          if (record !== next && next.statusReceipt !== undefined && next.statusReceipt.snapshot !== true
            && record.operation.entityType === "card") affectedCardIds.add(record.operation.entityId);
          return [next];
        });
        if (inactivated.size > 0) {
          forgetDeferralSnapshotInTransaction(transaction, continueRequest, scope);
          reconcileDeferralRecovery(transaction, continueRequest, scope, { kind: "receipt", cardIds: inactivated });
        }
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
