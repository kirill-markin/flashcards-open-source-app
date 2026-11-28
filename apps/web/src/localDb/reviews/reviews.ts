import type {
  Card,
  Deck,
  ReviewCounts,
  ReviewEvent,
  ReviewFilter,
  ReviewQueueSnapshot,
  ReviewTimelinePage,
} from "../../types";
import {
  ALL_CARDS_REVIEW_FILTER,
  CardSuspendedError,
  isCardEligibleForReview,
  makeTagsReviewFilter,
  matchesDeckFilterDefinition,
  normalizeTagKey,
  recentDuePriorityWindow,
} from "../../appData/domain";
import { loadReviewTagFilterLookupForTags } from "../cards/tags";
import {
  iterateLocalStoredCardsByCreatedAtAsc,
  iterateLocalStoredCardsByCreatedAtDesc,
  iterateLocalStoredCardsByDueAtMillisAscAfter,
  iterateLocalStoredCardsByDueAtMillisAscBefore,
  iterateLocalStoredCardsByFsrsLastReviewedAtMillisBetweenInclusive,
  putCardInTransaction,
  readNonDeletedStoredCard,
  requestStoredCard,
  type LocalStoredCard,
} from "../cards/cards";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  getAllFromStore,
  runReadonly,
  runReadwrite,
  type ContinueReadwriteRequest,
  type ProgressCacheStateRecord,
  type ProgressDailyCountRecord,
} from "../core/database";
import { loadDeckRecord } from "../cards/decks";
import {
  loadLocalProgressDailyReviews,
  loadLocalProgressSummary,
  loadProgressCacheState,
  loadPendingProgressDailyReviews,
  mapReviewedAtClientToLocalDate,
  markProgressCacheDirtyInTransaction,
  addReviewRatingToProgressDailyCountRecord,
  createEmptyProgressDailyCountRecord,
} from "../progress/progress";
import { progressCacheStateKey } from "../core/databaseSchema";
import { decodeCursor, encodeCursor } from "../core/queryShared";
import type { PersistedOutboxRecord } from "../sync/outbox";

type ReviewFilterResolution = Readonly<{
  resolvedReviewFilter: ReviewFilter;
  deck: Deck | null;
  allowedTagCardIds: ReadonlySet<string> | null;
}>;

type ReviewCardCursorIterator = (
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: LocalStoredCard) => boolean | void,
) => Promise<void>;

type ReviewCardBucketPredicate = (card: LocalStoredCard, nowTimestamp: number) => boolean;

type LocalReviewOrderBucket = "recentDue" | "oldDue" | "newNull" | "future" | "malformed";

const localReviewOrderBucketRanks: Readonly<Record<LocalReviewOrderBucket, number>> = {
  recentDue: 0,
  oldDue: 1,
  newNull: 2,
  future: 3,
  malformed: 4,
};

type ReviewQueueCursorState = Readonly<{
  cardId: string;
  asOfTimestamp: number;
}>;

async function resolveReviewFilterFromIndexedDb(
  database: IDBDatabase,
  workspaceId: string,
  reviewFilter: ReviewFilter,
): Promise<ReviewFilterResolution> {
  if (reviewFilter.kind === "allCards") {
    return {
      resolvedReviewFilter: ALL_CARDS_REVIEW_FILTER,
      deck: null,
      allowedTagCardIds: null,
    };
  }

  if (reviewFilter.kind === "deck") {
    const deck = await loadDeckRecord(database, workspaceId, reviewFilter.deckId);
    if (deck === null) {
      return {
        resolvedReviewFilter: ALL_CARDS_REVIEW_FILTER,
        deck: null,
        allowedTagCardIds: null,
      };
    }

    return {
      resolvedReviewFilter: reviewFilter,
      deck,
      allowedTagCardIds: null,
    };
  }

  if (reviewFilter.kind === "catalogImport") {
    return {
      resolvedReviewFilter: reviewFilter,
      deck: null,
      allowedTagCardIds: null,
    };
  }

  const tagFilterLookup = await loadReviewTagFilterLookupForTags(database, workspaceId, reviewFilter.tags);
  const requestedTagKeys = new Set(
    reviewFilter.tags.map((tag) => normalizeTagKey(tag)).filter((tagKey) => tagKey !== ""),
  );
  const includesEveryAvailableTag = requestedTagKeys.size > 0
    && requestedTagKeys.size === tagFilterLookup.availableTagKeys.size
    && tagFilterLookup.canonicalTags.length === requestedTagKeys.size;
  if (includesEveryAvailableTag) {
    return {
      resolvedReviewFilter: ALL_CARDS_REVIEW_FILTER,
      deck: null,
      allowedTagCardIds: null,
    };
  }

  return {
    resolvedReviewFilter: makeTagsReviewFilter(tagFilterLookup.canonicalTags),
    deck: null,
    allowedTagCardIds: tagFilterLookup.cardIds,
  };
}

