import { deriveDueAtBucketMillis, deriveDueAtMillis } from "../../appData/domain/dueAt";
import type { SyncBootstrapEntry, SyncPushResult } from "../../types";
import { confirmCancellations, updateReviewHistory } from "../progress/dailyCounts";
import { retainConfirmedReview } from "../progress/effectiveHistory";
import type { StudyPullPage, StudySchedule } from "../../types/studyActions";
import {
  closeDatabaseAfter, closeDatabaseAfterWrite, type ContinueReadwriteRequest, type ReviewModeScope, type WorkspaceSyncStateRecord,
  type StoredCard, type StoredPracticeAnswer,
} from "../core/database";
import { requestReviewDeferral, reviewModeScope } from "../reviews/reviewModes";
import {
  emptyStudyState, projectStudyWrite, requestStudyCancellation, requestStudyState, studyExpired, topStudyAction,
  confirmedReceiptHoldId, verifyAwaitingCardHolds,
  type StudyOwner, type StudyState,
} from "../reviews/studyState";
import { confirmPracticeTimers, recordPracticeRollbacks } from "./practiceRollback";
import { runSyncCacheWrite } from "./cloudSettings";
import { isPendingCardInactivation, isStudyOperation, requestWorkspaceOutboxRecords, type PersistedOutboxRecord } from "./outbox";

type UploadEntry = Exclude<SyncBootstrapEntry, { entityType: "review_deferral" }>;

export async function bootstrapStudyBasis(
  owner: StudyOwner,
  entries: ReadonlyArray<UploadEntry>,
): Promise<ReadonlyArray<UploadEntry>> {
  const basis = new Map<string, StudySchedule>();
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["outbox"], owner, (transaction, next) => {
    next(requestWorkspaceOutboxRecords(transaction.objectStore("outbox"), owner.workspaceId), (records) => {
      for (const record of records) {
        const payload = record.studyEntry?.payload;
        if (payload?.kind !== "review_rating" || record.studyAcknowledged || basis.has(payload.cardId)) continue;
        if (record.reviewModeOwnerKey !== reviewModeScope(owner.workspaceId, owner).ownerKey) {
          throw new Error(`Study upload owner mismatch for card ${payload.cardId}`);
        }
        basis.set(payload.cardId, record.operation.entityType === "study_undo" ? payload.afterSchedule : payload.beforeSchedule);
      }
    });
  }));
  return entries.map((entry) => entry.entityType !== "card" ? entry
    : { ...entry, payload: { ...entry.payload, ...basis.get(entry.payload.cardId) } });
}

export class StudySyncChangedError extends Error {}

export type StudyPullUpdate = Readonly<{
  generation: number;
  page: StudyPullPage;
  requestedAt?: number;
  final: boolean;
}>;

export function resetStudyCursor(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  generation: number,
): void {
  next(requestStudyState(transaction, scope), (state) => {
    if ((state?.generation ?? 0) !== generation) {
      throw new StudySyncChangedError(`Study bootstrap superseded for workspace ${scope.workspaceId}. Retry sync.`);
    }
    if (state !== undefined) transaction.objectStore("studyState").put({
      ...state, cursor: 0, generation: state.generation + 1, needsBootstrap: false,
    } satisfies StudyState);
  });
}

