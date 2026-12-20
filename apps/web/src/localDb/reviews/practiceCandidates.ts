import { isCardEligibleForReview, normalizeTagKey } from "../../appData/domain";
import type { Card, CloudSettings, Deck, ReviewFilter } from "../../types";
import { readNonDeletedStoredCard, requestStoredCard } from "../cards/cards";
import { loadDeckRecord } from "../cards/decks";
import { closeDatabaseAfter, describeIndexedDbError, retryReadonlyOnLostCursor, type StoredCard } from "../core/database";
import { readReviewRequest, requestReviewSettings, requireReviewOwner } from "./reviewSchedule";

const pageSize = 64;

export type PracticeCursor = Readonly<{ createdAt: string; cardId: string }>;

type PracticePage = Readonly<{
  cards: ReadonlyArray<Card>;
  nextCursor: PracticeCursor | null;
}>;

export type PracticeCandidates = Readonly<{
  loadPage: (after: PracticeCursor | null, limit: number, exclude: (cardId: string) => boolean) => Promise<PracticePage>;
  loadCards: (cardIds: ReadonlyArray<string>, pinnedIds?: ReadonlyArray<string>) => Promise<ReadonlyMap<string, Card>>;
}>;

type Candidate = Pick<StoredCard, "deletedAt" | "status" | "tags" | "metadata">;

function practiceFilter(
  filter: ReviewFilter,
  deck: Deck | null,
): (card: Candidate) => boolean {
  if (filter.kind === "allCards") return isCardEligibleForReview;
  if (filter.kind === "catalogImport") {
    return (card) => isCardEligibleForReview(card) && card.metadata.source?.importId === filter.importId;
  }

  const tags = filter.kind === "tags" ? filter.tags : deck?.filterDefinition.tags;
  if (filter.kind === "deck" && tags?.length === 0) return isCardEligibleForReview;
  const tagKeys = new Set(tags?.map(normalizeTagKey));
  return (card) => isCardEligibleForReview(card) && card.tags.some((tag) => tagKeys.has(normalizeTagKey(tag)));
}

export function createPracticeCandidates(
  workspaceId: string,
  resolvedReviewFilter: ReviewFilter,
  owner: CloudSettings | null,
): PracticeCandidates {
  const deckId = resolvedReviewFilter.kind === "deck" ? resolvedReviewFilter.deckId : null;

  async function openRead(database: IDBDatabase): Promise<Readonly<{
    transaction: IDBTransaction;
    accepts: (card: Candidate) => boolean;
  }>> {
    const transaction = database.transaction(deckId === null ? ["cards", "meta"] : ["cards", "meta", "decks"], "readonly");
    const [record, deck] = await Promise.all([
      readReviewRequest(requestReviewSettings(transaction), "IndexedDB Practice owner read failed"),
      deckId === null ? null : loadDeckRecord(transaction, workspaceId, deckId),
    ]);
    requireReviewOwner(owner, record?.settings ?? null);
    return { transaction, accepts: practiceFilter(resolvedReviewFilter, deck) };
  }

  async function loadPage(
    after: PracticeCursor | null,
    limit: number,
    exclude: (cardId: string) => boolean,
  ): Promise<PracticePage> {
    if (after !== null) await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
    return retryReadonlyOnLostCursor("review_screen_snapshot", async (database) => {
      const { transaction, accepts } = await openRead(database);
      return scanPage(transaction, accepts, after, limit, exclude);
    });
  }

  function scanPage(
    transaction: IDBTransaction,
    accepts: (card: Candidate) => boolean,
    after: PracticeCursor | null,
    limit: number,
    exclude: (cardId: string) => boolean,
  ): Promise<PracticePage> {
    return new Promise<PracticePage>((resolve, reject) => {
      const index = transaction.objectStore("cards").index("workspaceId_createdAt_cardId");
      const lower = after === null ? [workspaceId] : [workspaceId, after.createdAt, after.cardId];
      const request = index.openCursor(IDBKeyRange.bound(lower, [workspaceId, []], after !== null, true));
      const cards: Array<Card> = [];
      let nextCursor: PracticeCursor | null = null;
      let scanned = 0;
      transaction.onabort = () => reject(describeIndexedDbError("Practice card scan aborted", transaction.error));
      transaction.oncomplete = () => resolve({ cards, nextCursor });
      request.onerror = () => reject(describeIndexedDbError("Practice card scan failed", request.error));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor === null) return;
        try {
          // The creation index visits a card once, even when several selected tags match it.
          const [, createdAt, cardId] = cursor.key as [string, string, string];
          if (!exclude(cardId)) {
            const record = cursor.value as StoredCard;
            const card = accepts(record) ? readNonDeletedStoredCard(record) : null;
            if (card !== null) cards.push(card);
          }
          scanned += 1;
          if (scanned === pageSize || cards.length === limit) {
            nextCursor = { createdAt, cardId };
            return;
          }
          cursor.continue();
        } catch (error) {
          reject(error);
        }
      };
    });
  }

  async function loadCards(cardIds: ReadonlyArray<string>, pinnedIds?: ReadonlyArray<string>): Promise<ReadonlyMap<string, Card>> {
    return closeDatabaseAfter(async (database) => {
      const { transaction, accepts } = await openRead(database);
      const store = transaction.objectStore("cards");
      const records = await Promise.all(cardIds.map((id) =>
        readReviewRequest(requestStoredCard(store, workspaceId, id), "IndexedDB Practice card read failed"),
      ));
      const cards = new Map<string, Card>();
      for (const record of records) {
        const card = record !== undefined && (accepts(record) || (pinnedIds?.includes(record.cardId) && isCardEligibleForReview(record)))
          ? readNonDeletedStoredCard(record) : null;
        if (card !== null) cards.set(card.cardId, card);
      }
      return cards;
    });
  }

  return { loadPage, loadCards };
}
