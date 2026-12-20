import { formatDateAsLocalDate, getBrowserTimeZone } from "../../progress/progressDates";
import {
  leaderboardGenerationKey, type LeaderboardGeneration, type PersonalProgressReview,
  type ProgressLeaderboardWindowKey, type ProgressSeriesInput, type ReviewEvent, type ReviewRating,
} from "../../types";
import type { StudyPullPage, StudyStackEntry } from "../../types/studyActions";
import {
  closeDatabaseAfterWrite, describeIndexedDbError, runReadwrite,
  type ContinueReadwriteRequest, type ReviewModeScope, type ReviewProvenance, type StoredProgressReview,
} from "../core/database";
import { confirmCancellations } from "./dailyCounts";
import { runSyncCacheWrite } from "../sync/cloudSettings";
import { reviewModeScope } from "../reviews/reviewModes";
import { readReviewRequest, requestReviewSettings, reviewScopeForSettings } from "../reviews/reviewSchedule";
import {
  confirmedReceiptHoldId, emptyStudyState, requestStudyCancellation, requestStudyCancellations, requestStudyState,
  verifyAwaitingCardHolds,
  type StoredCancellation, type StudyOwner, type StudyState,
} from "../reviews/studyState";
import { requestWorkspaceOutboxRecords, type PersistedOutboxRecord } from "../sync/outbox";
import { invalidateLeaderboardEvidence, requestLeaderboardRevision } from "./leaderboardRevision";

export function cancelledIds(
  cancellations: ReadonlyArray<StoredCancellation>,
  kind: "review_rating" | "practice_rating",
): ReadonlySet<string> {
  return new Set(cancellations.filter((row) => row.kind === kind).map((row) => row.actionId));
}

type PendingReview = Readonly<{
  source: ReviewProvenance["source"];
  clientEventId?: string;
  reviewEventId: string;
  reviewedAtClient: string;
  reviewedTimeZone?: string;
  rating: ReviewRating;
  unsubmitted: boolean;
}>;

function pendingReviews(
  records: ReadonlyArray<PersistedOutboxRecord>,
  scope: ReviewModeScope | undefined,
): ReadonlyArray<PendingReview> {
  const reviews: Array<PendingReview> = [];
  for (const { operation, studyAcknowledged, reviewModeOwnerKey, reviewDispatched, attemptCount } of records) {
    const unsubmitted = reviewDispatched === false && attemptCount === 0;
    if (operation.entityType === "review_event" && reviewModeOwnerKey === scope?.ownerKey) {
      reviews.push({ ...operation.payload, source: operation.entityType, unsubmitted });
    }
    if (operation.entityType === "study_action" && operation.payload.kind === "review_rating"
      && !studyAcknowledged && scope && reviewModeOwnerKey === scope.ownerKey) {
      reviews.push({
        source: operation.entityType, reviewEventId: operation.entityId, reviewedAtClient: operation.clientUpdatedAt,
        reviewedTimeZone: operation.payload.timeZone, rating: operation.payload.rating, unsubmitted,
      });
    }
  }
  return reviews;
}

function reviewProvenance(
  ownerKey: ReviewModeScope["ownerKey"],
  source: ReviewProvenance["source"],
  occurredAt: string,
  timeZone: string | undefined,
  rating: ReviewRating,
): ReviewProvenance {
  const at = Date.parse(occurredAt);
  const date = formatDateAsLocalDate(new Date(at), timeZone ?? getBrowserTimeZone());
  return {
    ownerKey, source, date, at, qualifiedAt: rating === 0 ? undefined : at,
    ...(!timeZone && { unresolvedTimeZone: true }),
  };
}

export function retainLegacyReview(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  record: PersistedOutboxRecord,
): void {
  const { operation } = record;
  if (operation.entityType !== "review_event" || record.reviewModeOwnerKey !== scope.ownerKey) return;
  const { reviewEventId, clientEventId, reviewedTimeZone } = operation.payload;
  const store = transaction.objectStore("reviewEvents");
  const request: IDBRequest<StoredProgressReview | undefined> = store.get([scope.workspaceId, reviewEventId]);
  next(request, (event) => {
    // A history echo may already have replaced the installation ID with the server replica ID.
    if (!event || !("clientEventId" in event) || event.clientEventId !== clientEventId
      || event.personal || event.provisionalStudy) return;
    const personal = reviewProvenance(scope.ownerKey, "review_event", event.reviewedAtClient,
      event.reviewedTimeZone ?? reviewedTimeZone, event.rating);
    store.put({ ...event, personal } satisfies StoredProgressReview);
  });
}