function matchesResolvedReviewFilter(
  card: Card,
  filterResolution: ReviewFilterResolution,
): boolean {
  if (filterResolution.resolvedReviewFilter.kind === "allCards") {
    return true;
  }

  if (filterResolution.resolvedReviewFilter.kind === "deck") {
    if (filterResolution.deck === null) {
      return true;
    }

    return matchesDeckFilterDefinition(filterResolution.deck.filterDefinition, card);
  }

  if (filterResolution.resolvedReviewFilter.kind === "catalogImport") {
    return card.metadata.source?.importId === filterResolution.resolvedReviewFilter.importId;
  }

  return filterResolution.allowedTagCardIds?.has(card.cardId) ?? false;
}

function isRecentlyReviewed(fsrsLastReviewedAtMillis: number | null, nowTimestamp: number): boolean {
  if (fsrsLastReviewedAtMillis === null) {
    return false;
  }

  if (Number.isFinite(fsrsLastReviewedAtMillis) === false) {
    return false;
  }

  return fsrsLastReviewedAtMillis >= nowTimestamp - recentDuePriorityWindow && fsrsLastReviewedAtMillis <= nowTimestamp;
}

function isRecentlyReviewedDueCard(card: LocalStoredCard, nowTimestamp: number): boolean {
  return card.dueAtMillis !== null
    && card.dueAtMillis <= nowTimestamp
    && isRecentlyReviewed(card.fsrsLastReviewedAtMillis, nowTimestamp);
}

function isOtherDueCard(card: LocalStoredCard, nowTimestamp: number): boolean {
  return card.dueAtMillis !== null
    && card.dueAtMillis <= nowTimestamp
    && isRecentlyReviewed(card.fsrsLastReviewedAtMillis, nowTimestamp) === false;
}

function isFutureDueCard(card: LocalStoredCard, nowTimestamp: number): boolean {
  return card.dueAtMillis !== null && card.dueAtMillis > nowTimestamp;
}

function getLocalReviewOrderDueTimestamp(card: LocalStoredCard): number {
  return card.dueAtMillis ?? Number.POSITIVE_INFINITY;
}

function getLocalReviewOrderCreatedTimestamp(card: LocalStoredCard): number {
  const createdAtTimestamp = new Date(card.createdAt).getTime();
  if (Number.isNaN(createdAtTimestamp)) {
    return Number.POSITIVE_INFINITY;
  }

  return createdAtTimestamp;
}

function getLocalReviewOrderBucket(card: LocalStoredCard, nowTimestamp: number): LocalReviewOrderBucket {
  if (card.dueAt === null) {
    return "newNull";
  }

  if (card.dueAtMillis === null) {
    return "malformed";
  }

  if (card.dueAtMillis > nowTimestamp) {
    return "future";
  }

  return isRecentlyReviewed(card.fsrsLastReviewedAtMillis, nowTimestamp) ? "recentDue" : "oldDue";
}

