import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { defaultWorkspaceSchedulerConfig } from "../../../../backend/src/scheduling/workspaceConfig";
import type { IndexedDbOpenRecoveryState } from "../../appError/AppErrorContext";
import { putCard, replaceCards } from "../../localDb/cards/cards";
import { loadDecksListSnapshot, replaceDecks } from "../../localDb/cards/decks";
import { putWorkspaceSettings } from "../../localDb/cards/workspace";
import { clearWebSyncCache } from "../../localDb/core/cache";
import { closeDatabaseAfterWrite, runReadwrite, type ReviewModeScope } from "../../localDb/core/database";
import { beforeFakeIndexedDbCursorContinuation, makeCard, makeDeck, workspaceId } from "../../localDb/core/testSupport";
import {
  invalidateReviewDeferralInTransaction,
  reviewModeScope,
  upsertReviewDeferralsInTransaction,
  type ReviewDeferral,
} from "../../localDb/reviews/reviewModes";
import { loadLocalProgressReviewSchedule } from "../../localDb/reviews/reviewSchedule";
import * as reviews from "../../localDb/reviews/reviews";
import { putCloudSettings } from "../../localDb/sync/cloudSettings";
import * as appOperationObservation from "../../observability/appOperationObservation";
import type { Card, CloudSettings } from "../../types";
import type { AppDataContextValue, LocalReview } from "../context/types";
import { submitReviewLocally } from "../sync/local/syncLocalMutations";
import { useReviewDueBadgeCount } from "./reviewDueBadge";

const useAppData = vi.hoisted(() => vi.fn<() => Pick<
  AppDataContextValue, "activeWorkspace" | "cloudSettings" | "lastLocalReview" | "localReadVersion"
>>());

vi.mock("../context/provider", () => ({ useAppData }));
vi.mock("../../appError/AppErrorContext", () => ({
  useAppErrorDialog: () => ({ indexedDbOpenRecoveryState }),
}));

const indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState = {
  hasFailed: () => false,
  isFailed: false,
  markFailed: () => "not_recovery",
  signal: new AbortController().signal,
  throwIfFailed: () => {},
};

function Badge() {
  return <output>{useReviewDueBadgeCount()}</output>;
}

const now = Date.parse("2026-03-10T12:00:00.000Z");
const created = "2026-03-10T09:00:00.000Z";
const owner = reviewModeScope(workspaceId, { userId: "owner" });
const settings: CloudSettings = {
  installationId: "device", cloudState: "linked", linkedUserId: "owner", linkedWorkspaceId: workspaceId,
  linkedEmail: null, onboardingCompleted: true, updatedAt: created,
};

function hold(card: Card, deadline: number): ReviewDeferral {
  return {
    cardId: card.cardId, deferralId: null, deferredUntil: new Date(deadline).toISOString(),
    fsrsLastReviewedAt: card.fsrsLastReviewedAt, maintenanceRevision: card.metadata.maintenanceRevision ?? 0,
    clientUpdatedAt: created, lastModifiedByReplicaId: "device", lastOperationId: `hold-${card.cardId}`,
    updatedAt: created, deletedAt: null,
  };
}

async function saveHolds(scope: ReviewModeScope, rows: ReadonlyArray<ReviewDeferral>): Promise<void> {
  await closeDatabaseAfterWrite((database) => runReadwrite(database, ["reviewDeferrals"], (transaction, next) => {
    upsertReviewDeferralsInTransaction(transaction, next, scope, rows);
    return null;
  }));
}

