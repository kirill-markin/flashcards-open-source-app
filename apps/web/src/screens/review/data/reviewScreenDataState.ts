import {
  compareCardsForReviewOrder,
  isCardDue,
  isCardEligibleForReview,
  isReviewFilterEqual,
  matchesDeckFilterDefinition,
  normalizeTagKey,
} from "../../../appData/domain";
import type { ReviewDeferralCard, ReviewUndoPin } from "../../../localDb/reviews/reviewSchedule";
import type { ReviewScreenSnapshot } from "../../../localDb/reviews/reviews";
import type {
  Card,
  DeckSummary,
  ReviewCounts,
  ReviewFilter,
  TagSuggestion,
  WorkspaceTagSummary,
} from "../../../types";

/*
 * A full rebuild rescans the workspace and runs only for these reasons, never per rating:
 * docs/fsrs-scheduling-logic.md#non-blocking-review
 */
export type ReviewDataRebuildReason =
  | "initialLoad"
  | "filterChanged"
  | "filterRestored"
  | "workspaceChanged"
  | "localCardsChanged"
  | "syncAppliedRemoteChanges"
  | "returnedAfterLongAbsence"
  | "dateChanged"
  | "safetyInterval";

export const reviewSafetyRebuildInterval: number = 10 * 60 * 1000;
export const reviewLongAbsenceThreshold: number = 30 * 60 * 1000;
export const reviewTimelineLimit: number = 200;

type ReviewDataRebuildInputs = Readonly<{
  loadedReviewDataContextKey: string | null;
  loadedWorkspaceId: string | null;
  reviewDataContextKey: string;
  activeWorkspaceId: string | null;
  hasLocalReadVersionChanged: boolean;
  hasSyncAppliedRemoteChanges: boolean;
  requestedReason: ReviewDataRebuildReason;
}>;

export function resolveReviewDataRebuildReason(inputs: ReviewDataRebuildInputs): ReviewDataRebuildReason {
  if (inputs.loadedReviewDataContextKey === null) {
    return "initialLoad";
  }

  if (inputs.loadedWorkspaceId !== inputs.activeWorkspaceId) {
    return "workspaceChanged";
  }

  if (inputs.loadedReviewDataContextKey !== inputs.reviewDataContextKey) {
    return "filterChanged";
  }

  if (inputs.hasSyncAppliedRemoteChanges) {
    return "syncAppliedRemoteChanges";
  }

  return inputs.hasLocalReadVersionChanged ? "localCardsChanged" : inputs.requestedReason;
}

/** Only the user's own scope choice starts a new session; every other rebuild keeps the shown card. */
export function startsNewReviewSession(reason: ReviewDataRebuildReason): boolean {
  return reason === "initialLoad" || reason === "filterChanged" || reason === "workspaceChanged";
}

/**
 * A selected deck that no longer exists falls back to all cards, a new scope that starts a new session; a tag
 * selection that comes to cover every tag stays the same scope: docs/fsrs-scheduling-logic.md#non-blocking-review
 */
export function isMissingDeckReviewFilterFallback(
  requestedReviewFilter: ReviewFilter,
  previousResolvedReviewFilter: ReviewFilter,
  nextResolvedReviewFilter: ReviewFilter,
): boolean {
  return requestedReviewFilter.kind === "deck"
    && nextResolvedReviewFilter.kind === "allCards"
    && previousResolvedReviewFilter.kind !== "allCards";
}

export type PendingReviewSnapshot = Readonly<{
  card: Card;
  reviewPin: ReviewUndoPin | null;
}>;

type ReviewSessionCardSignature = Readonly<{
  cardId: string;
  updatedAt: string;
}>;

export type ReviewSessionSignature = Readonly<{
  activeQueue: ReadonlyArray<ReviewSessionCardSignature>;
  queueCards: ReadonlyArray<ReviewSessionCardSignature>;
  selectedReviewFilterKey: string;
}>;

export type ReviewSubmissionContext = Readonly<{
  cardId: string;
  deckSummaries: ReadonlyArray<DeckSummary>;
  reviewSessionGeneration: number;
  resolvedReviewFilter: ReviewFilter;
  selectedReviewFilterKey: string;
  workspaceId: string | null;
}>;

export function createEmptyReviewCounts(): ReviewCounts {
  return {
    dueCount: 0,
    totalCount: 0,
  };
}

export function toTagSuggestions(reviewTagSummaries: ReadonlyArray<WorkspaceTagSummary>): ReadonlyArray<TagSuggestion> {
  return reviewTagSummaries.map((tagSummary) => ({
    tag: tagSummary.tag,
    countState: "ready",
    cardsCount: tagSummary.cardsCount,
  }));
}