function compareLocalStoredCardsForReviewOrder(
  leftCard: LocalStoredCard,
  rightCard: LocalStoredCard,
  nowTimestamp: number,
): number {
  const leftOrderRank = localReviewOrderBucketRanks[getLocalReviewOrderBucket(leftCard, nowTimestamp)];
  const rightOrderRank = localReviewOrderBucketRanks[getLocalReviewOrderBucket(rightCard, nowTimestamp)];

  if (leftOrderRank !== rightOrderRank) {
    return leftOrderRank - rightOrderRank;
  }

  const leftDueTimestamp = getLocalReviewOrderDueTimestamp(leftCard);
  const rightDueTimestamp = getLocalReviewOrderDueTimestamp(rightCard);
  if (leftDueTimestamp !== rightDueTimestamp) {
    return leftDueTimestamp - rightDueTimestamp;
  }

  const leftCreatedAtTimestamp = getLocalReviewOrderCreatedTimestamp(leftCard);
  const rightCreatedAtTimestamp = getLocalReviewOrderCreatedTimestamp(rightCard);
  if (leftCreatedAtTimestamp !== rightCreatedAtTimestamp) {
    return leftCreatedAtTimestamp - rightCreatedAtTimestamp;
  }

  return leftCard.cardId.localeCompare(rightCard.cardId);
}

function isLocalStoredCardDue(card: LocalStoredCard, nowTimestamp: number): boolean {
  if (!isCardEligibleForReview(card)) {
    return false;
  }

  if (card.dueAt === null) {
    return true;
  }

  return card.dueAtMillis !== null && card.dueAtMillis <= nowTimestamp;
}

function toBoundaryCard(card: LocalStoredCard): Card {
  const { dueAtMillis, fsrsLastReviewedAtMillis, ...boundaryCard } = card;
  void dueAtMillis;
  void fsrsLastReviewedAtMillis;
  return boundaryCard;
}

async function iterateTimedReviewCardsByDueAtMillis(
  database: IDBDatabase,
  workspaceId: string,
  nowTimestamp: number,
  cursorIterator: ReviewCardCursorIterator,
  matchesBucket: ReviewCardBucketPredicate,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  let shouldStop = false;
  let currentDueAtMillisGroupKey: number | null | undefined;
  let currentDueGroup: Array<LocalStoredCard> = [];

  function flushCurrentDueGroup(): boolean {
    const sortedGroup = [...currentDueGroup].sort(
      (leftCard, rightCard) => compareLocalStoredCardsForReviewOrder(leftCard, rightCard, nowTimestamp),
    );
    currentDueGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
  }

  await cursorIterator(database, workspaceId, (card) => {
    if (shouldStop) {
      return false;
    }

    if (!isCardEligibleForReview(card) || card.dueAtMillis === null) {
      return true;
    }

    if (matchesBucket(card, nowTimestamp) === false) {
      return true;
    }

    const dueAtMillisGroupKey = card.dueAtMillis;
    if (currentDueAtMillisGroupKey === undefined) {
      currentDueAtMillisGroupKey = dueAtMillisGroupKey;
      currentDueGroup = [card];
      return true;
    }

    if (currentDueAtMillisGroupKey === dueAtMillisGroupKey) {
      currentDueGroup = [...currentDueGroup, card];
      return true;
    }

    if (flushCurrentDueGroup() === false) {
      return false;
    }

    currentDueAtMillisGroupKey = dueAtMillisGroupKey;
    currentDueGroup = [card];
    return true;
  });

  if (shouldStop) {
    return false;
  }

  if (currentDueGroup.length > 0) {
    if (flushCurrentDueGroup() === false) {
      return false;
    }
  }

  return true;
}

async function iterateRecentlyReviewedDueCards(
  database: IDBDatabase,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  const cutoffTimestamp = nowTimestamp - recentDuePriorityWindow;
  const recentCards: Array<LocalStoredCard> = [];

  await iterateLocalStoredCardsByFsrsLastReviewedAtMillisBetweenInclusive(
    database,
    workspaceId,
    cutoffTimestamp,
    nowTimestamp,
    (card) => {
      if (!isCardEligibleForReview(card) || isRecentlyReviewedDueCard(card, nowTimestamp) === false) {
        return true;
      }

      recentCards.push(card);
      return true;
    },
  );

  const sortedRecentCards = [...recentCards].sort(
    (leftCard, rightCard) => compareLocalStoredCardsForReviewOrder(leftCard, rightCard, nowTimestamp),
  );
  for (const card of sortedRecentCards) {
    if (onCard(card) === false) {
      return false;
    }
  }

  return true;
}

