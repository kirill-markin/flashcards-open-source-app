import type { PracticeTimerChange } from "./practiceRollback";
import type { StudyPushOperation, StudyStackEntry } from "../../types/studyActions";
import type { SyncPushOperation } from "../../types";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  type ContinueReadwriteRequest,
  getAllFromStore,
  type ReviewModeScope,
  runReadonly,
  runReadwrite,
  type StoredCard,
  type StoredReviewDeferral,
} from "../core/database";
import { invalidateLeaderboardEvidence } from "../progress/leaderboardRevision";
import {
  type PracticeAnswer,
  putPracticeAnswersInTransaction,
  putReviewDeferralSnapshotInTransaction,
  requestReviewDeferral,
  requestReviewDeferralSnapshot,
  type ReviewDeferral,
  reviewModeScope,
  upsertReviewDeferralsInTransaction,
} from "../reviews/reviewModes";
import { runSyncCacheWrite, withSyncCacheOwner, type SyncCacheOwner } from "./cloudSettings";

export type PersistedOutboxRecord = Readonly<{
  operationId: string;
  workspaceId: string;
  createdAt: string;
  attemptCount: number;
  lastError: string;
  studyCardId?: string;
  studyEntry?: StudyStackEntry;
  practiceTimer?: PracticeTimerChange;
  studyAcknowledged?: true;
  reviewDispatched?: boolean;
  requiresStudySupport?: true;
  previousTags?: ReadonlyArray<string>;
  studyHotChangeId?: number | null;
  previousDeferral?: StoredReviewDeferral;
  reviewModeOwnerKey?: ReviewModeScope["ownerKey"];
  // A duplicate receipt is resolved by a scoped snapshot while the local hold is still pending.
  confirmedDeferral?: StoredReviewDeferral & Readonly<{ syncAccountId?: string }>;
  practiceAnswerRejected?: true;
  cardAdditionUserId?: string;
  affectsReviewSchedule?: boolean;
  wasReviewEligible?: boolean;
  // The receipt retires transport while the local edit waits for its canonical row.
  statusReceipt?: Readonly<{ hotChangeId: number | null; snapshot?: true }>;
  canonicalCardDeleted?: boolean;
  recoverySnapshotPending?: true;
  guestDemoCleanupDispatched?: "first_attempt" | "refused" | true;
  operation: SyncPushOperation;
}>;

type ReviewModeOperation = Extract<SyncPushOperation, { entityType: "review_deferral" | "practice_answer" }>;

export function isStudyOperation(operation: SyncPushOperation): operation is StudyPushOperation {
  return operation.entityType === "study_action" || operation.entityType === "study_undo";
}

// Preserve insertion order across equal tap times and clock corrections. Wire timestamps stay unchanged.
export function enqueueCardOrStudyWrite(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  record: PersistedOutboxRecord,
): void {
  const store = transaction.objectStore("outbox");
  const range = IDBKeyRange.bound([record.workspaceId], [record.workspaceId, []]);
  next(store.index("workspaceId_createdAt").openKeyCursor(range, "prev"), (cursor) => {
    const previous = cursor === null ? null : (cursor.key as [string, string])[1];
    const createdAt = previous !== null && previous >= record.createdAt
      ? new Date(Date.parse(previous) + 1).toISOString() : record.createdAt;
    store.add({ ...record, createdAt });
  });
}

export function isReviewModeOperation(operation: SyncPushOperation): operation is ReviewModeOperation {
  return operation.entityType === "review_deferral" || operation.entityType === "practice_answer";
}

function addReviewModeOperation(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  operation: ReviewModeOperation,
): void {
  transaction.objectStore("outbox").add({
    workspaceId: scope.workspaceId,
    reviewModeOwnerKey: scope.ownerKey,
    operationId: operation.operationId,
    createdAt: operation.clientUpdatedAt,
    attemptCount: 0,
    lastError: "",
    operation,
  } satisfies PersistedOutboxRecord);
}

