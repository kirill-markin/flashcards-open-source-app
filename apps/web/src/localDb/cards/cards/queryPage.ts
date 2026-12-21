import { matchesCardFilter } from "../../../appData/domain";
import type { Card, QueryCardsInput, QueryCardsPage } from "../../../types";
import { closeDatabaseAfter, getFromStore, type StoredCard } from "../../core/database";
import { decodeCursor, encodeCursor } from "../../core/queryShared";
import { loadAllowedCardIdsForTags } from "../tags";
import { iterateCardsByIndex, makeWorkspaceKeyRange, toCard } from "./storedCardReads";

async function iterateCardsByUpdatedAtDesc(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: Card) => void,
): Promise<void> {
  let currentUpdatedAt: string | undefined;
  let currentGroup: Array<Card> = [];

  function flushCurrentGroup(): void {
    currentGroup.sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    for (const card of currentGroup) {
      onCard(card);
    }
    currentGroup = [];
  }

  await iterateCardsByIndex(
    database.transaction("cards", "readonly"),
    workspaceId,
    {
      indexName: "workspaceId_updatedAt_cardId",
      direction: "prev",
      keyRange: makeWorkspaceKeyRange(workspaceId),
    },
    toCard,
    (card) => {
      if (currentUpdatedAt !== card.updatedAt) {
        flushCurrentGroup();
        currentUpdatedAt = card.updatedAt;
      }

      currentGroup.push(card);
    },
  );

  flushCurrentGroup();
}

async function iterateCardsByDueAtAsc(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: Card) => void,
): Promise<void> {
  await iterateCardsByIndex(
    database.transaction("cards", "readonly"),
    workspaceId,
    {
      indexName: "workspaceId_dueAt_cardId",
      direction: "next",
      keyRange: makeWorkspaceKeyRange(workspaceId),
    },
    toCard,
    onCard,
  );
}

