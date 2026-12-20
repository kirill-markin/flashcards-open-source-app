import type {
  Card,
  CloudSettings,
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
  isCardDue,
  isCardEligibleForReview,
  makeTagsReviewFilter,
  matchesDeckFilterDefinition,
  normalizeTagKey,
  recentDuePriorityWindow,
} from "../../appData/domain";
import { deriveDueAtMillis } from "../../appData/domain/dueAt";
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
  describeIndexedDbError,
  getAllFromStore,
  retryReadonlyOnLostCursor,
  runReadwrite,
  type ContinueReadwriteRequest,
  type DatabaseStores,
  type StoredProgressReview,
  type WorkspaceSyncStateRecord,
} from "../core/database";
import { invalidateLeaderboardEvidence } from "../progress/leaderboardRevision";
import { loadDeckRecord } from "../cards/decks";
import {
  loadLocalProgressDailyReviews,
  loadLocalProgressSummary,
  loadProgressCacheState,
  loadPendingProgressDailyReviews,
  markProgressCacheDirtyInTransaction,
} from "../progress/progress";
import { updateReviewHistory } from "../progress/dailyCounts";
import { decodeCursor, encodeCursor } from "../core/queryShared";
import type { PersistedOutboxRecord } from "../sync/outbox";
import { requestReviewDeferral, ReviewCardUnavailableError } from "./reviewModes";
import {
  applicableDeferralUntilMillis,
  canPresentReviewCard,
  iterateReviewCountCards,
  loadReviewDeferrals,
  loadWorkspaceReviewAvailability,
  requestReviewSettings,
  reviewDeferralUntilMillis,
  reviewScopeForSettings,
  type ReviewDeferrals,
  type ReviewUndoPin,
  type WorkspaceReviewAvailability,
} from "./reviewSchedule";

type ReviewFilterResolution = Readonly<{
  resolvedReviewFilter: ReviewFilter;
  deck: Deck | null;
  allowedTagKeys: ReadonlySet<string> | null;
}>;

type ReviewQuery = ReviewFilterResolution & Readonly<{
  deferrals: ReviewDeferrals;
  revision: string;
}>;

type ReviewCardCursorIterator = (
  transaction: IDBTransaction,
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

type ReviewOrderKey = Pick<LocalStoredCard, "cardId" | "createdAt" | "dueAt" | "dueAtMillis" | "fsrsLastReviewedAtMillis">;

type ReviewQueueCursorState = ReviewOrderKey & Readonly<{
  asOfTimestamp: number;
  revision: string;
}>;

async function resolveReviewFilterFromIndexedDb(
  transaction: IDBTransaction,
  workspaceId: string,
  reviewFilter: ReviewFilter,
): Promise<ReviewFilterResolution> {
  if (reviewFilter.kind === "allCards") {
    return {
      resolvedReviewFilter: ALL_CARDS_REVIEW_FILTER,
      deck: null,
      allowedTagKeys: null,
    };
  }

  if (reviewFilter.kind === "deck") {
    const deck = await loadDeckRecord(transaction, workspaceId, reviewFilter.deckId);
    if (deck === null) {
      return {
        resolvedReviewFilter: ALL_CARDS_REVIEW_FILTER,
        deck: null,
        allowedTagKeys: null,
      };
    }

    return {
      resolvedReviewFilter: reviewFilter,
      deck,
      allowedTagKeys: null,
    };
  }

  if (reviewFilter.kind === "catalogImport") {
    return {
      resolvedReviewFilter: reviewFilter,
      deck: null,
      allowedTagKeys: null,
    };
  }

  const tagFilterLookup = await loadReviewTagFilterLookupForTags(transaction, workspaceId, reviewFilter.tags);
  if (tagFilterLookup.includesEveryAvailableTag) {
    return {
      resolvedReviewFilter: ALL_CARDS_REVIEW_FILTER,
      deck: null,
      allowedTagKeys: null,
    };
  }

  return {
    resolvedReviewFilter: makeTagsReviewFilter(tagFilterLookup.canonicalTags),
    deck: null,
    allowedTagKeys: new Set(tagFilterLookup.canonicalTags.map(normalizeTagKey)),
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

  return card.tags.some((tag) => filterResolution.allowedTagKeys?.has(normalizeTagKey(tag)));
}

function reviewReadStores(reviewFilter: ReviewFilter): Array<DatabaseStores> {
  const stores: Array<DatabaseStores> = ["cards", "meta", "reviewDeferrals", "workspaceSyncState"];
  if (reviewFilter.kind === "tags") stores.push("cardTags");
  if (reviewFilter.kind === "deck") stores.push("decks");
  return stores;
}

function reviewDeferralsRevision(deferrals: ReviewDeferrals): string {
  // Private snapshots can swap holds at the same hot cursor. Synchronous FNV-1a keeps the transaction active for card reads.
  let hash = 0xcbf29ce484222325n;
  for (const row of deferrals.byCardId.values()) {
    const key = JSON.stringify([row.cardId, row.activeUntilMillis, row.fsrsLastReviewedAt, row.maintenanceRevision]);
    for (let index = 0; index < key.length; index += 1) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(key.charCodeAt(index))) * 0x100000001b3n);
    }
  }
  return hash.toString(16).padStart(16, "0");
}

