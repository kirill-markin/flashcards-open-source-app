// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWorkspaceSchedulerConfig } from "../../../../backend/src/scheduling/workspaceConfig";
import { parsePersistedReviewFilter } from "../../appData/context/reviewFilterPersistence";
import { submitReviewLocally } from "../../appData/sync/local/syncLocalMutations";
import type { IndexedDbOpenRecoveryState } from "../../appError/AppErrorContext";
import * as webObservability from "../../observability/webObservability";
import { putCard, replaceCards } from "../cards/cards";
import { replaceDecks } from "../cards/decks";
import { loadWorkspaceTagsSummary, putWorkspaceSettings } from "../cards/workspace";
import { putCloudSettings } from "../sync/cloudSettings";
import {
  loadLocalReviewSequence,
  loadReviewDueBadgeSummary,
  loadReviewQueueChunk,
  loadReviewQueueSnapshot,
  loadReviewScreenSnapshot,
  loadReviewTimelinePage,
} from "./reviews";
import {
  beforeFakeIndexedDbCursorContinuation,
  deckFastGrammar,
  deckLongCode,
  isCardDueForTest,
  legacyReviewCards,
  makeCard,
  makeDeck,
  resolveLegacyReviewFilterForTest,
  sampleCards,
  seedCursorFixtures,
  workspaceId,
} from "../core/testSupport";

