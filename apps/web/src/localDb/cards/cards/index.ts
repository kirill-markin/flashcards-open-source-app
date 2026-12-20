import { requestReviewDeferral } from "../../reviews/reviewModes";
import { requestReviewSettings, reviewScopeForSettings } from "../../reviews/reviewSchedule";
import { requestStudyState, type StudyState } from "../../reviews/studyState";
import { normalizeCardMetadata } from "../../../appData/domain/cardMetadata";
import type {
  Card,
  QueryCardsInput,
  QueryCardsPage,
} from "../../../types";
import {
  matchesCardFilter,
  matchesDeckFilterDefinition,
} from "../../../appData/domain";
import { deriveDueAtBucketMillis, deriveDueAtMillis } from "../../../appData/domain/dueAt";
import { loadAllowedCardIdsForTags, putCardTagRecords, writeCardTagRecords } from "../tags";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  describeIndexedDbError,
  getFromStore,
  retryReadonlyOnLostCursor,
  runReadonly,
  runReadwrite,
  type CanonicalCardStatus,
  type ContinueReadwriteRequest,
  type StoredCard,
} from "../../core/database";
import { encodeCursor, decodeCursor } from "../../core/queryShared";
import { runSyncCacheWrite, type SyncCacheOwner } from "../../sync/cloudSettings";
import { enqueueCardOrStudyWrite, isPendingCardInactivation, type PersistedOutboxRecord } from "../../sync/outbox";

type CardCursorIndexName =
  | "workspaceId_createdAt_cardId"
  | "workspaceId_updatedAt_cardId"
  | "workspaceId_dueAt_cardId"
  | "workspaceId_dueAtMillis_cardId"
  | "workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_cardId";

export type LocalStoredCard = Readonly<Card & {
  dueAtMillis: number | null;
  fsrsLastReviewedAtMillis: number | null;
}>;

type IndexedCardCursorOptions = Readonly<{
  indexName: CardCursorIndexName;
  direction: IDBCursorDirection;
  keyRange: IDBKeyRange | null;
}>;

function toStoredCard(workspaceId: string, card: Card, status: StoredCard["status"]): StoredCard {
  return {
    workspaceId,
    cardId: card.cardId,
    frontText: card.frontText,
    backText: card.backText,
    cardType: card.cardType,
    metadata: card.metadata,
    status,
    tags: card.tags,
    // TODO: Drop boundary-facing legacy dueAt after the domain/wire split.
    dueAt: card.dueAt,
    dueAtMillis: deriveDueAtMillis(card.dueAt),
    dueAtBucketMillis: deriveDueAtBucketMillis(card.dueAt),
    createdAt: card.createdAt,
    reps: card.reps,
    lapses: card.lapses,
    fsrsCardState: card.fsrsCardState,
    fsrsStepIndex: card.fsrsStepIndex,
    fsrsStability: card.fsrsStability,
    fsrsDifficulty: card.fsrsDifficulty,
    fsrsLastReviewedAt: card.fsrsLastReviewedAt,
    fsrsLastReviewedAtMillis: card.fsrsLastReviewedAt === null ? null : deriveDueAtMillis(card.fsrsLastReviewedAt),
    fsrsScheduledDays: card.fsrsScheduledDays,
    clientUpdatedAt: card.clientUpdatedAt,
    lastModifiedByReplicaId: card.lastModifiedByReplicaId,
    lastOperationId: card.lastOperationId,
    updatedAt: card.updatedAt,
    deletedAt: card.deletedAt,
  };
}

function toCard(record: StoredCard): Card {
  return {
    cardId: record.cardId,
    frontText: record.frontText,
    backText: record.backText,
    cardType: record.cardType,
    metadata: normalizeCardMetadata(record.metadata, record.createdAt),
    status: record.status ?? "active",
    tags: record.tags,
    // TODO: Drop boundary-facing legacy dueAt after the domain/wire split.
    dueAt: record.dueAt ?? null,
    createdAt: record.createdAt,
    reps: record.reps,
    lapses: record.lapses,
    fsrsCardState: record.fsrsCardState,
    fsrsStepIndex: record.fsrsStepIndex,
    fsrsStability: record.fsrsStability,
    fsrsDifficulty: record.fsrsDifficulty,
    fsrsLastReviewedAt: record.fsrsLastReviewedAt,
    fsrsScheduledDays: record.fsrsScheduledDays,
    clientUpdatedAt: record.clientUpdatedAt,
    lastModifiedByReplicaId: record.lastModifiedByReplicaId,
    lastOperationId: record.lastOperationId,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  };
}

