import { createBrowserUuidV4 } from "../../browserUuid";
import { rebaseTagDraft } from "./cardTags";
import type {
  ReviewableCardScheduleState,
} from "../../../../backend/src/scheduling";
import { canonicalizeDueAtForSync, parseDueAtMillis } from "./dueAt";
import { makeDefaultCardMetadata, metadataAfterCardEdit } from "./cardMetadata";
import type {
  Card,
  CardFilter,
  CardUpsertOperation,
  CreateCardInput,
  CreateDeckInput,
  DeckFilterDefinition,
  Deck,
  ReviewFilter,
  ReviewEvent,
  SyncPushOperation,
  UpdateCardInput,
  UpdateDeckInput,
  WorkspaceTagSummary,
  WorkspaceTagsSummary,
  WorkspaceSummary,
} from "../../types";
import { ALL_CARDS_DECK_LABEL } from "../../deckFilters";

export {
  makeDefaultCardMetadata,
  normalizeCardMetadata,
  normalizeCardType,
  resolveCardRendererType,
} from "./cardMetadata";

type LastWriteWinsRecord = Readonly<{
  clientUpdatedAt: string;
  lastModifiedByReplicaId: string;
  lastOperationId: string;
}>;

type ReviewScheduleResult = Readonly<{
  dueAt: Date;
  reps: number;
  lapses: number;
  fsrsCardState: Card["fsrsCardState"];
  fsrsStepIndex: Card["fsrsStepIndex"];
  fsrsStability: Card["fsrsStability"];
  fsrsDifficulty: Card["fsrsDifficulty"];
  fsrsLastReviewedAt: Date;
  fsrsScheduledDays: Card["fsrsScheduledDays"];
}>;

/** Aggregate counts rendered by deck cards on the web deck list. */
export type DeckCardStats = Readonly<{
  totalCards: number;
  dueCards: number;
  newCards: number;
  reviewedCards: number;
}>;

/** Shared singleton review filter for the virtual deck that targets all active cards. */
export const ALL_CARDS_REVIEW_FILTER: ReviewFilter = {
  kind: "allCards",
};

export const recentDuePriorityWindow: number = 60 * 60 * 1000;

type ReviewOrderBucket = "recentDue" | "oldDue" | "newNull" | "future" | "malformed";

const reviewOrderBucketRanks: Readonly<Record<ReviewOrderBucket, number>> = {
  recentDue: 0,
  oldDue: 1,
  newNull: 2,
  future: 3,
  malformed: 4,
};

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export class CardSuspendedError extends Error {
  constructor(cardId: string) {
    super(`Card is suspended: ${cardId}`);
  }
}

export function isCardEligibleForReview(card: Readonly<{ deletedAt: string | null; status?: Card["status"] }>): boolean {
  return card.deletedAt === null && card.status !== "suspended";
}

export function isCardDue(card: Card, nowTimestamp: number): boolean {
  if (!isCardEligibleForReview(card)) {
    return false;
  }

  if (card.dueAt === null) {
    return true;
  }

  const dueAtTimestamp = parseDueAtMillis(card.dueAt);
  if (dueAtTimestamp === null) {
    return false;
  }

  return dueAtTimestamp <= nowTimestamp;
}

export function isCardNew(card: Card): boolean {
  return card.reps === 0 && card.lapses === 0;
}

export function isCardReviewed(card: Card): boolean {
  return card.reps > 0 || card.lapses > 0;
}

export function deriveActiveCards(cards: ReadonlyArray<Card>): ReadonlyArray<Card> {
  return cards.filter((card) => card.deletedAt === null);
}

export function deriveActiveDecks(decks: ReadonlyArray<Deck>): ReadonlyArray<Deck> {
  return decks.filter((deck) => deck.deletedAt === null);
}