export function applyStudyPage(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  update: StudyPullUpdate,
  changed: () => void,
): void {
  const { page } = update;
  next(requestStudyState(transaction, scope), (stored) => {
    const state = stored ?? emptyStudyState(scope);
    if (state.generation !== update.generation || state.needsBootstrap) {
      throw new StudySyncChangedError(`Concurrent study sync changed workspace ${scope.workspaceId}. Retry sync.`);
    }
    for (const entry of page.stack) retainConfirmedReview(transaction, next, scope, entry);
    confirmCancellations(transaction, next, scope, page.cancellations, changed);
    // IndexedDB completes the hold checks before the following outbox read.
    let awaitingCardHolds: ReadonlyMap<string, string>;
    verifyAwaitingCardHolds(transaction, next, state, page, (holds) => { awaitingCardHolds = holds; });
    const outbox = transaction.objectStore("outbox");
    next(requestWorkspaceOutboxRecords(outbox, scope.workspaceId), (records) => {
      let stack: StudyState["stack"] = page.stack;
      let firstMasked = page.stack.length;
      for (const record of records) {
        if (isPendingCardInactivation(record)) {
          // A masked server action may postdate the suspension. Only a fresh stack can expose older targets.
          const masked = page.stack.findIndex((row) => row.payload.cardId === record.operation.entityId);
          if (masked >= 0) firstMasked = Math.min(firstMasked, masked);
          stack = stack.filter((row) => row.payload.cardId !== record.operation.entityId);
        }
        if (!isStudyOperation(record.operation) || record.reviewModeOwnerKey !== scope.ownerKey) continue;
        if (record.studyAcknowledged) {
          if (update.final) outbox.delete([scope.workspaceId, record.operationId]);
        } else {
          stack = projectStudyWrite(stack, record);
        }
      }
      const confirmedActionIds = page.stack.map((row) => row.actionId);
      const receiptHoldId = confirmedReceiptHoldId(page, confirmedActionIds);
      const uncertainUndoIds = firstMasked + 1 < page.stack.length ? confirmedActionIds.slice(firstMasked + 1) : undefined;
      const receivedAt = Date.now();
      // Expiry during transit is not evidence that the local clock is ahead.
      const skewed = page.stack.filter((row) => update.requestedAt !== undefined && studyExpired(row, update.requestedAt));
      const clockSkew = skewed.length === 0 ? undefined : { receivedAt, actionIds: skewed.map((row) => row.actionId) };
      const stackChanged = JSON.stringify(stack) !== JSON.stringify(state.stack);
      const uncertaintyChanged = JSON.stringify(uncertainUndoIds) !== JSON.stringify(state.uncertainUndoIds);
      const confirmedReviewActionByCard = new Map<string, string>();
      for (const { actionId, payload } of page.stack) {
        if ("maintenanceRevision" in payload && !confirmedReviewActionByCard.has(payload.cardId)) {
          confirmedReviewActionByCard.set(payload.cardId, actionId);
        }
      }
      // Progress backfill can prune the stack and confirmed IDs before a hot pull refreshes hold lineage.
      const previousReviewActions = state.confirmedReviewActionByCard;
      const sameReviewActions = previousReviewActions?.size === confirmedReviewActionByCard.size
        && [...confirmedReviewActionByCard].every(([cardId, actionId]) => previousReviewActions.get(cardId) === actionId);
      if (!stackChanged && state.supported && sameReviewActions && !uncertaintyChanged
        && receiptHoldId === state.confirmedReceiptHoldId && !state.acknowledgedActionIds?.length && page.cancellations.length === 0
        && awaitingCardHolds.size === (state.awaitingCardHolds?.size ?? 0)
        && !clockSkew && !state.clockSkew && JSON.stringify(confirmedActionIds) === JSON.stringify(state.confirmedActionIds)) return;
      const updated: StudyState = {
        ...scope, stack, confirmedActionIds, clockSkew, uncertainUndoIds, recoveryCardIds: state.recoveryCardIds,
        practiceRollbackRuns: state.practiceRollbackRuns,
        confirmedPracticeTimers: state.confirmedPracticeTimers && new Map(
          [...state.confirmedPracticeTimers].filter(([id]) => confirmedActionIds.includes(id)),
        ),
        awaitingCardHolds, confirmedReviewActionByCard, confirmedReceiptHoldId: receiptHoldId,
        cursor: page.nextCancellationSequenceId, generation: state.generation + 1, supported: true,
      };
      if (stack.length !== state.stack.length || stack.some((row, i) => row.actionId !== state.stack[i].actionId)
        || uncertaintyChanged || topStudyAction(state, receivedAt)?.actionId !== topStudyAction(updated, receivedAt)?.actionId) changed();
      transaction.objectStore("studyState").put(updated);
    });
  });
}

function removeProvisionalHistory(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  record: PersistedOutboxRecord,
): void {
  const { operation } = record;
  const key = [scope.ownerKey, scope.workspaceId, operation.entityId];
  if (operation.entityType === "study_undo") {
    const store = transaction.objectStore("studyCancellations");
    next(requestStudyCancellation(transaction, scope, operation.entityId), (row) => {
      if (row?.sequenceId === 0) store.delete(key);
    });
  } else if (operation.entityType === "study_action" && operation.payload.kind === "practice_rating") {
    const store = transaction.objectStore("practiceAnswers");
    next(store.get(key) as IDBRequest<StoredPracticeAnswer | undefined>, (row) => {
      if (row?.practiceSequenceId === null) store.delete(key);
    });
  }
}