function readStoredDueAtMillis(record: StoredCard): number | null {
  if (typeof record.dueAtMillis === "number") {
    if (Number.isFinite(record.dueAtMillis) === false) {
      throw new Error(`Stored card dueAtMillis must be finite: workspaceId=${record.workspaceId}, cardId=${record.cardId}`);
    }

    return record.dueAtMillis;
  }

  return deriveDueAtMillis(record.dueAt ?? null);
}

function toLocalStoredCard(record: StoredCard): LocalStoredCard {
  return {
    ...toCard(record),
    dueAtMillis: readStoredDueAtMillis(record),
    fsrsLastReviewedAtMillis: record.fsrsLastReviewedAtMillis,
  };
}

function openIndexedCursor(
  store: IDBObjectStore,
  options: IndexedCardCursorOptions,
): IDBRequest<IDBCursorWithValue | null> {
  return store.index(options.indexName).openCursor(options.keyRange, options.direction);
}

/** Compound-key range matching every key prefixed by `workspaceId`: lower `[workspaceId]` is shorter than any real key, and upper `[workspaceId, []]` exploits IDB's type ordering (Array > String/Number) to sort above every primitive second component. */
function makeWorkspaceKeyRange(workspaceId: string): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId], [workspaceId, []]);
}

function makeWorkspaceDueAtMillisBeforeRange(workspaceId: string, dueAtMillisExclusive: number): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId], [workspaceId, dueAtMillisExclusive], false, true);
}

function makeWorkspaceDueAtMillisBetweenInclusiveRange(
  workspaceId: string,
  lowerDueAtMillisInclusive: number,
  upperDueAtMillisInclusive: number,
): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, lowerDueAtMillisInclusive], [workspaceId, upperDueAtMillisInclusive, []]);
}

function makeWorkspaceDueAtMillisAfterRange(workspaceId: string, dueAtMillisExclusive: number): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, dueAtMillisExclusive, []], [workspaceId, []]);
}

function makeWorkspaceFsrsLastReviewedAtMillisBetweenInclusiveRange(
  workspaceId: string,
  lowerFsrsLastReviewedAtMillisInclusive: number,
  upperFsrsLastReviewedAtMillisInclusive: number,
): IDBKeyRange {
  return IDBKeyRange.bound(
    [workspaceId, lowerFsrsLastReviewedAtMillisInclusive],
    [workspaceId, upperFsrsLastReviewedAtMillisInclusive, []],
  );
}

async function iterateCardsByIndex<CardValue extends Card>(
  transaction: IDBTransaction,
  workspaceId: string,
  options: IndexedCardCursorOptions,
  mapRecord: (record: StoredCard) => CardValue,
  onCard: (card: CardValue) => boolean | void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = openIndexedCursor(transaction.objectStore("cards"), options);
    let isResolved = false;

    const finish = (): void => {
      if (isResolved) {
        return;
      }

      isResolved = true;
      resolve();
    };

    request.onerror = () => {
      reject(describeIndexedDbError("IndexedDB cursor iteration failed", request.error));
    };

    transaction.onerror = (event) => {
      // Parallel scans see the request error before IndexedDB sets transaction.error on abort.
      const requestError = event.target instanceof IDBRequest ? event.target.error : transaction.error;
      reject(describeIndexedDbError("IndexedDB transaction failed", requestError));
    };

    request.onsuccess = (event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (cursor === null) {
        finish();
        return;
      }

      const record = cursor.value as StoredCard;
      if (record.workspaceId !== workspaceId) {
        cursor.continue();
        return;
      }

      const shouldContinue = onCard(mapRecord(record));
      if (shouldContinue === false) {
        finish();
        return;
      }

      cursor.continue();
    };
  });
}