export function isReviewFilterEqual(left: ReviewFilter, right: ReviewFilter): boolean {
  if (left.kind !== right.kind) {
    return false;
  }

  if (left.kind === "allCards" && right.kind === "allCards") {
    return true;
  }

  if (left.kind === "deck" && right.kind === "deck") {
    return left.deckId === right.deckId;
  }

  if (left.kind === "catalogImport" && right.kind === "catalogImport") {
    return left.importId === right.importId && left.title === right.title;
  }

  if (left.kind === "tags" && right.kind === "tags") {
    const leftTags = normalizeReviewFilterTags(left.tags);
    const rightTags = normalizeReviewFilterTags(right.tags);
    return leftTags.length === rightTags.length
      && leftTags.every((tag, index) => normalizeTagKey(tag) === normalizeTagKey(rightTags[index] ?? ""));
  }

  return false;
}

export function normalizeTag(tag: string): string {
  return tag.normalize("NFC").trim();
}

export function normalizeTagKey(tag: string): string {
  return normalizeTag(tag).toLowerCase();
}

export function normalizeReviewFilterTags(tags: ReadonlyArray<string>): ReadonlyArray<string> {
  const tagsByKey = new Map<string, string>();
  for (const tag of tags) {
    const normalizedTag = normalizeTag(tag);
    const tagKey = normalizeTagKey(normalizedTag);
    if (tagKey !== "" && tagsByKey.has(tagKey) === false) {
      tagsByKey.set(tagKey, normalizedTag);
    }
  }

  return [...tagsByKey.entries()]
    .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
    .map(([, tag]) => tag);
}

export function makeTagsReviewFilter(tags: ReadonlyArray<string>): ReviewFilter {
  return {
    kind: "tags",
    tags: normalizeReviewFilterTags(tags),
  };
}

/** An empty tag selection is All cards, so Review never filters down to nothing. */
export function normalizeReviewFilter(reviewFilter: ReviewFilter): ReviewFilter {
  if (reviewFilter.kind === "tags") {
    const tags = normalizeReviewFilterTags(reviewFilter.tags);
    return tags.length === 0 ? ALL_CARDS_REVIEW_FILTER : { kind: "tags", tags };
  }

  return reviewFilter;
}

function hasMatchingTags(tags: ReadonlyArray<string>, requestedTags: ReadonlyArray<string>): boolean {
  const requestedTagKeys = new Set(requestedTags.map((tag) => normalizeTagKey(tag)));
  return tags.some((tag) => requestedTagKeys.has(normalizeTagKey(tag)));
}

/** Keep deck matching semantics aligned with apps/ios/Flashcards/Flashcards/Cards/List/CardFilterSupport.swift and apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/model/cards/FilterSupport.kt: tags match on any overlap. */
export function matchesDeckFilterDefinition(filterDefinition: DeckFilterDefinition, card: Card): boolean {
  if (filterDefinition.tags.length === 0) {
    return true;
  }

  const cardTagKeys = new Set(card.tags.map((tag) => normalizeTagKey(tag)));
  return filterDefinition.tags.some((tag) => cardTagKeys.has(normalizeTagKey(tag)));
}

export function matchesCardFilter(filter: CardFilter, card: Card): boolean {
  if (filter.tags.length === 0) {
    return true;
  }

  const cardTagKeys = new Set(card.tags.map((tag) => normalizeTagKey(tag)));
  return filter.tags.some((tag) => cardTagKeys.has(normalizeTagKey(tag)));
}

/** Returns only active cards that belong to the provided persisted deck. */
export function cardsMatchingDeck(deck: Deck, cards: ReadonlyArray<Card>): ReadonlyArray<Card> {
  return deriveActiveCards(cards).filter((card) => matchesDeckFilterDefinition(deck.filterDefinition, card));
}

/** Builds the deck counters used by both persisted decks and the synthetic All cards deck. */
export function makeDeckCardStats(cards: ReadonlyArray<Card>, nowTimestamp: number): DeckCardStats {
  return {
    totalCards: cards.length,
    dueCards: cards.filter((card) => isCardDue(card, nowTimestamp)).length,
    newCards: cards.filter((card) => isCardNew(card)).length,
    reviewedCards: cards.filter((card) => isCardReviewed(card)).length,
  };
}