export function replicatedReviewProvenance(
  previous: StoredProgressReview | undefined,
  event: ReviewEvent,
): ReviewProvenance | undefined {
  const personal = previous?.personal;
  if (personal?.source !== "review_event") return personal;
  if (!previous || !("clientEventId" in previous) || previous.clientEventId !== event.clientEventId) return undefined;
  if (!event.reviewedTimeZone) return personal;
  return reviewProvenance(personal.ownerKey, personal.source, event.reviewedAtClient, event.reviewedTimeZone, event.rating);
}

export function retainConfirmedReview(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  entry: StudyStackEntry,
): void {
  const { payload, actionId, occurredAt } = entry;
  if (payload.kind !== "review_rating") return;
  const { workspaceId, ownerKey } = scope;
  const store = transaction.objectStore("reviewEvents");
  const cancellation = requestStudyCancellation(transaction, scope, actionId);
  const request: IDBRequest<StoredProgressReview | undefined> = store.get([workspaceId, actionId]);
  next(request, (event) => {
    if (event?.personal?.ownerKey === ownerKey) return;
    invalidateLeaderboardEvidence(transaction, workspaceId);
    const personal = reviewProvenance(ownerKey, "study_action", occurredAt, payload.timeZone, payload.rating);
    store.put({
      ...(event ?? { workspaceId, reviewEventId: actionId, rating: payload.rating }),
      personal: cancellation.result ? { ...personal, qualifiedAt: undefined } : personal,
    } satisfies StoredProgressReview);
  });
}

export function minimumReviewSequence(
  event: StoredProgressReview | undefined,
  through: number,
  source?: ReviewProvenance["source"],
): number {
  // A verified local append without a history echo is outside the replicated prefix.
  if (source === "review_event") return event?.minimumReviewSequenceId ?? through + 1;
  return !event || !("reviewedAtClient" in event) || event.provisionalStudy ? through + 1 : event.minimumReviewSequenceId ?? 1;
}

export function readProgressReview(
  transaction: IDBTransaction,
  workspaceId: string,
  actionId: string,
): Promise<StoredProgressReview | undefined> {
  const request: IDBRequest<StoredProgressReview | undefined> = transaction.objectStore("reviewEvents").get([workspaceId, actionId]);
  return readReviewRequest(request, "IndexedDB progress review read failed");
}

type IndexedReview = StoredProgressReview & { personal: ReviewProvenance };

function confirmedReview(event: IndexedReview, through: number): PersonalProgressReview {
  const { workspaceId, reviewEventId: actionId, rating, personal } = event;
  return {
    workspaceId, actionId, rating, date: personal.date, occurredAt: personal.at, pending: false, unsubmitted: false,
    ...(personal.unresolvedTimeZone && { unresolvedTimeZone: true }),
    minimumAnswerSequenceId: minimumReviewSequence(event, through, personal.source),
  };
}