export function isPendingReviewDeferral(
  record: PersistedOutboxRecord | undefined,
  scope: ReviewModeScope,
  cardId: string,
): record is PersistedOutboxRecord {
  return record?.reviewModeOwnerKey === scope.ownerKey && record.operation.entityType === "review_deferral"
    && record.operation.entityId === cardId && record.operation.operationId === record.operationId;
}

export function queueReviewDeferralInTransaction(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  input: Pick<ReviewDeferral, "cardId" | "fsrsLastReviewedAt" | "clientUpdatedAt" | "lastModifiedByReplicaId" | "lastOperationId">
    & Readonly<{ deferredUntil: string; maintenanceRevision?: number }>,
): void {
  const { cardId, lastOperationId, lastModifiedByReplicaId } = input;
  const clientUpdatedAt = new Date(input.clientUpdatedAt).toISOString();
  const payload = {
    cardId,
    deferredUntil: new Date(input.deferredUntil).toISOString(),
    fsrsLastReviewedAt: input.fsrsLastReviewedAt === null ? null : new Date(input.fsrsLastReviewedAt).toISOString(),
    maintenanceRevision: input.maintenanceRevision ?? 0,
  };
  upsertReviewDeferralsInTransaction(transaction, continueRequest, scope, [{
    ...payload, deferralId: null, clientUpdatedAt, lastModifiedByReplicaId, lastOperationId, updatedAt: clientUpdatedAt, deletedAt: null,
  }]);
  addReviewModeOperation(transaction, scope, {
    operationId: lastOperationId, entityType: "review_deferral", entityId: cardId, action: "upsert", clientUpdatedAt, payload,
  });
}

export function queuePracticeAnswerInTransaction(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  answer: Omit<PracticeAnswer, "answeredAtServer" | "practiceSequenceId">,
): void {
  const { cardId, sessionId, rating, timeZone, delaySeconds, shownEarly } = answer;
  const attemptId = answer.attemptId.toLowerCase();
  const answeredAtClient = new Date(answer.answeredAtClient).toISOString();
  const payload = { attemptId, cardId, sessionId, rating, answeredAtClient, timeZone, delaySeconds, shownEarly };
  putPracticeAnswersInTransaction(transaction, continueRequest, scope, [{
    ...payload, localDate: answer.localDate, answeredAtServer: null, practiceSequenceId: null,
  }]);
  addReviewModeOperation(transaction, scope, {
    operationId: attemptId, entityType: "practice_answer", entityId: attemptId, action: "append",
    clientUpdatedAt: answeredAtClient, payload,
  });
}

export function forgetDeferralSnapshotInTransaction(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  scope: ReviewModeScope,
): void {
  continueRequest(requestReviewDeferralSnapshot(transaction, scope), (stored) => {
    // A paged scan may already have skipped a pending inactivation, even on first hydration.
    putReviewDeferralSnapshotInTransaction(transaction, scope, {
      bootstrapHotChangeId: null, generation: (stored?.generation ?? 0) + 1,
    });
  });
}