it("keeps the previous badge count and reports a cursor lost again after reopening IndexedDB", async () => {
  await clearWebSyncCache();
  const createdAt = "2026-03-10T09:00:00.000Z";
  const cards = ["first", "second"].map((cardId) => makeCard({
    cardId, frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt,
  }));
  await replaceCards(workspaceId, cards);

  const container = document.createElement("div");
  const root = createRoot(container);
  const loadSummary = vi.spyOn(reviews, "loadReviewDueBadgeSummary");
  const capture = vi.spyOn(appOperationObservation, "captureAppOperationError");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  async function renderBadge(localReadVersion: number): Promise<void> {
    useAppData.mockReturnValue({
      activeWorkspace: { workspaceId, name: "Workspace", createdAt, isSelected: true },
      cloudSettings: null,
      lastLocalReview: null,
      localReadVersion,
    });
    await act(async () => root.render(<Badge />));
  }

  try {
    await renderBadge(0);
    await act(async () => { await loadSummary.mock.results[0].value; });
    expect(container.textContent).toBe("2");

    await replaceCards(workspaceId, [cards[0], { ...cards[1], dueAt: "2099-01-01T00:00:00Z", status: "suspended" }]);
    const connections = new Set<IDBDatabase>();
    const error = new DOMException("Attempt to iterate a cursor that doesn't exist", "UnknownError");
    const restoreCursor = beforeFakeIndexedDbCursorContinuation(({ source }) => {
      if (source instanceof IDBIndex && source.name === "workspaceId_dueAtMillis_cardId") {
        connections.add(source.objectStore.transaction.db);
        throw error;
      }
    });

    try {
      await renderBadge(1);
      await act(async () => {
        await expect(loadSummary.mock.results[1].value).rejects.toMatchObject({ cause: error });
      });
      expect(connections.size).toBe(2);
      expect(container.textContent).toBe("2");
      expect(capture).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cause: error }),
        expect.objectContaining({ operation: "review_due_badge_refresh", workspaceId }),
      );
    } finally {
      restoreCursor();
    }

    await renderBadge(2);
    await act(async () => { await loadSummary.mock.results[2].value; });
    expect(container.textContent).toBe("1");
  } finally {
    await act(async () => root.unmount());
    loadSummary.mockRestore();
    capture.mockRestore();
    vi.unstubAllGlobals();
  }
});

