import { vi } from "vitest";
import {
  compareCardsForReviewOrder,
  makeDefaultCardMetadata,
  matchesCardFilter,
  matchesDeckFilterDefinition,
  normalizeTagKey,
} from "../../appData/domain";
import { parseDueAtMillis } from "../../appData/domain/dueAt";
import { clearWebSyncCache } from "./cache";
import { replaceCards } from "../cards/cards";
import { replaceDecks } from "../cards/decks";
import type { Card, CardMetadata, Deck, QueryCardsInput, ReviewFilter } from "../../types";

export const workspaceId = "workspace-1";

export function makeCard(input: Readonly<{
  cardId: string;
  frontText: string;
  backText: string;
  cardType?: string;
  metadata?: CardMetadata;
  tags: ReadonlyArray<string>;
  dueAt: string | null;
  createdAt: string;
  updatedAt?: string;
  fsrsLastReviewedAt?: string | null;
  reps?: number;
  lapses?: number;
  deletedAt?: string | null;
}>): Card {
  const updatedAt = input.updatedAt ?? input.createdAt;
  return {
    cardId: input.cardId,
    frontText: input.frontText,
    backText: input.backText,
    cardType: input.cardType ?? "basic",
    status: "active",
    metadata: input.metadata ?? makeDefaultCardMetadata(input.createdAt),
    tags: [...input.tags],
    dueAt: input.dueAt,
    createdAt: input.createdAt,
    reps: input.reps ?? 0,
    lapses: input.lapses ?? 0,
    fsrsCardState: "new",
    fsrsStepIndex: null,
    fsrsStability: null,
    fsrsDifficulty: null,
    fsrsLastReviewedAt: input.fsrsLastReviewedAt ?? null,
    fsrsScheduledDays: null,
    clientUpdatedAt: updatedAt,
    lastModifiedByReplicaId: "device-1",
    lastOperationId: `op-${input.cardId}`,
    updatedAt,
    deletedAt: input.deletedAt ?? null,
  };
}

export function makeDeck(input: Readonly<{
  deckId: string;
  name: string;
  tags: ReadonlyArray<string>;
  createdAt: string;
}>): Deck {
  return {
    deckId: input.deckId,
    workspaceId,
    name: input.name,
    filterDefinition: {
      version: 2,
      tags: [...input.tags],
    },
    createdAt: input.createdAt,
    clientUpdatedAt: input.createdAt,
    lastModifiedByReplicaId: "device-1",
    lastOperationId: `op-${input.deckId}`,
    updatedAt: input.createdAt,
    deletedAt: null,
  };
}

function normalizeSearchText(searchText: string | null): string | null {
  if (searchText === null) {
    return null;
  }

  const normalizedSearchText = searchText.trim().toLowerCase();
  return normalizedSearchText === "" ? null : normalizedSearchText;
}

function matchesSearchText(card: Card, searchText: string | null): boolean {
  if (searchText === null) {
    return true;
  }

  const cardFields = [card.frontText, card.backText, ...card.tags].map((value) => value.toLowerCase());
  return cardFields.some((value) => value.includes(searchText));
}

function compareNullableText(left: string | null, right: string | null, direction: "asc" | "desc"): number {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return direction === "asc" ? -1 : 1;
  }
  if (right === null) {
    return direction === "asc" ? 1 : -1;
  }

  return direction === "asc"
    ? left.localeCompare(right)
    : right.localeCompare(left);
}

function compareText(left: string, right: string, direction: "asc" | "desc"): number {
  return direction === "asc"
    ? left.localeCompare(right, undefined, { sensitivity: "base" })
    : right.localeCompare(left, undefined, { sensitivity: "base" });
}

function compareNumber(left: number, right: number, direction: "asc" | "desc"): number {
  return direction === "asc" ? left - right : right - left;
}