export async function retireStaleDeferrals(
  workspaceId: string,
  staleCardIdsByOperation: ReadonlyMap<string, string>,
  owner: SyncCacheOwner,
  requireCurrentSync: () => void,
  reconciliationSnapshot?: "hydrated",
): Promise<ReadonlyArray<string>> {
  const scope = reviewModeScope(workspaceId, owner);
  const removed: Array<string> = [];
  let shouldForgetSnapshot = reconciliationSnapshot === undefined;
  const now = Date.now();
  await closeDatabaseAfterWrite((database) => runSyncCacheWrite(
    database, ["outbox", "reviewDeferrals"], owner, (transaction, next) => {
      requireCurrentSync();
      const outbox = transaction.objectStore("outbox");
      for (const [operationId, cardId] of staleCardIdsByOperation) {
        const key = [workspaceId, operationId];
        next(outbox.get(key) as IDBRequest<PersistedOutboxRecord | undefined>, (record) => {
          if (!isPendingReviewDeferral(record, scope, cardId)) return;
          requireCurrentSync();
          outbox.delete(key);
          next(requestReviewDeferral(transaction, scope, cardId), (stored) => {
            if (stored?.lastOperationId !== operationId || stored.lastSyncHotChangeId !== undefined) return;
            const confirmed = record.confirmedDeferral;
            if (confirmed !== undefined && (confirmed.syncAccountId ?? owner.userId) === (owner.syncAccount?.canonicalAccountId ?? owner.userId)) {
              transaction.objectStore("reviewDeferrals").put(confirmed);
              if ((stored.activeUntilMillis ?? 0) > now || (confirmed.activeUntilMillis ?? 0) > now) removed.push(cardId);
              return;
            }
            // A rejected clock must not suppress the canonical winner already behind the hot cursor.
            transaction.objectStore("reviewDeferrals").delete([scope.ownerKey, workspaceId, cardId]);
            if (shouldForgetSnapshot) {
              forgetDeferralSnapshotInTransaction(transaction, next, scope);
              shouldForgetSnapshot = false;
            }
            if ((stored.activeUntilMillis ?? 0) > now) removed.push(cardId);
          });
        });
      }
    },
  ));
  return removed;
}

type CardUpsertOutboxOperation = Extract<
  SyncPushOperation,
  Readonly<{ entityType: "card"; action: "upsert" }>
>;

type GuestDemoCleanupOperation = Extract<SyncPushOperation, Readonly<{ action: "delete_guest_demo" }>>;

function isGuestDemoCleanupEligible(
  operation: GuestDemoCleanupOperation,
  card: StoredCard | undefined,
  records: ReadonlyArray<PersistedOutboxRecord>,
  ownerKey: ReviewModeScope["ownerKey"],
): boolean {
  return card?.status === "active" && card.deletedAt === null
    && card.metadata.onboardingDemo?.wasEdited !== true
    && card.lastOperationId === operation.payload.expectedLastOperationId
    && card.clientUpdatedAt === operation.payload.expectedClientUpdatedAt
    && !records.some((pending) => {
      // Study writes preserve the authored version and may be outside the batch being claimed.
      if (isStudyOperation(pending.operation)) {
        return pending.reviewModeOwnerKey === ownerKey && pending.studyCardId === operation.entityId && isPendingOutboxRecord(pending);
      }
      return isCardUpsertOutboxRecord(pending) && pending.operation.entityId === operation.entityId
        && pending.operationId !== operation.payload.expectedLastOperationId;
    });
}

export type CardUpsertOutboxRecord = PersistedOutboxRecord & Readonly<{
  operation: CardUpsertOutboxOperation;
}>;

export function isCardUpsertOutboxRecord(record: PersistedOutboxRecord): record is CardUpsertOutboxRecord {
  return record.operation.entityType === "card" && record.operation.action === "upsert";
}

export function isPendingCardInactivation(record: PersistedOutboxRecord): record is CardUpsertOutboxRecord {
  return isCardUpsertOutboxRecord(record) && record.statusReceipt === undefined
    && (record.operation.payload.status === "suspended" || record.operation.payload.deletedAt !== null);
}

export function isScheduleRelevantCardOutboxRecord(record: PersistedOutboxRecord): record is CardUpsertOutboxRecord {
  return isCardUpsertOutboxRecord(record)
    && (record.operation.payload.status !== undefined
      || record.operation.payload.deletedAt !== null
      || (record.affectsReviewSchedule ?? true));
}

export function compareCardOutboxRecords(left: CardUpsertOutboxRecord, right: CardUpsertOutboxRecord): number {
  const leftTime = left.createdAt;
  const rightTime = right.createdAt;
  if (leftTime !== rightTime) {
    return leftTime < rightTime ? -1 : 1;
  }
  return left.operationId.localeCompare(right.operationId);
}