async function iterateNullDueReviewCards(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  let shouldStop = false;
  let currentCreatedAt: string | null | undefined;
  let currentNullGroup: Array<LocalStoredCard> = [];

  function flushCurrentNullGroup(): boolean {
    const sortedGroup = [...currentNullGroup].sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    currentNullGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
  }

  await iterateLocalStoredCardsByCreatedAtAsc(database, workspaceId, (card) => {
    if (shouldStop) {
      return false;
    }

    if (!isCardEligibleForReview(card) || card.dueAt !== null) {
      return true;
    }

    if (currentCreatedAt === undefined) {
      currentCreatedAt = card.createdAt;
      currentNullGroup = [card];
      return true;
    }

    if (currentCreatedAt === card.createdAt) {
      currentNullGroup = [...currentNullGroup, card];
      return true;
    }

    if (flushCurrentNullGroup() === false) {
      return false;
    }

    currentCreatedAt = card.createdAt;
    currentNullGroup = [card];
    return true;
  });

  if (shouldStop === false && currentNullGroup.length > 0) {
    flushCurrentNullGroup();
  }

  return shouldStop === false;
}

async function iterateMalformedDueAtReviewCards(
  database: IDBDatabase,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  const malformedCards: Array<LocalStoredCard> = [];

  await iterateLocalStoredCardsByCreatedAtDesc(database, workspaceId, (card) => {
    if (!isCardEligibleForReview(card) || card.dueAt === null) {
      return true;
    }

    if (card.dueAtMillis === null) {
      malformedCards.push(card);
    }

    return true;
  });

  const sortedMalformedCards = [...malformedCards].sort(
    (leftCard, rightCard) => compareLocalStoredCardsForReviewOrder(leftCard, rightCard, nowTimestamp),
  );
  for (const card of sortedMalformedCards) {
    if (onCard(card) === false) {
      return false;
    }
  }

  return true;
}

async function iterateActiveReviewCardsInCanonicalOrder(
  database: IDBDatabase,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  const didFinishRecentDueCards = await iterateRecentlyReviewedDueCards(
    database,
    workspaceId,
    nowTimestamp,
    onCard,
  );
  if (didFinishRecentDueCards === false) {
    return false;
  }

  const didFinishOldDueCards = await iterateTimedReviewCardsByDueAtMillis(
    database,
    workspaceId,
    nowTimestamp,
    (cursorDatabase, cursorWorkspaceId, cursorOnCard) => iterateLocalStoredCardsByDueAtMillisAscBefore(
      cursorDatabase,
      cursorWorkspaceId,
      nowTimestamp + 1,
      cursorOnCard,
    ),
    isOtherDueCard,
    onCard,
  );
  if (didFinishOldDueCards === false) {
    return false;
  }

  return iterateNullDueReviewCards(database, workspaceId, onCard);
}

async function iterateReviewCardsInCanonicalOrder(
  database: IDBDatabase,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  const didFinishActiveCards = await iterateActiveReviewCardsInCanonicalOrder(database, workspaceId, nowTimestamp, onCard);
  if (didFinishActiveCards === false) {
    return;
  }

  const didFinishFutureCards = await iterateTimedReviewCardsByDueAtMillis(
    database,
    workspaceId,
    nowTimestamp,
    (cursorDatabase, cursorWorkspaceId, cursorOnCard) => iterateLocalStoredCardsByDueAtMillisAscAfter(
      cursorDatabase,
      cursorWorkspaceId,
      nowTimestamp,
      cursorOnCard,
    ),
    isFutureDueCard,
    onCard,
  );
  if (didFinishFutureCards === false) {
    return;
  }

  await iterateMalformedDueAtReviewCards(database, workspaceId, nowTimestamp, onCard);
}

