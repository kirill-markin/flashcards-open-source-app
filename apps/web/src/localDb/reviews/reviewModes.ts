/// <reference lib="esnext.temporal" />
import { compareLww } from "../../appData/domain";
import { parseDueAtMillis } from "../../appData/domain/dueAt";
import type {
  ContinueReadwriteRequest,
  ReviewModeScope,
  StoredPracticeAnswer,
  StoredReviewDeferral,
} from "../core/database";
import type { SyncCacheOwner } from "../sync/cloudSettings";

export type ReviewDeferral = Omit<StoredReviewDeferral, keyof ReviewModeScope | "activeUntilMillis">;
export type PracticeAnswer = Omit<StoredPracticeAnswer, keyof ReviewModeScope>;
export type PracticeHistoryCheckpoint = Readonly<{
  canonicalAccountId?: string;
  lastAppliedPracticeSequenceId: number;
  hasHydratedPracticeHistory: boolean;
}>;
export type ReviewDeferralSnapshot = Readonly<{ bootstrapHotChangeId: number }>;

export function reviewModeScope(
  workspaceId: string,
  owner: Readonly<{ userId: string }> | Readonly<{ replicaId: string }>,
): ReviewModeScope {
  const id = "userId" in owner ? owner.userId : owner.replicaId;
  if (id.trim() === "" || workspaceId.trim() === "") throw new Error("Review data requires an owner and workspace");
  return { ownerKey: "userId" in owner ? `user:${id}` : `replica:${id}`, workspaceId };
}

function scopeKey(scope: ReviewModeScope): [string, string] {
  return [scope.ownerKey, scope.workspaceId];
}

function instantMillis(value: string): number {
  const millis = parseDueAtMillis(value);
  if (millis === null) throw new Error(`Invalid review mode timestamp: ${value}`);
  return millis;
}

function utcInstant(value: string): string {
  return new Date(instantMillis(value)).toISOString();
}

export function requestReviewDeferral(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  cardId: string,
): IDBRequest<StoredReviewDeferral | undefined> {
  return transaction.objectStore("reviewDeferrals").get([...scopeKey(scope), cardId]);
}

export function requestReviewDeferralById(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  deferralId: string,
): IDBRequest<StoredReviewDeferral | undefined> {
  return transaction.objectStore("reviewDeferrals").index("ownerKey_workspaceId_deferralId")
    .get([...scopeKey(scope), deferralId]);
}

export function requestActiveReviewDeferrals(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  nowMillis: number,
): IDBRequest<Array<StoredReviewDeferral>> {
  const prefix = scopeKey(scope);
  const range = IDBKeyRange.bound([...prefix, nowMillis, []], [...prefix, []]);
  return transaction.objectStore("reviewDeferrals").index("ownerKey_workspaceId_activeUntilMillis_cardId").getAll(range);
}

type ReviewModeMutation = (next: () => void) => void;
const pendingMutations = new WeakMap<IDBTransaction, Array<ReviewModeMutation>>();

// Queue the next lookup only after the preceding callback has issued its writes, while IndexedDB is still active.
function enqueueMutation(transaction: IDBTransaction, mutation: ReviewModeMutation): void {
  const pending = pendingMutations.get(transaction);
  if (pending !== undefined) {
    pending.push(mutation);
    return;
  }

  const queue: Array<ReviewModeMutation> = [];
  pendingMutations.set(transaction, queue);
  function next(): void {
    const queued = queue.shift();
    if (queued === undefined) pendingMutations.delete(transaction);
    else queued(next);
  }
  mutation(next);
}

type SyncedReviewDeferral = StoredReviewDeferral & Readonly<{ syncAccountId?: string }>;

function replacesRetiredDeferral(
  stored: SyncedReviewDeferral | undefined,
  row: ReviewDeferral,
  owner: SyncCacheOwner | undefined,
): boolean {
  const account = owner?.syncAccount;
  const previousAccountId = stored?.syncAccountId ?? owner?.userId;
  // A retired key's published tombstone and hot observation can both exceed the winner's.
  // Local taps have no hot observation, even when they inherit a confirmed opaque key.
  return account !== undefined && previousAccountId !== undefined && previousAccountId !== account.canonicalAccountId
    && account.linkedAccountIds.includes(previousAccountId) && stored?.lastSyncHotChangeId !== undefined
    && stored.deferralId !== null && row.deferralId !== null && stored.deferralId !== row.deferralId;
}