export function requestWorkspaceOutboxRecords(store: IDBObjectStore, workspaceId: string): IDBRequest<Array<PersistedOutboxRecord>> {
  return store.index("workspaceId_createdAt").getAll(IDBKeyRange.bound([workspaceId], [workspaceId, []]));
}

export async function putOutboxRecord(record: PersistedOutboxRecord): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["outbox", "meta"], (transaction) => {
      if (record.operation.entityType === "review_event" || isStudyOperation(record.operation)) {
        invalidateLeaderboardEvidence(transaction, record.workspaceId);
      }
      return transaction.objectStore("outbox").put(record);
    });
  });
}

export function isPendingOutboxRecord(record: PersistedOutboxRecord): boolean {
  return record.statusReceipt === undefined && !record.studyAcknowledged
    && !(record.operation.entityType === "practice_answer" && record.practiceAnswerRejected === true);
}

export async function listOutboxRecords(workspaceId: string): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const records = await runReadonly(database, "outbox", (store) => requestWorkspaceOutboxRecords(store, workspaceId));
    return records.filter(isPendingOutboxRecord);
  });
}

export async function listOutboxRecordsForWorkspaces(
  workspaceIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  if (workspaceIds.length === 0) {
    return [];
  }

  return closeDatabaseAfter(async (database) => {
    const rows = await getAllFromStore<PersistedOutboxRecord>(database, "outbox");
    const allowedWorkspaceIds = new Set<string>(workspaceIds);

    return rows.filter((row) => allowedWorkspaceIds.has(row.workspaceId));
  });
}

export async function listStatusReceipts(workspaceId: string): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const records = await runReadonly(database, "outbox", (store) => requestWorkspaceOutboxRecords(store, workspaceId));
    return records.filter((record) => record.statusReceipt !== undefined);
  });
}