export async function personalReviews(
  transaction: IDBTransaction,
  records: ReadonlyArray<PersistedOutboxRecord>,
  scope: ReviewModeScope,
  cancelled: ReadonlySet<string>,
  through: number,
  period: ProgressSeriesInput | null,
  reviewPeriod: ProgressSeriesInput | null,
  behind: boolean,
  undoable: ReadonlySet<string>,
): Promise<Readonly<{
  reviews: ReadonlyArray<PersonalProgressReview>;
  readSkipped: (dates: ReadonlySet<string>) => Promise<ReadonlyArray<PersonalProgressReview>>;
}>> {
  const { workspaceId, ownerKey } = scope;
  const reviews = new Map<string, PersonalProgressReview>();
  const skipped = new Map<string, IDBValidKey>();
  const index = transaction.objectStore("reviewEvents").index("personalReviewDay");
  for (const review of pendingReviews(records, scope)) {
    const { reviewEventId: actionId, rating } = review;
    if (cancelled.has(actionId)) continue;
    const event = await readProgressReview(transaction, workspaceId, actionId);
    if (event?.personal) continue;
    if (behind && review.source === "study_action" && (!review.unsubmitted || event?.minimumReviewSequenceId)) continue;
    const echoedZone = review.source === "review_event" && event?.minimumReviewSequenceId !== undefined
      && "clientEventId" in event && event.clientEventId === review.clientEventId ? event.reviewedTimeZone : undefined;
    const capturedZone = echoedZone ?? review.reviewedTimeZone;
    const zone = capturedZone ?? reviewPeriod?.timeZone;
    if (!zone) throw new Error(`Missing progress time zone for Review ${actionId} in ${workspaceId}`);
    const occurredAt = Date.parse(review.reviewedAtClient);
    reviews.set(actionId, {
      workspaceId, actionId, rating, occurredAt, date: formatDateAsLocalDate(new Date(occurredAt), zone),
      pending: true, unsubmitted: review.unsubmitted && !event?.minimumReviewSequenceId,
      ...(review.source === "review_event" && !capturedZone && { unresolvedTimeZone: true }),
      minimumAnswerSequenceId: minimumReviewSequence(event, through, review.source),
    });
  }
  await new Promise<void>((resolve, reject) => {
    // Only study actions can have unseen cancellations.
    const prefix = behind ? [ownerKey, workspaceId, "review_event"] : [ownerKey, workspaceId];
    const request = index.openCursor(IDBKeyRange.bound(prefix, [...prefix, []]));
    request.onerror = () => reject(describeIndexedDbError("IndexedDB personal review read failed", request.error));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve();
      const event = cursor.value as IndexedReview;
      if (cancelled.has(event.reviewEventId)) return cursor.continue();
      const { source, date } = event.personal;
      reviews.set(event.reviewEventId, confirmedReview(event, through));
      const range = source === "review_event" ? reviewPeriod : period;
      if (undoable.has(event.reviewEventId) || (range && date >= range.from && date <= range.to)) return cursor.continue();
      if (source === "study_action" && reviewPeriod && date >= reviewPeriod.from && date <= reviewPeriod.to) {
        skipped.set(date, cursor.key);
      }
      cursor.continue([ownerKey, workspaceId, source, date, []]);
    };
  });

  async function readSkipped(dates: ReadonlySet<string>): Promise<ReadonlyArray<PersonalProgressReview>> {
    const rows = await Promise.all([...skipped].map(async ([date, first]) => {
      if (!dates.has(date)) return [];
      const range = IDBKeyRange.bound(first, [ownerKey, workspaceId, "study_action", date, []], true);
      const request: IDBRequest<Array<IndexedReview>> = index.getAll(range);
      const events = await readReviewRequest(request, "IndexedDB overlapping personal reviews read failed");
      return events.filter((event) => !cancelled.has(event.reviewEventId)).map((event) => confirmedReview(event, through));
    }));
    return rows.flat();
  }
  return { reviews: [...reviews.values()], readSkipped };
}

type SnapshotExclusion = Readonly<{
  key: [scope: string, generatedAt: number, generation: string];
  ids: ReadonlyArray<string>;
}>;

const retainedLeaderboardGenerations = 4;
const leaderboardReadBatchSize = 64;

export async function saveLeaderboardExclusions(database: IDBDatabase, updates: ReadonlyArray<SnapshotExclusion>): Promise<void> {
  if (!updates.length) return;
  await runReadwrite(database, ["meta"], (transaction, next) => {
    const store = transaction.objectStore("meta");
    for (const update of updates) {
      const request: IDBRequest<SnapshotExclusion | undefined> = store.get(update.key);
      next(request, (previous) => {
        const ids = previous ? [...new Set([...previous.ids, ...update.ids])] : update.ids;
        store.put({ key: update.key, ids } satisfies SnapshotExclusion);
        if (previous) return;
        // Tabs may still render different generations. Prune by server time in the same transaction.
        const [scope] = update.key;
        next(store.getAllKeys(IDBKeyRange.bound([scope], [scope, []])), (keys) => {
          for (const key of keys.slice(0, -retainedLeaderboardGenerations)) store.delete(key);
        });
      });
    }
    return null;
  });
}