async function iterateCardsByCreatedAtDescMapped<CardValue extends Card>(
  transaction: IDBTransaction,
  workspaceId: string,
  mapRecord: (record: StoredCard) => CardValue,
  onCard: (card: CardValue) => boolean | void,
): Promise<void> {
  let currentCreatedAt: string | null | undefined;
  let currentGroup: Array<CardValue> = [];
  let shouldStop = false;

  function flushCurrentGroup(): boolean {
    const sortedGroup = [...currentGroup].sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    currentGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
  }

  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_createdAt_cardId",
      direction: "prev",
      keyRange: makeWorkspaceKeyRange(workspaceId),
    },
    mapRecord,
    (card) => {
      if (shouldStop) {
        return false;
      }

      if (currentCreatedAt === undefined) {
        currentCreatedAt = card.createdAt;
        currentGroup = [card];
        return true;
      }

      if (currentCreatedAt === card.createdAt) {
        currentGroup.push(card);
        return true;
      }

      if (flushCurrentGroup() === false) {
        return false;
      }

      currentCreatedAt = card.createdAt;
      currentGroup = [card];
      return true;
    },
  );

  if (shouldStop === false && currentGroup.length > 0) {
    flushCurrentGroup();
  }
}

export async function iterateCardsByCreatedAtDesc(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: Card) => boolean | void,
): Promise<void> {
  await iterateCardsByCreatedAtDescMapped(database.transaction("cards", "readonly"), workspaceId, toCard, onCard);
}

export async function iterateLocalStoredCardsByCreatedAtDesc(
  transaction: IDBTransaction,
  workspaceId: string,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByCreatedAtDescMapped(transaction, workspaceId, toLocalStoredCard, onCard);
}

export async function iterateLocalStoredCardsByCreatedAtAsc(
  transaction: IDBTransaction,
  workspaceId: string,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  let currentCreatedAt: string | null | undefined;
  let currentGroup: Array<LocalStoredCard> = [];
  let shouldStop = false;

  function flushCurrentGroup(): boolean {
    const sortedGroup = [...currentGroup].sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    currentGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
  }

  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_createdAt_cardId",
      direction: "next",
      keyRange: makeWorkspaceKeyRange(workspaceId),
    },
    toLocalStoredCard,
    (card) => {
      if (shouldStop) {
        return false;
      }

      if (currentCreatedAt === undefined) {
        currentCreatedAt = card.createdAt;
        currentGroup = [card];
        return true;
      }

      if (currentCreatedAt === card.createdAt) {
        currentGroup.push(card);
        return true;
      }

      if (flushCurrentGroup() === false) {
        return false;
      }

      currentCreatedAt = card.createdAt;
      currentGroup = [card];
      return true;
    },
  );

  if (shouldStop === false && currentGroup.length > 0) {
    flushCurrentGroup();
  }
}

export async function iterateCardsByUpdatedAtDesc(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: Card) => boolean | void,
): Promise<void> {
  let currentUpdatedAt: string | null | undefined;
  let currentGroup: Array<Card> = [];
  let shouldStop = false;

  function flushCurrentGroup(): boolean {
    const sortedGroup = [...currentGroup].sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    currentGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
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
      if (shouldStop) {
        return false;
      }

      if (currentUpdatedAt === undefined) {
        currentUpdatedAt = card.updatedAt;
        currentGroup = [card];
        return true;
      }

      if (currentUpdatedAt === card.updatedAt) {
        currentGroup.push(card);
        return true;
      }

      if (flushCurrentGroup() === false) {
        return false;
      }

      currentUpdatedAt = card.updatedAt;
      currentGroup = [card];
      return true;
    },
  );

  if (shouldStop === false && currentGroup.length > 0) {
    flushCurrentGroup();
  }
}

export async function iterateCardsByDueAtAsc(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: Card) => boolean | void,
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