function restoreSchedule(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  workspaceId: string,
  cardId: string,
  schedule: StudySchedule,
): void {
  const cards = transaction.objectStore("cards");
  next(cards.get([workspaceId, cardId]) as IDBRequest<StoredCard | undefined>, (stored) => {
    if (!stored) return;
    cards.put({
      ...stored, ...schedule,
      dueAtMillis: deriveDueAtMillis(schedule.dueAt), dueAtBucketMillis: deriveDueAtBucketMillis(schedule.dueAt),
      fsrsLastReviewedAtMillis: deriveDueAtMillis(schedule.fsrsLastReviewedAt),
    } satisfies StoredCard);
  });
}

function rollbackStudyWrites(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  rejected: ReadonlyArray<PersistedOutboxRecord>,
): void {
  const reviews = new Map<string, Set<"study_action" | "study_undo">>();
  const firstSchedule = new Map<string, StudySchedule>();
  const firstHold = new Map<string, PersistedOutboxRecord>();
  for (const record of rejected) {
    const payload = record.studyEntry?.payload;
    if (!payload) throw new Error(`Missing study entry for rejected operation ${record.operationId}`);
    transaction.objectStore("outbox").delete([scope.workspaceId, record.operationId]);
    if (payload.kind === "review_rating" && isStudyOperation(record.operation)) {
      const { entityId, entityType } = record.operation;
      const changes = reviews.get(entityId) ?? new Set<"study_action" | "study_undo">();
      reviews.set(entityId, changes.add(entityType));
    } else {
      removeProvisionalHistory(transaction, next, scope, record);
    }
    if (payload.kind === "review_rating" && !firstSchedule.has(payload.cardId)) {
      firstSchedule.set(payload.cardId, record.operation.entityType === "study_undo" ? payload.afterSchedule : payload.beforeSchedule);
    }
    if ("maintenanceRevision" in payload && !firstHold.has(payload.cardId)) firstHold.set(payload.cardId, record);
  }
  for (const [cardId, schedule] of firstSchedule) restoreSchedule(transaction, next, scope.workspaceId, cardId, schedule);
  for (const [cardId, record] of firstHold) {
    next(requestReviewDeferral(transaction, scope, cardId), (current) => {
      if (!current || !rejected.some((row) => row.operationId === current.lastOperationId)) return;
      const store = transaction.objectStore("reviewDeferrals");
      if (record.previousDeferral) store.put(record.previousDeferral);
      else store.delete([scope.ownerKey, scope.workspaceId, cardId]);
    });
  }
  updateReviewHistory(transaction, next, scope, reviews, ({ event, cancellation }, rejectedKinds) => ({
    event: rejectedKinds.has("study_action") && event?.provisionalStudy ? undefined : event,
    cancellation: rejectedKinds.has("study_undo") && cancellation?.sequenceId === 0 ? undefined : cancellation,
  }));
}

type PushItem = SyncPushResult["operations"][number];

export type StudyFailure = Readonly<{
  message: string;
  studyRejection: "undo_conflict" | "clock_skew" | "other";
}>;

// V1 receipts have no reason code. Match the rejected target or card before formatting diagnostics.
function isUndoConflict(result: PushItem, cardId: string | undefined): boolean {
  if (result.entityType !== "study_undo" || !result.error) return false;
  const target = `Target ${result.entityId} is `;
  if (result.error.startsWith(target)) {
    const reason = result.error.slice(target.length);
    return reason === "already cancelled" || reason === "expired" || reason === "not the latest eligible action"
      || reason === "unavailable for this user and workspace" || reason.startsWith("invalidated by ");
  }
  if (!cardId || !result.error.startsWith(`Card ${cardId} `)) return false;
  const reason = result.error.slice(`Card ${cardId} `.length);
  return reason === "is missing, suspended or deleted" || reason === "has a different Review hold"
    || reason === "is missing the Review hold" || reason === "is missing the previous Review hold"
    || reason.startsWith("afterSchedule mismatch: ");
}