type LeaderboardRange = Readonly<{ window: LeaderboardGeneration; start: number; cutoff: number }>;

export type LeaderboardEvidence = Readonly<{
  revision: string;
  proofs: ReadonlyArray<SnapshotExclusion>;
  excludedTimes: ReadonlyMap<ProgressLeaderboardWindowKey, ReadonlyArray<number>>;
  pendingTimes: ReadonlyArray<number>;
  now: number;
  indexedCounts: ReadonlyMap<number, number>;
}>;

function firstAfter(times: ReadonlyArray<number>, after: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (times[middle] <= after) low = middle + 1;
    else high = middle;
  }
  return low;
}

async function validateLeaderboardEvidence(
  transaction: IDBTransaction,
  workspaceId: string,
  scope: ReviewModeScope | undefined,
  windows: ReadonlyArray<LeaderboardRange>,
  keys: ReadonlyArray<SnapshotExclusion["key"]>,
  retained: ReadonlyArray<SnapshotExclusion>,
  behind: boolean,
) {
  const records = await readReviewRequest(requestWorkspaceOutboxRecords(transaction.objectStore("outbox"), workspaceId),
    "IndexedDB leaderboard outbox read failed");
  const pending = new Map(pendingReviews(records, scope)
    .filter((row) => row.rating !== 0)
    .map((row) => [row.reviewEventId, row]));
  const proofs = await Promise.all(keys.map(async (key): Promise<SnapshotExclusion> => {
    const request: IDBRequest<SnapshotExclusion | undefined> = transaction.objectStore("meta").get(key);
    const saved = await readReviewRequest(request, "IndexedDB leaderboard exclusions read failed");
    // A mounted tab can outlive the generations retained on disk. Keep only IDs, never their old qualification.
    const mounted = retained.find((proof) => indexedDB.cmp(proof.key, key) === 0);
    const ids = new Set([...(saved?.ids ?? []), ...(mounted?.ids ?? [])]);
    return { key, ids: [...ids] };
  }));
  const pendingTimes: Array<number> = [];
  const ids = new Set(pending.keys());
  if (!behind) {
    for (const proof of proofs) {
      for (const id of proof.ids) ids.add(id);
    }
  }
  const unsubmitted = new Map<string, number>();
  const effective = new Map<string, number>();
  async function readEvidence(id: string): Promise<void> {
    const [event, cancellation] = await Promise.all([
      readProgressReview(transaction, workspaceId, id),
      scope && pending.has(id)
        ? readReviewRequest(requestStudyCancellation(transaction, scope, id), "IndexedDB leaderboard cancellation read failed")
        : undefined,
    ]);
    if (event?.personal) {
      if (!behind && event.personal.ownerKey === scope?.ownerKey && event.personal.qualifiedAt !== undefined) {
        effective.set(id, event.personal.qualifiedAt);
      }
      return;
    }
    const review = pending.get(id);
    if (!review) return;
    const at = Date.parse(review.reviewedAtClient);
    if (!Number.isFinite(at)) throw new Error(`Invalid personal Review timestamp for ${id}`);
    const unsent = review.unsubmitted && !event?.minimumReviewSequenceId;
    if (unsent && scope) unsubmitted.set(id, at);
    if (cancellation || (behind && !unsent)) return;
    pendingTimes.push(at);
    effective.set(id, at);
  }
  const batch: Array<string> = [];
  for (const id of ids) {
    batch.push(id);
    if (batch.length === leaderboardReadBatchSize) {
      await Promise.all(batch.map(readEvidence));
      batch.length = 0;
    }
  }
  await Promise.all(batch.map(readEvidence));

  const updates: Array<SnapshotExclusion> = [];
  const excludedTimes = new Map<ProgressLeaderboardWindowKey, ReadonlyArray<number>>();
  const merged = proofs.map((proof, index) => {
    const { window, start, cutoff } = windows[index];
    const ids = new Set(proof.ids);
    for (const [id, at] of unsubmitted) if (at > start && at <= cutoff) ids.add(id);
    const times: Array<number> = [];
    for (const id of ids) {
      const at = effective.get(id);
      if (at !== undefined && at <= cutoff) times.push(at);
    }
    excludedTimes.set(window.windowKey, times.sort((a, b) => a - b));
    if (ids.size === proof.ids.length) return proof;
    const update = { key: proof.key, ids: [...ids] };
    updates.push(update);
    return update;
  });
  return { proofs: merged, pendingTimes: pendingTimes.sort((a, b) => a - b), excludedTimes, updates };
}

