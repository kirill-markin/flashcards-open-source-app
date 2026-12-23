import type { Card } from "../../types";
import {
  studyScheduleSchema, studyStackLimit, type StudyCancellation, type StudyPullPage, type StudySchedule, type StudyStackEntry,
} from "../../types/studyActions";
import {
  closeDatabaseAfter, runReadwrite, type ContinueReadwriteRequest, type ReviewModeScope,
} from "../core/database";
import { withSyncCacheOwner, type SyncCacheOwner } from "../sync/cloudSettings";
import type { ConfirmedPracticeTimers } from "../sync/practiceRollback";
import type { PersistedOutboxRecord } from "../sync/outbox";
import { requestReviewDeferral, ReviewCardUnavailableError, reviewModeScope } from "./reviewModes";

export type StudyOwner = SyncCacheOwner & Readonly<{ workspaceId: string }>;
export type StudyState = ReviewModeScope & Readonly<{
  stack: ReadonlyArray<StudyStackEntry>;
  cursor: number;
  generation: number;
  needsBootstrap?: boolean;
  recoveryCardIds?: ReadonlyArray<string>;
  awaitingCardHolds?: ReadonlyMap<string, string>;
  uncertainUndoIds?: ReadonlyArray<string>;
  practiceRollbackRuns?: ReadonlyMap<string, number>;
  confirmedPracticeTimers?: ConfirmedPracticeTimers;
  confirmedActionIds?: ReadonlyArray<string>;
  // Filtering cancelled IDs can expose an older action without confirming it is still the newest hold.
  confirmedReceiptHoldId?: string;
  // Undo rewrites a hold under a new operation ID while its original Later stays on the server stack.
  confirmedReviewActionByCard?: ReadonlyMap<string, string>;
  // A push receipt blocks expiry-based substitution but cannot prove a restored hold's lineage.
  acknowledgedActionIds?: ReadonlyArray<string>;
  clockSkew?: Readonly<{ receivedAt: number; actionIds: ReadonlyArray<string> }>;
  supported?: true;
}>;
export type StoredCancellation = ReviewModeScope & StudyCancellation;

export function requestStudyState(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
): IDBRequest<StudyState | undefined> {
  return transaction.objectStore("studyState").get([scope.ownerKey, scope.workspaceId]);
}

export function emptyStudyState(scope: ReviewModeScope): StudyState {
  return { ...scope, stack: [], cursor: 0, generation: 0 };
}

export async function loadStudyState(owner: StudyOwner): Promise<StudyState> {
  const scope = reviewModeScope(owner.workspaceId, owner);
  let result = emptyStudyState(scope);
  await closeDatabaseAfter((database) => runReadwrite(database, ["meta", "studyState"], (transaction, next) => {
    withSyncCacheOwner(transaction, next, owner, () => {
      next(requestStudyState(transaction, scope), (stored) => { if (stored) result = stored; });
    });
    return null;
  }));
  return result;
}

export function requestStudyCancellations(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
): IDBRequest<Array<StoredCancellation>> {
  const prefix = [scope.ownerKey, scope.workspaceId];
  return transaction.objectStore("studyCancellations").getAll(IDBKeyRange.bound(prefix, [...prefix, []]));
}

export function requestStudyCancellation(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  actionId: string,
): IDBRequest<StoredCancellation | undefined> {
  return transaction.objectStore("studyCancellations").get([scope.ownerKey, scope.workspaceId, actionId]);
}

export function confirmedReceiptHoldId(page: StudyPullPage, confirmedActionIds: StudyState["confirmedActionIds"]): string | undefined {
  const latest = page.stack[0];
  return latest?.payload.kind === "review_later" && latest.actionId === confirmedActionIds?.[0] ? latest.actionId : undefined;
}