export async function iterateLocalStoredCardsByDueAtMillisAscBefore(
  transaction: IDBTransaction,
  workspaceId: string,
  dueAtMillisExclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceDueAtMillisBeforeRange(workspaceId, dueAtMillisExclusive),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function iterateLocalStoredCardsByDueAtMillisAscBetweenInclusive(
  database: IDBDatabase,
  workspaceId: string,
  lowerDueAtMillisInclusive: number,
  upperDueAtMillisInclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    database.transaction("cards", "readonly"),
    workspaceId,
    {
      indexName: "workspaceId_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceDueAtMillisBetweenInclusiveRange(
        workspaceId,
        lowerDueAtMillisInclusive,
        upperDueAtMillisInclusive,
      ),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function iterateLocalStoredCardsByDueAtMillisAscAfter(
  transaction: IDBTransaction,
  workspaceId: string,
  dueAtMillisExclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceDueAtMillisAfterRange(workspaceId, dueAtMillisExclusive),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function iterateLocalStoredCardsByFsrsLastReviewedAtMillisBetweenInclusive(
  transaction: IDBTransaction,
  workspaceId: string,
  lowerFsrsLastReviewedAtMillisInclusive: number,
  upperFsrsLastReviewedAtMillisInclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceFsrsLastReviewedAtMillisBetweenInclusiveRange(
        workspaceId,
        lowerFsrsLastReviewedAtMillisInclusive,
        upperFsrsLastReviewedAtMillisInclusive,
      ),
    },
    toLocalStoredCard,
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

function makeCursorCardIdPredicate(cursor: string | null): Readonly<{
  matches: (cardId: string) => boolean;
  isSet: boolean;
}> {
  if (cursor === null) {
    return {
      matches: () => false,
      isSet: false,
    };
  }

  const parsedCursor = decodeCursor(cursor);
  const cardId = parsedCursor.cardId;
  if (typeof cardId !== "string" || cardId === "") {
    throw new Error("cards cursor.cardId must be a non-empty string");
  }

  return {
    matches: (candidateCardId) => candidateCardId === cardId,
    isSet: true,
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

export async function loadActiveCardCountWithDatabase(database: IDBDatabase, workspaceId: string): Promise<number> {
  let count = 0;
  await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => {
    if (card.deletedAt === null) {
      count += 1;
    }
    return true;
  });
  return count;
}

export async function loadActiveCardsForSqlWithDatabase(database: IDBDatabase, workspaceId: string): Promise<ReadonlyArray<Card>> {
  const cards: Array<Card> = [];
  await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => {
    if (card.deletedAt === null) {
      cards.push(card);
    }
    return true;
  });
  return cards;
}

export async function loadActiveCardCount(workspaceId: string): Promise<number> {
  return retryReadonlyOnLostCursor(
    "active_card_count_refresh",
    (database) => loadActiveCardCountWithDatabase(database, workspaceId),
  );
}

export async function loadCardsIncludingDeleted(workspaceId: string): Promise<ReadonlyArray<Card>> {
  return closeDatabaseAfter(async (database) => {
    const cards: Array<Card> = [];
    await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => { cards.push(card); });
    return cards;
  });
}

export async function loadAllActiveCardsForSql(workspaceId: string): Promise<ReadonlyArray<Card>> {
  return closeDatabaseAfter((database) => loadActiveCardsForSqlWithDatabase(database, workspaceId));
}

export async function queryLocalCardsPage(workspaceId: string, input: QueryCardsInput): Promise<QueryCardsPage> {
  return closeDatabaseAfter(async (database) => {
    const normalizedSearchText = normalizeSearchText(input.searchText);
    const allowedTagCardIds = input.filter === null || input.filter.tags.length === 0
      ? null
      : await loadAllowedCardIdsForTags(database, workspaceId, input.filter.tags);
    const canUseStreamingPage = isDefaultUpdatedAtDescendingSort(input.sorts);

    if (canUseStreamingPage) {
      const cursorPredicate = makeCursorCardIdPredicate(input.cursor);
      let hasReachedCursor = cursorPredicate.isSet === false;
      let matchingCount = 0;
      let pageCards: Array<Card> = [];
      let hasMoreCards = false;

      const iterateCards = iterateCardsByUpdatedAtDesc(database, workspaceId, (card) => {
        if (card.deletedAt !== null) {
          return true;
        }
        if (allowedTagCardIds !== null && allowedTagCardIds.has(card.cardId) === false) {
          return true;
        }
        if (input.filter !== null && matchesCardFilter(input.filter, card) === false) {
          return true;
        }
        if (matchesSearchText(card, normalizedSearchText) === false) {
          return true;
        }

        matchingCount += 1;

        if (hasReachedCursor === false) {
          if (cursorPredicate.matches(card.cardId)) {
            hasReachedCursor = true;
          }
          return true;
        }

        if (pageCards.length < input.limit) {
          pageCards = [...pageCards, card];
          return true;
        }

        hasMoreCards = true;
        return true;
      });

      await iterateCards;

      return {
        cards: pageCards,
        nextCursor: hasMoreCards && pageCards.length > 0
          ? encodeCursor({ cardId: pageCards[pageCards.length - 1]?.cardId ?? "" })
          : null,
        totalCount: matchingCount,
      };
    }

    const cursorCard = await loadCardsCursorCard(database, workspaceId, input.cursor);
    const shouldUseCursorCard = cursorCard !== null
      && cursorCard.deletedAt === null
      && (allowedTagCardIds === null || allowedTagCardIds.has(cursorCard.cardId))
      && (input.filter === null || matchesCardFilter(input.filter, cursorCard))
      && matchesSearchText(cursorCard, normalizedSearchText);
    let matchingCount = 0;
    let pageWindow: Array<Card> = [];
    const pageWindowLimit = input.limit + 1;
    const baseIterator = input.sorts[0]?.key === "dueAt"
      ? iterateCardsByDueAtAsc(database, workspaceId, (card) => {
        if (card.deletedAt !== null) {
          return true;
        }
        if (allowedTagCardIds !== null && allowedTagCardIds.has(card.cardId) === false) {
          return true;
        }
        if (input.filter !== null && matchesCardFilter(input.filter, card) === false) {
          return true;
        }
        if (matchesSearchText(card, normalizedSearchText) === false) {
          return true;
        }

        matchingCount += 1;
        if (shouldUseCursorCard && compareCardsForCardsQuery(card, cursorCard, input.sorts) <= 0) {
          return true;
        }

        pageWindow = insertCardIntoSortedWindow(pageWindow, card, input.sorts, pageWindowLimit) as Array<Card>;
        return true;
      })
      : iterateCardsByUpdatedAtDesc(database, workspaceId, (card) => {
        if (card.deletedAt !== null) {
          return true;
        }
        if (allowedTagCardIds !== null && allowedTagCardIds.has(card.cardId) === false) {
          return true;
        }
        if (input.filter !== null && matchesCardFilter(input.filter, card) === false) {
          return true;
        }
        if (matchesSearchText(card, normalizedSearchText) === false) {
          return true;
        }

        matchingCount += 1;
        if (shouldUseCursorCard && compareCardsForCardsQuery(card, cursorCard, input.sorts) <= 0) {
          return true;
        }

        pageWindow = insertCardIntoSortedWindow(pageWindow, card, input.sorts, pageWindowLimit) as Array<Card>;
        return true;
      });

    await baseIterator;
    const hasMoreCards = pageWindow.length > input.limit;
    const pageCards = hasMoreCards
      ? pageWindow.slice(0, input.limit)
      : pageWindow;

    return {
      cards: pageCards,
      nextCursor: buildCardsPageCursorFromPage(pageCards, hasMoreCards),
      totalCount: matchingCount,
    };
  });
}

export function requestStoredCard(
  store: IDBObjectStore,
  workspaceId: string,
  cardId: string,
): IDBRequest<StoredCard | undefined> {
  return store.get([workspaceId, cardId]) as IDBRequest<StoredCard | undefined>;
}

export function readNonDeletedStoredCard(card: StoredCard | undefined): Card | null {
  if (card === undefined || card.deletedAt !== null) {
    return null;
  }

  return toCard(card);
}

export async function loadCardById(workspaceId: string, cardId: string): Promise<Card | null> {
  const card = await closeDatabaseAfter((database) => (
    runReadonly(database, "cards", (store) => requestStoredCard(store, workspaceId, cardId))
  ));
  return readNonDeletedStoredCard(card);
}

export async function loadCardsByIds(
  workspaceId: string,
  cardIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, Card>> {
  if (cardIds.length === 0) {
    return new Map();
  }

  const uniqueCardIds = [...new Set(cardIds)];

  return closeDatabaseAfter((database) => new Promise<ReadonlyMap<string, Card>>((resolve, reject) => {
    const transaction = database.transaction(["cards"], "readonly");
    const cardsStore = transaction.objectStore("cards");
    const cardsByCardId = new Map<string, Card>();
    let firstRequestError: Error | null = null;

    function rememberRequestError(error: Error): void {
      if (firstRequestError === null) {
        firstRequestError = error;
      }
    }

    transaction.onerror = () => {
      reject(firstRequestError ?? describeIndexedDbError("IndexedDB cards batch read failed", transaction.error));
    };

    transaction.onabort = () => {
      reject(firstRequestError ?? describeIndexedDbError("IndexedDB cards batch read aborted", transaction.error));
    };

    transaction.oncomplete = () => {
      resolve(cardsByCardId);
    };

    for (const cardId of uniqueCardIds) {
      const request = cardsStore.get([workspaceId, cardId]);
      request.onerror = () => {
        rememberRequestError(describeIndexedDbError(
          `IndexedDB cards batch get failed: workspaceId=${workspaceId}, cardId=${cardId}`,
          request.error,
        ));
      };
      request.onsuccess = () => {
        const record = request.result as StoredCard | undefined;
        if (record === undefined || record.deletedAt !== null) {
          return;
        }

        cardsByCardId.set(cardId, toCard(record));
      };
    }
  }));
}

export async function loadCardsMatchingDeck(
  workspaceId: string,
  filterDefinition: Readonly<{
    version: 2;
    tags: ReadonlyArray<string>;
  }>,
): Promise<ReadonlyArray<Card>> {
  return closeDatabaseAfter(async (database) => {
    const cards: Array<Card> = [];
    await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => {
      if (card.deletedAt !== null) {
        return true;
      }
      if (matchesDeckFilterDefinition(filterDefinition, card)) {
        cards.push(card);
      }
      return true;
    });
    return cards;
  });
}

export async function replaceCards(workspaceId: string, cards: ReadonlyArray<Card>): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["cards", "cardTags"], (transaction) => {
      const cardsStore = transaction.objectStore("cards");
      const cardTagsStore = transaction.objectStore("cardTags");
      const workspaceKeyRange = makeWorkspaceKeyRange(workspaceId);

      const deleteCardsRequest = cardsStore.delete(workspaceKeyRange);
      cardTagsStore.delete(workspaceKeyRange);

      for (const card of cards) {
        cardsStore.put(toStoredCard(workspaceId, card, card.status));
        putCardTagRecords(cardTagsStore, workspaceId, card);
      }

      return deleteCardsRequest;
    });
  });
}