describe("localDb reviews", () => {
  beforeEach(async () => {
    await seedCursorFixtures();
  });

  it.each([
    "Attempt to iterate a cursor that doesn't exist",
    "Attempt to open a cursor in database without an in-progress transaction",
  ])("restarts the full Review snapshot after a timeline cursor error (%s)", async (message) => {
    await replaceCards(workspaceId, sampleCards.map((card) => card.cardId === "due-other"
      ? { ...card, dueAt: "2025-01-07T23:59:30.000Z", fsrsLastReviewedAt: "2025-01-07T23:59:00.000Z" }
      : card));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2025-01-08T00:00:00.000Z"));
    const loadSnapshot = () => loadReviewScreenSnapshot(workspaceId, { kind: "allCards" }, 2, 8);
    const breadcrumb = vi.spyOn(webObservability, "addWebBreadcrumb");

    try {
      const expectedSnapshot = await loadSnapshot();
      const transactions = new Set<IDBTransaction>();
      const restoreCursor = beforeFakeIndexedDbCursorContinuation(({ source }) => {
        if (!(source instanceof IDBIndex) || source.name !== "workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_cardId") {
          return;
        }
        transactions.add(source.objectStore.transaction);
        if (transactions.size === 1) {
          throw new DOMException(message, "UnknownError");
        }
      });

      try {
        await expect(loadSnapshot()).resolves.toEqual(expectedSnapshot);
        expect(transactions.size).toBe(2);
        expect(new Set([...transactions].map((transaction) => transaction.db)).size).toBe(2);
        expect(breadcrumb).toHaveBeenCalledWith(expect.objectContaining({
          action: "indexed_db_operation",
          details: expect.objectContaining({
            eventName: "indexed_db_cursor_read_recovered",
            operation: "review_screen_snapshot",
          }),
        }));
      } finally {
        restoreCursor();
      }
    } finally {
      breadcrumb.mockRestore();
      clock.mockRestore();
    }
  });

  it("keeps a bounded scoped snapshot consistent across an overlapping rating and retag", async () => {
    const now = "2026-03-10T12:00:00.000Z";
    const nextDueAt = "2026-03-10T12:05:00.000Z";
    const createdAt = "2026-03-10T09:00:00.000Z";
    const installationId = "review-installation";
    const reviewFilter = { kind: "tags", tags: ["grammar"] } as const;
    const ratedCard = makeCard({
      cardId: "rated-card", frontText: "Question", backText: "Answer", tags: ["grammar"],
      dueAt: null, createdAt, updatedAt: "2026-03-10T13:00:00.000Z",
    });
    const futureCards = Array.from({ length: 200 }, (_, index) => makeCard({
      cardId: `future-${index}`, frontText: "Question", backText: "Answer", tags: ["grammar"],
      dueAt: nextDueAt, createdAt,
    }));
    const otherCard = makeCard({
      cardId: "other-card", frontText: "Question", backText: "Answer", tags: ["other"], dueAt: null, createdAt,
    });
    await replaceCards(workspaceId, [ratedCard, ...futureCards, otherCard]);
    await putWorkspaceSettings(workspaceId, {
      ...defaultWorkspaceSchedulerConfig,
      updatedAt: createdAt, clientUpdatedAt: createdAt,
      lastModifiedByReplicaId: installationId, lastOperationId: "scheduler-settings",
    });
    await putCloudSettings({
      installationId, cloudState: "linked", linkedUserId: "user", linkedWorkspaceId: workspaceId,
      linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
    });
    const recoveryState: IndexedDbOpenRecoveryState = {
      hasFailed: () => false,
      isFailed: false,
      markFailed: () => "not_recovery",
      signal: new AbortController().signal,
      throwIfFailed: () => {},
    };
    const snapshotOpened = Promise.withResolvers<void>();
    const transaction = IDBDatabase.prototype.transaction;
    const observeTransaction = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(
      function (this: IDBDatabase, storeNames, mode, options) {
        const opened = transaction.call(this, storeNames, mode, options);
        if (mode === "readonly" && opened.objectStoreNames.contains("cards")) {
          snapshotOpened.resolve();
        }
        return opened;
      },
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));

    try {
      const reading = loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, 200);
      await snapshotOpened.promise;
      const committing = submitReviewLocally({
        workspaceId, cardId: ratedCard.cardId, rating: 0, reviewedAtClient: now, reviewedTimeZone: "UTC",
      }, recoveryState);

      const [beforeRating, committed] = await Promise.all([reading, committing]);
      expect(beforeRating).toMatchObject({
        cards: [ratedCard],
        localReviewSequence: 0,
        nextDueAtMillis: Date.parse(nextDueAt),
      });
      expect(beforeRating.timelineCards).toHaveLength(200);
      expect(beforeRating.timelineCards[0]).toEqual(ratedCard);
      expect(await loadReviewTimelinePage(workspaceId, reviewFilter, 1, beforeRating.timelineNextCursor)).toBeNull();
      expect(committed.card.clientUpdatedAt).toBe(now);

      const afterRating = await loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, 200);
      expect(afterRating).toMatchObject({
        cards: [],
        localReviewSequence: committed.localReviewSequence,
        nextDueAtMillis: Date.parse("2026-03-10T12:01:00.000Z"),
      });
      expect(afterRating.timelineCards[0]).toEqual(committed.card);

      const laterDueAt = "2026-03-10T12:10:00.000Z";
      await putCard(workspaceId, { ...committed.card, dueAt: laterDueAt });
      const afterReschedule = await loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, 200);
      expect(afterReschedule.nextDueAtMillis).toBe(Date.parse(nextDueAt));
      expect(afterReschedule.timelineCards).toHaveLength(200);
      expect(afterReschedule.timelineCards.some((card) => card.cardId === ratedCard.cardId)).toBe(false);

      await putCard(workspaceId, { ...committed.card, tags: ["other"] });
      const afterRetag = await loadReviewScreenSnapshot(workspaceId, reviewFilter, 8, 200);
      expect(afterRetag).toMatchObject({
        reviewCounts: { dueCount: 0, totalCount: 200 },
        nextDueAtMillis: Date.parse(nextDueAt),
        localReviewSequence: await loadLocalReviewSequence(workspaceId),
      });
      expect(afterRetag.timelineCards).toEqual(afterReschedule.timelineCards);
    } finally {
      observeTransaction.mockRestore();
      clock.mockRestore();
    }
  });

  describe("queue filters", () => {
    it("matches legacy review snapshot ordering and counts for all, deck, and tag filters", async () => {
      const nowTimestamp = Date.parse("2025-01-08T00:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        for (const reviewFilter of [
          { kind: "allCards" } as const,
          { kind: "deck", deckId: deckLongCode.deckId } as const,
          { kind: "tags", tags: ["medium"] } as const,
          { kind: "tags", tags: ["grammar"] } as const,
        ]) {
          const result = await loadReviewQueueSnapshot(workspaceId, reviewFilter, 8);
          const legacyCards = legacyReviewCards(reviewFilter, sampleCards, [deckFastGrammar, deckLongCode], nowTimestamp);
          const legacyDueCards = legacyCards.filter((card) => isCardDueForTest(card, nowTimestamp));

          expect(result.resolvedReviewFilter).toEqual(
            resolveLegacyReviewFilterForTest(
              reviewFilter,
              sampleCards.filter((card) => card.deletedAt === null),
              [deckFastGrammar, deckLongCode],
            ),
          );
          expect(result.cards.map((card) => card.cardId)).toEqual(legacyDueCards.slice(0, 8).map((card) => card.cardId));
          expect(result.reviewCounts).toEqual({
            dueCount: legacyDueCards.length,
            totalCount: legacyCards.length,
          });
        }
      } finally {
        Date.now = originalNow;
      }
    });

    it("matches legacy review chunk ordering and respects excluded card ids", async () => {
      const nowTimestamp = Date.parse("2025-01-08T00:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        const initialSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 2);
        const result = await loadReviewQueueChunk(
          workspaceId,
          { kind: "allCards" },
          initialSnapshot.nextCursor,
          2,
          new Set(["null-older"]),
        );
        const legacyDueCards = legacyReviewCards(
          { kind: "allCards" },
          sampleCards,
          [deckFastGrammar, deckLongCode],
          nowTimestamp,
        ).filter((card) => isCardDueForTest(card, nowTimestamp) && card.cardId !== "null-older");
        const cursorCardId = initialSnapshot.cards[initialSnapshot.cards.length - 1]?.cardId;
        const startIndex = cursorCardId === undefined
          ? 0
          : legacyDueCards.findIndex((card) => card.cardId === cursorCardId) + 1;

        expect(result.cards.map((card) => card.cardId)).toEqual(
          legacyDueCards.slice(startIndex, startIndex + 2).map((card) => card.cardId),
        );
      } finally {
        Date.now = originalNow;
      }
    });

    it("aggregates and matches canonically equivalent Unicode tags with deterministic display text", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        const unicodeTagCard = makeCard({
          cardId: "unicode-tag-card",
          frontText: "Unicode tag",
          backText: "back",
          tags: ["E\u0301clair"],
          dueAt: "2026-03-10T11:00:00.000Z",
          createdAt: "2026-03-10T09:00:00.000Z",
        });
        const otherCard = makeCard({
          cardId: "other-tag-card",
          frontText: "Other tag",
          backText: "back",
          tags: ["code"],
          dueAt: "2026-03-10T11:05:00.000Z",
          createdAt: "2026-03-10T09:05:00.000Z",
        });
        const equivalentUnicodeTagCard = makeCard({
          cardId: "equivalent-unicode-tag-card",
          frontText: "Equivalent Unicode tag",
          backText: "back",
          tags: ["Éclair"],
          dueAt: "2026-03-10T11:02:00.000Z",
          createdAt: "2026-03-10T09:02:00.000Z",
        });
        const unicodeDeck = makeDeck({
          deckId: "deck-unicode-tag",
          name: "Unicode tag",
          tags: ["e\u0301clair"],
          createdAt: "2026-03-10T08:00:00.000Z",
        });

        await replaceDecks(workspaceId, [unicodeDeck]);
        await replaceCards(workspaceId, [unicodeTagCard, equivalentUnicodeTagCard, otherCard]);

        const persistedFilter = parsePersistedReviewFilter(JSON.stringify({
          kind: "tags",
          tags: [" E\u0301CLAIR "],
        }));
        const tagQueueSnapshot = await loadReviewQueueSnapshot(workspaceId, persistedFilter, 10);
        const deckQueueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "deck", deckId: unicodeDeck.deckId }, 10);
        const tagTimelinePage = await loadReviewTimelinePage(workspaceId, persistedFilter, 10, null);
        const tagsSummary = await loadWorkspaceTagsSummary(workspaceId);

        expect(tagQueueSnapshot.resolvedReviewFilter).toEqual({
          kind: "tags",
          tags: ["Éclair"],
        });
        expect(tagQueueSnapshot.cards.map((card) => card.cardId)).toEqual([
          "unicode-tag-card",
          "equivalent-unicode-tag-card",
        ]);
        expect(tagQueueSnapshot.reviewCounts).toEqual({
          dueCount: 2,
          totalCount: 2,
        });
        expect(deckQueueSnapshot.cards.map((card) => card.cardId)).toEqual([
          "unicode-tag-card",
          "equivalent-unicode-tag-card",
        ]);
        expect(tagTimelinePage?.cards.map((card) => card.cardId)).toEqual([
          "unicode-tag-card",
          "equivalent-unicode-tag-card",
        ]);
        expect(tagsSummary.tags).toEqual([
          { tag: "Éclair", cardsCount: 2 },
          { tag: "code", cardsCount: 1 },
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("matches multiple tags with OR semantics and preserves an explicit empty match-none filter", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        const grammarCard = makeCard({
          cardId: "grammar-card",
          frontText: "Grammar",
          backText: "back",
          tags: ["grammar"],
          dueAt: null,
          createdAt: "2026-03-10T09:00:00.000Z",
        });
        const verbsCard = makeCard({
          cardId: "verbs-card",
          frontText: "Verbs",
          backText: "back",
          tags: ["verbs"],
          dueAt: null,
          createdAt: "2026-03-10T09:01:00.000Z",
        });
        const untaggedCard = makeCard({
          cardId: "untagged-card",
          frontText: "Untagged",
          backText: "back",
          tags: [],
          dueAt: null,
          createdAt: "2026-03-10T09:02:00.000Z",
        });
        await replaceCards(workspaceId, [grammarCard, verbsCard, untaggedCard]);

        const multipleTagsSnapshot = await loadReviewQueueSnapshot(
          workspaceId,
          { kind: "tags", tags: ["missing", "verbs", "grammar"] },
          10,
        );
        const emptyTagsSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "tags", tags: [] }, 10);
        const allCardsSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);

        expect(multipleTagsSnapshot.resolvedReviewFilter).toEqual({
          kind: "tags",
          tags: ["grammar", "verbs"],
        });
        expect(multipleTagsSnapshot.cards.map((card) => card.cardId)).toEqual(["grammar-card", "verbs-card"]);
        expect(multipleTagsSnapshot.reviewCounts).toEqual({ dueCount: 2, totalCount: 2 });
        expect(emptyTagsSnapshot.resolvedReviewFilter).toEqual({ kind: "tags", tags: [] });
        expect(emptyTagsSnapshot.cards).toEqual([]);
        expect(emptyTagsSnapshot.reviewCounts).toEqual({ dueCount: 0, totalCount: 0 });
        expect(allCardsSnapshot.cards.map((card) => card.cardId)).toEqual([
          "grammar-card",
          "verbs-card",
          "untagged-card",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("restores a persisted all-tag selection as All Cards only while it exactly matches the current tag set", async () => {
      const grammarCard = makeCard({
        cardId: "grammar-card",
        frontText: "Grammar",
        backText: "back",
        tags: ["Grammar"],
        dueAt: null,
        createdAt: "2026-03-10T09:00:00.000Z",
      });
      const verbsCard = makeCard({
        cardId: "verbs-card",
        frontText: "Verbs",
        backText: "back",
        tags: ["verbs"],
        dueAt: null,
        createdAt: "2026-03-10T09:01:00.000Z",
      });
      const untaggedCard = makeCard({
        cardId: "untagged-card",
        frontText: "Untagged",
        backText: "back",
        tags: [],
        dueAt: null,
        createdAt: "2026-03-10T09:02:00.000Z",
      });
      const persistedFilter = parsePersistedReviewFilter(JSON.stringify({
        kind: "tags",
        tags: [" VERBS ", "grammar"],
      }));
      await replaceCards(workspaceId, [grammarCard, verbsCard, untaggedCard]);

      const restoredAllTagsSnapshot = await loadReviewQueueSnapshot(workspaceId, persistedFilter, 10);

      expect(restoredAllTagsSnapshot.resolvedReviewFilter).toEqual({ kind: "allCards" });
      expect(restoredAllTagsSnapshot.cards.map((card) => card.cardId)).toEqual([
        "grammar-card",
        "verbs-card",
        "untagged-card",
      ]);
      const promotedPersistedFilter = parsePersistedReviewFilter(
        JSON.stringify(restoredAllTagsSnapshot.resolvedReviewFilter),
      );
      expect(promotedPersistedFilter).toEqual({ kind: "allCards" });

      const codeCard = makeCard({
        cardId: "code-card",
        frontText: "Code",
        backText: "back",
        tags: ["code"],
        dueAt: null,
        createdAt: "2026-03-10T09:03:00.000Z",
      });
      await replaceCards(workspaceId, [grammarCard, verbsCard, untaggedCard, codeCard]);

      const expandedTagSetSnapshot = await loadReviewQueueSnapshot(
        workspaceId,
        promotedPersistedFilter,
        10,
      );

      expect(expandedTagSetSnapshot.resolvedReviewFilter).toEqual({ kind: "allCards" });
      expect(expandedTagSetSnapshot.cards.map((card) => card.cardId)).toEqual([
        "grammar-card",
        "verbs-card",
        "untagged-card",
        "code-card",
      ]);

      await replaceCards(workspaceId, [grammarCard, untaggedCard]);

      const missingPersistedTagSnapshot = await loadReviewQueueSnapshot(workspaceId, persistedFilter, 10);

      expect(missingPersistedTagSnapshot.resolvedReviewFilter).toEqual({
        kind: "tags",
        tags: ["Grammar"],
      });
      expect(missingPersistedTagSnapshot.cards.map((card) => card.cardId)).toEqual(["grammar-card"]);
    });

    it("resolves selected tag ids and canonical tags in one cardTags transaction", async () => {
      const transactionSpy = vi.spyOn(IDBDatabase.prototype, "transaction");
      try {
        await loadReviewQueueSnapshot(workspaceId, { kind: "tags", tags: ["grammar", "medium"] }, 10);

        const cardTagsTransactions = transactionSpy.mock.calls.filter(([storeNames]) => {
          const names = typeof storeNames === "string" ? [storeNames] : [...storeNames];
          return names.includes("cardTags");
        });
        expect(cardTagsTransactions).toHaveLength(1);
      } finally {
        transactionSpy.mockRestore();
      }
    });

    it("counts each card once when workspace tags differ only by case", async () => {
      await replaceCards(workspaceId, [
        makeCard({
          cardId: "case-variant-card",
          frontText: "Case variants",
          backText: "back",
          tags: ["Grammar", "grammar"],
          dueAt: null,
          createdAt: "2026-03-10T09:00:00.000Z",
        }),
        makeCard({
          cardId: "lowercase-card",
          frontText: "Lowercase",
          backText: "back",
          tags: ["grammar"],
          dueAt: null,
          createdAt: "2026-03-10T09:01:00.000Z",
        }),
      ]);

      await expect(loadWorkspaceTagsSummary(workspaceId)).resolves.toEqual({
        tags: [{ tag: "Grammar", cardsCount: 2 }],
        totalCards: 2,
      });
    });
  });

  describe("timeline ordering", () => {
    it("matches review timeline ordering with timed due cards before null and future cards", async () => {
      const nowTimestamp = Date.parse("2025-01-08T00:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        const result = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 4, null);
        const legacyCards = legacyReviewCards(
          { kind: "allCards" },
          sampleCards,
          [deckFastGrammar, deckLongCode],
          nowTimestamp,
        );

        expect(result?.cards.map((card) => card.cardId)).toEqual(legacyCards.slice(0, 4).map((card) => card.cardId));
        expect(result?.nextCursor).toEqual(expect.any(String));
        expect(result?.cards.slice(0, 4).map((card) => card.cardId)).toEqual([
          "due-same-older",
          "due-same-later",
          "due-other",
          "null-older",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("keeps timed due ahead of null due ordering with stable cardId tie-breaks", async () => {
      const nowTimestamp = Date.parse("2025-01-08T00:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "card-b",
            frontText: "Null later B",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2025-01-03T10:00:00.000Z",
          }),
          makeCard({
            cardId: "card-a",
            frontText: "Null later A",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2025-01-03T10:00:00.000Z",
          }),
          makeCard({
            cardId: "null-older",
            frontText: "Null older",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2025-01-03T09:00:00.000Z",
          }),
          makeCard({
            cardId: "due-same-b",
            frontText: "Due same B",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2025-01-04T10:00:00.000Z",
            createdAt: "2025-01-05T10:00:00.000Z",
          }),
          makeCard({
            cardId: "due-same-a",
            frontText: "Due same A",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2025-01-04T10:00:00.000Z",
            createdAt: "2025-01-05T10:00:00.000Z",
          }),
          makeCard({
            cardId: "due-same-older",
            frontText: "Due same older",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2025-01-04T10:00:00.000Z",
            createdAt: "2025-01-05T09:00:00.000Z",
          }),
        ]);

        const result = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 6, null);

        expect(result?.cards.map((card) => card.cardId)).toEqual([
          "due-same-older",
          "due-same-a",
          "due-same-b",
          "null-older",
          "card-a",
          "card-b",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });
    });

  describe("queue ordering", () => {
    it("orders active review queue by recently reviewed due cards, other due cards, then null and leaves future or malformed cards for timeline", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "future-tomorrow",
            frontText: "Future tomorrow",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-11T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:55:00.000Z",
          }),
          makeCard({
            cardId: "recent-1155",
            frontText: "Recent 11:55",
            backText: "back",
            tags: ["code"],
            dueAt: "2026-03-10T11:55:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:55:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "malformed",
            frontText: "Malformed",
            backText: "back",
            tags: ["grammar"],
            dueAt: "not-a-date",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:55:00.000Z",
          }),
          makeCard({
            cardId: "deleted-new",
            frontText: "Deleted new",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
            deletedAt: "2026-03-10T11:55:00.000Z",
          }),
          makeCard({
            cardId: "old-yesterday",
            frontText: "Old yesterday",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-09T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "due-last-hour-old-review",
            frontText: "Due last hour old review",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:10:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T10:55:00.000Z",
          }),
          makeCard({
            cardId: "recent-1115",
            frontText: "Recent 11:15",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:15:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:15:00.000Z",
          }),
        ]);

        await replaceCards("other-workspace", [makeCard({
          cardId: "other-workspace-new",
          frontText: "Other workspace new",
          backText: "back",
          tags: [],
          dueAt: null,
          createdAt: "2026-03-10T09:00:00.000Z",
        })]);

        const queueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);
        const timelinePage = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 10, null);
        const grammarQueueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "tags", tags: ["grammar"] }, 10);
        const shortQueueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "tags", tags: ["grammar"] }, 1);
        const workspaceBadgeSummary = await loadReviewDueBadgeSummary(workspaceId, nowTimestamp);
        const nextDueAtMillis = Date.parse("2026-03-11T12:00:00.000Z");

        expect(queueSnapshot.cards.map((card) => card.cardId)).toEqual([
          "recent-1115",
          "recent-1155",
          "old-yesterday",
          "due-last-hour-old-review",
          "new-null",
        ]);
        expect(Object.prototype.hasOwnProperty.call(queueSnapshot.cards[0] ?? {}, "dueAtMillis")).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(queueSnapshot.cards[0] ?? {}, "fsrsLastReviewedAtMillis")).toBe(false);
        expect(queueSnapshot.reviewCounts).toEqual({
          dueCount: 5,
          totalCount: 7,
        });
        expect(workspaceBadgeSummary).toEqual({ ownerKey: null, dueCount: 5, nextDueAtMillis, localReviewSequence: 0 });
        expect(shortQueueSnapshot.cards).toHaveLength(1);
        expect(shortQueueSnapshot.reviewCounts.dueCount).toBe(4);
        expect(shortQueueSnapshot.nextDueAtMillis).toBe(nextDueAtMillis);
        expect(timelinePage?.cards.map((card) => card.cardId)).toEqual([
          "recent-1115",
          "recent-1155",
          "old-yesterday",
          "due-last-hour-old-review",
          "new-null",
          "future-tomorrow",
          "malformed",
        ]);
        expect(grammarQueueSnapshot.cards.map((card) => card.cardId)).toEqual([
          "recent-1115",
          "old-yesterday",
          "due-last-hour-old-review",
          "new-null",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });
    });

  describe("boundary parsing", () => {
    it("keeps recent review boundaries inclusive and excludes now plus one millisecond from the active queue", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "future-one-ms",
            frontText: "Future one ms",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.001Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T12:00:00.000Z",
          }),
          makeCard({
            cardId: "malformed-in-range",
            frontText: "Malformed in range",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:30:broken",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:30:00.000Z",
          }),
          makeCard({
            cardId: "old-one-ms",
            frontText: "Old one ms",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T10:59:59.999Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T10:59:59.999Z",
          }),
          makeCard({
            cardId: "due-now",
            frontText: "Due now",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T12:00:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "recent-cutoff",
            frontText: "Recent cutoff",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:00:00.000Z",
          }),
        ]);

        const queueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);
        const timelinePage = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 10, null);

        expect(queueSnapshot.cards.map((card) => card.cardId)).toEqual([
          "recent-cutoff",
          "due-now",
          "old-one-ms",
          "new-null",
        ]);
        expect(timelinePage?.cards.map((card) => card.cardId)).toEqual([
          "recent-cutoff",
          "due-now",
          "old-one-ms",
          "new-null",
          "future-one-ms",
          "malformed-in-range",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("excludes calendar-invalid non-null dueAt values from the active queue", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "valid-due",
            frontText: "Valid due",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:30:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "invalid-calendar-day",
            frontText: "Invalid calendar day",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-02-31T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "invalid-leap-day",
            frontText: "Invalid leap day",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-02-29T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "invalid-month",
            frontText: "Invalid month",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-13-10T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "invalid-minute",
            frontText: "Invalid minute",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:60:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "invalid-second",
            frontText: "Invalid second",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:60.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "numeric-string",
            frontText: "Numeric string",
            backText: "back",
            tags: ["grammar"],
            dueAt: "1000",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
        ]);

        const queueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);
        const timelinePage = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 10, null);

        expect(queueSnapshot.cards.map((card) => card.cardId)).toEqual([
          "valid-due",
          "new-null",
        ]);
        expect(queueSnapshot.reviewCounts).toEqual({
          dueCount: 2,
          totalCount: 8,
        });
        expect(timelinePage?.cards.map((card) => card.cardId)).toEqual([
          "valid-due",
          "new-null",
          "invalid-calendar-day",
          "invalid-leap-day",
          "invalid-minute",
          "invalid-month",
          "invalid-second",
          "numeric-string",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("includes non-canonical whole-second dueAt at the inclusive now boundary", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "due-now-short-z",
            frontText: "Due now short Z",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "future-one-ms",
            frontText: "Future one ms",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.001Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "malformed",
            frontText: "Malformed",
            backText: "back",
            tags: ["grammar"],
            dueAt: "not-a-date",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
        ]);

        const queueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);
        const timelinePage = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 10, null);
        const queueCardIds = queueSnapshot.cards.map((card) => card.cardId);

        expect(queueCardIds).toEqual([
          "due-now-short-z",
          "new-null",
        ]);
        expect(new Set(queueCardIds).size).toBe(queueCardIds.length);
        expect(timelinePage?.cards.map((card) => card.cardId)).toEqual([
          "due-now-short-z",
          "new-null",
          "future-one-ms",
          "malformed",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });

    it("includes short fractional dueAt variants at the inclusive now boundary without duplicates", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.100Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "old-cutoff-second",
            frontText: "Old cutoff second",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:00:00Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "recent-cutoff-short-fraction",
            frontText: "Recent cutoff short fraction",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:00:00.1Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:00:00.100Z",
          }),
          makeCard({
            cardId: "due-now-canonical",
            frontText: "Due now canonical",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.100Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T12:00:00.100Z",
          }),
          makeCard({
            cardId: "due-now-short-fraction",
            frontText: "Due now short fraction",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.1Z",
            createdAt: "2026-03-10T09:03:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T12:00:00.1Z",
          }),
          makeCard({
            cardId: "due-now-two-digit-fraction",
            frontText: "Due now two digit fraction",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.10Z",
            createdAt: "2026-03-10T09:02:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T12:00:00.100Z",
          }),
          makeCard({
            cardId: "future-one-ms",
            frontText: "Future one ms",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.101Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "malformed",
            frontText: "Malformed",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.broken",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
        ]);

        const queueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);
        const timelinePage = await loadReviewTimelinePage(workspaceId, { kind: "allCards" }, 10, null);
        const queueCardIds = queueSnapshot.cards.map((card) => card.cardId);

        expect(queueCardIds).toEqual([
          "recent-cutoff-short-fraction",
          "due-now-canonical",
          "due-now-two-digit-fraction",
          "due-now-short-fraction",
          "old-cutoff-second",
          "new-null",
        ]);
        expect(new Set(queueCardIds).size).toBe(queueCardIds.length);
        expect(timelinePage?.cards.map((card) => card.cardId)).toEqual([
          "recent-cutoff-short-fraction",
          "due-now-canonical",
          "due-now-two-digit-fraction",
          "due-now-short-fraction",
          "old-cutoff-second",
          "new-null",
          "future-one-ms",
          "malformed",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });
    });

  describe("cursor pagination", () => {
    it("continues active review chunks across recently reviewed due, other due, and null buckets when the cursor card is excluded", async () => {
      const nowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const originalNow = Date.now;
      Date.now = () => nowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "recent-1115",
            frontText: "Recent 11:15",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:15:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:15:00.000Z",
          }),
          makeCard({
            cardId: "recent-1155",
            frontText: "Recent 11:55",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:55:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:55:00.000Z",
          }),
          makeCard({
            cardId: "old-yesterday",
            frontText: "Old yesterday",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-09T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "future-tomorrow",
            frontText: "Future tomorrow",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-11T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
        ]);

        const initialSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 2);
        const chunk = await loadReviewQueueChunk(
          workspaceId,
          { kind: "allCards" },
          initialSnapshot.nextCursor,
          2,
          new Set(["recent-1155"]),
        );

        expect(initialSnapshot.cards.map((card) => card.cardId)).toEqual([
          "recent-1115",
          "recent-1155",
        ]);
        expect(chunk.cards.map((card) => card.cardId)).toEqual([
          "old-yesterday",
          "new-null",
        ]);
        expect(chunk.nextCursor).toBeNull();
      } finally {
        Date.now = originalNow;
      }
    });

    it("continues active review chunks from the original queue window when the recent boundary moves", async () => {
      const initialNowTimestamp = Date.parse("2026-03-10T12:00:00.000Z");
      const laterNowTimestamp = Date.parse("2026-03-10T12:20:00.000Z");
      const originalNow = Date.now;
      Date.now = () => initialNowTimestamp;

      try {
        await replaceCards(workspaceId, [
          makeCard({
            cardId: "recent-1105",
            frontText: "Recent 11:05",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:05:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:05:00.000Z",
          }),
          makeCard({
            cardId: "recent-1110",
            frontText: "Recent 11:10",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:10:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:10:00.000Z",
          }),
          makeCard({
            cardId: "recent-1115",
            frontText: "Recent 11:15",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T11:15:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T11:15:00.000Z",
          }),
          makeCard({
            cardId: "old-1000",
            frontText: "Old 10:00",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T10:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
          makeCard({
            cardId: "new-null",
            frontText: "New null",
            backText: "back",
            tags: ["grammar"],
            dueAt: null,
            createdAt: "2026-03-10T09:00:00.000Z",
          }),
        ]);

        const initialSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 2);
        Date.now = () => laterNowTimestamp;
        const chunk = await loadReviewQueueChunk(
          workspaceId,
          { kind: "allCards" },
          initialSnapshot.nextCursor,
          2,
          new Set(initialSnapshot.cards.map((card) => card.cardId)),
        );

        expect(initialSnapshot.cards.map((card) => card.cardId)).toEqual([
          "recent-1105",
          "recent-1110",
        ]);
        expect(chunk.cards.map((card) => card.cardId)).toEqual([
          "recent-1115",
          "old-1000",
        ]);
      } finally {
        Date.now = originalNow;
      }
    });
  });

});