export function upsertReviewDeferralsInTransaction(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  rows: ReadonlyArray<ReviewDeferral>,
  sync?: Readonly<{
    owner: SyncCacheOwner;
    onApplied: (previous: StoredReviewDeferral | undefined, current: StoredReviewDeferral) => void;
  }>,
): void {
  const store = transaction.objectStore("reviewDeferrals");
  function writeNext(index: number, done: () => void): void {
    if (index === rows.length) return done();
    const row = rows[index];
    const clientUpdatedAt = utcInstant(row.clientUpdatedAt);
    const deadline = row.deferredUntil === null ? null : instantMillis(row.deferredUntil);
    if (row.deletedAt === null && deadline === null) {
      throw new Error(`Active review deferral requires a deadline for card ${row.cardId}`);
    }

    continueRequest(requestReviewDeferral(transaction, scope, row.cardId), (stored) => {
      const retired = replacesRetiredDeferral(stored, row, sync?.owner);
      if (!retired && row.lastSyncHotChangeId !== undefined && (stored?.lastSyncHotChangeId ?? -1) > row.lastSyncHotChangeId) {
        return writeNext(index + 1, done);
      }
      const order = stored === undefined || retired ? 1 : compareLww({ ...row, clientUpdatedAt }, stored);
      const deferralId = row.deferralId ?? stored?.deferralId ?? null;
      if (stored === undefined || order > 0 || (order === 0 && stored.deletedAt === null)) {
        const syncAccountId = sync?.owner.syncAccount?.canonicalAccountId;
        const current: SyncedReviewDeferral = {
          ...row, ...scope, clientUpdatedAt, deferralId,
          ...(syncAccountId !== undefined && syncAccountId !== sync?.owner.userId ? { syncAccountId } : {}),
          deferredUntil: deadline === null ? null : new Date(deadline).toISOString(),
          // A null index component keeps tombstones out of the active range.
          activeUntilMillis: row.deletedAt === null ? deadline : null,
        };
        store.put(current);
        sync?.onApplied(stored, current);
      } else if (stored.deferralId === null && deferralId !== null) {
        store.put({ ...stored, deferralId });
      }
      writeNext(index + 1, done);
    });
  }
  enqueueMutation(transaction, (done) => writeNext(0, done));
}

export function invalidateReviewDeferralInTransaction(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  cardId: string,
  expectedOperationId: string,
  deletedAt: string,
): void {
  enqueueMutation(transaction, (done) => {
    continueRequest(requestReviewDeferral(transaction, scope, cardId), (stored) => {
      if (stored !== undefined && stored.lastOperationId === expectedOperationId && stored.deletedAt === null) {
        const timestamp = utcInstant(deletedAt);
        transaction.objectStore("reviewDeferrals").put({
          ...stored, activeUntilMillis: null, updatedAt: timestamp, deletedAt: timestamp,
        } satisfies StoredReviewDeferral);
      }
      done();
    });
  });
}

function practiceOrderKey(input: Pick<PracticeAnswer, "answeredAtClient" | "attemptId">): [string, string] {
  const attemptId = input.attemptId.toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(attemptId)) {
    throw new Error(`Invalid practice attempt UUID: ${input.attemptId}`);
  }
  return [utcInstant(input.answeredAtClient), attemptId];
}

function normalizePracticeAnswer(input: PracticeAnswer): PracticeAnswer {
  const [answeredAtClient, attemptId] = practiceOrderKey(input);
  if (!Number.isInteger(input.rating) || input.rating < 0 || input.rating > 3
    || !Number.isSafeInteger(input.delaySeconds) || input.delaySeconds < 1
    || (input.practiceSequenceId !== null && (!Number.isSafeInteger(input.practiceSequenceId) || input.practiceSequenceId < 1))) {
    throw new Error(`Invalid practice rating, delay or sequence for attempt ${attemptId}`);
  }
  return {
    ...input, attemptId, answeredAtClient,
    answeredAtServer: input.answeredAtServer === null ? null : utcInstant(input.answeredAtServer),
  };
}