export function putCardInTransaction(
  transaction: IDBTransaction,
  workspaceId: string,
  card: Card,
  status: StoredCard["status"],
  canonicalStatus: CanonicalCardStatus | undefined,
  continueRequest: ContinueReadwriteRequest,
): void {
  transaction.objectStore("cards").put({ ...toStoredCard(workspaceId, card, status), canonicalStatus });
  writeCardTagRecords(transaction, workspaceId, card, continueRequest);
}

export async function putCard(workspaceId: string, card: Card): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["cards", "cardTags"], (transaction, continueRequest) => {
      putCardInTransaction(transaction, workspaceId, card, card.status, undefined, continueRequest);
      return null;
    });
  });
}

export async function putCardWithOutboxRecord(
  card: Card,
  record: PersistedOutboxRecord,
  owner: SyncCacheOwner | undefined,
): Promise<void> {
  await closeDatabaseAfterWrite((database) => (
    runSyncCacheWrite(database, ["cards", "cardTags", "outbox"], owner, (transaction, continueRequest) => {
      putCardInTransaction(transaction, record.workspaceId, card, card.status, undefined, continueRequest);
      enqueueCardOrStudyWrite(transaction, continueRequest, record);
    })
  ));
}

type CardEditWrite = Readonly<{
  card: Card;
  record: PersistedOutboxRecord & Readonly<{
    affectsReviewSchedule: boolean;
    operation: Extract<PersistedOutboxRecord["operation"], { entityType: "card"; action: "upsert" }>;
  }>;
}>;