export function resolveReviewFilterTitle(
  reviewFilter: ReviewFilter,
  deckSummaries: ReadonlyArray<DeckSummary>,
  allCardsLabel: string,
  noTagsLabel: string,
  selectedTagsCountLabel: string,
): string {
  if (reviewFilter.kind === "allCards") {
    return allCardsLabel;
  }

  if (reviewFilter.kind === "tags") {
    if (reviewFilter.tags.length === 0) {
      return noTagsLabel;
    }

    return reviewFilter.tags.length === 1 ? reviewFilter.tags[0] : selectedTagsCountLabel;
  }

  if (reviewFilter.kind === "catalogImport") {
    return reviewFilter.title;
  }

  return deckSummaries.find((deck) => deck.deckId === reviewFilter.deckId)?.name ?? allCardsLabel;
}

export function buildDisplayedReviewQueue(
  canonicalReviewQueue: ReadonlyArray<Card>,
  presentedCard: Card | null,
): ReadonlyArray<Card> {
  if (presentedCard === null) {
    return canonicalReviewQueue;
  }

  return [
    presentedCard,
    ...canonicalReviewQueue.filter((card) => card.cardId !== presentedCard.cardId),
  ];
}

export function buildDisplayedReviewTimeline(
  reviewTimeline: ReadonlyArray<Card>,
  displayedReviewQueue: ReadonlyArray<Card>,
): ReadonlyArray<Card> {
  const displayedCurrentCard = displayedReviewQueue[0];
  if (displayedCurrentCard === undefined) {
    return reviewTimeline.slice(0, reviewTimelineLimit);
  }

  return [
    displayedCurrentCard,
    ...reviewTimeline.filter((card) => card.cardId !== displayedCurrentCard.cardId).slice(0, reviewTimelineLimit - 1),
  ];
}

export function reviewQueuePreview(
  timeline: ReadonlyArray<Card>,
  active: ReadonlyArray<Card>,
): ReadonlyArray<Card> {
  const pins = active.slice(0, 2);
  return [...pins, ...timeline.filter((card) => !pins.some((pin) => pin.cardId === card.cardId))].slice(0, reviewTimelineLimit);
}

/** The card a rating shows next; its text and images are prepared before the rating. */
export function selectPreparedNextCard(displayedReviewQueue: ReadonlyArray<Card>): Card | null {
  return displayedReviewQueue[1] ?? null;
}

/**
 * Keeps the prepared next card right behind the shown card in a refreshed queue, so a background
 * refresh never swaps it: docs/fsrs-scheduling-logic.md#non-blocking-review
 */
export function keepPreparedNextCard(
  canonicalReviewQueue: ReadonlyArray<Card>,
  presentedCard: Card | null,
  preparedNextCard: Card | null,
): ReadonlyArray<Card> {
  if (presentedCard === null || preparedNextCard === null || preparedNextCard.cardId === presentedCard.cardId) {
    return canonicalReviewQueue;
  }

  return [
    preparedNextCard,
    ...canonicalReviewQueue.filter((card) => card.cardId !== preparedNextCard.cardId),
  ];
}

/** A rated card that is no longer due returns to the timeline at its new review-order position. */
export function insertReviewedCardIntoTimeline(
  reviewTimeline: ReadonlyArray<Card>,
  reviewedCard: Card,
  nowTimestamp: number,
): ReadonlyArray<Card> {
  const timelineWithoutReviewedCard = reviewTimeline.filter((card) => card.cardId !== reviewedCard.cardId);
  if (isCardDue(reviewedCard, nowTimestamp)) {
    return timelineWithoutReviewedCard;
  }

  const insertionIndex = timelineWithoutReviewedCard.findIndex((card) => (
    compareCardsForReviewOrder(reviewedCard, card, nowTimestamp) < 0
  ));
  if (insertionIndex === -1) {
    return [...timelineWithoutReviewedCard, reviewedCard];
  }

  return [
    ...timelineWithoutReviewedCard.slice(0, insertionIndex),
    reviewedCard,
    ...timelineWithoutReviewedCard.slice(insertionIndex),
  ];
}

export function resolveCanonicalPresentedCard(
  canonicalReviewQueue: ReadonlyArray<Card>,
  previousPresentedCard: Card | null,
): Card | null {
  if (previousPresentedCard !== null) {
    const canonicalPreviousPresentedCard = canonicalReviewQueue.find((card) => card.cardId === previousPresentedCard.cardId);
    if (canonicalPreviousPresentedCard !== undefined) {
      return canonicalPreviousPresentedCard;
    }
  }

  return canonicalReviewQueue[0] ?? null;
}