it.each(["before", "after", "gap"] as const)("reconciles workspace badge reads at the rating boundary (%s)", async (readOrder) => {
  await clearWebSyncCache();
  const createdAt = "2026-03-10T09:00:00.000Z";
  const installationId = "installation";
  await replaceCards(workspaceId, ["rated-card", "other-card"].map((cardId) => makeCard({
    cardId, frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt,
  })));
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig,
    updatedAt: createdAt,
    clientUpdatedAt: createdAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: "scheduler-settings",
  });
  await putCloudSettings({
    installationId, cloudState: "linked", linkedUserId: "user", linkedWorkspaceId: workspaceId,
    linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
  });

  async function commitReview(cardId: string): Promise<LocalReview> {
    const { card, localReviewSequence } = await submitReviewLocally({
      workspaceId, cardId, rating: 2, reviewedAtClient: new Date().toISOString(), reviewedTimeZone: "UTC",
    }, indexedDbOpenRecoveryState);
    return { workspaceId, reviewedCard: card, localReviewSequence };
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  async function renderBadge(localReadVersion: number, lastLocalReview: LocalReview | null): Promise<void> {
    useAppData.mockReturnValue({
      activeWorkspace: { workspaceId, name: "Workspace", createdAt, isSelected: true },
      cloudSettings: { ...settings, installationId, linkedUserId: "user" },
      lastLocalReview,
      localReadVersion,
    });
    await act(async () => root.render(<Badge />));
  }

  const readSummary = reviews.loadReviewDueBadgeSummary;
  const loadSummary = vi.spyOn(reviews, "loadReviewDueBadgeSummary");
  const refreshRead = Promise.withResolvers<reviews.ReviewDueBadgeSummary>();
  const deliverRefresh = Promise.withResolvers<void>();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  try {
    await renderBadge(0, null);
    await act(async () => { await loadSummary.mock.results[0].value; });
    expect(container.textContent).toBe("2");

    if (readOrder === "gap") {
      await commitReview("rated-card");
      const localReview = await commitReview("other-card");
      await renderBadge(0, localReview);
      expect(container.textContent).toBe("0");
      await renderBadge(1, localReview);
      await act(async () => {
        expect(await loadSummary.mock.results[1].value).toMatchObject({
          dueCount: 0,
          localReviewSequence: localReview.localReviewSequence,
        });
      });
      expect(container.textContent).toBe("0");
      return;
    }

    loadSummary.mockImplementationOnce(async (id, nowTimestamp) => {
      const summary = await readSummary(id, nowTimestamp);
      refreshRead.resolve(summary);
      await deliverRefresh.promise;
      return summary;
    });

    const reviewBeforeRead = readOrder === "after" ? await commitReview("rated-card") : null;
    await renderBadge(1, null);
    const snapshot = await refreshRead.promise;
    expect(snapshot).toMatchObject(readOrder === "before"
      ? { dueCount: 2, localReviewSequence: 0 }
      : { dueCount: 1, localReviewSequence: reviewBeforeRead?.localReviewSequence });

    const localReview = reviewBeforeRead ?? await commitReview("rated-card");
    if (readOrder === "before") {
      await renderBadge(1, localReview);
      expect(container.textContent).toBe("1");
    }

    await act(async () => {
      deliverRefresh.resolve();
      await loadSummary.mock.results[1].value;
    });
    expect(container.textContent).toBe("1");

    if (readOrder === "after") {
      await renderBadge(1, localReview);
      expect(container.textContent).toBe("1");
    }
    expect(loadSummary).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    deliverRefresh.resolve();
    loadSummary.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("keeps held-only tag and deck counts separate from the raw schedule and future preview", async () => {
  await clearWebSyncCache();
  await putCloudSettings(settings);
  const tags = ["Grammar", "Verbs"];
  const deck = makeDeck({ deckId: "deck", name: "Deck", tags, createdAt: created });
  const fresh = makeCard({ cardId: "new", frontText: "Q", backText: "A", tags, createdAt: created, dueAt: null });
  const recent = {
    ...fresh, cardId: "recent", reps: 1, fsrsLastReviewedAt: "2026-03-10T11:00:00Z", dueAt: "2026-03-10T12:00:00Z",
    metadata: { ...fresh.metadata, maintenanceRevision: 4 },
  };
  const future = { ...recent, cardId: "future", tags: ["verbs"], dueAt: "2026-03-10T12:01:30Z" };
  const preview = { ...future, cardId: "preview", tags: ["Grammar"], dueAt: "2026-03-10T12:03:00Z" };
  const other = { ...preview, cardId: "other", tags: ["Other"] };
  const suspended = { ...fresh, cardId: "suspended", status: "suspended" } as const;
  const deleted = { ...fresh, cardId: "deleted", deletedAt: created };
  await replaceDecks(workspaceId, [deck]);
  await replaceCards(workspaceId, [fresh, recent, future, preview, other, suspended, deleted]);
  const forecast = () => loadLocalProgressReviewSchedule([workspaceId], { today: "2026-03-10", timeZone: "UTC" });
  const original = await forecast();
  const expiry = now + 60_000;
  await saveHolds(owner, [
    hold(fresh, expiry), { ...hold(recent, now + 120_000), fsrsLastReviewedAt: "2026-03-10T13:00:00+02:00" },
    hold(future, now + 30_000), hold(suspended, now + 1), hold(deleted, now + 2), hold(other, now + 3),
  ]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const filter = { kind: "tags", tags: ["grammar", "VERBS"] } as const;
    const pinnedCardIds = new Set([fresh.cardId, recent.cardId, preview.cardId, suspended.cardId, deleted.cardId]);
    for (const selection of [filter, { kind: "deck", deckId: deck.deckId } as const]) {
      expect(await reviews.loadReviewScreenSnapshot(workspaceId, selection, 8, 200, pinnedCardIds)).toMatchObject({
        ownerKey: owner.ownerKey, eligiblePinnedCards: [],
        cards: [], timelineCards: [preview], reviewCounts: { dueCount: 0, totalCount: 4 },
        nextDueAtMillis: expiry, nextDeferralExpiryAtMillis: now + 30_000,
      });
    }
    expect(await reviews.loadReviewDueBadgeSummary(workspaceId, now)).toMatchObject({ dueCount: 0, nextDueAtMillis: expiry });
    expect(await loadDecksListSnapshot(workspaceId)).toMatchObject({
      ownerKey: owner.ownerKey, nextDueAtMillis: expiry,
      allCardsStats: { totalCards: 6, dueCards: 0, newCards: 2, reviewedCards: 4 },
      deckSummaries: [{ totalCards: 5, dueCards: 0, newCards: 2, reviewedCards: 3 }],
    });
    expect(await forecast()).toEqual(original);

    clock.mockReturnValue(now + 30_000);
    expect(await reviews.loadReviewScreenSnapshot(workspaceId, filter, 8, 200)).toMatchObject({
      cards: [], timelineCards: [future, preview], nextDueAtMillis: expiry, nextDeferralExpiryAtMillis: expiry,
    });

    clock.mockReturnValue(expiry);
    expect(await reviews.loadReviewQueueSnapshot(workspaceId, filter, 8)).toMatchObject({
      cards: [fresh], reviewCounts: { dueCount: 1, totalCount: 4 }, nextDueAtMillis: now + 90_000,
    });
    expect(await reviews.loadReviewDueBadgeSummary(workspaceId, expiry)).toMatchObject({
      dueCount: 1, nextDueAtMillis: now + 90_000,
    });
    await putCard(workspaceId, { ...recent, fsrsLastReviewedAt: "2026-03-10T11:30:00Z" });
    expect((await reviews.loadReviewQueueSnapshot(workspaceId, filter, 8)).cards.map((card) => card.cardId))
      .toEqual(["recent", "new"]);
    await putCard(workspaceId, {
      ...recent, metadata: { ...recent.metadata, maintenanceRevision: 5 }, fsrsLastReviewedAt: null, dueAt: null, reps: 0,
    });
    expect((await reviews.loadReviewDueBadgeSummary(workspaceId, expiry)).dueCount).toBe(2);

    const confirmed = {
      ...hold(fresh, now + 150_000), deferralId: "confirmed", clientUpdatedAt: new Date(expiry).toISOString(),
      lastOperationId: "second-hold",
    };
    await saveHolds(owner, [confirmed]);
    const retagged = { ...fresh, tags: ["Grammar"], metadata: { ...fresh.metadata, maintenanceRevision: 1 } };
    await putCard(workspaceId, retagged);
    expect((await reviews.loadReviewQueueSnapshot(workspaceId, filter, 8)).cards.map((card) => card.cardId))
      .toEqual(["recent"]);
    expect((await reviews.loadReviewDueBadgeSummary(workspaceId, expiry)).dueCount).toBe(1);

    const reset = { ...retagged, metadata: { ...retagged.metadata, maintenanceRevision: 2 } };
    await putCard(workspaceId, reset);
    await saveHolds(owner, [{ ...confirmed, deferredUntil: null, deletedAt: new Date(expiry).toISOString() }]);
    expect((await reviews.loadReviewQueueSnapshot(workspaceId, filter, 8)).cards).toContainEqual(reset);
    expect((await reviews.loadReviewDueBadgeSummary(workspaceId, expiry)).dueCount).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

it("pages past a held prefix and renews the window when a hold is cleared remotely or expires", async () => {
  await clearWebSyncCache();
  await putCloudSettings(settings);
  const cards = Array.from({ length: 140 }, (_, index) => makeCard({
    cardId: String(index).padStart(3, "0"), frontText: "Q", backText: "A", tags: [], dueAt: null, createdAt: created,
  }));
  await replaceCards(workspaceId, cards);
  const expiry = now + 30_000;
  const rows = cards.slice(0, 16).map((card) => hold(card, expiry));
  await saveHolds(owner, rows);
  const filter = { kind: "allCards" } as const;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const pinnedCardIds = new Set([cards[0].cardId, cards[139].cardId]);
    const head = await reviews.loadReviewScreenSnapshot(workspaceId, filter, 8, 12, pinnedCardIds);
    expect(head.ownerKey).toBe(owner.ownerKey);
    expect(head.eligiblePinnedCards).toEqual([cards[139]]);
    expect(head.reviewCounts).toEqual({ dueCount: 124, totalCount: 140 });
    expect(head.cards).toEqual(cards.slice(16, 24));
    expect(head.timelineCards).toEqual(cards.slice(16, 28));
    await putCard(workspaceId, { ...cards[23], status: "suspended" });
    const page = await reviews.loadReviewQueueChunk(workspaceId, filter, head.nextCursor, 8, new Set());
    expect(page.ownerKey).toBe(owner.ownerKey);
    expect(page.cards).toEqual(cards.slice(24, 32));
    await putCard(workspaceId, cards[23]);
    const timeline = await reviews.loadReviewTimelinePage(workspaceId, filter, 8, null);
    expect(timeline).toEqual({ cards: head.cards, nextCursor: expect.any(String) });
    if (timeline === null) throw new Error("Initial timeline page was invalidated");
    expect(await reviews.loadReviewTimelinePage(workspaceId, filter, 8, timeline.nextCursor))
      .toEqual({ cards: page.cards, nextCursor: expect.any(String) });
    expect((await reviews.loadReviewTimelinePage(workspaceId, filter, 8, head.timelineNextCursor))?.cards)
      .toEqual(cards.slice(28, 36));

    await closeDatabaseAfterWrite((database) => runReadwrite(database, ["reviewDeferrals"], (transaction, next) => {
      invalidateReviewDeferralInTransaction(transaction, next, owner, rows[0].cardId, rows[0].lastOperationId, created);
      // Keep count, first deadline and latest operation fixed while exchanging two members.
      upsertReviewDeferralsInTransaction(transaction, next, owner, [
        { ...hold(cards[130], expiry), lastOperationId: "hold-000-swap" },
      ]);
      return null;
    }));
    const previousIds = new Set([...head.cards, ...page.cards].map((card) => card.cardId));
    const refreshed = await reviews.loadReviewQueueChunk(workspaceId, filter, page.nextCursor, 2, previousIds);
    expect(refreshed.cards).toEqual([cards[0], cards[32]]);
    expect(await reviews.loadReviewTimelinePage(workspaceId, filter, 8, head.timelineNextCursor)).toBeNull();
    const queueOnly = await reviews.loadReviewScreenSnapshot(workspaceId, filter, 8, 0);
    expect(queueOnly.timelineCards).toEqual([]);
    expect(queueOnly.timelineNextCursor).toBeNull();
    const beforeExpiry = await reviews.loadReviewScreenSnapshot(workspaceId, filter, 8, 2);
    expect(beforeExpiry.timelineCards).toEqual([cards[0], cards[16]]);
    expect((await reviews.loadReviewTimelinePage(workspaceId, filter, 1, beforeExpiry.timelineNextCursor))?.cards)
      .toEqual([cards[17]]);
    clock.mockReturnValue(expiry);
    expect(await reviews.loadReviewTimelinePage(workspaceId, filter, 2, beforeExpiry.timelineNextCursor)).toBeNull();
    expect((await reviews.loadReviewTimelinePage(workspaceId, filter, 2, null))?.cards).toEqual(cards.slice(0, 2));
    const excluded = new Set([...previousIds, ...refreshed.cards.map((card) => card.cardId)]);
    const afterExpiry = await reviews.loadReviewQueueChunk(workspaceId, filter, refreshed.nextCursor, 8, excluded);
    expect(afterExpiry.cards).toEqual(cards.slice(1, 9));
    expect(await reviews.loadReviewDueBadgeSummary(workspaceId, expiry)).toMatchObject({ dueCount: 140, nextDueAtMillis: null });
  } finally {
    clock.mockRestore();
  }
});

it("refreshes the badge on expiry, visibility and owner changes without rescanning on render", async () => {
  await clearWebSyncCache();
  const fresh = makeCard({ cardId: "new", frontText: "Q", backText: "A", tags: [], dueAt: null, createdAt: created });
  const next = { ...fresh, cardId: "next" };
  await replaceCards(workspaceId, [fresh, next]);
  const expiry = now + 30_000;
  const offline: CloudSettings = { ...settings, cloudState: "disconnected", linkedUserId: null, installationId: "owner" };
  await saveHolds(owner, [hold(fresh, expiry), hold(next, now + 120_000)]);
  await saveHolds(reviewModeScope(workspaceId, { replicaId: "owner" }), [hold(next, now + 120_000)]);
  await saveHolds(reviewModeScope("other", { userId: "owner" }), [hold(fresh, now + 150_000)]);
  await putCloudSettings(settings);
  const container = document.createElement("div");
  const root = createRoot(container);
  const readSummary = reviews.loadReviewDueBadgeSummary;
  const read = vi.spyOn(reviews, "loadReviewDueBadgeSummary");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });

  async function renderBadge(cloudSettings: CloudSettings): Promise<void> {
    useAppData.mockReturnValue({
      activeWorkspace: { workspaceId, name: "Workspace", createdAt: created, isSelected: true },
      cloudSettings, lastLocalReview: null, localReadVersion: 0,
    });
    await act(async () => root.render(<Badge />));
    await act(async () => { await read.mock.results.at(-1)?.value; });
  }

  try {
    await renderBadge(settings);
    expect(container.textContent).toBe("0");
    await renderBadge({ ...settings });
    await act(async () => { await vi.advanceTimersByTimeAsync(expiry - now - 1); });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await act(async () => { await read.mock.results[1].value; });
    expect(container.textContent).toBe("1");
    await saveHolds(owner, [{ ...hold(next, now + 120_000), deletedAt: new Date(expiry).toISOString(), deferredUntil: null }]);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { await read.mock.results[2].value; });
    expect(container.textContent).toBe("2");
    const startRead = Promise.withResolvers<void>();
    read.mockImplementationOnce(async (id, timestamp) => {
      await startRead.promise;
      return readSummary(id, timestamp);
    });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await putCloudSettings(offline);
    await act(async () => {
      startRead.resolve();
      expect(await read.mock.results[3].value).toMatchObject({ ownerKey: "replica:owner", dueCount: 1 });
    });
    expect(container.textContent).toBe("2");
    await renderBadge(offline);
    expect(container.textContent).toBe("1");
    const otherOwner = { ...settings, linkedUserId: "another" };
    await putCloudSettings(otherOwner);
    await renderBadge(otherOwner);
    expect(container.textContent).toBe("2");
    expect(read).toHaveBeenCalledTimes(6);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    read.mockRestore();
    vi.unstubAllGlobals();
  }
});
