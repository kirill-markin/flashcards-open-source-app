import { isCardEligibleForReview, normalizeTagKey } from "../../appData/domain";
import type { Card, DeckSummary, ReviewFilter } from "../../types";
import { loadCardsByIds, readNonDeletedStoredCard } from "../cards/cards";
import { describeIndexedDbError, retryReadonlyOnLostCursor, type StoredCard } from "../core/database";

const pageSize = 64;

export type PracticeCursor = Readonly<{ createdAt: string; cardId: string }>;

type PracticePage = Readonly<{
  cards: ReadonlyArray<Card>;
  nextCursor: PracticeCursor | null;
}>;

export type PracticeCandidates = Readonly<{
  loadPage: (after: PracticeCursor | null, limit: number, exclude: (cardId: string) => boolean) => Promise<PracticePage>;
  loadCards: (cardIds: ReadonlyArray<string>) => Promise<ReadonlyMap<string, Card>>;
}>;

type Candidate = Pick<StoredCard, "deletedAt" | "status" | "tags" | "metadata">;

function practiceFilter(
  filter: ReviewFilter,
  decks: ReadonlyArray<DeckSummary>,
): (card: Candidate) => boolean {
  if (filter.kind === "allCards") return isCardEligibleForReview;
  if (filter.kind === "catalogImport") {
    return (card) => isCardEligibleForReview(card) && card.metadata.source?.importId === filter.importId;
  }

  const tags = filter.kind === "tags"
    ? filter.tags
    : decks.find((deck) => deck.deckId === filter.deckId)?.filterDefinition.tags;
  if (filter.kind === "deck" && tags?.length === 0) return isCardEligibleForReview;
  const tagKeys = new Set(tags?.map(normalizeTagKey));
  return (card) => isCardEligibleForReview(card) && card.tags.some((tag) => tagKeys.has(normalizeTagKey(tag)));
}

export function createPracticeCandidates(
  workspaceId: string,
  resolvedReviewFilter: ReviewFilter,
  deckSummaries: ReadonlyArray<DeckSummary>,
): PracticeCandidates {
  const accepts = practiceFilter(resolvedReviewFilter, deckSummaries);

  async function loadPage(
    after: PracticeCursor | null,
    limit: number,
    exclude: (cardId: string) => boolean,
  ): Promise<PracticePage> {
    if (after !== null) await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
    return retryReadonlyOnLostCursor("review_screen_snapshot", (database) => new Promise<PracticePage>((resolve, reject) => {
      const transaction = database.transaction("cards", "readonly");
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
    }));
  }

  async function loadCards(cardIds: ReadonlyArray<string>): Promise<ReadonlyMap<string, Card>> {
    const cards = await loadCardsByIds(workspaceId, cardIds);
    return new Map([...cards].filter(([, card]) => accepts(card)));
  }

  return { loadPage, loadCards };
}