export function isCardInReviewScope(
  card: Card,
  resolvedReviewFilter: ReviewFilter,
  deckSummaries: ReadonlyArray<DeckSummary>,
): boolean {
  if (isCardEligibleForReview(card) === false) {
    return false;
  }

  if (resolvedReviewFilter.kind === "allCards") {
    return true;
  }

  if (resolvedReviewFilter.kind === "deck") {
    const deckSummary = deckSummaries.find((deck) => deck.deckId === resolvedReviewFilter.deckId);
    return deckSummary === undefined ? false : matchesDeckFilterDefinition(deckSummary.filterDefinition, card);
  }

  if (resolvedReviewFilter.kind === "catalogImport") {
    return card.metadata.source?.importId === resolvedReviewFilter.importId;
  }

  const requestedTagKeys = new Set(resolvedReviewFilter.tags.map((tag) => normalizeTagKey(tag)));
  return card.tags.some((tag) => requestedTagKeys.has(normalizeTagKey(tag)));
}

export function isPreservablePresentedCard(
  card: Card,
  resolvedReviewFilter: ReviewFilter,
  deckSummaries: ReadonlyArray<DeckSummary>,
  nowTimestamp: number,
): boolean {
  return isCardDue(card, nowTimestamp) && isCardInReviewScope(card, resolvedReviewFilter, deckSummaries);
}

function isStringSetEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) {
    return false;
  }

  const sortedLeft = [...left].sort((leftValue, rightValue) => leftValue.localeCompare(rightValue));
  const sortedRight = [...right].sort((leftValue, rightValue) => leftValue.localeCompare(rightValue));
  return sortedLeft.every((leftValue, index) => leftValue === sortedRight[index]);
}

function isDeckFilterDefinitionEqual(
  left: DeckSummary["filterDefinition"],
  right: DeckSummary["filterDefinition"],
): boolean {
  return isStringSetEqual(left.tags, right.tags);
}

function findDeckSummaryByReviewFilter(
  reviewFilter: ReviewFilter,
  deckSummaries: ReadonlyArray<DeckSummary>,
): DeckSummary | null {
  if (reviewFilter.kind !== "deck") {
    return null;
  }

  return deckSummaries.find((deckSummary) => deckSummary.deckId === reviewFilter.deckId) ?? null;
}

function buildReviewSessionCardSignature(card: Card): ReviewSessionCardSignature {
  return {
    cardId: card.cardId,
    updatedAt: card.updatedAt,
  };
}

export function buildReviewSessionSignature(
  selectedReviewFilterKey: string,
  activeReviewQueue: ReadonlyArray<Card>,
  queueCards: ReadonlyArray<Card>,
): ReviewSessionSignature {
  return {
    activeQueue: activeReviewQueue.map(buildReviewSessionCardSignature),
    queueCards: queueCards.map(buildReviewSessionCardSignature),
    selectedReviewFilterKey,
  };
}

function isReviewSessionCardSignatureEqual(
  left: ReviewSessionCardSignature,
  right: ReviewSessionCardSignature,
): boolean {
  return left.cardId === right.cardId && left.updatedAt === right.updatedAt;
}

function isReviewSessionCardSignatureListEqual(
  left: ReadonlyArray<ReviewSessionCardSignature>,
  right: ReadonlyArray<ReviewSessionCardSignature>,
): boolean {
  return left.length === right.length
    && left.every((leftCardSignature, index) => {
      const rightCardSignature = right[index];
      return rightCardSignature !== undefined
        && isReviewSessionCardSignatureEqual(leftCardSignature, rightCardSignature);
    });
}

export function isReviewSessionSignatureEqual(
  left: ReviewSessionSignature,
  right: ReviewSessionSignature,
): boolean {
  return left.selectedReviewFilterKey === right.selectedReviewFilterKey
    && isReviewSessionCardSignatureListEqual(left.activeQueue, right.activeQueue)
    && isReviewSessionCardSignatureListEqual(left.queueCards, right.queueCards);
}

function filterReviewSessionCardSignatures(
  cardSignatures: ReadonlyArray<ReviewSessionCardSignature>,
  excludedCardIds: ReadonlySet<string>,
): ReadonlyArray<ReviewSessionCardSignature> {
  if (excludedCardIds.size === 0) {
    return cardSignatures;
  }

  return cardSignatures.filter((cardSignature) => excludedCardIds.has(cardSignature.cardId) === false);
}