function samePracticeTimeZone(left: string, right: string): boolean {
  if (left === right) return true;
  // Intl may preserve aliases on engines with Temporal. ZonedDateTime equality compares zone identities.
  if (typeof Temporal !== "undefined") {
    const zoned = new Temporal.ZonedDateTime(0n, left);
    return zoned.equals(zoned.withTimeZone(right));
  }
  return new Intl.DateTimeFormat("en-US", { timeZone: left }).resolvedOptions().timeZone
    === new Intl.DateTimeFormat("en-US", { timeZone: right }).resolvedOptions().timeZone;
}

// A replay can be interrupted by another merge. Each received sequence belongs to the account that issued it.
type SequencedPracticeAnswer = StoredPracticeAnswer & Readonly<{ sequenceAccountId?: string }>;

function mergePracticeAnswer(
  stored: SequencedPracticeAnswer,
  answer: PracticeAnswer,
  historyOwner: SyncCacheOwner | undefined,
): SequencedPracticeAnswer {
  const previousAccountId = stored.sequenceAccountId ?? historyOwner?.userId;
  const account = historyOwner?.syncAccount;
  const transferred = account !== undefined && previousAccountId !== undefined
    && account.canonicalAccountId !== previousAccountId && account.linkedAccountIds.includes(previousAccountId)
    && stored.answeredAtServer !== null && stored.answeredAtServer === answer.answeredAtServer
    && stored.practiceSequenceId !== null && answer.practiceSequenceId !== null && answer.practiceSequenceId > stored.practiceSequenceId;
  if (stored.cardId !== answer.cardId || stored.sessionId !== answer.sessionId || stored.rating !== answer.rating
    || stored.answeredAtClient !== answer.answeredAtClient || !samePracticeTimeZone(stored.timeZone, answer.timeZone)
    || stored.localDate !== answer.localDate || stored.delaySeconds !== answer.delaySeconds || stored.shownEarly !== answer.shownEarly
    || (!transferred && stored.practiceSequenceId !== null && answer.practiceSequenceId !== null && stored.practiceSequenceId !== answer.practiceSequenceId)
    || (stored.answeredAtServer !== null && answer.answeredAtServer !== null && stored.answeredAtServer !== answer.answeredAtServer)) {
    throw new Error(`Conflicting practice answer for attempt ${answer.attemptId}`);
  }
  const practiceSequenceId = answer.practiceSequenceId ?? stored.practiceSequenceId;
  const answeredAtServer = stored.answeredAtServer ?? answer.answeredAtServer;
  if (practiceSequenceId === stored.practiceSequenceId && answeredAtServer === stored.answeredAtServer) return stored;
  return { ...stored, practiceSequenceId, answeredAtServer };
}

export function putPracticeAnswersInTransaction(
  transaction: IDBTransaction,
  continueRequest: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  answers: ReadonlyArray<PracticeAnswer>,
  historyOwner?: SyncCacheOwner,
): void {
  const store = transaction.objectStore("practiceAnswers");
  const sequenceAccountId = historyOwner?.syncAccount?.canonicalAccountId;
  const sequenceOwner = sequenceAccountId !== undefined && sequenceAccountId !== historyOwner?.userId ? { sequenceAccountId } : {};
  function writeNext(index: number, done: () => void): void {
    if (index === answers.length) return done();
    const answer = normalizePracticeAnswer(answers[index]);
    const request = store.get([...scopeKey(scope), answer.attemptId]) as IDBRequest<SequencedPracticeAnswer | undefined>;
    continueRequest(request, (stored) => {
      if (stored === undefined) {
        store.add({ ...answer, ...scope, ...sequenceOwner } satisfies SequencedPracticeAnswer);
      } else {
        const merged = mergePracticeAnswer(stored, answer, historyOwner);
        if (merged !== stored || (sequenceOwner.sequenceAccountId !== undefined && stored.sequenceAccountId !== sequenceAccountId)) {
          store.put({ ...merged, ...sequenceOwner });
        }
      }
      writeNext(index + 1, done);
    });
  }
  enqueueMutation(transaction, (done) => writeNext(0, done));
}