export async function updateCardWithOutboxRecord(
  workspaceId: string,
  cardId: string,
  buildWrite: (existingCard: Card) => CardEditWrite,
): Promise<CardEditWrite & Readonly<{ previousTags: Card["tags"] }>> {
  return closeDatabaseAfter(async (database) => {
    let savedWrite: (CardEditWrite & Readonly<{ previousTags: Card["tags"] }>) | undefined;
    await runReadwrite(database, ["cards", "cardTags", "outbox", "meta", "studyState", "reviewDeferrals"], (transaction, continueRequest) => {
      continueRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), (storedCard) => {
        const existingCard = readNonDeletedStoredCard(storedCard);
        if (storedCard === undefined || existingCard === null) {
          throw new Error(`Card not found: ${cardId}`);
        }

        const write = buildWrite(existingCard);
        const { card } = write;
        const record = card.tags === existingCard.tags ? write.record : { ...write.record, previousTags: existingCard.tags };
        const status = record.operation.payload.status ?? storedCard.status;
        putCardInTransaction(transaction, workspaceId, card, status, storedCard.canonicalStatus, continueRequest);
        continueRequest(requestReviewSettings(transaction), (settings) => {
          if (!settings) throw new Error(`Card edit lost its local owner: ${cardId}`);
          const scope = reviewScopeForSettings(workspaceId, settings.settings);
          const prefix = [scope.ownerKey, workspaceId, cardId];
          const invalidated = isPendingCardInactivation(record) ? requestReviewDeferral(transaction, scope, cardId) : undefined;
          const study: IDBRequest<Array<PersistedOutboxRecord>> = transaction.objectStore("outbox").index("studyByCard")
            .getAll(IDBKeyRange.bound(prefix, [...prefix, []]));
          continueRequest(study, (writes) => {
            const pending = invalidated?.result?.deletedAt === null ? { ...record, previousDeferral: invalidated.result } : record;
            const first = writes.find((row) => row.studyEntry?.payload.kind === "review_rating");
            const payload = first?.studyEntry?.payload;
            if (first && payload?.kind === "review_rating") {
              // Keep provisional FSRS fields out of snapshots, even across a lost push reply and server downgrade.
              const basis = first.operation.entityType === "study_undo" ? payload.afterSchedule : payload.beforeSchedule;
              const operation = record.operation;
              const snapshot = { ...operation.payload, ...basis };
              enqueueCardOrStudyWrite(transaction, continueRequest, {
                ...pending, requiresStudySupport: true, operation: operation.statusOnly
                  ? { ...operation, payload: { ...snapshot, status: operation.payload.status } }
                  : { ...operation, payload: snapshot },
              });
            } else {
              enqueueCardOrStudyWrite(transaction, continueRequest, pending);
            }
          });
          if (invalidated) {
            transaction.objectStore("reviewDeferrals").delete(prefix);
            continueRequest(requestStudyState(transaction, scope), (state) => {
              if (!state) return;
              const stack = state.stack.filter((entry) => entry.payload.cardId !== cardId);
              if (stack.length !== state.stack.length) transaction.objectStore("studyState").put({
                ...state, stack, generation: state.generation + 1,
              } satisfies StudyState);
            });
          }
        });
        savedWrite = { ...write, previousTags: existingCard.tags };
      });
      return null;
    });
    if (savedWrite === undefined) {
      throw new Error("IndexedDB committed without saving the card edit");
    }
    return savedWrite;
  });
}