function isReviewSessionCardSignaturePrefix(
  prefix: ReadonlyArray<ReviewSessionCardSignature>,
  cardSignatures: ReadonlyArray<ReviewSessionCardSignature>,
): boolean {
  if (prefix.length > cardSignatures.length) {
    return false;
  }

  return prefix.every((prefixCardSignature, index) => {
    const cardSignature = cardSignatures[index];
    return cardSignature !== undefined
      && isReviewSessionCardSignatureEqual(prefixCardSignature, cardSignature);
  });
}

export function isReviewSessionSignatureCompatible(
  previousSignature: ReviewSessionSignature,
  nextSignature: ReviewSessionSignature,
  pendingReviewSnapshots: ReadonlyMap<string, PendingReviewSnapshot>,
): boolean {
  if (previousSignature.selectedReviewFilterKey !== nextSignature.selectedReviewFilterKey) {
    return false;
  }

  const pendingCardIds: ReadonlySet<string> = new Set(pendingReviewSnapshots.keys());
  const comparablePreviousActiveQueue = filterReviewSessionCardSignatures(previousSignature.activeQueue, pendingCardIds);
  const comparablePreviousQueueCards = filterReviewSessionCardSignatures(previousSignature.queueCards, pendingCardIds);

  return isReviewSessionCardSignaturePrefix(comparablePreviousActiveQueue, nextSignature.activeQueue)
    && isReviewSessionCardSignaturePrefix(comparablePreviousQueueCards, nextSignature.queueCards);
}

export function isResolvedReviewScopeEqual(
  previousFilter: ReviewFilter,
  previousDeckSummaries: ReadonlyArray<DeckSummary>,
  nextFilter: ReviewFilter,
  nextDeckSummaries: ReadonlyArray<DeckSummary>,
): boolean {
  if (isReviewFilterEqual(previousFilter, nextFilter) === false) {
    return false;
  }

  if (previousFilter.kind !== "deck") {
    return true;
  }

  const previousDeckSummary = findDeckSummaryByReviewFilter(previousFilter, previousDeckSummaries);
  const nextDeckSummary = findDeckSummaryByReviewFilter(nextFilter, nextDeckSummaries);
  return previousDeckSummary !== null
    && nextDeckSummary !== null
    && isDeckFilterDefinitionEqual(previousDeckSummary.filterDefinition, nextDeckSummary.filterDefinition);
}

export function isReviewSubmissionContextCurrent(
  submissionContext: ReviewSubmissionContext,
  activeWorkspaceId: string | null,
  selectedReviewFilterKey: string,
  reviewSessionGeneration: number,
  resolvedReviewFilter: ReviewFilter,
  deckSummaries: ReadonlyArray<DeckSummary>,
): boolean {
  if (activeWorkspaceId !== submissionContext.workspaceId) {
    return false;
  }

  if (selectedReviewFilterKey !== submissionContext.selectedReviewFilterKey) {
    return false;
  }

  if (reviewSessionGeneration !== submissionContext.reviewSessionGeneration) {
    return false;
  }

  return isResolvedReviewScopeEqual(
    submissionContext.resolvedReviewFilter,
    submissionContext.deckSummaries,
    resolvedReviewFilter,
    deckSummaries,
  );
}

export function toReviewErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function buildSubmitFailureMessage(
  originalSubmitErrorMessage: string,
  rollbackLookupErrorMessage: string | null,
): string {
  if (rollbackLookupErrorMessage === null) {
    return originalSubmitErrorMessage;
  }

  return `${originalSubmitErrorMessage}\nRollback lookup failed: ${rollbackLookupErrorMessage}`;
}

export function buildChunkReplenishmentFailureMessage(chunkLoadErrorMessage: string): string {
  return `Failed to load more cards after submit: ${chunkLoadErrorMessage}`;
}

export function removeCardFromReviewQueue(cards: ReadonlyArray<Card>, cardId: string): ReadonlyArray<Card> {
  return cards.filter((card) => card.cardId !== cardId);
}

export function addPendingReviewSnapshot(
  pendingReviewSnapshots: ReadonlyMap<string, PendingReviewSnapshot>,
  card: Card,
  reviewPin: ReviewUndoPin | null,
): ReadonlyMap<string, PendingReviewSnapshot> {
  return new Map([
    ...pendingReviewSnapshots,
    [card.cardId, { card, reviewPin }],
  ]);
}

