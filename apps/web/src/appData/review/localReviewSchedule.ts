import { useRef, useState } from "react";
import type { ReviewDeferralCard } from "../../localDb/reviews/reviewSchedule";
import { isCardDue } from "../domain";
import { parseDueAtMillis } from "../domain/dueAt";
import type { Card } from "../../types";

// Browsers fire any longer setTimeout delay immediately; a clamped timer only recomputes and reschedules.
const maxTimeoutDelayMs: number = 2 ** 31 - 1;

/*
 * Counts read while a rating was in flight are repaired by one rescan once ratings pause this long; each
 * rating restarts the wait, so steady rating never rescans the workspace:
 * docs/fsrs-scheduling-logic.md#non-blocking-review
 */
export const reviewCountsRepairDelay: number = 3 * 1000;

export function delayUntilNextDueMillis(nextDueAtMillis: number, nowTimestamp: number): number {
  return Math.min(Math.max(nextDueAtMillis - nowTimestamp, 0), maxTimeoutDelayMs);
}

/*
 * In-memory patches a local rating applies instead of rescanning the workspace:
 * docs/fsrs-scheduling-logic.md#non-blocking-review
 * The rated card was due, and a rating always schedules it after the review time.
 */
export function dueCountAfterLocalReview(dueCount: number): number {
  return Math.max(0, dueCount - 1);
}

export function nextDueAtMillisAfterLocalReview(
  nextDueAtMillis: number | null,
  reviewedCard: Card,
  nowTimestamp: number,
): number | null {
  const reviewedDueAtMillis = reviewedCard.dueAt === null ? null : parseDueAtMillis(reviewedCard.dueAt);
  if (reviewedDueAtMillis === null || reviewedDueAtMillis <= nowTimestamp) {
    return nextDueAtMillis;
  }

  return nextDueAtMillis === null ? reviewedDueAtMillis : Math.min(nextDueAtMillis, reviewedDueAtMillis);
}

export function earlierReviewTime(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  return right === null ? left : Math.min(left, right);
}

// Keep the in-flight batch stable. A new notice for one of its cards needs one more read after it settles.
export function useReviewDeferralChecks() {
  const waiting = useRef(new Set<string>());
  const [{ batch }, setChecks] = useState<{ batch: ReadonlySet<string> }>({ batch: new Set() });
  const active = useRef(batch);

  function publish(next: ReadonlySet<string>): void {
    active.current = next;
    setChecks({ batch: next });
  }

  function advance(): void {
    const next = new Set<string>();
    for (const id of waiting.current) {
      waiting.current.delete(id);
      next.add(id);
      if (next.size === 64) break;
    }
    publish(next);
  }

  function enqueue(ids: ReadonlySet<string>): void {
    if (ids.size === 0) return;
    for (const id of ids) waiting.current.add(id);
    if (active.current.size === 0) advance();
    else setChecks({ batch: active.current });
  }

  function clear(): void {
    waiting.current.clear();
    if (active.current.size > 0) publish(new Set());
  }

  return {
    batch, enqueue, advance, clear,
    isCurrent: () => active.current === batch,
    isLatest: ({ cardId }: ReviewDeferralCard) => !waiting.current.has(cardId),
    hasPending: () => active.current.size > 0,
    has: (id: string) => active.current.has(id) || waiting.current.has(id),
    retry: () => publish(new Set(active.current)),
  };
}

// A notice can repeat or arrive after a snapshot already counted the hold.
export function reviewDeferralCountPatch(
  deferredDueCardIds: ReadonlySet<string> | undefined,
  changes: ReadonlyArray<ReviewDeferralCard>,
  now: number,
): Readonly<{
  deferredDueCardIds: ReadonlySet<string>;
  dueCountDelta: number;
  nextDueAtMillis: number | null;
  nextExpiryAtMillis: number | null;
  needsRepair: boolean;
}> {
  const next = new Set(deferredDueCardIds);
  let dueCountDelta = 0;
  let nextDueAtMillis: number | null = null;
  let nextExpiryAtMillis: number | null = null;
  let needsRepair = false;
  for (const { cardId, card, deferredUntilMillis } of changes) {
    const wasDeferred = next.delete(cardId);
    if (card === null) {
      needsRepair = true;
      continue;
    }
    const until = deferredUntilMillis !== null && deferredUntilMillis > now ? deferredUntilMillis : null;
    nextExpiryAtMillis = earlierReviewTime(nextExpiryAtMillis, until);
    if (isCardDue(card, now)) {
      if (until !== null) next.add(cardId);
      dueCountDelta += Number(wasDeferred) - Number(until !== null);
      nextDueAtMillis = earlierReviewTime(nextDueAtMillis, until);
    } else if (card.dueAt !== null) {
      const due = parseDueAtMillis(card.dueAt);
      if (due !== null) nextDueAtMillis = earlierReviewTime(nextDueAtMillis, Math.max(due, until ?? due));
    }
    // A changed or removed deadline may have been the minimum in the previous snapshot.
    needsRepair ||= wasDeferred;
  }
  return { deferredDueCardIds: next, dueCountDelta, nextDueAtMillis, nextExpiryAtMillis, needsRepair };
}