async function loadReviewScheduleSummary(
  database: IDBDatabase,
  workspaceId: string,
  filterResolution: ReviewFilterResolution,
  nowTimestamp: number,
): Promise<Readonly<{ reviewCounts: ReviewCounts; nextDueAtMillis: number | null }>> {
  let dueCount = 0;
  let totalCount = 0;
  let nextDueAtMillis: number | null = null;

  await iterateLocalStoredCardsByCreatedAtDesc(database, workspaceId, (card) => {
    if (!isCardEligibleForReview(card) || matchesResolvedReviewFilter(card, filterResolution) === false) {
      return true;
    }

    totalCount += 1;
    if (isLocalStoredCardDue(card, nowTimestamp)) {
      dueCount += 1;
    } else if (
      card.dueAtMillis !== null
      && (nextDueAtMillis === null || card.dueAtMillis < nextDueAtMillis)
    ) {
      nextDueAtMillis = card.dueAtMillis;
    }
    return true;
  });

  return { reviewCounts: { dueCount, totalCount }, nextDueAtMillis };
}

async function loadActiveReviewQueuePage(
  database: IDBDatabase,
  workspaceId: string,
  filterResolution: ReviewFilterResolution,
  nowTimestamp: number,
  cursorState: ReviewQueueCursorState | null,
  limit: number,
  excludedCardIds: ReadonlySet<string>,
): Promise<Readonly<{ cards: ReadonlyArray<Card>; nextCursor: string | null }>> {
  const cursorPredicate = makeReviewCursorCardIdPredicate(cursorState);
  let hasReachedCursor = cursorPredicate.isSet === false;
  let pageCards: Array<Card> = [];
  let hasMoreCards = false;

  await iterateActiveReviewCardsInCanonicalOrder(database, workspaceId, nowTimestamp, (card) => {
    if (matchesResolvedReviewFilter(card, filterResolution) === false) {
      return true;
    }

    if (hasReachedCursor === false) {
      if (cursorPredicate.matches(card.cardId)) {
        hasReachedCursor = true;
      }
      return true;
    }

    if (excludedCardIds.has(card.cardId)) {
      return true;
    }

    if (pageCards.length < limit) {
      pageCards = [...pageCards, toBoundaryCard(card)];
      return true;
    }

    hasMoreCards = true;
    return false;
  });

  return {
    cards: pageCards,
    nextCursor: hasMoreCards && pageCards.length > 0
      ? encodeReviewQueueCursor(pageCards[pageCards.length - 1]?.cardId ?? "", nowTimestamp)
      : null,
  };
}

function encodeReviewQueueCursor(cardId: string, asOfTimestamp: number): string {
  if (cardId === "") {
    throw new Error("Review queue cursor cannot be built without a card id");
  }

  return encodeCursor({ cardId, asOfTimestamp });
}

function decodeReviewQueueCursor(cursor: string): ReviewQueueCursorState {
  const parsedCursor = decodeCursor(cursor);
  const cardId = parsedCursor.cardId;
  if (typeof cardId !== "string" || cardId === "") {
    throw new Error("review cursor.cardId must be a non-empty string");
  }

  const asOfTimestamp = parsedCursor.asOfTimestamp;
  if (typeof asOfTimestamp !== "number" || Number.isFinite(asOfTimestamp) === false) {
    throw new Error("review cursor.asOfTimestamp must be a finite number");
  }

  return {
    cardId,
    asOfTimestamp,
  };
}

function makeReviewCursorCardIdPredicate(cursorState: ReviewQueueCursorState | null): Readonly<{
  matches: (cardId: string) => boolean;
  isSet: boolean;
}> {
  if (cursorState === null) {
    return {
      matches: () => false,
      isSet: false,
    };
  }

  return {
    matches: (candidateCardId) => candidateCardId === cursorState.cardId,
    isSet: true,
  };
}