export async function claimOutboxPushBatch(
  workspaceId: string,
  limit: number,
  unresolvedOperationIds: ReadonlySet<string>,
  owner: SyncCacheOwner,
  options: Readonly<{
    canClaimGuestDemoCleanup: boolean;
    canPushReviewModes: boolean;
    studyEditsSupported?: boolean;
    onlyOperationIds?: ReadonlySet<string>;
  }>,
  requireCurrentSync: () => void,
): Promise<Readonly<{
  batch: ReadonlyArray<PersistedOutboxRecord>;
  needsReviewModeCheck: boolean;
  needsStudyEditCheck: boolean;
  rejectedPracticeError?: string;
}>> {
  return closeDatabaseAfter(async (database) => {
    const batch: Array<PersistedOutboxRecord> = [];
    let needsReviewModeCheck = false;
    let needsStudyEditCheck = false;
    let rejectedPracticeError: string | undefined;
    const { ownerKey } = reviewModeScope(workspaceId, owner);
    await runReadwrite(database, ["cards", "outbox", "meta"], (transaction, continueRequest) => {
      requireCurrentSync();
      const outbox = transaction.objectStore("outbox");
      const cards = transaction.objectStore("cards");

      const blocked = new Set(unresolvedOperationIds);
      function isCandidate(record: PersistedOutboxRecord): boolean {
        return isPendingOutboxRecord(record)
          && !blocked.has(record.operationId)
          && (options.onlyOperationIds === undefined || options.onlyOperationIds.has(record.operationId))
          && ((!isReviewModeOperation(record.operation) && !isStudyOperation(record.operation)) || record.reviewModeOwnerKey === ownerKey);
      }

      function addToBatch(records: ReadonlyArray<PersistedOutboxRecord>, startIndex: number): void {
        requireCurrentSync();
        for (let index = startIndex; index < records.length && batch.length < limit; index += 1) {
          const record = records[index];
          if (!isCandidate(record)) continue;
          const { operation } = record;
          if (operation.action !== "delete_guest_demo") {
            // A lost reply or tab close after this transaction leaves the report overlap unknown.
            if (!record.reviewDispatched && (operation.entityType === "review_event"
              || (operation.entityType === "study_action" && operation.payload.kind === "review_rating"))) {
              const claimed = { ...record, reviewDispatched: true } as const;
              invalidateLeaderboardEvidence(transaction, workspaceId);
              outbox.put(claimed);
              batch.push(claimed);
              continue;
            }
            batch.push(record);
            continue;
          }
          if (!options.canClaimGuestDemoCleanup) continue;
          const dispatch = record.guestDemoCleanupDispatched;
          if (dispatch === true || dispatch === "first_attempt" || (dispatch === undefined && record.attemptCount > 0)) {
            // A previous dispatch may have reached the server. Replay its original operation.
            const replay = { ...record, guestDemoCleanupDispatched: true } as const;
            if (dispatch !== true) outbox.put(replay);
            batch.push(replay);
            continue;
          }

          const request = cards.get([workspaceId, operation.entityId]) as IDBRequest<StoredCard | undefined>;
          continueRequest(request, (card) => {
            requireCurrentSync();
            if (isGuestDemoCleanupEligible(operation, card, records, ownerKey)) {
              batch.push(record);
            } else {
              outbox.delete([workspaceId, record.operationId]);
            }
            addToBatch(records, index + 1);
          });
          return;
        }

        // Legacy hosts reject study envelopes but silently strip contentOnly on isolated edits.
        needsStudyEditCheck = !options.studyEditsSupported && batch.some((record) => record.requiresStudySupport)
          && !batch.some(({ operation }) => isStudyOperation(operation));
        if (needsStudyEditCheck) return;
        for (const [index, record] of batch.entries()) {
          if (record.operation.action !== "delete_guest_demo" || record.guestDemoCleanupDispatched === true) continue;
          const dispatched = { ...record, guestDemoCleanupDispatched: "first_attempt" } as const;
          outbox.put(dispatched);
          batch[index] = dispatched;
        }
      }

      withSyncCacheOwner(transaction, continueRequest, owner, () => {
        continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), (records) => {
          if (blocked.size > 0) {
            const blockedCards = new Set<string>();
            const blockedPracticeCards = new Set<string>();
            let studyBlocked = false;
            for (const record of records) {
              const { operation, operationId } = record;
              const cardId = record.studyCardId ?? operation.entityId;
              const independentEdit = isCardUpsertOutboxRecord(record) && record.operation.contentOnly && !record.requiresStudySupport
                && record.operation.payload.status === undefined && record.operation.payload.deletedAt === null;
              if (blockedCards.has(cardId) || (blockedPracticeCards.has(cardId) && !independentEdit)) blocked.add(operationId);
              if (isCardUpsertOutboxRecord(record) && blocked.has(operationId)
                && (record.requiresStudySupport || (!record.operation.statusOnly && !independentEdit))) {
                blockedCards.add(cardId);
              }
              if (!isStudyOperation(operation) || record.reviewModeOwnerKey !== ownerKey) continue;
              // All cards share a single Undo stack. A failed envelope has no terminal receipt.
              studyBlocked ||= blocked.has(operationId)
                || (operation.dependsOnOperationId !== null && blocked.has(operation.dependsOnOperationId));
              if (studyBlocked) {
                blocked.add(operationId);
                const kind = record.studyEntry?.payload.kind;
                if (kind === "practice_rating" || kind === "practice_later") blockedPracticeCards.add(cardId);
                else blockedCards.add(cardId);
              }
            }
          }
          rejectedPracticeError = records.find((record) =>
            record.operation.entityType === "practice_answer" && record.reviewModeOwnerKey === ownerKey && record.practiceAnswerRejected)?.lastError;
          // A capability request may fail or overlap a demo edit. Claim cleanup only after it finishes.
          if (!options.canPushReviewModes) {
            for (const record of records) {
              if (isReviewModeOperation(record.operation) && isCandidate(record)) batch.push(record);
              if (batch.length === limit) break;
            }
            if (batch.length > 0) {
              needsReviewModeCheck = true;
              return;
            }
          }
          addToBatch(records, 0);
        });
      });
      return null;
    });
    return { batch, needsReviewModeCheck, needsStudyEditCheck, rejectedPracticeError };
  });
}