export async function readLeaderboardReviews(
  transaction: IDBTransaction,
  workspaceId: string,
  lowerBounds: ReadonlyMap<number, Readonly<{ duration: number | null; visible: boolean }>>,
  now: number,
  cancellationSequenceId: number,
  windows: ReadonlyArray<LeaderboardRange>,
  canonicalAccountId: string | undefined,
  progressRevision: string | undefined,
  previous: LeaderboardEvidence | undefined,
): Promise<Readonly<{
  counts: ReadonlyMap<number, number>;
  nextExpiryAt: number;
  exclusions: ReadonlyMap<ProgressLeaderboardWindowKey, number>;
  updates: ReadonlyArray<SnapshotExclusion>;
  evidence: LeaderboardEvidence;
}>> {
  const record = await readReviewRequest(requestReviewSettings(transaction), "IndexedDB leaderboard owner read failed");
  const scope = record && reviewScopeForSettings(workspaceId, record.settings);
  const [local, study] = await Promise.all([
    readReviewRequest(requestLeaderboardRevision(transaction, workspaceId), "IndexedDB leaderboard revision read failed"),
    scope ? readReviewRequest(requestStudyState(transaction, scope), "IndexedDB leaderboard study cursor read failed") : undefined,
  ]);
  const owner = [scope?.ownerKey, record?.settings.installationId, canonicalAccountId ?? record?.settings.linkedUserId, workspaceId];
  const keys = windows.map(({ window }): SnapshotExclusion["key"] => {
    const prefix = `leaderboard_exclusions:${JSON.stringify([...owner, window.windowKey])}`;
    const generatedAt = Date.parse(window.snapshotGeneratedAt);
    if (!Number.isFinite(generatedAt)) throw new Error(`Invalid leaderboard snapshot time for ${window.snapshotId}`);
    return [prefix, generatedAt, leaderboardGenerationKey(window)];
  });
  const behind = cancellationSequenceId > (study?.cursor ?? 0);
  const revision = JSON.stringify([progressRevision, owner, keys, local?.revision, study?.generation, study?.cursor, cancellationSequenceId]);
  const cached = previous?.revision === revision && previous.now <= now ? previous : undefined;
  const { proofs, pendingTimes, excludedTimes, updates } = cached ? { ...cached, updates: [] }
    : await validateLeaderboardEvidence(transaction, workspaceId, scope, windows, keys, previous?.proofs ?? [], behind);

  let nextExpiryAt = Infinity;
  const index = transaction.objectStore("reviewEvents").index("personalQualifiedReview");
  const prefix = [scope?.ownerKey ?? "", workspaceId];
  const range = (after: number, through: number) => IDBKeyRange.bound([...prefix, after, []], [...prefix, through, []]);
  const countRange = (after: number, through: number) => after < through
    ? readReviewRequest(index.count(range(after, through)), "IndexedDB qualified review count failed") : 0;
  const indexedCounts = new Map<number, number>();
  const pendingEnd = firstAfter(pendingTimes, now);
  const counts = new Map(await Promise.all([...lowerBounds].map(async ([after, { duration, visible }]) => {
    let count = 0;
    let earliest = Infinity;
    if (scope && !behind && after < now) {
      const oldStart = cached && duration !== null ? cached.now - duration : after;
      const prior = cached?.indexedCounts.get(oldStart);
      if (cached && prior !== undefined && after < cached.now) {
        const [expired, entered] = await Promise.all([countRange(oldStart, after), countRange(cached.now, now)]);
        count = prior - expired + entered;
      } else {
        count = await countRange(after, now);
      }
      indexedCounts.set(after, count);
      if (visible && duration !== null && count > 0) {
        const first = await readReviewRequest(index.openKeyCursor(range(after, now)), "IndexedDB oldest qualified review read failed");
        if (first) earliest = (first.key as [string, string, number, string])[2];
      }
    }
    const start = firstAfter(pendingTimes, after);
    if (start < pendingEnd) {
      count += pendingEnd - start;
      earliest = Math.min(earliest, pendingTimes[start]);
    }
    if (visible && duration !== null) nextExpiryAt = Math.min(nextExpiryAt, earliest + duration);
    return [after, count] as const;
  })));
  const exclusions = windows.map(({ window, start }) => {
    const times = excludedTimes.get(window.windowKey) ?? [];
    return [window.windowKey, firstAfter(times, now) - firstAfter(times, start)] as const;
  });
  const evidence = { revision, proofs, pendingTimes, excludedTimes, now, indexedCounts };
  return { counts, nextExpiryAt, exclusions: new Map(exclusions), updates, evidence };
}