function isDefaultUpdatedAtDescendingSort(
  sorts: QueryCardsInput["sorts"],
): boolean {
  return sorts.length === 0 || (
    sorts.length === 1
    && sorts[0]?.key === "updatedAt"
    && sorts[0].direction === "desc"
  );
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

function decodeCardsCursorCardId(cursor: string): string {
  const parsedCursor = decodeCursor(cursor);
  const cardId = parsedCursor.cardId;
  if (typeof cardId !== "string" || cardId === "") {
    throw new Error("cards cursor.cardId must be a non-empty string");
  }

  return cardId;
}

async function loadCardsCursorCard(
  database: IDBDatabase,
  workspaceId: string,
  cursor: string | null,
): Promise<Card | null> {
  if (cursor === null) {
    return null;
  }

  const cardId = decodeCardsCursorCardId(cursor);
  const cursorCard = await getFromStore<StoredCard>(database, "cards", [workspaceId, cardId]);
  return cursorCard === undefined ? null : toCard(cursorCard);
}

function buildCardsPageCursorFromPage(
  pageCards: ReadonlyArray<Card>,
  hasMoreCards: boolean,
): string | null {
  if (hasMoreCards === false || pageCards.length === 0) {
    return null;
  }

  const lastCard = pageCards[pageCards.length - 1];
  if (lastCard === undefined) {
    throw new Error("Cards page cursor cannot be built without a last card");
  }

  return encodeCursor({ cardId: lastCard.cardId });
}

function insertCardIntoSortedWindow(
  currentWindow: ReadonlyArray<Card>,
  candidateCard: Card,
  sorts: QueryCardsInput["sorts"],
  limit: number,
): ReadonlyArray<Card> {
  if (limit < 1) {
    throw new Error("Cards sorted window limit must be positive");
  }

  const nextWindow = [...currentWindow];
  const insertIndex = nextWindow.findIndex((existingCard) => compareCardsForCardsQuery(candidateCard, existingCard, sorts) < 0);
  const resolvedInsertIndex = insertIndex === -1 ? nextWindow.length : insertIndex;

  if (nextWindow.length >= limit && resolvedInsertIndex >= limit) {
    return nextWindow;
  }

  nextWindow.splice(resolvedInsertIndex, 0, candidateCard);
  if (nextWindow.length > limit) {
    nextWindow.pop();
  }

  return nextWindow;
}

async function queryUpdatedAtDescendingPage(
  database: IDBDatabase,
  workspaceId: string,
  { cursor, limit }: QueryCardsInput,
  matchesCard: (card: Card) => boolean,
): Promise<QueryCardsPage> {
  const cursorCardId = cursor === null ? null : decodeCardsCursorCardId(cursor);
  let hasReachedCursor = cursorCardId === null;
  let matchingCount = 0;
  const pageCards: Array<Card> = [];
  let hasMoreCards = false;

  await iterateCardsByUpdatedAtDesc(database, workspaceId, (card) => {
    if (matchesCard(card) === false) {
      return;
    }

    matchingCount += 1;

    // A missing or filtered cursor leaves the page empty while the scan still counts matches.
    if (hasReachedCursor === false) {
      hasReachedCursor = card.cardId === cursorCardId;
      return;
    }

    if (pageCards.length < limit) {
      pageCards.push(card);
      return;
    }

    hasMoreCards = true;
  });

  return {
    cards: pageCards,
    nextCursor: buildCardsPageCursorFromPage(pageCards, hasMoreCards),
    totalCount: matchingCount,
  };
}

async function querySortedPage(
  database: IDBDatabase,
  workspaceId: string,
  { cursor, limit, sorts }: QueryCardsInput,
  matchesCard: (card: Card) => boolean,
): Promise<QueryCardsPage> {
  const cursorCard = await loadCardsCursorCard(database, workspaceId, cursor);
  const shouldUseCursorCard = cursorCard !== null && matchesCard(cursorCard);
  let matchingCount = 0;
  let pageWindow: ReadonlyArray<Card> = [];
  const pageWindowLimit = limit + 1;
  const iterateCards = sorts[0]?.key === "dueAt" ? iterateCardsByDueAtAsc : iterateCardsByUpdatedAtDesc;

  await iterateCards(database, workspaceId, (card) => {
    if (matchesCard(card) === false) {
      return;
    }

    matchingCount += 1;
    if (shouldUseCursorCard && compareCardsForCardsQuery(card, cursorCard, sorts) <= 0) {
      return;
    }

    pageWindow = insertCardIntoSortedWindow(pageWindow, card, sorts, pageWindowLimit);
  });

  const hasMoreCards = pageWindow.length > limit;
  const pageCards = hasMoreCards ? pageWindow.slice(0, limit) : pageWindow;

  return {
    cards: pageCards,
    nextCursor: buildCardsPageCursorFromPage(pageCards, hasMoreCards),
    totalCount: matchingCount,
  };
}

export async function queryLocalCardsPage(workspaceId: string, input: QueryCardsInput): Promise<QueryCardsPage> {
  return closeDatabaseAfter(async (database) => {
    const { filter, searchText, sorts } = input;
    const normalizedSearchText = normalizeSearchText(searchText);
    const allowedTagCardIds = filter === null || filter.tags.length === 0
      ? null
      : await loadAllowedCardIdsForTags(database, workspaceId, filter.tags);
    const matchesCard = (card: Card): boolean => (
      card.deletedAt === null
      && (allowedTagCardIds === null || allowedTagCardIds.has(card.cardId))
      && (filter === null || matchesCardFilter(filter, card))
      && matchesSearchText(card, normalizedSearchText)
    );

    return isDefaultUpdatedAtDescendingSort(sorts)
      ? queryUpdatedAtDescendingPage(database, workspaceId, input, matchesCard)
      : querySortedPage(database, workspaceId, input, matchesCard);
  });
}