function deleteWorkspaceReviewEvents(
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

export async function loadReviewEventsForSql(workspaceId: string): Promise<ReadonlyArray<ReviewEvent>> {
  return closeDatabaseAfter(async (database) => {
    const reviewEvents = await getAllFromStore<ReviewEvent>(database, "reviewEvents");
    return reviewEvents
      .filter((reviewEvent) => reviewEvent.workspaceId === workspaceId)
      .sort((leftEvent, rightEvent) => rightEvent.reviewedAtServer.localeCompare(leftEvent.reviewedAtServer));
  });
}

export { loadLocalProgressDailyReviews, loadLocalProgressSummary, loadPendingProgressDailyReviews };

export async function loadReviewQueueSnapshot(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  limit: number,
): Promise<ReviewQueueSnapshot> {
  return closeDatabaseAfter(async (database) => {
    const nowTimestamp = Date.now();
    const filterResolution = await resolveReviewFilterFromIndexedDb(database, workspaceId, reviewFilter);
    const [queuePage, scheduleSummary] = await Promise.all([
      loadActiveReviewQueuePage(
        database,
        workspaceId,
        filterResolution,
        nowTimestamp,
        null,
        limit,
        new Set<string>(),
      ),
      loadReviewScheduleSummary(database, workspaceId, filterResolution, nowTimestamp),
    ]);

    return {
      resolvedReviewFilter: filterResolution.resolvedReviewFilter,
      cards: queuePage.cards,
      nextCursor: queuePage.nextCursor,
      ...scheduleSummary,
    };
  });
}

export type ReviewDueBadgeSummary = Readonly<{
  dueCount: number;
  nextDueAtMillis: number | null;
}>;

export async function loadReviewDueBadgeSummary(
  workspaceId: string,
  nowTimestamp: number,
): Promise<ReviewDueBadgeSummary> {
  return closeDatabaseAfter(async (database) => {
    const filterResolution = await resolveReviewFilterFromIndexedDb(database, workspaceId, ALL_CARDS_REVIEW_FILTER);
    const { reviewCounts, nextDueAtMillis } = await loadReviewScheduleSummary(
      database,
      workspaceId,
      filterResolution,
      nowTimestamp,
    );
    return { dueCount: reviewCounts.dueCount, nextDueAtMillis };
  });
}

export async function loadReviewQueueChunk(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  cursor: string | null,
  limit: number,
  excludedCardIds: ReadonlySet<string>,
): Promise<Readonly<{ cards: ReadonlyArray<Card>; nextCursor: string | null }>> {
  return closeDatabaseAfter(async (database) => {
    const cursorState = cursor === null ? null : decodeReviewQueueCursor(cursor);
    const nowTimestamp = cursorState === null ? Date.now() : cursorState.asOfTimestamp;
    const filterResolution = await resolveReviewFilterFromIndexedDb(database, workspaceId, reviewFilter);
    return loadActiveReviewQueuePage(
      database,
      workspaceId,
      filterResolution,
      nowTimestamp,
      cursorState,
      limit,
      excludedCardIds,
    );
  });
}

export async function loadReviewTimelinePage(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  limit: number,
  offset: number,
): Promise<ReviewTimelinePage> {
  return closeDatabaseAfter(async (database) => {
    const nowTimestamp = Date.now();
    const filterResolution = await resolveReviewFilterFromIndexedDb(database, workspaceId, reviewFilter);
    let matchingIndex = 0;
    let pageCards: Array<Card> = [];
    let hasMoreCards = false;

    await iterateReviewCardsInCanonicalOrder(database, workspaceId, nowTimestamp, (card) => {
      if (matchesResolvedReviewFilter(card, filterResolution) === false) {
        return true;
      }

      if (matchingIndex >= offset && pageCards.length < limit) {
        pageCards = [...pageCards, toBoundaryCard(card)];
      } else if (matchingIndex >= offset + limit) {
        hasMoreCards = true;
        return false;
      }

      matchingIndex += 1;
      return true;
    });

    return {
      cards: pageCards,
      hasMoreCards,
    };
  });
}

export async function replaceReviewEvents(workspaceId: string, reviewEvents: ReadonlyArray<ReviewEvent>): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    const progressCacheState = await loadProgressCacheState(database);

    await runReadwrite(database, ["reviewEvents"], (transaction) => (
      deleteWorkspaceReviewEvents(transaction.objectStore("reviewEvents"), workspaceId)
    ));

    await runReadwrite(database, ["reviewEvents"], (transaction) => {
      const store = transaction.objectStore("reviewEvents");
      for (const reviewEvent of reviewEvents) {
        store.put(reviewEvent);
      }
      return null;
    });

    if (progressCacheState !== null) {
      await runReadwrite(database, ["meta"], (transaction) => {
        markProgressCacheDirtyInTransaction(transaction, progressCacheState.timeZone);
        return null;
      });
    }
  });
}