async function loadReviewQuery(
  transaction: IDBTransaction,
  workspaceId: string,
  reviewFilter: ReviewFilter,
  nowTimestamp: number,
  preserveTags = false,
): Promise<ReviewQuery> {
  const [filter, deferrals, hotChangeId] = await Promise.all([
    preserveTags && reviewFilter.kind === "tags"
      ? { resolvedReviewFilter: reviewFilter, deck: null, allowedTagKeys: new Set(reviewFilter.tags.map(normalizeTagKey)) }
      : resolveReviewFilterFromIndexedDb(transaction, workspaceId, reviewFilter),
    loadReviewDeferrals(transaction, workspaceId, nowTimestamp),
    new Promise<number>((resolve, reject) => {
      const request: IDBRequest<WorkspaceSyncStateRecord | undefined> = transaction.objectStore("workspaceSyncState").get(workspaceId);
      request.onsuccess = () => resolve(request.result?.lastAppliedHotChangeId ?? 0);
      request.onerror = () => reject(describeIndexedDbError("IndexedDB review sync revision read failed", request.error));
    }),
  ]);
  const revision = JSON.stringify([
    workspaceId, deferrals.ownerKey, filter.resolvedReviewFilter, filter.deck?.filterDefinition, hotChangeId,
    reviewDeferralsRevision(deferrals),
  ]);
  return { ...filter, deferrals, revision: encodeURIComponent(revision) };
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

function getLocalReviewOrderDueTimestamp(card: ReviewOrderKey): number {
  return card.dueAtMillis ?? Number.POSITIVE_INFINITY;
}

function getLocalReviewOrderCreatedTimestamp(card: ReviewOrderKey): number {
  const createdAtTimestamp = new Date(card.createdAt).getTime();
  if (Number.isNaN(createdAtTimestamp)) {
    return Number.POSITIVE_INFINITY;
  }

  return createdAtTimestamp;
}

function getLocalReviewOrderBucket(card: ReviewOrderKey, nowTimestamp: number): LocalReviewOrderBucket {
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
  leftCard: ReviewOrderKey,
  rightCard: ReviewOrderKey,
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

function toBoundaryCard(card: LocalStoredCard): Card {
  const { dueAtMillis, fsrsLastReviewedAtMillis, ...boundaryCard } = card;
  void dueAtMillis;
  void fsrsLastReviewedAtMillis;
  return boundaryCard;
}

async function iterateTimedReviewCardsByDueAtMillis(
  transaction: IDBTransaction,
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

  await cursorIterator(transaction, workspaceId, (card) => {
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
  transaction: IDBTransaction,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  const cutoffTimestamp = nowTimestamp - recentDuePriorityWindow;
  const recentCards: Array<LocalStoredCard> = [];

  await iterateLocalStoredCardsByFsrsLastReviewedAtMillisBetweenInclusive(
    transaction,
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
  transaction: IDBTransaction,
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

  await iterateLocalStoredCardsByCreatedAtAsc(transaction, workspaceId, (card) => {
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
  transaction: IDBTransaction,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  const malformedCards: Array<LocalStoredCard> = [];

  await iterateLocalStoredCardsByCreatedAtDesc(transaction, workspaceId, (card) => {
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
  transaction: IDBTransaction,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<boolean> {
  const didFinishRecentDueCards = await iterateRecentlyReviewedDueCards(
    transaction,
    workspaceId,
    nowTimestamp,
    onCard,
  );
  if (didFinishRecentDueCards === false) {
    return false;
  }

  const didFinishOldDueCards = await iterateTimedReviewCardsByDueAtMillis(
    transaction,
    workspaceId,
    nowTimestamp,
    (cursorTransaction, cursorWorkspaceId, cursorOnCard) => iterateLocalStoredCardsByDueAtMillisAscBefore(
      cursorTransaction,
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

  return iterateNullDueReviewCards(transaction, workspaceId, onCard);
}

async function iterateReviewCardsInCanonicalOrder(
  transaction: IDBTransaction,
  workspaceId: string,
  nowTimestamp: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  const didFinishActiveCards = await iterateActiveReviewCardsInCanonicalOrder(transaction, workspaceId, nowTimestamp, onCard);
  if (didFinishActiveCards === false) {
    return;
  }

  const didFinishFutureCards = await iterateTimedReviewCardsByDueAtMillis(
    transaction,
    workspaceId,
    nowTimestamp,
    (cursorTransaction, cursorWorkspaceId, cursorOnCard) => iterateLocalStoredCardsByDueAtMillisAscAfter(
      cursorTransaction,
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

  await iterateMalformedDueAtReviewCards(transaction, workspaceId, nowTimestamp, onCard);
}

async function loadReviewScheduleSummary(
  transaction: IDBTransaction,
  workspaceId: string,
  query: ReviewQuery,
  nowTimestamp: number,
  onPresentableCard?: (card: Card) => void,
  onDeferredCard?: (card: Card) => void,
  reviewPin?: ReviewUndoPin,
): Promise<Pick<ReviewQueueSnapshot, "reviewCounts" | "nextDueAtMillis" | "nextDeferralExpiryAtMillis">> {
  let dueCount = 0;
  let totalCount = 0;
  let nextDueAtMillis: number | null = null;
  let nextDeferralExpiryAtMillis: number | null = null;

  await iterateReviewCountCards(transaction, workspaceId, query.deferrals, nowTimestamp, (card, availableAt, deferredUntil) => {
    if (!isCardEligibleForReview(card)) return;
    const matches = matchesResolvedReviewFilter(card, query);
    if (card.cardId === reviewPin?.cardId && (!matches || deferredUntil !== null)
      && canPresentReviewCard(card, nowTimestamp, deferredUntil, query.deferrals.byCardId.get(card.cardId)?.lastOperationId, reviewPin)) {
      onPresentableCard?.(card);
    }
    if (!matches) return;

    totalCount += 1;
    if (deferredUntil !== null) {
      onDeferredCard?.(card);
      if (nextDeferralExpiryAtMillis === null || deferredUntil < nextDeferralExpiryAtMillis) {
        nextDeferralExpiryAtMillis = deferredUntil;
      }
    }
    if (availableAt === null) return;
    if (availableAt <= nowTimestamp) {
      dueCount += 1;
      onPresentableCard?.(card);
    } else if (nextDueAtMillis === null || availableAt < nextDueAtMillis) {
      nextDueAtMillis = availableAt;
    }
  });

  return { reviewCounts: { dueCount, totalCount }, nextDueAtMillis, nextDeferralExpiryAtMillis };
}

async function loadReviewPage(
  iterateCards: typeof iterateActiveReviewCardsInCanonicalOrder | typeof iterateReviewCardsInCanonicalOrder,
  transaction: IDBTransaction,
  workspaceId: string,
  query: ReviewQuery,
  nowTimestamp: number,
  cursorState: ReviewQueueCursorState | null,
  limit: number,
  excludedCardIds: ReadonlySet<string>,
): Promise<Readonly<{ cards: ReadonlyArray<Card>; nextCursor: string | null }>> {
  const pageCards: Array<Card> = [];
  let hasMoreCards = false;

  await iterateCards(transaction, workspaceId, nowTimestamp, (card) => {
    if (!matchesResolvedReviewFilter(card, query) || reviewDeferralUntilMillis(card, query.deferrals) !== null) {
      return true;
    }

    // The previous page's last card may have left Review since the snapshot.
    if (cursorState !== null && compareLocalStoredCardsForReviewOrder(card, cursorState, nowTimestamp) <= 0) {
      return true;
    }

    if (excludedCardIds.has(card.cardId)) {
      return true;
    }

    if (pageCards.length < limit) {
      pageCards.push(toBoundaryCard(card));
      return true;
    }

    hasMoreCards = true;
    return false;
  });

  const last = pageCards.at(-1);
  return {
    cards: pageCards,
    nextCursor: hasMoreCards && last !== undefined
      ? encodeReviewQueueCursor(last, nowTimestamp, query.revision)
      : null,
  };
}

function encodeReviewQueueCursor(card: Card, asOfTimestamp: number, revision: string): string {
  const { cardId, createdAt, dueAt, fsrsLastReviewedAt } = card;
  if (cardId === "") {
    throw new Error("Review queue cursor cannot be built without a card id");
  }

  return encodeCursor({ cardId, createdAt, dueAt, fsrsLastReviewedAt, asOfTimestamp, revision });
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

  const { createdAt, dueAt, fsrsLastReviewedAt, revision } = parsedCursor;
  if (typeof revision !== "string" || typeof createdAt !== "string"
    || (dueAt !== null && typeof dueAt !== "string")
    || (fsrsLastReviewedAt !== null && typeof fsrsLastReviewedAt !== "string")) {
    throw new Error("review cursor must include its revision and ordering fields");
  }
  return {
    cardId, createdAt, dueAt, asOfTimestamp, revision,
    dueAtMillis: deriveDueAtMillis(dueAt),
    fsrsLastReviewedAtMillis: deriveDueAtMillis(fsrsLastReviewedAt),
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
    const reviewEvents = await getAllFromStore<StoredProgressReview>(database, "reviewEvents");
    return reviewEvents
      .filter((event): event is StoredProgressReview & ReviewEvent => event.workspaceId === workspaceId && "reviewedAtClient" in event)
      .map(({ personal, minimumReviewSequenceId, ...event }) => event)
      .sort((leftEvent, rightEvent) => rightEvent.reviewedAtServer.localeCompare(leftEvent.reviewedAtServer));
  });
}

export { loadLocalProgressDailyReviews, loadLocalProgressSummary, loadPendingProgressDailyReviews };

type OwnedReviewQueueSnapshot = ReviewQueueSnapshot & Pick<ReviewDeferrals, "ownerKey">;

export async function loadReviewQueueSnapshot(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  limit: number,
): Promise<OwnedReviewQueueSnapshot> {
  return closeDatabaseAfter(async (database) => {
    const nowTimestamp = Date.now();
    const transaction = database.transaction(reviewReadStores(reviewFilter), "readonly");
    const query = await loadReviewQuery(transaction, workspaceId, reviewFilter, nowTimestamp);
    const [queuePage, scheduleSummary] = await Promise.all([
      loadReviewPage(
        iterateActiveReviewCardsInCanonicalOrder,
        transaction,
        workspaceId,
        query,
        nowTimestamp,
        null,
        limit,
        new Set<string>(),
      ),
      loadReviewScheduleSummary(transaction, workspaceId, query, nowTimestamp),
    ]);

    return {
      ownerKey: query.deferrals.ownerKey,
      resolvedReviewFilter: query.resolvedReviewFilter,
      cards: queuePage.cards,
      nextCursor: queuePage.nextCursor,
      ...scheduleSummary,
    };
  });
}

type LocalReviewSequenceRecord = Readonly<{ key: string; sequence: number }>;

function localReviewSequenceKey(workspaceId: string): string {
  return `local_review_sequence:${workspaceId}`;
}

function requestLocalReviewSequence(
  transaction: IDBTransaction,
  key: string,
): IDBRequest<LocalReviewSequenceRecord | undefined> {
  return transaction.objectStore("meta").get(key) as IDBRequest<LocalReviewSequenceRecord | undefined>;
}

function readLocalReviewSequence(transaction: IDBTransaction, workspaceId: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = requestLocalReviewSequence(transaction, localReviewSequenceKey(workspaceId));
    request.onsuccess = () => resolve(request.result?.sequence ?? 0);
    request.onerror = () => reject(describeIndexedDbError("IndexedDB local review sequence read failed", request.error));
  });
}

export function advanceLocalReviewSequence(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  workspaceId: string,
  onSequence: (sequence: number) => void,
): void {
  const key = localReviewSequenceKey(workspaceId);
  next(requestLocalReviewSequence(transaction, key), (record) => {
    const sequence = (record?.sequence ?? 0) + 1;
    transaction.objectStore("meta").put({ key, sequence } satisfies LocalReviewSequenceRecord);
    onSequence(sequence);
  });
}

export async function loadLocalReviewSequence(workspaceId: string): Promise<number> {
  return closeDatabaseAfter((database) => readLocalReviewSequence(database.transaction("meta", "readonly"), workspaceId));
}

export type ReviewScreenSnapshot = OwnedReviewQueueSnapshot & Readonly<{
  deferredDueCardIds: ReadonlySet<string>;
  deferredTimelineCardIds: ReadonlySet<string>;
  eligiblePinnedCards: ReadonlyArray<Card>;
  timelineCards: ReadonlyArray<Card>;
  timelineNextCursor: string | null;
  localReviewSequence: number;
}>;

export async function loadReviewScreenSnapshot(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  queueLimit: number,
  timelineLimit: number,
  pinnedCardIds?: ReadonlySet<string>,
  reviewPin?: ReviewUndoPin,
  preserveTags = false,
): Promise<ReviewScreenSnapshot> {
  return retryReadonlyOnLostCursor("review_screen_snapshot", async (database) => {
    const nowTimestamp = Date.now();
    const transaction = database.transaction(reviewReadStores(reviewFilter), "readonly");
    const [query, localReviewSequence] = await Promise.all([
      loadReviewQuery(transaction, workspaceId, reviewFilter, nowTimestamp, preserveTags),
      readLocalReviewSequence(transaction, workspaceId),
    ]);
    const timelineQuery = reviewTimelineQuery(query, localReviewSequence);
    const eligiblePinnedCards: Array<Card> = [];
    const deferredDueCardIds = new Set<string>();
    const deferredTimelineCardIds = new Set<string>();
    const [timelinePage, summary] = await Promise.all([
      loadReviewPage(
        iterateReviewCardsInCanonicalOrder, transaction, workspaceId, timelineQuery,
        nowTimestamp, null, Math.max(queueLimit, timelineLimit), new Set(),
      ),
      loadReviewScheduleSummary(transaction, workspaceId, query, nowTimestamp, (card) => {
        if (pinnedCardIds?.has(card.cardId)) eligiblePinnedCards.push(card);
      }, (card) => {
        deferredTimelineCardIds.add(card.cardId);
        if (isCardDue(card, nowTimestamp)) deferredDueCardIds.add(card.cardId);
      }, reviewPin),
    ]);
    const timelineCards = timelinePage.cards.slice(0, timelineLimit);
    const lastTimelineCard = timelineCards.at(-1);
    const timelineNextCursor = timelineCards.length === timelinePage.cards.length
      ? timelinePage.nextCursor
      : lastTimelineCard === undefined ? null : encodeReviewQueueCursor(lastTimelineCard, nowTimestamp, timelineQuery.revision);
    const cards = timelinePage.cards.slice(0, Math.min(queueLimit, summary.reviewCounts.dueCount));
    const lastQueueCard = cards.at(-1);
    return {
      ownerKey: query.deferrals.ownerKey,
      resolvedReviewFilter: query.resolvedReviewFilter,
      cards,
      nextCursor: lastQueueCard !== undefined && summary.reviewCounts.dueCount > cards.length
        ? encodeReviewQueueCursor(lastQueueCard, nowTimestamp, query.revision)
        : null,
      eligiblePinnedCards,
      deferredDueCardIds,
      deferredTimelineCardIds,
      timelineCards,
      timelineNextCursor,
      localReviewSequence,
      ...summary,
    };
  });
}

export type ReviewDueBadgeSummary = WorkspaceReviewAvailability & Readonly<{
  localReviewSequence: number;
}>;

export async function loadReviewDueBadgeSummary(
  workspaceId: string,
  nowTimestamp: number,
): Promise<ReviewDueBadgeSummary> {
  return retryReadonlyOnLostCursor("review_due_badge_refresh", async (database) => {
    const transaction = database.transaction(["cards", "meta", "reviewDeferrals"], "readonly");
    const [availability, localReviewSequence] = await Promise.all([
      loadWorkspaceReviewAvailability(transaction, workspaceId, nowTimestamp),
      readLocalReviewSequence(transaction, workspaceId),
    ]);
    return { ...availability, localReviewSequence };
  });
}

export async function loadReviewQueueChunk(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  cursor: string | null,
  limit: number,
  excludedCardIds: ReadonlySet<string>,
): Promise<Pick<OwnedReviewQueueSnapshot, "cards" | "nextCursor" | "ownerKey">> {
  return closeDatabaseAfter(async (database) => {
    const nowTimestamp = Date.now();
    const previous = cursor === null ? null : decodeReviewQueueCursor(cursor);
    const transaction = database.transaction(reviewReadStores(reviewFilter), "readonly");
    const query = await loadReviewQuery(transaction, workspaceId, reviewFilter, nowTimestamp, true);
    const cursorState = previous?.revision === query.revision ? previous : null;
    const page = await loadReviewPage(
      iterateActiveReviewCardsInCanonicalOrder,
      transaction,
      workspaceId,
      query,
      cursorState?.asOfTimestamp ?? nowTimestamp,
      cursorState,
      limit,
      excludedCardIds,
    );
    return { ...page, ownerKey: query.deferrals.ownerKey };
  });
}

function reviewTimelineQuery(query: ReviewQuery, localReviewSequence: number): ReviewQuery {
  // Unlike the active queue, the timeline can include a just-rated card again at its future due time.
  return { ...query, revision: `${query.revision}:${localReviewSequence}` };
}

/** A null result invalidates the displayed pages. Reload from a null cursor before appending again. */
export async function loadReviewTimelinePage(
  workspaceId: string,
  reviewFilter: ReviewFilter,
  limit: number,
  cursor: string | null,
): Promise<ReviewTimelinePage | null> {
  return closeDatabaseAfter(async (database) => {
    const nowTimestamp = Date.now();
    const previous = cursor === null ? null : decodeReviewQueueCursor(cursor);
    const transaction = database.transaction(reviewReadStores(reviewFilter), "readonly");
    const [query, localReviewSequence] = await Promise.all([
      loadReviewQuery(transaction, workspaceId, reviewFilter, nowTimestamp, true),
      readLocalReviewSequence(transaction, workspaceId),
    ]);
    const timelineQuery = reviewTimelineQuery(query, localReviewSequence);
    if (previous !== null && previous.revision !== timelineQuery.revision) return null;
    return loadReviewPage(
      iterateReviewCardsInCanonicalOrder, transaction, workspaceId, timelineQuery,
      previous?.asOfTimestamp ?? nowTimestamp, previous, limit, new Set(),
    );
  });
}

export async function replaceReviewEvents(workspaceId: string, reviewEvents: ReadonlyArray<ReviewEvent>): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    const progressCacheState = await loadProgressCacheState(database);

    await runReadwrite(database, ["reviewEvents", "meta"], (transaction) => {
      invalidateLeaderboardEvidence(transaction, workspaceId);
      return deleteWorkspaceReviewEvents(transaction.objectStore("reviewEvents"), workspaceId);
    });

    await runReadwrite(database, ["reviewEvents", "meta"], (transaction) => {
      invalidateLeaderboardEvidence(transaction, workspaceId);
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

const reviewEventWriteStores = ["reviewEvents", "meta", "progressDailyCounts", "studyCancellations"] as const;

export function putReviewEventWithProgressInTransaction(
  transaction: IDBTransaction,
  reviewEvent: ReviewEvent,
  continueRequest: ContinueReadwriteRequest,
): void {
  const changes = new Map([[reviewEvent.reviewEventId, reviewEvent]]);
  updateReviewHistory(transaction, continueRequest, reviewEvent.workspaceId, changes,
    (previous, event) => ({ ...previous, event }));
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

type CommittedLocalReview = LocalReviewWrite & Readonly<{ localReviewSequence: number }>;

export async function putLocalReview(
  workspaceId: string,
  cardId: string,
  buildReview: (existingCard: Card, settings: CloudSettings | null) => LocalReviewWrite,
): Promise<CommittedLocalReview> {
  return closeDatabaseAfter(async (database) => {
    let savedReview: CommittedLocalReview | undefined;
    await runReadwrite(
      database,
      [...reviewEventWriteStores, "cards", "cardTags", "outbox", "reviewDeferrals"],
      (transaction, continueRequest) => {
        continueRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), (storedCard) => {
          const existingCard = readNonDeletedStoredCard(storedCard);
          if (storedCard === undefined || existingCard === null) {
            throw new Error(`Card not found: ${cardId}`);
          }
          if (existingCard.status === "suspended") {
            throw new CardSuspendedError(cardId);
          }

          const save = (review: LocalReviewWrite): void => {
            putReviewEventWithProgressInTransaction(transaction, review.reviewEvent, continueRequest);
            putCardInTransaction(transaction, workspaceId, review.card, storedCard.status, storedCard.canonicalStatus, continueRequest);
            const outbox = transaction.objectStore("outbox");
            outbox.put(review.reviewEventOutboxRecord);
            outbox.put(review.cardOutboxRecord);
            advanceLocalReviewSequence(transaction, continueRequest, workspaceId, (localReviewSequence) => {
              savedReview = { ...review, localReviewSequence };
            });
          };

          // Another tab can commit Later before its batched notification reaches the revealed card.
          continueRequest(requestReviewSettings(transaction), (record) => {
            const review = buildReview(existingCard, record?.settings ?? null);
            if (record === undefined) return save(review);
            const scope = reviewScopeForSettings(workspaceId, record.settings);
            continueRequest(requestReviewDeferral(transaction, scope, cardId), (row) => {
              const until = applicableDeferralUntilMillis(storedCard, row);
              if (until !== null && until > Date.parse(review.reviewEvent.reviewedAtClient)) {
                throw new ReviewCardUnavailableError(`Card deferred before scheduled review: ${cardId}`);
              }
              save({
                ...review,
                reviewEventOutboxRecord: {
                  ...review.reviewEventOutboxRecord, reviewModeOwnerKey: scope.ownerKey, reviewDispatched: false,
                },
              });
            });
          });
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