export function verifyAwaitingCardHolds(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  state: StudyState,
  page: StudyPullPage,
  verified: (holds: ReadonlyMap<string, string>) => void,
): void {
  const unknownLineage = state.confirmedReviewActionByCard === undefined && (state.confirmedActionIds?.length ?? 0) > 0;
  const awaitingCardHolds = new Map(state.awaitingCardHolds);
  // Cancellations name logical actions, not the physical Undo that restored a hold.
  const untrackedHoldMayHaveChanged = page.cancellationsHaveMore
    || page.cancellations.some(({ kind }) => kind === "review_later" || kind === "review_rating");
  let pending = 0;
  for (const [cardId, operationId] of awaitingCardHolds) {
    const latest = page.stack.find(({ payload }) => payload.cardId === cardId && "maintenanceRevision" in payload);
    if ((latest === undefined && untrackedHoldMayHaveChanged) || latest?.payload.kind === "review_rating"
      || page.cancellations.some((row) => row.actionId === operationId)) {
      awaitingCardHolds.delete(cardId);
      continue;
    }
    if (latest?.actionId === operationId) continue;
    if (unknownLineage || state.confirmedReviewActionByCard?.get(cardId) !== latest?.actionId) {
      awaitingCardHolds.delete(cardId);
    } else if (latest?.payload.kind === "review_later") {
      // Undo can rewrite the same Later under a new ID. Check the physical hold and deadline.
      const deadline = Date.parse(latest.payload.deferredUntil);
      pending += 1;
      next(requestReviewDeferral(transaction, state, cardId), (hold) => {
        if (hold?.lastOperationId !== operationId || hold.activeUntilMillis !== deadline) awaitingCardHolds.delete(cardId);
        pending -= 1;
        if (pending === 0) verified(awaitingCardHolds);
      });
    }
  }
  if (pending === 0) verified(awaitingCardHolds);
}

export function studySchedule(card: Pick<Card, keyof StudySchedule>): StudySchedule {
  return studyScheduleSchema.parse({
    ...card,
    dueAt: card.dueAt === null ? null : new Date(card.dueAt).toISOString(),
    fsrsLastReviewedAt: card.fsrsLastReviewedAt === null ? null : new Date(card.fsrsLastReviewedAt).toISOString(),
  });
}

export function checkSchedule(card: Card, expected: StudySchedule): void {
  const current = studySchedule(card);
  const fields = Object.keys(expected) as Array<keyof StudySchedule>;
  const changed = fields.filter((field) => {
    const left = current[field];
    const right = expected[field];
    if ((field === "fsrsDifficulty" || field === "fsrsStability") && typeof left === "number" && typeof right === "number") {
      return left.toFixed(8) !== right.toFixed(8);
    }
    return left !== right;
  });
  if (changed.length > 0) throw new ReviewCardUnavailableError(`Study schedule changed for card ${card.cardId}: ${changed.join(", ")}`);
}

export function studyExpired(entry: StudyStackEntry, nowMillis: number): boolean {
  return Date.parse(entry.occurredAt) + 86_400_000 <= nowMillis;
}

export function topStudyAction(state: StudyState, nowMillis: number): StudyStackEntry | null {
  // Only a new pull can retire a confirmed target. Local expiry may reflect clock skew.
  const target = state.stack.find((entry) => !studyExpired(entry, nowMillis)
    || state.confirmedActionIds?.includes(entry.actionId) || state.acknowledgedActionIds?.includes(entry.actionId));
  if (!target || state.uncertainUndoIds?.includes(target.actionId)) return null;
  const skew = state.clockSkew;
  if (studyExpired(target, nowMillis)
    && !(skew && nowMillis < skew.receivedAt + 5 * 60_000 && skew.actionIds.includes(target.actionId))) return null;
  if ("maintenanceRevision" in target.payload && state.recoveryCardIds?.includes(target.payload.cardId)) return null;
  return target;
}

export function projectStudyWrite(
  stack: ReadonlyArray<StudyStackEntry>,
  record: PersistedOutboxRecord,
): ReadonlyArray<StudyStackEntry> {
  const entry = record.studyEntry;
  if (entry === undefined) throw new Error(`Missing study entry for operation ${record.operationId}`);
  if (record.operation.entityType === "study_undo") return stack.filter((row) => row.actionId !== entry.actionId);
  if (stack.some((row) => row.actionId === entry.actionId)) return stack;
  return [entry, ...stack.filter((row) => row.position < studyStackLimit).map((row) => ({ ...row, position: row.position + 1 }))];
}

export function indexPendingStudySchedules(
  records: ReadonlyArray<PersistedOutboxRecord>,
  owner: SyncCacheOwner | undefined,
): ReadonlyMap<string, StudySchedule> {
  const schedules = new Map<string, StudySchedule>();
  for (const record of records) {
    const payload = record.studyEntry?.payload;
    if (payload?.kind !== "review_rating" || record.studyAcknowledged || owner === undefined
      || record.reviewModeOwnerKey !== reviewModeScope(record.workspaceId, owner).ownerKey) continue;
    schedules.set(payload.cardId, record.operation.entityType === "study_undo" ? payload.beforeSchedule : payload.afterSchedule);
  }
  return schedules;
}