export function makeWorkspaceTagsSummary(cards: ReadonlyArray<Card>): WorkspaceTagsSummary {
  const activeCards = deriveActiveCards(cards);
  const tagStatsByKey = activeCards.reduce((result, card) => {
    for (const tag of card.tags) {
      const tagKey = normalizeTagKey(tag);
      if (tagKey === "") {
        continue;
      }

      const currentTagStats = result.get(tagKey);
      if (currentTagStats === undefined) {
        result.set(tagKey, {
          tag: normalizeTag(tag),
          cardIds: new Set([card.cardId]),
        });
      } else {
        currentTagStats.cardIds.add(card.cardId);
      }
    }

    return result;
  }, new Map<string, Readonly<{ tag: string; cardIds: Set<string> }>>());

  const tags: ReadonlyArray<WorkspaceTagSummary> = [...tagStatsByKey.values()]
    .map((tagStats) => ({
      tag: tagStats.tag,
      cardsCount: tagStats.cardIds.size,
    }))
    .sort((leftTag, rightTag) => {
      if (leftTag.cardsCount !== rightTag.cardsCount) {
        return rightTag.cardsCount - leftTag.cardsCount;
      }

      return leftTag.tag.localeCompare(rightTag.tag, undefined, { sensitivity: "base" });
    });

  return {
    tags,
    totalCards: activeCards.length,
  };
}

function resolveActiveTags(tags: ReadonlyArray<string>, cards: ReadonlyArray<Card>): ReadonlyArray<string> {
  const activeCards = deriveActiveCards(cards);
  const canonicalTagsByKey = new Map<string, string>();
  for (const card of activeCards) {
    for (const tag of card.tags) {
      const tagKey = normalizeTagKey(tag);
      if (tagKey !== "" && canonicalTagsByKey.has(tagKey) === false) {
        canonicalTagsByKey.set(tagKey, normalizeTag(tag));
      }
    }
  }

  return normalizeReviewFilterTags(tags)
    .map((tag) => canonicalTagsByKey.get(normalizeTagKey(tag)) ?? null)
    .filter((tag): tag is string => tag !== null);
}

export function resolveReviewFilter(
  reviewFilter: ReviewFilter,
  decks: ReadonlyArray<Deck>,
  cards: ReadonlyArray<Card>,
): ReviewFilter {
  if (reviewFilter.kind === "allCards") {
    return ALL_CARDS_REVIEW_FILTER;
  }

  if (reviewFilter.kind === "deck") {
    const activeDeck = deriveActiveDecks(decks).find((deck) => deck.deckId === reviewFilter.deckId);
    if (activeDeck === undefined) {
      return ALL_CARDS_REVIEW_FILTER;
    }

    return reviewFilter;
  }

  if (reviewFilter.kind === "catalogImport") {
    return reviewFilter;
  }

  return makeTagsReviewFilter(resolveActiveTags(reviewFilter.tags, cards));
}

export function cardsMatchingReviewFilter(
  reviewFilter: ReviewFilter,
  decks: ReadonlyArray<Deck>,
  cards: ReadonlyArray<Card>,
): ReadonlyArray<Card> {
  const resolvedReviewFilter = resolveReviewFilter(reviewFilter, decks, cards);
  if (resolvedReviewFilter.kind === "allCards") {
    return deriveActiveCards(cards);
  }

  if (resolvedReviewFilter.kind === "deck") {
    const deck = deriveActiveDecks(decks).find((candidateDeck) => candidateDeck.deckId === resolvedReviewFilter.deckId);
    if (deck === undefined) {
      return [];
    }

    return cardsMatchingDeck(deck, cards);
  }

  if (resolvedReviewFilter.kind === "catalogImport") {
    return deriveActiveCards(cards).filter((card) => card.metadata.source?.importId === resolvedReviewFilter.importId);
  }

  return deriveActiveCards(cards).filter((card) => hasMatchingTags(card.tags, resolvedReviewFilter.tags));
}