export async function readPendingReviews(
  transaction: IDBTransaction,
  workspaceId: string,
): Promise<ReadonlyArray<PendingReview>> {
  const [record, records] = await Promise.all([
    readReviewRequest(requestReviewSettings(transaction), "IndexedDB progress owner read failed"),
    readReviewRequest(requestWorkspaceOutboxRecords(transaction.objectStore("outbox"), workspaceId),
      "IndexedDB progress outbox read failed"),
  ]);
  const scope = record && reviewScopeForSettings(workspaceId, record.settings);
  const reviews = pendingReviews(records, scope);
  if (reviews.length === 0 || !scope) return reviews;
  const rows = await readReviewRequest(requestStudyCancellations(transaction, scope), "IndexedDB pending review cancellations read failed");
  const cancelled = cancelledIds(rows, "review_rating");
  return reviews.filter((row) => !cancelled.has(row.reviewEventId));
}

// Only hot pulls and cancellation commits compete for the same cursor. Grading stays independent.
export async function withCancellationWriter<T>(owner: StudyOwner, write: () => Promise<T>): Promise<T> {
  if (typeof navigator.locks?.request !== "function") return write();
  const key = `flashcards-cancellations:${JSON.stringify([owner.userId, owner.installationId, owner.workspaceId])}`;
  return navigator.locks.request(key, { signal: owner.signal }, write);
}

export async function applyProgressCancellations(
  owner: StudyOwner,
  requestedCursor: number,
  page: StudyPullPage,
  requireCurrent: () => void,
): Promise<number> {
  const scope = reviewModeScope(owner.workspaceId, owner);
  let cursor = requestedCursor;
  await closeDatabaseAfterWrite((database) => runSyncCacheWrite(database, [
    "studyState", "studyCancellations", "reviewEvents", "reviewDeferrals", "progressDailyCounts",
  ], owner, (transaction, next) => {
    next(requestStudyState(transaction, scope), (stored) => {
      requireCurrent();
      const state = stored ?? emptyStudyState(scope);
      if (state.cursor < requestedCursor) {
        throw new Error(`Study history reset during progress backfill for ${owner.workspaceId} at ${requestedCursor}`);
      }
      for (const entry of page.stack) retainConfirmedReview(transaction, next, scope, entry);
      if (state.cursor > requestedCursor) {
        cursor = state.cursor;
        return;
      }
      if (page.nextCancellationSequenceId <= requestedCursor) {
        throw new Error(`Cancellation history for ${owner.workspaceId} did not advance after ${requestedCursor}`);
      }
      // A newer stack at the same cursor can consume the same append-only page.
      confirmCancellations(transaction, next, scope, page.cancellations);
      const cancelled = new Set(page.cancellations.map((row) => row.actionId));
      const confirmedActionIds = state.confirmedActionIds?.filter((id) => !cancelled.has(id));
      verifyAwaitingCardHolds(transaction, next, state, page, (awaitingCardHolds) => {
        cursor = page.nextCancellationSequenceId;
        transaction.objectStore("studyState").put({
          ...state, awaitingCardHolds, generation: state.generation + 1, cursor,
          stack: state.stack.filter((entry) => !cancelled.has(entry.actionId)),
          confirmedActionIds, confirmedReceiptHoldId: confirmedReceiptHoldId(page, confirmedActionIds),
        } satisfies StudyState);
      });
    });
  }));
  return cursor;
}
