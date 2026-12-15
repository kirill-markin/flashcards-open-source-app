import type {
  Card,
  Deck,
  DeckCardStats,
  DecksListSnapshot,
} from "../../../types";
import {
  isCardNew,
  isCardReviewed,
  matchesDeckFilterDefinition,
} from "../../../appData/domain";
import { iterateReviewCountCards, loadReviewDeferrals } from "../../reviews/reviewSchedule";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  describeIndexedDbError,
  runReadwrite,
  type StoredDeck,
} from "../../core/database";

function toDeck({ lastSyncHotChangeId: _lastSyncHotChangeId, ...deck }: StoredDeck): Deck {
  return deck;
}

type DeckStatsAccumulator = Readonly<{
  totalCards: number;
  dueCards: number;
  newCards: number;
  reviewedCards: number;
}>;

async function iterateDecksByCreatedAtDesc(
  transaction: IDBTransaction,
  workspaceId: string,
  onDeck: (deck: Deck) => boolean | void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const decksStore = transaction.objectStore("decks");
    const range = IDBKeyRange.bound([workspaceId], [workspaceId, []]);
    const request = decksStore.index("workspaceId_createdAt_deckId").openCursor(range, "prev");
    let isResolved = false;

    const finish = (): void => {
      if (isResolved) {
        return;
      }

      isResolved = true;
      resolve();
    };

    request.onerror = () => {
      reject(describeIndexedDbError("IndexedDB deck iteration failed", request.error));
    };

    transaction.onerror = () => {
      reject(describeIndexedDbError("IndexedDB transaction failed", transaction.error));
    };

    request.onsuccess = (event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (cursor === null) {
        finish();
        return;
      }

      const deck = cursor.value as StoredDeck;
      const shouldContinue = onDeck(toDeck(deck));
      if (shouldContinue === false) {
        finish();
        return;
      }

      cursor.continue();
    };
  });
}

export async function loadDeckRecord(transaction: IDBTransaction, workspaceId: string, deckId: string): Promise<Deck | null> {
  const deck = await new Promise<StoredDeck | undefined>((resolve, reject) => {
    const request = transaction.objectStore("decks").get([workspaceId, deckId]);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(describeIndexedDbError("IndexedDB deck read failed", request.error));
  });
  if (deck === undefined || deck.deletedAt !== null) {
    return null;
  }

  return toDeck(deck);
}

function emptyDeckStatsAccumulator(): DeckStatsAccumulator {
  return {
    totalCards: 0,
    dueCards: 0,
    newCards: 0,
    reviewedCards: 0,
  };
}

function appendCardToDeckStats(
  stats: DeckStatsAccumulator,
  card: Card,
  isDue: boolean,
): DeckStatsAccumulator {
  return {
    totalCards: stats.totalCards + 1,
    dueCards: stats.dueCards + Number(isDue),
    newCards: stats.newCards + (isCardNew(card) ? 1 : 0),
    reviewedCards: stats.reviewedCards + (isCardReviewed(card) ? 1 : 0),
  };
}

function toDeckCardStats(stats: DeckStatsAccumulator): DeckCardStats {
  return {
    totalCards: stats.totalCards,
    dueCards: stats.dueCards,
    newCards: stats.newCards,
    reviewedCards: stats.reviewedCards,
  };
}

function deleteWorkspaceDecks(
  store: IDBObjectStore,
  workspaceId: string,
): IDBRequest<IDBValidKey[]> {
  const request = store.getAllKeys();
  request.onsuccess = () => {
    for (const key of request.result) {
      if (!Array.isArray(key) || key[0] !== workspaceId) {
        continue;
      }

      store.delete(key);
    }
  };
  return request;
}

async function loadActiveDecksInTransaction(transaction: IDBTransaction, workspaceId: string): Promise<ReadonlyArray<Deck>> {
  const decks: Array<Deck> = [];
  await iterateDecksByCreatedAtDesc(transaction, workspaceId, (deck) => {
    if (deck.deletedAt === null) {
      decks.push(deck);
    }
    return true;
  });
  return decks;
}