export function reviewFilterTitle(
  reviewFilter: ReviewFilter,
  decks: ReadonlyArray<Deck>,
  cards: ReadonlyArray<Card>,
): string {
  const resolvedReviewFilter = resolveReviewFilter(reviewFilter, decks, cards);
  if (resolvedReviewFilter.kind === "allCards") {
    return ALL_CARDS_DECK_LABEL;
  }

  if (resolvedReviewFilter.kind === "deck") {
    const deck = deriveActiveDecks(decks).find((candidateDeck) => candidateDeck.deckId === resolvedReviewFilter.deckId);
    return deck?.name ?? ALL_CARDS_DECK_LABEL;
  }

  if (resolvedReviewFilter.kind === "catalogImport") {
    return resolvedReviewFilter.title;
  }

  return resolvedReviewFilter.tags.join(", ");
}

export function shouldShowSwitchToAllCardsReviewAction(
  reviewFilter: ReviewFilter,
  decks: ReadonlyArray<Deck>,
  cards: ReadonlyArray<Card>,
): boolean {
  const resolvedReviewFilter = resolveReviewFilter(reviewFilter, decks, cards);

  return resolvedReviewFilter.kind !== "allCards";
}

function getReviewOrderDueTimestamp(card: Card): number {
  if (card.dueAt === null) {
    return Number.POSITIVE_INFINITY;
  }

  const dueAtTimestamp = parseDueAtMillis(card.dueAt);
  if (dueAtTimestamp === null) {
    return Number.POSITIVE_INFINITY;
  }

  return dueAtTimestamp;
}

function getReviewOrderCreatedTimestamp(card: Card): number {
  const createdAtTimestamp = new Date(card.createdAt).getTime();
  if (Number.isNaN(createdAtTimestamp)) {
    return Number.POSITIVE_INFINITY;
  }

  return createdAtTimestamp;
}

/**
 * Keep review queue ordering aligned with:
 * - apps/ios/Flashcards/Flashcards/Review/Queue/Query/ReviewQuerySupport.swift::compareCardsForReviewOrder
 * - apps/ios/Flashcards/Flashcards/Database/CardStore/CardStore+ReadSQL.swift review queue ORDER BY
 * - apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/model/review/ReviewSupport.kt::sortCardsForReviewQueue
 * Ordering contract: recently reviewed due cards in the inclusive 1-hour fsrsLastReviewedAt
 * window first, then other due cards, then null-due/new cards, then future cards,
 * then malformed dueAt cards.
 * Active queues include only recently reviewed due, other due, and null-due/new cards.
 * Within each bucket, earlier dueAt comes first, then older createdAt, then cardId ascending.
 * If this changes, mirror the same change across all three clients in the same change.
 */
export function compareCardsForReviewOrder(leftCard: Card, rightCard: Card, nowTimestamp: number): number {
  const leftOrderRank = reviewOrderBucketRanks[getReviewOrderBucket(leftCard, nowTimestamp)];
  const rightOrderRank = reviewOrderBucketRanks[getReviewOrderBucket(rightCard, nowTimestamp)];

  if (leftOrderRank !== rightOrderRank) {
    return leftOrderRank - rightOrderRank;
  }

  const leftDueTimestamp = getReviewOrderDueTimestamp(leftCard);
  const rightDueTimestamp = getReviewOrderDueTimestamp(rightCard);
  if (leftDueTimestamp !== rightDueTimestamp) {
    return leftDueTimestamp - rightDueTimestamp;
  }

  const leftCreatedAtTimestamp = getReviewOrderCreatedTimestamp(leftCard);
  const rightCreatedAtTimestamp = getReviewOrderCreatedTimestamp(rightCard);
  if (leftCreatedAtTimestamp !== rightCreatedAtTimestamp) {
    return leftCreatedAtTimestamp - rightCreatedAtTimestamp;
  }

  return leftCard.cardId.localeCompare(rightCard.cardId);
}