function compareCardsForCardsQuery(
  leftCard: Card,
  rightCard: Card,
  sorts: QueryCardsInput["sorts"],
): number {
  for (const sort of sorts) {
    let difference = 0;

    if (sort.key === "frontText") {
      difference = compareText(leftCard.frontText, rightCard.frontText, sort.direction);
    } else if (sort.key === "backText") {
      difference = compareText(leftCard.backText, rightCard.backText, sort.direction);
    } else if (sort.key === "tags") {
      difference = compareText(leftCard.tags.join(","), rightCard.tags.join(","), sort.direction);
    } else if (sort.key === "dueAt") {
      difference = compareNullableText(leftCard.dueAt, rightCard.dueAt, sort.direction);
    } else if (sort.key === "reps") {
      difference = compareNumber(leftCard.reps, rightCard.reps, sort.direction);
    } else if (sort.key === "lapses") {
      difference = compareNumber(leftCard.lapses, rightCard.lapses, sort.direction);
    } else if (sort.key === "updatedAt") {
      difference = compareText(leftCard.updatedAt, rightCard.updatedAt, sort.direction);
    }

    if (difference !== 0) {
      return difference;
    }
  }

  const updatedAtDifference = rightCard.updatedAt.localeCompare(leftCard.updatedAt);
  if (updatedAtDifference !== 0) {
    return updatedAtDifference;
  }

  return leftCard.cardId.localeCompare(rightCard.cardId);
}

export function isCardDueForTest(card: Card, nowTimestamp: number): boolean {
  if (card.dueAt === null) {
    return true;
  }

  const dueAtMillis = parseDueAtMillis(card.dueAt);
  return dueAtMillis !== null && dueAtMillis <= nowTimestamp;
}

function resolveLegacyReviewFilter(
  reviewFilter: ReviewFilter,
  cards: ReadonlyArray<Card>,
  decks: ReadonlyArray<Deck>,
): ReviewFilter {
  if (reviewFilter.kind === "allCards") {
    return reviewFilter;
  }

  if (reviewFilter.kind === "deck") {
    return decks.some((deck) => deck.deckId === reviewFilter.deckId)
      ? reviewFilter
      : { kind: "allCards" };
  }

  if (reviewFilter.kind === "catalogImport") {
    return reviewFilter;
  }

  const canonicalTagsByKey = new Map(
    cards.flatMap((card) => card.tags).map((tag) => [normalizeTagKey(tag), tag] as const),
  );
  return {
    kind: "tags",
    tags: reviewFilter.tags
      .map((tag) => canonicalTagsByKey.get(normalizeTagKey(tag)) ?? null)
      .filter((tag): tag is string => tag !== null),
  };
}

export function resolveLegacyReviewFilterForTest(
  reviewFilter: ReviewFilter,
  cards: ReadonlyArray<Card>,
  decks: ReadonlyArray<Deck>,
): ReviewFilter {
  return resolveLegacyReviewFilter(reviewFilter, cards, decks);
}

export function legacyReviewCards(
  reviewFilter: ReviewFilter,
  cards: ReadonlyArray<Card>,
  decks: ReadonlyArray<Deck>,
  nowTimestamp: number,
): ReadonlyArray<Card> {
  const activeCards = cards.filter((card) => card.deletedAt === null);
  const resolvedReviewFilter = resolveLegacyReviewFilter(reviewFilter, activeCards, decks);

  const matchingCards = resolvedReviewFilter.kind === "allCards"
    ? activeCards
    : resolvedReviewFilter.kind === "deck"
      ? activeCards.filter((card) => {
        const deck = decks.find((candidateDeck) => candidateDeck.deckId === resolvedReviewFilter.deckId);
        return deck === undefined ? true : matchesDeckFilterDefinition(deck.filterDefinition, card);
      })
      : resolvedReviewFilter.kind === "catalogImport"
        ? activeCards.filter((card) => card.metadata.source?.importId === resolvedReviewFilter.importId)
        : activeCards.filter((card) => {
          const requestedTagKeys = new Set(resolvedReviewFilter.tags.map((tag) => normalizeTagKey(tag)));
          return card.tags.some((tag) => requestedTagKeys.has(normalizeTagKey(tag)));
        });

  return [...matchingCards].sort((leftCard, rightCard) => compareCardsForReviewOrder(leftCard, rightCard, nowTimestamp));
}