export async function loadActiveDecksWithDatabase(database: IDBDatabase, workspaceId: string): Promise<ReadonlyArray<Deck>> {
  return loadActiveDecksInTransaction(database.transaction("decks", "readonly"), workspaceId);
}

export async function loadAllActiveDecksForSql(workspaceId: string): Promise<ReadonlyArray<Deck>> {
  return closeDatabaseAfter((database) => loadActiveDecksWithDatabase(database, workspaceId));
}

export async function loadDecksListSnapshot(workspaceId: string): Promise<DecksListSnapshot> {
  return closeDatabaseAfter(async (database) => {
    const nowTimestamp = Date.now();
    const transaction = database.transaction(["decks", "cards", "meta", "reviewDeferrals"], "readonly");
    const [decks, deferrals] = await Promise.all([
      loadActiveDecksInTransaction(transaction, workspaceId),
      loadReviewDeferrals(transaction, workspaceId, nowTimestamp),
    ]);
    let allCardsStats = emptyDeckStatsAccumulator();
    let nextDueAtMillis: number | null = null;
    const deckStatsById = new Map<string, DeckStatsAccumulator>(
      decks.map((deck) => [deck.deckId, emptyDeckStatsAccumulator()] as const),
    );

    await iterateReviewCountCards(transaction, workspaceId, deferrals, nowTimestamp, (card, availableAt) => {
      const isDue = availableAt !== null && availableAt <= nowTimestamp;
      if (availableAt !== null && availableAt > nowTimestamp && (nextDueAtMillis === null || availableAt < nextDueAtMillis)) {
        nextDueAtMillis = availableAt;
      }
      allCardsStats = appendCardToDeckStats(allCardsStats, card, isDue);
      for (const deck of decks) {
        if (matchesDeckFilterDefinition(deck.filterDefinition, card) === false) {
          continue;
        }

        const currentStats = deckStatsById.get(deck.deckId);
        if (currentStats === undefined) {
          throw new Error(`Deck stats accumulator is missing: ${deck.deckId}`);
        }
        deckStatsById.set(deck.deckId, appendCardToDeckStats(currentStats, card, isDue));
      }
    });

    return {
      ownerKey: deferrals.ownerKey,
      nextDueAtMillis,
      allCardsStats: toDeckCardStats(allCardsStats),
      deckSummaries: decks.map((deck) => {
        const stats = deckStatsById.get(deck.deckId);
        if (stats === undefined) {
          throw new Error(`Deck stats accumulator is missing: ${deck.deckId}`);
        }

        return {
          deckId: deck.deckId,
          name: deck.name,
          filterDefinition: deck.filterDefinition,
          createdAt: deck.createdAt,
          totalCards: stats.totalCards,
          dueCards: stats.dueCards,
          newCards: stats.newCards,
          reviewedCards: stats.reviewedCards,
        };
      }),
    };
  });
}

export async function loadDeckById(workspaceId: string, deckId: string): Promise<Deck | null> {
  return closeDatabaseAfter((database) => loadDeckRecord(database.transaction("decks", "readonly"), workspaceId, deckId));
}

export async function replaceDecks(workspaceId: string, decks: ReadonlyArray<Deck>): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["decks"], (transaction) => deleteWorkspaceDecks(transaction.objectStore("decks"), workspaceId));

    await runReadwrite(database, ["decks"], (transaction) => {
      const store = transaction.objectStore("decks");
      for (const deck of decks) {
        store.put(deck);
      }
      return null;
    });
  });
}

export function putDeckInTransaction(transaction: IDBTransaction, deck: StoredDeck): void {
  transaction.objectStore("decks").put(deck);
}

export async function putDeck(deck: Deck): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["decks"], (transaction) => {
      putDeckInTransaction(transaction, deck);
      return null;
    });
  });
}