function pageSize(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 0xffffffff) throw new Error(`Invalid practice page size: ${limit}`);
  return limit;
}

export function requestPracticeAnswersAfterSequence(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  afterPracticeSequenceId: number,
  limit: number,
): IDBRequest<Array<StoredPracticeAnswer>> {
  const prefix = scopeKey(scope);
  const range = IDBKeyRange.bound([...prefix, afterPracticeSequenceId], [...prefix, []], true);
  return transaction.objectStore("practiceAnswers").index("ownerKey_workspaceId_practiceSequenceId").getAll(range, pageSize(limit));
}

export function requestPracticeAnswersByDate(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  from: string,
  through: string,
  after: Pick<PracticeAnswer, "localDate" | "answeredAtClient" | "attemptId"> | null,
  limit: number,
): IDBRequest<Array<StoredPracticeAnswer>> {
  const prefix = scopeKey(scope);
  if (after !== null && (after.localDate < from || after.localDate > through)) {
    throw new Error(`Practice cursor date ${after.localDate} is outside ${from} through ${through}`);
  }
  const lower = after === null ? [...prefix, from] : [...prefix, after.localDate, ...practiceOrderKey(after)];
  const range = IDBKeyRange.bound(lower, [...prefix, through, []], after !== null);
  return transaction.objectStore("practiceAnswers").index("ownerKey_workspaceId_localDate_answeredAtClient_attemptId")
    .getAll(range, pageSize(limit));
}

export function requestCardPracticeAnswers(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  cardId: string,
  after: Pick<PracticeAnswer, "answeredAtClient" | "attemptId"> | null,
  limit: number,
): IDBRequest<Array<StoredPracticeAnswer>> {
  const prefix = [...scopeKey(scope), cardId];
  const lower = after === null ? prefix : [...prefix, ...practiceOrderKey(after)];
  const range = IDBKeyRange.bound(lower, [...prefix, []], after !== null);
  return transaction.objectStore("practiceAnswers").index("ownerKey_workspaceId_cardId_answeredAtClient_attemptId")
    .getAll(range, pageSize(limit));
}

function practiceHistoryKey(scope: ReviewModeScope): string {
  return `practice_history:${JSON.stringify(scopeKey(scope))}`;
}

function deferralSnapshotKey(scope: ReviewModeScope): string {
  return `review_deferral_snapshot:${JSON.stringify(scopeKey(scope))}`;
}

export function requestPracticeHistoryCheckpoint(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
): IDBRequest<PracticeHistoryCheckpoint | undefined> {
  return transaction.objectStore("meta").get(practiceHistoryKey(scope));
}

export function putPracticeHistoryCheckpointInTransaction(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  checkpoint: PracticeHistoryCheckpoint,
): void {
  transaction.objectStore("meta").put({ ...checkpoint, key: practiceHistoryKey(scope) });
}

export function resetReviewModeCheckpointsInTransaction(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  canonicalAccountId: string,
): void {
  putPracticeHistoryCheckpointInTransaction(transaction, scope, {
    canonicalAccountId, lastAppliedPracticeSequenceId: 0, hasHydratedPracticeHistory: false,
  });
  transaction.objectStore("meta").delete(deferralSnapshotKey(scope));
}

export function requestReviewDeferralSnapshot(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
): IDBRequest<ReviewDeferralSnapshot | undefined> {
  return transaction.objectStore("meta").get(deferralSnapshotKey(scope));
}

export function putReviewDeferralSnapshotInTransaction(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  snapshot: ReviewDeferralSnapshot,
): void {
  transaction.objectStore("meta").put({ ...snapshot, key: deferralSnapshotKey(scope) });
}

export function clearReviewModeScopeInTransaction(transaction: IDBTransaction, scope: ReviewModeScope): void {
  const prefix = scopeKey(scope);
  const range = IDBKeyRange.bound(prefix, [...prefix, []]);
  enqueueMutation(transaction, (done) => {
    transaction.objectStore("reviewDeferrals").delete(range);
    transaction.objectStore("practiceAnswers").delete(range);
    done();
  });
  transaction.objectStore("meta").delete(practiceHistoryKey(scope));
  transaction.objectStore("meta").delete(deferralSnapshotKey(scope));
}