export function legacyQueryCards(
  cards: ReadonlyArray<Card>,
  input: QueryCardsInput,
): Readonly<{
  cards: ReadonlyArray<Card>;
  totalCount: number;
}> {
  const activeCards = cards.filter((card) => card.deletedAt === null);
  const matchingCards = activeCards
    .filter((card) => matchesSearchText(card, normalizeSearchText(input.searchText)))
    .filter((card) => input.filter === null || matchesCardFilter(input.filter, card))
    .sort((leftCard, rightCard) => compareCardsForCardsQuery(leftCard, rightCard, input.sorts));

  return {
    cards: matchingCards,
    totalCount: matchingCards.length,
  };
}

export const deckFastGrammar = makeDeck({
  deckId: "deck-fast-grammar",
  name: "Fast grammar",
  tags: ["grammar"],
  createdAt: "2025-01-01T00:00:00.000Z",
});

export const deckLongCode = makeDeck({
  deckId: "deck-long-code",
  name: "Long code",
  tags: ["code"],
  createdAt: "2025-01-02T00:00:00.000Z",
});

export const sampleCards: ReadonlyArray<Card> = [
  makeCard({
    cardId: "null-later",
    frontText: "Null later",
    backText: "back",
    tags: ["grammar"],
    dueAt: null,
    createdAt: "2025-01-03T10:00:00.000Z",
  }),
  makeCard({
    cardId: "null-older",
    frontText: "Null older",
    backText: "back",
    tags: ["grammar", "shared"],
    dueAt: null,
    createdAt: "2025-01-03T09:00:00.000Z",
  }),
  makeCard({
    cardId: "due-same-later",
    frontText: "Due same later",
    backText: "search target",
    tags: ["code", "shared"],
    dueAt: "2025-01-04T10:00:00.000Z",
    createdAt: "2025-01-05T10:00:00.000Z",
    reps: 2,
  }),
  makeCard({
    cardId: "due-same-older",
    frontText: "Due same older",
    backText: "search target older",
    tags: ["code"],
    dueAt: "2025-01-04T10:00:00.000Z",
    createdAt: "2025-01-05T09:00:00.000Z",
    reps: 1,
  }),
  makeCard({
    cardId: "due-other",
    frontText: "Due other",
    backText: "back",
    tags: ["grammar", "medium"],
    dueAt: "2025-01-06T08:00:00.000Z",
    createdAt: "2025-01-06T09:00:00.000Z",
  }),
  makeCard({
    cardId: "future-a",
    frontText: "Future A",
    backText: "future back",
    tags: ["grammar"],
    dueAt: "2025-01-09T12:00:00.000Z",
    createdAt: "2025-01-07T09:00:00.000Z",
  }),
  makeCard({
    cardId: "future-b",
    frontText: "Future B",
    backText: "future search",
    tags: ["code"],
    dueAt: "2025-01-10T12:00:00.000Z",
    createdAt: "2025-01-08T09:00:00.000Z",
  }),
  makeCard({
    cardId: "deleted-card",
    frontText: "Deleted",
    backText: "back",
    tags: ["grammar"],
    dueAt: null,
    createdAt: "2025-01-08T10:00:00.000Z",
    deletedAt: "2025-01-08T12:00:00.000Z",
  }),
];

export async function seedCursorFixtures(): Promise<void> {
  await clearWebSyncCache();
  await replaceDecks(workspaceId, [deckFastGrammar, deckLongCode]);
  await replaceCards(workspaceId, sampleCards);
}

export function beforeFakeIndexedDbCursorContinuation(callback: (cursor: IDBCursor) => void): () => void {
  // The fake operation runs under IndexedDB's request error dispatch and abort handling.
  const cursor = IDBCursor.prototype as IDBCursor & {
    _iterate(key: IDBValidKey | undefined, primaryKey: IDBValidKey | undefined): IDBCursor | null;
  };
  const iterate = cursor._iterate;
  const spy = vi.spyOn(cursor, "_iterate").mockImplementation(function (this: IDBCursor, key, primaryKey) {
    if (this.key !== undefined) {
      callback(this);
    }
    return iterate.call(this, key, primaryKey);
  });
  return () => spy.mockRestore();
}