export async function settleStudyBatch(
  owner: StudyOwner,
  results: ReadonlyMap<string, PushItem>,
  requireCurrent: () => void,
): Promise<ReadonlyArray<StudyFailure>> {
  const scope = reviewModeScope(owner.workspaceId, owner);
  const errors = new Map<string, StudyFailure>();
  await closeDatabaseAfterWrite((database) => runSyncCacheWrite(database, [
    "studyState", "studyCancellations", "outbox", "cards", "reviewDeferrals", "reviewEvents", "practiceAnswers", "workspaceSyncState",
    "progressDailyCounts",
  ], owner, (transaction, next) => {
    const outbox = transaction.objectStore("outbox");
    const sync: IDBRequest<WorkspaceSyncStateRecord | undefined> = transaction.objectStore("workspaceSyncState").get(scope.workspaceId);
    next(requestWorkspaceOutboxRecords(outbox, scope.workspaceId), (records) => {
      requireCurrent();
      const lastApplied = sync.result?.lastAppliedHotChangeId ?? 0;
      // A receipt can arrive after a concurrent pull advanced past the optimistic overlay.
      const recoveryCards = new Set<string>();
      const acknowledged = new Map<string, PersistedOutboxRecord>();
      const rejected: Array<PersistedOutboxRecord> = [];
      let afterRefusedUndo: Set<string> | undefined;
      for (const record of records) {
        const { operation, operationId } = record;
        if (operation.entityType === "study_action") afterRefusedUndo?.add(operationId);
        if (record.reviewModeOwnerKey !== scope.ownerKey || record.studyAcknowledged
          || (operation.entityType !== "study_action" && operation.entityType !== "study_undo")) continue;
        const result = results.get(operationId);
        const parent = operation.dependsOnOperationId;
        const rejectedParent = parent !== null && errors.has(parent);
        const rejectedTarget = operation.entityType === "study_undo" && errors.has(operation.entityId);
        if (rejectedParent && result && result.status !== "rejected") {
          throw new Error(`Server accepted ${operationId} after rejecting ${parent}`);
        }
        if (rejectedParent || result?.status === "rejected") {
          // The server checks the tap time and Undo target before the dependency.
          const dependency = rejectedParent ? ` (depends on rejected ${parent})` : "";
          errors.set(operationId, {
            message: `Rejected ${operation.entityType} ${operationId} for card ${record.studyCardId}${dependency}: ${result?.error ?? "No receipt"}`,
            studyRejection: result?.error === "Study tap exceeds server time by more than five minutes" ? "clock_skew"
              : result && !rejectedTarget && isUndoConflict(result, record.studyCardId) ? "undo_conflict" : "other",
          });
        } else {
          if (result) {
            if (operation.entityType === "study_action") {
              acknowledged.set(operationId, record);
              if (operation.payload.kind === "review_rating") {
                if (!record.studyEntry) throw new Error(`Missing Review entry for acknowledged grade ${operationId}`);
                // Queue provenance before rollback reads the same grade for a rejected Undo.
                retainConfirmedReview(transaction, next, scope, record.studyEntry);
              }
            }
            if (result.resultingHotChangeId !== null && result.resultingHotChangeId <= lastApplied && record.studyCardId) {
              recoveryCards.add(record.studyCardId);
            }
            outbox.put({
              ...record, studyAcknowledged: true, studyHotChangeId: result.resultingHotChangeId,
            } satisfies PersistedOutboxRecord);
          }
          continue;
        }
        if (record.studyEntry && "maintenanceRevision" in record.studyEntry.payload) {
          recoveryCards.add(record.studyEntry.payload.cardId);
        }
        // The target may still be above older entries, but not subsequent taps.
        if (operation.entityType === "study_undo" && !rejectedTarget) afterRefusedUndo = new Set();
        rejected.push(record);
      }
      if (rejected.length > 0) rollbackStudyWrites(transaction, next, scope, rejected);
      next(requestStudyState(transaction, scope), (stored) => {
        const state = stored ?? emptyStudyState(scope);
        const stack = state.stack.filter((entry) => !errors.has(entry.actionId));
        transaction.objectStore("studyState").put({
          ...state, stack, generation: state.generation + 1,
          practiceRollbackRuns: recordPracticeRollbacks(transaction, scope, state.practiceRollbackRuns, rejected, state.generation + 1),
          confirmedPracticeTimers: confirmPracticeTimers(state.confirmedPracticeTimers, acknowledged),
          acknowledgedActionIds: stack.map((row) => row.actionId)
            .filter((id) => acknowledged.has(id) || state.acknowledgedActionIds?.includes(id)),
          ...(recoveryCards.size > 0 || rejected.length > 0 ? { needsBootstrap: true } : {}),
          recoveryCardIds: [...new Set([...(state.recoveryCardIds ?? []), ...recoveryCards])],
          ...(afterRefusedUndo && {
            uncertainUndoIds: stack.map((row) => row.actionId)
              .filter((id) => state.uncertainUndoIds?.includes(id) || !afterRefusedUndo.has(id)),
          }),
        } satisfies StudyState);
      });
    });
  }));
  return [...errors.values()];
}