export async function recordOutboxSessionRefusal(
  workspaceId: string,
  batch: ReadonlyArray<PersistedOutboxRecord>,
  owner: SyncCacheOwner,
): Promise<void> {
  if (!batch.some((record) => record.guestDemoCleanupDispatched === "first_attempt")) return;
  await closeDatabaseAfter((database) => runReadwrite(database, ["outbox", "meta"], (transaction, continueRequest) => {
    const outbox = transaction.objectStore("outbox");
    withSyncCacheOwner(transaction, continueRequest, owner, () => {
      for (const record of batch) {
        if (record.guestDemoCleanupDispatched !== "first_attempt") continue;
        continueRequest(outbox.get([workspaceId, record.operationId]) as IDBRequest<PersistedOutboxRecord | undefined>, (current) => {
          if (current?.guestDemoCleanupDispatched === "first_attempt") {
            outbox.put({ ...current, guestDemoCleanupDispatched: "refused" } satisfies PersistedOutboxRecord);
          }
        });
      }
    });
    return null;
  }));
}

export async function recheckOutboxBatchAfterSessionRefusal(
  workspaceId: string,
  batch: ReadonlyArray<PersistedOutboxRecord>,
  owner: SyncCacheOwner,
  requireCurrentSync: () => void,
): Promise<ReadonlyArray<PersistedOutboxRecord>> {
  return closeDatabaseAfter(async (database) => {
    const discarded = new Set<string>();
    const { ownerKey } = reviewModeScope(workspaceId, owner);
    await runReadwrite(database, ["cards", "outbox", "meta"], (transaction, continueRequest) => {
      requireCurrentSync();
      const outbox = transaction.objectStore("outbox");
      const cards = transaction.objectStore("cards");
      withSyncCacheOwner(transaction, continueRequest, owner, () => {
        continueRequest(requestWorkspaceOutboxRecords(outbox, workspaceId), recheck);
      });
      function recheck(records: ReadonlyArray<PersistedOutboxRecord>): void {
        requireCurrentSync();
        const byId = new Map(records.map((record) => [record.operationId, record]));
        for (const { operation, guestDemoCleanupDispatched } of batch) {
          if (isReviewModeOperation(operation) || isStudyOperation(operation)) {
            const current = byId.get(operation.operationId);
            if (current?.reviewModeOwnerKey !== ownerKey || current.practiceAnswerRejected || current.studyAcknowledged
              || current.operation.entityType !== operation.entityType || current.operation.entityId !== operation.entityId) {
              discarded.add(operation.operationId);
            }
            continue;
          }
          if (operation.action !== "delete_guest_demo" || guestDemoCleanupDispatched !== "first_attempt") continue;
          const current = byId.get(operation.operationId);
          if (current === undefined) {
            discarded.add(operation.operationId);
          } else if (current.guestDemoCleanupDispatched === "refused") {
            continueRequest(cards.get([workspaceId, operation.entityId]) as IDBRequest<StoredCard | undefined>, (card) => {
              requireCurrentSync();
              if (isGuestDemoCleanupEligible(operation, card, records, ownerKey)) {
                outbox.put({ ...current, guestDemoCleanupDispatched: "first_attempt" } satisfies PersistedOutboxRecord);
              } else {
                outbox.delete([workspaceId, operation.operationId]);
                discarded.add(operation.operationId);
              }
            });
          }
        }
      }
      return null;
    });
    return batch.filter((record) => !discarded.has(record.operationId));
  });
}