function getReviewOrderBucket(card: Card, nowTimestamp: number): ReviewOrderBucket {
  if (card.dueAt === null) {
    return "newNull";
  }

  const dueAtTimestamp = parseDueAtMillis(card.dueAt);
  if (dueAtTimestamp === null) {
    return "malformed";
  }

  if (dueAtTimestamp > nowTimestamp) {
    return "future";
  }

  return isRecentlyReviewed(card.fsrsLastReviewedAt, nowTimestamp) ? "recentDue" : "oldDue";
}

function isRecentlyReviewed(fsrsLastReviewedAt: string | null, nowTimestamp: number): boolean {
  if (fsrsLastReviewedAt === null) {
    return false;
  }

  const lastReviewedTimestamp = parseDueAtMillis(fsrsLastReviewedAt);
  if (lastReviewedTimestamp === null) {
    return false;
  }

  return lastReviewedTimestamp >= nowTimestamp - recentDuePriorityWindow && lastReviewedTimestamp <= nowTimestamp;
}

export function deriveReviewTimeline(cards: ReadonlyArray<Card>): ReadonlyArray<Card> {
  const nowTimestamp = Date.now();
  return cards
    .filter(isCardEligibleForReview)
    .sort((leftCard, rightCard) => compareCardsForReviewOrder(leftCard, rightCard, nowTimestamp));
}

export function deriveReviewQueue(cards: ReadonlyArray<Card>): ReadonlyArray<Card> {
  const nowTimestamp = Date.now();
  return deriveReviewTimeline(cards).filter((card) => isCardDue(card, nowTimestamp));
}

export function makeReviewTimeline(
  reviewFilter: ReviewFilter,
  decks: ReadonlyArray<Deck>,
  cards: ReadonlyArray<Card>,
): ReadonlyArray<Card> {
  return deriveReviewTimeline(cardsMatchingReviewFilter(reviewFilter, decks, cards));
}

export function makeReviewQueue(
  reviewFilter: ReviewFilter,
  decks: ReadonlyArray<Deck>,
  cards: ReadonlyArray<Card>,
): ReadonlyArray<Card> {
  return deriveReviewQueue(cardsMatchingReviewFilter(reviewFilter, decks, cards));
}

export function currentReviewCard(reviewQueue: ReadonlyArray<Card>): Card | null {
  return reviewQueue[0] ?? null;
}