export function putReviewEventInTransaction(transaction: IDBTransaction, reviewEvent: ReviewEvent): void {
  transaction.objectStore("reviewEvents").put(reviewEvent);
}

const reviewEventWriteStores = ["reviewEvents", "meta", "progressDailyCounts"] as const;

function putReviewEventWithProgressInTransaction(
  transaction: IDBTransaction,
  reviewEvent: ReviewEvent,
  continueRequest: ContinueReadwriteRequest,
): void {
  const cacheStateRequest = transaction.objectStore("meta").get(progressCacheStateKey) as
    IDBRequest<ProgressCacheStateRecord | undefined>;
  continueRequest(cacheStateRequest, (cacheState) => {
    if (cacheState === undefined) {
      putReviewEventInTransaction(transaction, reviewEvent);
      return;
    }

    const existingReviewRequest = transaction.objectStore("reviewEvents")
      .getKey([reviewEvent.workspaceId, reviewEvent.reviewEventId]);
    continueRequest(existingReviewRequest, (existingReviewKey) => {
      putReviewEventInTransaction(transaction, reviewEvent);
      if (cacheState.needsRebuild || existingReviewKey !== undefined) {
        markProgressCacheDirtyInTransaction(transaction, cacheState.timeZone);
        return;
      }

      const localDate = mapReviewedAtClientToLocalDate(
        reviewEvent.reviewedAtClient,
        reviewEvent.reviewedTimeZone ?? cacheState.timeZone,
      );
      const dailyCountsStore = transaction.objectStore("progressDailyCounts");
      const dailyCountRequest = dailyCountsStore.get([reviewEvent.workspaceId, localDate]) as
        IDBRequest<ProgressDailyCountRecord | undefined>;
      continueRequest(dailyCountRequest, (existingDailyCount) => {
        const dailyCount = existingDailyCount ?? createEmptyProgressDailyCountRecord(reviewEvent.workspaceId, localDate);
        dailyCountsStore.put(addReviewRatingToProgressDailyCountRecord(dailyCount, reviewEvent.rating));
      });
    });
  });
}

export async function putReviewEvent(reviewEvent: ReviewEvent): Promise<void> {
  await closeDatabaseAfterWrite((database) => (
    runReadwrite(database, reviewEventWriteStores, (transaction, continueRequest) => {
      putReviewEventWithProgressInTransaction(transaction, reviewEvent, continueRequest);
      return null;
    })
  ));
}

export type LocalReviewWrite = Readonly<{
  card: Card;
  reviewEvent: ReviewEvent;
  reviewEventOutboxRecord: PersistedOutboxRecord;
  cardOutboxRecord: PersistedOutboxRecord & Readonly<{ affectsReviewSchedule: boolean }>;
}>;

export async function putLocalReview(
  workspaceId: string,
  cardId: string,
  buildReview: (existingCard: Card) => LocalReviewWrite,
): Promise<LocalReviewWrite> {
  return closeDatabaseAfter(async (database) => {
    let savedReview: LocalReviewWrite | undefined;
    await runReadwrite(
      database,
      [...reviewEventWriteStores, "cards", "cardTags", "outbox"],
      (transaction, continueRequest) => {
        continueRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), (storedCard) => {
          const existingCard = readNonDeletedStoredCard(storedCard);
          if (storedCard === undefined || existingCard === null) {
            throw new Error(`Card not found: ${cardId}`);
          }
          if (existingCard.status === "suspended") {
            throw new CardSuspendedError(cardId);
          }

          const review = buildReview(existingCard);
          putReviewEventWithProgressInTransaction(transaction, review.reviewEvent, continueRequest);
          putCardInTransaction(transaction, workspaceId, review.card, storedCard.status, storedCard.canonicalStatus, continueRequest);
          const outbox = transaction.objectStore("outbox");
          outbox.put(review.reviewEventOutboxRecord);
          outbox.put(review.cardOutboxRecord);
          savedReview = review;
        });
        return null;
      },
    );
    if (savedReview === undefined) {
      throw new Error("IndexedDB committed without saving the local review");
    }
    return savedReview;
  });
}