export function removePendingReviewSnapshot(
  pendingReviewSnapshots: ReadonlyMap<string, PendingReviewSnapshot>,
  cardId: string,
): ReadonlyMap<string, PendingReviewSnapshot> {
  return new Map([...pendingReviewSnapshots].filter(([pendingCardId]) => pendingCardId !== cardId));
}

export function filterPendingReviewCards(
  cards: ReadonlyArray<Card>,
  pendingReviewSnapshots: ReadonlyMap<string, PendingReviewSnapshot>,
): ReadonlyArray<Card> {
  if (pendingReviewSnapshots.size === 0) {
    return cards;
  }

  return cards.filter((card) => pendingReviewSnapshots.has(card.cardId) === false);
}

export function reconcileReviewWindow(
  snapshot: Pick<ReviewScreenSnapshot, "cards" | "eligiblePinnedCards" | "timelineCards">,
  displayedQueue: ReadonlyArray<Card>,
  pending: ReadonlyMap<string, PendingReviewSnapshot>,
): Readonly<{
  canonicalQueue: ReadonlyArray<Card>;
  presentedCard: Card | null;
  activeQueue: ReadonlyArray<Card>;
  timeline: ReadonlyArray<Card>;
}> {
  const freshQueue = filterPendingReviewCards(snapshot.cards, pending);
  function eligiblePin(previous: Card | null): Card | null {
    if (previous === null || pending.has(previous.cardId)) return null;
    return freshQueue.find((card) => card.cardId === previous.cardId)
      ?? snapshot.eligiblePinnedCards.find((card) => card.cardId === previous.cardId)
      ?? null;
  }

  const preparedCard = eligiblePin(selectPreparedNextCard(displayedQueue));
  const presentedCard = eligiblePin(displayedQueue[0] ?? null) ?? preparedCard ?? freshQueue[0] ?? null;
  const canonicalQueue = keepPreparedNextCard(freshQueue, presentedCard, preparedCard);
  const activeQueue = buildDisplayedReviewQueue(canonicalQueue, presentedCard);
  const timeline = buildDisplayedReviewTimeline(filterPendingReviewCards(snapshot.timelineCards, pending), activeQueue);
  return { canonicalQueue, presentedCard, activeQueue, timeline };
}

export function reconcileReviewDeferralCards(
  changes: ReadonlyArray<ReviewDeferralCard>,
  displayed: ReadonlyArray<Card>,
  timeline: ReadonlyArray<Card>,
  pending: ReadonlyMap<string, PendingReviewSnapshot>,
  deferredTimelineCardIds: ReadonlySet<string>,
  now: number,
  restoredCard: Card | null,
): ReturnType<typeof reconcileReviewWindow> & Readonly<{ hasOverflow: boolean; deferredTimelineCardIds: ReadonlySet<string> }> {
  const available = new Map([...timeline, ...displayed].map((card) => [card.cardId, card]));
  const deferred = new Set(deferredTimelineCardIds);
  for (const { cardId, card, deferredUntilMillis } of changes) {
    if (card !== null && (deferredUntilMillis ?? 0) > now) deferred.add(cardId);
    else deferred.delete(cardId);
    if (card === null || deferred.has(cardId) || pending.has(cardId)) available.delete(cardId);
    else available.set(cardId, card);
  }
  if (restoredCard !== null) available.delete(restoredCard.cardId);
  const timelineCards = [...available.values()].sort((left, right) => compareCardsForReviewOrder(left, right, now));
  const due = timelineCards.filter((card) => isCardDue(card, now));
  const eligiblePinnedCards = restoredCard === null ? due : [...due, restoredCard];
  const window = reconcileReviewWindow({ cards: due.slice(0, 8), eligiblePinnedCards, timelineCards }, displayed, pending);
  return { ...window, hasOverflow: timelineCards.length > reviewTimelineLimit, deferredTimelineCardIds: deferred };
}

export function buildReviewQueueChunkExcludedCardIds(
  canonicalReviewQueue: ReadonlyArray<Card>,
  presentedCard: Card | null,
  pendingReviewSnapshots: ReadonlyMap<string, PendingReviewSnapshot>,
  explicitCardIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const excludedCardIds: Set<string> = new Set(canonicalReviewQueue.map((queuedCard) => queuedCard.cardId));

  if (presentedCard !== null) {
    excludedCardIds.add(presentedCard.cardId);
  }

  for (const pendingCardId of pendingReviewSnapshots.keys()) {
    excludedCardIds.add(pendingCardId);
  }

  for (const explicitCardId of explicitCardIds) {
    excludedCardIds.add(explicitCardId);
  }

  return excludedCardIds;
}