function compareUtf8Strings(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  for (let index = 0; index < Math.max(leftBytes.length, rightBytes.length); index += 1) {
    const difference = (leftBytes[index] ?? -1) - (rightBytes[index] ?? -1);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function compareLww(left: LastWriteWinsRecord, right: LastWriteWinsRecord): number {
  const timestampDifference = compareUtf8Strings(left.clientUpdatedAt, right.clientUpdatedAt);
  if (timestampDifference !== 0) {
    return timestampDifference;
  }

  const deviceDifference = compareUtf8Strings(left.lastModifiedByReplicaId, right.lastModifiedByReplicaId);
  if (deviceDifference !== 0) {
    return deviceDifference;
  }

  return compareUtf8Strings(left.lastOperationId, right.lastOperationId);
}

export function upsertCard(cards: ReadonlyArray<Card>, nextCard: Card): Array<Card> {
  const nextCards = cards.filter((card) => card.cardId !== nextCard.cardId);
  return [nextCard, ...nextCards];
}

export function upsertDeck(decks: ReadonlyArray<Deck>, nextDeck: Deck): Array<Deck> {
  const nextDecks = decks.filter((deck) => deck.deckId !== nextDeck.deckId);
  return [nextDeck, ...nextDecks];
}

export function upsertReviewEvent(
  reviewEvents: ReadonlyArray<ReviewEvent>,
  nextReviewEvent: ReviewEvent,
): Array<ReviewEvent> {
  const nextReviewEvents = reviewEvents.filter((reviewEvent) => reviewEvent.reviewEventId !== nextReviewEvent.reviewEventId);
  return [nextReviewEvent, ...nextReviewEvents];
}

export function markSelectedWorkspaces(
  workspaces: ReadonlyArray<WorkspaceSummary>,
  selectedWorkspaceId: string,
): Array<WorkspaceSummary> {
  return workspaces.map((workspace) => ({
    ...workspace,
    isSelected: workspace.workspaceId === selectedWorkspaceId,
  }));
}

export function findWorkspaceById(
  workspaces: ReadonlyArray<WorkspaceSummary>,
  workspaceId: string | null,
): WorkspaceSummary | null {
  if (workspaceId === null) {
    return null;
  }

  return workspaces.find((workspace) => workspace.workspaceId === workspaceId) ?? null;
}

export function upsertWorkspaceSummary(
  workspaces: ReadonlyArray<WorkspaceSummary>,
  workspace: WorkspaceSummary,
): Array<WorkspaceSummary> {
  return [...workspaces.filter((item) => item.workspaceId !== workspace.workspaceId), workspace];
}

export function buildInitialCard(
  input: CreateCardInput,
  clientUpdatedAt: string,
  installationId: string,
  operationId: string,
): Card {
  return {
    cardId: createBrowserUuidV4(),
    frontText: input.frontText,
    backText: input.backText,
    cardType: "basic",
    status: "active",
    metadata: makeDefaultCardMetadata(clientUpdatedAt),
    tags: input.tags,
    dueAt: null,
    createdAt: clientUpdatedAt,
    reps: 0,
    lapses: 0,
    fsrsCardState: "new",
    fsrsStepIndex: null,
    fsrsStability: null,
    fsrsDifficulty: null,
    fsrsLastReviewedAt: null,
    fsrsScheduledDays: null,
    clientUpdatedAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: clientUpdatedAt,
    deletedAt: null,
  };
}

export function normalizeRequiredCardText(value: string): string {
  const normalizedValue = value.trim();
  if (normalizedValue === "") {
    throw new Error("Card front text must not be empty");
  }

  return normalizedValue;
}

export function normalizeOptionalCardText(value: string): string {
  return value.trim();
}

export function normalizeCreateCardInput(input: CreateCardInput): CreateCardInput {
  return {
    frontText: normalizeRequiredCardText(input.frontText),
    backText: normalizeOptionalCardText(input.backText),
    tags: input.tags,
  };
}

export function normalizeRequiredDeckName(value: string): string {
  const normalizedValue = value.trim();
  if (normalizedValue === "") {
    throw new Error("Deck name must not be empty");
  }

  return normalizedValue;
}

function normalizeDeckFilterDefinition(filterDefinition: DeckFilterDefinition): DeckFilterDefinition {
  const normalizedTags = filterDefinition.tags.reduce<Array<string>>((result, tag) => {
    const normalizedTag = normalizeTag(tag);
    const normalizedTagKey = normalizeTagKey(normalizedTag);
    if (normalizedTag === "" || result.some((existingTag) => normalizeTagKey(existingTag) === normalizedTagKey)) {
      return result;
    }

    result.push(normalizedTag);
    return result;
  }, []);

  return {
    version: 2,
    tags: normalizedTags,
  };
}

export function normalizeCreateDeckInput(input: CreateDeckInput): CreateDeckInput {
  return {
    name: normalizeRequiredDeckName(input.name),
    filterDefinition: normalizeDeckFilterDefinition(input.filterDefinition),
  };
}

export function normalizeUpdateDeckInput(input: UpdateDeckInput): UpdateDeckInput {
  return {
    name: normalizeRequiredDeckName(input.name),
    filterDefinition: normalizeDeckFilterDefinition(input.filterDefinition),
  };
}

export function normalizeUpdateCardInput(input: UpdateCardInput): UpdateCardInput {
  return {
    frontText: input.frontText === undefined ? undefined : normalizeRequiredCardText(input.frontText),
    backText: input.backText === undefined ? undefined : normalizeOptionalCardText(input.backText),
    status: input.status,
    tagEdit: input.tagEdit,
  };
}

export function buildUpdatedCard(
  card: Card,
  input: UpdateCardInput,
  clientUpdatedAt: string,
  installationId: string,
  operationId: string,
): Card {
  const nextCard: Card = {
    ...card,
    frontText: input.frontText ?? card.frontText,
    backText: input.backText ?? card.backText,
    status: input.status ?? card.status,
    tags: input.tagEdit === undefined ? card.tags : rebaseTagDraft(input.tagEdit.baseline, card.tags, input.tagEdit.draft),
    clientUpdatedAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: clientUpdatedAt,
  };
  return { ...nextCard, metadata: metadataAfterCardEdit(card, nextCard) };
}

export function buildDeletedCard(
  card: Card,
  clientUpdatedAt: string,
  installationId: string,
  operationId: string,
): Card {
  return {
    ...card,
    clientUpdatedAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: clientUpdatedAt,
    deletedAt: clientUpdatedAt,
  };
}

export function doesCardMutationAffectReviewSchedule(previousCard: Card | null, nextCard: Card): boolean {
  if (previousCard === null) {
    return isCardEligibleForReview(nextCard);
  }
  if (!isCardEligibleForReview(previousCard) && !isCardEligibleForReview(nextCard)) {
    return false;
  }

  return previousCard.status !== nextCard.status
    || previousCard.dueAt !== nextCard.dueAt
    || previousCard.reps !== nextCard.reps
    || previousCard.lapses !== nextCard.lapses
    || previousCard.fsrsCardState !== nextCard.fsrsCardState
    || previousCard.fsrsStepIndex !== nextCard.fsrsStepIndex
    || previousCard.fsrsStability !== nextCard.fsrsStability
    || previousCard.fsrsDifficulty !== nextCard.fsrsDifficulty
    || previousCard.fsrsLastReviewedAt !== nextCard.fsrsLastReviewedAt
    || previousCard.fsrsScheduledDays !== nextCard.fsrsScheduledDays
    || previousCard.deletedAt !== nextCard.deletedAt;
}

export function buildDeck(
  input: CreateDeckInput,
  clientUpdatedAt: string,
  installationId: string,
  operationId: string,
): Deck {
  return {
    deckId: createBrowserUuidV4(),
    workspaceId: "",
    name: input.name,
    filterDefinition: input.filterDefinition,
    createdAt: clientUpdatedAt,
    clientUpdatedAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: clientUpdatedAt,
    deletedAt: null,
  };
}

export function buildUpdatedDeck(
  deck: Deck,
  input: UpdateDeckInput,
  clientUpdatedAt: string,
  installationId: string,
  operationId: string,
): Deck {
  return {
    ...deck,
    name: input.name,
    filterDefinition: input.filterDefinition,
    clientUpdatedAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: clientUpdatedAt,
  };
}

export function buildDeletedDeck(
  deck: Deck,
  clientUpdatedAt: string,
  installationId: string,
  operationId: string,
): Deck {
  return {
    ...deck,
    clientUpdatedAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: clientUpdatedAt,
    deletedAt: clientUpdatedAt,
  };
}

export function toReviewableCardState(card: Card): ReviewableCardScheduleState {
  return {
    cardId: card.cardId,
    reps: card.reps,
    lapses: card.lapses,
    fsrsCardState: card.fsrsCardState,
    fsrsStepIndex: card.fsrsStepIndex,
    fsrsStability: card.fsrsStability,
    fsrsDifficulty: card.fsrsDifficulty,
    fsrsLastReviewedAt: card.fsrsLastReviewedAt === null ? null : new Date(card.fsrsLastReviewedAt),
    fsrsScheduledDays: card.fsrsScheduledDays,
  };
}

export function buildReviewedCard(
  card: Card,
  schedule: ReviewScheduleResult,
  reviewedAtClient: string,
  installationId: string,
  operationId: string,
): Card {
  return {
    ...card,
    dueAt: schedule.dueAt.toISOString(),
    reps: schedule.reps,
    lapses: schedule.lapses,
    fsrsCardState: schedule.fsrsCardState,
    fsrsStepIndex: schedule.fsrsStepIndex,
    fsrsStability: schedule.fsrsStability,
    fsrsDifficulty: schedule.fsrsDifficulty,
    fsrsLastReviewedAt: schedule.fsrsLastReviewedAt.toISOString(),
    fsrsScheduledDays: schedule.fsrsScheduledDays,
    clientUpdatedAt: reviewedAtClient,
    lastModifiedByReplicaId: installationId,
    lastOperationId: operationId,
    updatedAt: reviewedAtClient,
  };
}

export function buildReviewEvent(
  workspaceId: string,
  cardId: string,
  replicaId: string,
  rating: 0 | 1 | 2 | 3,
  reviewedAtClient: string,
  reviewedTimeZone: string | undefined,
  reviewEventId: string,
  clientEventId: string,
): ReviewEvent {
  const reviewEvent: ReviewEvent = {
    reviewEventId,
    workspaceId,
    cardId,
    replicaId,
    clientEventId,
    rating,
    reviewedAtClient,
    reviewedAtServer: reviewedAtClient,
  };

  if (reviewedTimeZone === undefined) {
    return reviewEvent;
  }

  return {
    ...reviewEvent,
    reviewedTimeZone,
  };
}

export function buildCardUpsertOperation(
  card: Card,
  status: Card["status"] | undefined,
): Extract<CardUpsertOperation, { statusOnly?: never }> & Readonly<{ contentOnly?: never }> {
  return {
    operationId: card.lastOperationId,
    entityType: "card",
    entityId: card.cardId,
    action: "upsert",
    clientUpdatedAt: card.clientUpdatedAt,
    payload: {
      cardId: card.cardId,
      frontText: card.frontText,
      backText: card.backText,
      cardType: card.cardType,
      metadata: card.metadata,
      ...(status === undefined ? {} : { status }),
      tags: card.tags,
      // TODO: Remove this legacy fast effort once the backend sync wire contract drops effortLevel.
      effortLevel: "fast",
      dueAt: canonicalizeDueAtForSync(card.cardId, card.dueAt),
      createdAt: card.createdAt,
      reps: card.reps,
      lapses: card.lapses,
      fsrsCardState: card.fsrsCardState,
      fsrsStepIndex: card.fsrsStepIndex,
      fsrsStability: card.fsrsStability,
      fsrsDifficulty: card.fsrsDifficulty,
      fsrsLastReviewedAt: card.fsrsLastReviewedAt,
      fsrsScheduledDays: card.fsrsScheduledDays,
      deletedAt: card.deletedAt,
    },
  };
}

export function buildCardStatusUpsertOperation(card: Card): Extract<CardUpsertOperation, { statusOnly: true }> {
  const operation = buildCardUpsertOperation(card, undefined);
  return {
    ...operation,
    statusOnly: true,
    payload: { ...operation.payload, status: card.status },
  };
}

export function buildDeckUpsertOperation(deck: Deck): SyncPushOperation {
  return {
    operationId: deck.lastOperationId,
    entityType: "deck",
    entityId: deck.deckId,
    action: "upsert",
    clientUpdatedAt: deck.clientUpdatedAt,
    payload: {
      deckId: deck.deckId,
      name: deck.name,
      // TODO: Remove effortLevels when the backend sync wire contract drops legacy deck effort filters.
      filterDefinition: {
        version: deck.filterDefinition.version,
        effortLevels: [],
        tags: deck.filterDefinition.tags,
      },
      createdAt: deck.createdAt,
      deletedAt: deck.deletedAt,
    },
  };
}

export function buildReviewEventAppendOperation(reviewEvent: ReviewEvent): SyncPushOperation {
  const payload = {
    reviewEventId: reviewEvent.reviewEventId,
    cardId: reviewEvent.cardId,
    clientEventId: reviewEvent.clientEventId,
    rating: reviewEvent.rating,
    reviewedAtClient: reviewEvent.reviewedAtClient,
  };

  return {
    operationId: reviewEvent.reviewEventId,
    entityType: "review_event",
    entityId: reviewEvent.reviewEventId,
    action: "append",
    clientUpdatedAt: reviewEvent.reviewedAtClient,
    payload: reviewEvent.reviewedTimeZone === undefined ? payload : {
      ...payload,
      reviewedTimeZone: reviewEvent.reviewedTimeZone,
    },
  };
}
