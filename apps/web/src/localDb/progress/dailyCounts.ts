import { formatDateAsLocalDate } from "../../progress/progressDates";
import type { DailyReviewPoint, ReviewEvent, ReviewRating } from "../../types";
import type { StudyCancellation } from "../../types/studyActions";
import type {
  ContinueReadwriteRequest, ProgressCacheStateRecord, ProgressDailyCountRecord, ReviewModeScope, StoredProgressReview,
} from "../core/database";
import { invalidateLeaderboardEvidence } from "./leaderboardRevision";
import { progressCacheStateKey } from "../core/databaseSchema";
import { requestStudyCancellation, type StoredCancellation } from "../reviews/studyState";

export function mapReviewedAtClientToLocalDate(reviewedAtClient: string, timeZone: string): string {
  const reviewedAt = new Date(reviewedAtClient);
  if (Number.isNaN(reviewedAt.getTime())) throw new Error(`Invalid reviewedAtClient timestamp: ${reviewedAtClient}`);
  return formatDateAsLocalDate(reviewedAt, timeZone);
}

export function emptyDailyCount(workspaceId: string, localDate: string): ProgressDailyCountRecord {
  return { workspaceId, localDate, reviewCount: 0, againCount: 0, hardCount: 0, goodCount: 0, easyCount: 0 };
}

const ratingFields = ["againCount", "hardCount", "goodCount", "easyCount"] as const;

export function adjustRating<T extends DailyReviewPoint | ProgressDailyCountRecord>(
  count: T,
  rating: ReviewRating,
  delta: 1 | -1,
): T {
  const field = ratingFields[rating];
  if (!field) throw new Error(`Invalid review rating for progress aggregation: ${String(rating)}`);
  return { ...count, reviewCount: count.reviewCount + delta, [field]: count[field] + delta };
}

type ReviewRow = Readonly<{
  event: StoredProgressReview | undefined;
  cancellation: StoredCancellation | undefined;
}>;

function effectiveEvent(row: ReviewRow): ReviewEvent | undefined {
  return row.event && "reviewedAtClient" in row.event && row.cancellation?.kind !== "review_rating" ? row.event : undefined;
}

// One read/modify/write per day. Independent reads for two actions on the same page would lose a delta.
function applyDayDeltas(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  deltas: ReadonlyMap<string, ProgressDailyCountRecord>,
): void {
  const store = transaction.objectStore("progressDailyCounts");
  for (const delta of deltas.values()) {
    if (ratingFields.every((field) => delta[field] === 0)) continue;
    const { workspaceId, localDate } = delta;
    const key = [workspaceId, localDate];
    const request: IDBRequest<ProgressDailyCountRecord | undefined> = store.get(key);
    next(request, (previous) => {
      const current = previous ?? emptyDailyCount(workspaceId, localDate);
      const updated = { ...current, reviewCount: current.reviewCount + delta.reviewCount };
      for (const field of ratingFields) {
        updated[field] += delta[field];
        if (updated[field] < 0) throw new Error(`Negative ${field} in ${workspaceId} on ${localDate}`);
      }
      if (updated.reviewCount === 0) store.delete(key);
      else store.put(updated);
    });
  }
}

// Raw history is shared. Only cancellation writes carry an owner independent of the cached projection.
export function updateReviewHistory<T>(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  workspace: string | ReviewModeScope,
  changes: ReadonlyMap<string, T>,
  update: (previous: ReviewRow, change: T) => ReviewRow,
): void {
  if (!changes.size) return;
  const workspaceId = typeof workspace === "string" ? workspace : workspace.workspaceId;
  invalidateLeaderboardEvidence(transaction, workspaceId);
  const events = transaction.objectStore("reviewEvents");
  const meta = transaction.objectStore("meta");
  const cache: IDBRequest<ProgressCacheStateRecord | undefined> = meta.get(progressCacheStateKey);
  next(cache, (state) => {
    const ownerKey = typeof workspace === "string" ? state?.effectiveOwnerKey : workspace.ownerKey;
    const scope = ownerKey ? { workspaceId, ownerKey } : undefined;
    const ready = state && !state.needsRebuild && state.effectiveOwnerKey === (ownerKey ?? null);
    if (state && !state.needsRebuild && !ready) meta.put({ ...state, needsRebuild: true });
    const deltas = new Map<string, ProgressDailyCountRecord>();
    function adjust(event: ReviewEvent | undefined, delta: 1 | -1): void {
      if (!event || !ready) return;
      const date = mapReviewedAtClientToLocalDate(event.reviewedAtClient, event.reviewedTimeZone ?? state.timeZone);
      deltas.set(date, adjustRating(deltas.get(date) ?? emptyDailyCount(workspaceId, date), event.rating, delta));
    }
    let remaining = changes.size;
    for (const [id, change] of changes) {
      const cancellation = scope && requestStudyCancellation(transaction, scope, id);
      const key = [workspaceId, id];
      const request: IDBRequest<StoredProgressReview | undefined> = events.get(key);
      next(request, (event) => {
        const previous = { event, cancellation: cancellation?.result };
        const updated = update(previous, change);
        let stored = updated.event;
        if (stored?.personal && stored.personal.ownerKey === ownerKey && updated.cancellation !== previous.cancellation) {
          const qualifiedAt = updated.cancellation || stored.rating === 0 ? undefined : stored.personal.at;
          if (stored.personal.qualifiedAt !== qualifiedAt) stored = { ...stored, personal: { ...stored.personal, qualifiedAt } };
        }
        if (stored !== event) {
          if (stored) events.put(stored);
          else events.delete(key);
        }
        if (updated.cancellation !== previous.cancellation) {
          const store = transaction.objectStore("studyCancellations");
          if (updated.cancellation) store.put(updated.cancellation);
          else if (previous.cancellation) store.delete([previous.cancellation.ownerKey, workspaceId, id]);
        }
        const before = effectiveEvent(previous);
        const after = effectiveEvent(updated);
        if (before?.rating !== after?.rating || before?.reviewedAtClient !== after?.reviewedAtClient
          || before?.reviewedTimeZone !== after?.reviewedTimeZone) {
          adjust(before, -1);
          adjust(after, 1);
        }
        if (--remaining === 0) applyDayDeltas(transaction, next, deltas);
      });
    }
  });
}

export function confirmCancellations(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  cancellations: ReadonlyArray<StudyCancellation>,
  changed?: () => void,
): void {
  const reviews = new Map<string, StoredCancellation>();
  for (const cancellation of cancellations) {
    const row = { ...scope, ...cancellation };
    if (row.kind === "review_rating") {
      reviews.set(row.actionId, row);
    } else {
      if (changed) next(requestStudyCancellation(transaction, scope, row.actionId), (existing) => {
        if (!existing) changed();
      });
      transaction.objectStore("studyCancellations").put(row);
    }
  }
  updateReviewHistory(transaction, next, scope, reviews, (previous, cancellation) => {
    if (!previous.cancellation) changed?.();
    return { ...previous, cancellation };
  });
}
