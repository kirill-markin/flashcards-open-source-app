import { createBrowserUuidV4 } from "../../../browserUuid";
import { requireReviewOwner } from "../../../localDb/reviews/reviewSchedule";
import { readPendingGuestConversion } from "../../session/guest/browserGuestStorage";
import { makeDefaultCardMetadata } from "../../domain/cardMetadata";
import { computeReviewSchedule, type ReviewRating } from "../../../../../backend/src/scheduling";
import { loadCardById, putCardWithOutboxRecord, updateCardWithOutboxRecord } from "../../../localDb/cards/cards";
import type { RecentTagBadgeBatch } from "../../../localDb/cards/tags/recentTagBadges";
import { loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { loadDeckById, putDeck } from "../../../localDb/cards/decks";
import { putOutboxRecord, type PersistedOutboxRecord } from "../../../localDb/sync/outbox";
import { putLocalReview, type LocalReviewWrite } from "../../../localDb/reviews/reviews";
import { loadWorkspaceSettings } from "../../../localDb/cards/workspace";
import type {
  Card,
  CardMetadata,
  CardUpsertOperation,
  CloudSettings,
  CreateCardInput,
  CreateDeckInput,
  Deck,
  UpdateCardInput,
  UpdateDeckInput,
  WorkspaceSchedulerSettings,
} from "../../../types";
import {
  buildCardStatusUpsertOperation,
  buildCardUpsertOperation,
  buildDeck,
  buildDeckUpsertOperation,
  buildDeletedCard,
  buildDeletedDeck,
  buildInitialCard,
  buildReviewEvent,
  buildReviewEventAppendOperation,
  buildReviewedCard,
  buildUpdatedCard,
  buildUpdatedDeck,
  doesCardMutationAffectReviewSchedule,
  isCardEligibleForReview,
  normalizeCreateDeckInput,
  normalizeCreateCardInput,
  normalizeTagKey,
  normalizeUpdateCardInput,
  normalizeUpdateDeckInput,
  toReviewableCardState,
} from "../../domain";
import {
  loadRequiredCloudInstallationId,
  requireCloudInstallationId,
} from "./syncCloudSettings";
import type { IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";

export type LocalReviewRating = 0 | 1 | 2 | 3;

export type LocalCardMutationResult = Readonly<{
  card: Card;
  didChangeProgressHistory: boolean;
  didChangeReviewSchedule: boolean;
}>;

type LocalCardSaveResult = LocalCardMutationResult & Readonly<{
  recentTagSave: Omit<RecentTagBadgeBatch, "userId"> | null;
}>;

function withCommittedTagChange(
  workspaceId: string,
  result: LocalCardMutationResult,
  previousTags: Card["tags"],
): LocalCardSaveResult {
  const confirmedAtMs = Date.now();
  const { card } = result;
  if (card.tags === previousTags || card.tags.length === 0) {
    return { ...result, recentTagSave: null };
  }
  const previousKeys = new Set(previousTags.map(normalizeTagKey));
  const addedTagKeys = [...new Set(card.tags.map(normalizeTagKey))]
    .filter((key) => key !== "" && previousKeys.has(key) === false);
  return {
    ...result,
    recentTagSave: addedTagKeys.length === 0
      ? null
      : { workspaceId, confirmedAtMs, cards: [{ cardId: card.cardId, addedTagKeys }] },
  };
}

export type LocalDeckMutationResult = Readonly<{
  deck: Deck;
}>;

export type CreateCardLocallyInput = Readonly<{
  workspaceId: string;
  input: CreateCardInput;
  clientUpdatedAt: string;
  userId?: string;
}>;

export type CreateDeckLocallyInput = Readonly<{
  workspaceId: string;
  input: CreateDeckInput;
  clientUpdatedAt: string;
}>;

type ExistingCardMutationInput = Readonly<{
  workspaceId: string;
  cardId: string;
  clientUpdatedAt: string;
}>;

export type UpdateCardLocallyInput = ExistingCardMutationInput & Readonly<{ input: UpdateCardInput }>;

export type UpdateDeckLocallyInput = Readonly<{
  workspaceId: string;
  deckId: string;
  input: UpdateDeckInput;
  clientUpdatedAt: string;
}>;

export type DeleteDeckLocallyInput = Readonly<{
  workspaceId: string;
  deckId: string;
  clientUpdatedAt: string;
}>;

export type SubmitReviewLocallyInput = Readonly<{
  workspaceId: string;
  owner?: CloudSettings;
  requireCurrentWorkspace?: () => void;
  cardId: string;
  rating: LocalReviewRating;
  reviewedAtClient: string;
  reviewedTimeZone: string;
}>;

export async function requireCard(workspaceId: string, cardId: string): Promise<Card> {
  const card = await loadCardById(workspaceId, cardId);
  if (card === null) {
    throw new Error(`Card not found: ${cardId}`);
  }

  return card;
}

export async function requireDeck(workspaceId: string, deckId: string): Promise<Deck> {
  const deck = await loadDeckById(workspaceId, deckId);
  if (deck === null) {
    throw new Error(`Deck not found: ${deckId}`);
  }

  return deck;
}

export async function createCardLocally(
  input: CreateCardLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardSaveResult> {
  const result = await createCardWithMetadataLocally(
    input,
    { ...makeDefaultCardMetadata(input.clientUpdatedAt), creationKind: "user_added" },
    indexedDbOpenRecoveryState,
  );
  return withCommittedTagChange(input.workspaceId, result, []);
}

export async function createOnboardingDemoCardLocally(
  input: CreateCardLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardMutationResult> {
  const normalizedInput = normalizeCreateCardInput(input.input);
  return createCardWithMetadataLocally(input, {
    ...makeDefaultCardMetadata(input.clientUpdatedAt),
    onboardingDemo: {
      version: 1,
      ...normalizedInput,
      tags: [...new Set(normalizedInput.tags)].sort(),
      cardType: "basic",
      wasEdited: false,
    },
  }, indexedDbOpenRecoveryState);
}

async function createCardWithMetadataLocally(
  input: CreateCardLocallyInput,
  metadata: CardMetadata,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardMutationResult> {
  indexedDbOpenRecoveryState.throwIfFailed();
  const normalizedInput = normalizeCreateCardInput(input.input);
  const operationId = createBrowserUuidV4();
  const cloud = await runRecoveryGuardedSyncLocalOperation(
    loadCloudSettings,
    indexedDbOpenRecoveryState,
  );
  const installationId = requireCloudInstallationId(cloud);
  const userId = metadata.creationKind === "user_added" ? input.userId : undefined;
  if (userId !== undefined && cloud?.linkedUserId !== userId) {
    throw new Error("Card creation requires the current local workspace owner.");
  }
  const nextCard = { ...buildInitialCard(normalizedInput, input.clientUpdatedAt, installationId, operationId), metadata };
  const didChangeReviewSchedule = doesCardMutationAffectReviewSchedule(null, nextCard);
  const nextOutboxRecord: PersistedOutboxRecord = {
    operationId,
    workspaceId: input.workspaceId,
    createdAt: input.clientUpdatedAt,
    attemptCount: 0,
    lastError: "",
    ...(userId === undefined ? {} : { cardAdditionUserId: userId }),
    affectsReviewSchedule: didChangeReviewSchedule,
    wasReviewEligible: false,
    operation: buildCardUpsertOperation(nextCard, nextCard.status),
  };

  await runRecoveryGuardedSyncLocalOperation(
    () => putCardWithOutboxRecord(nextCard, nextOutboxRecord,
      userId === undefined ? undefined : { userId, installationId }),
    indexedDbOpenRecoveryState,
  );
  return {
    card: nextCard,
    didChangeProgressHistory: false,
    didChangeReviewSchedule,
  };
}

export async function createDeckLocally(
  input: CreateDeckLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalDeckMutationResult> {
  indexedDbOpenRecoveryState.throwIfFailed();
  const normalizedInput = normalizeCreateDeckInput(input.input);
  const operationId = createBrowserUuidV4();
  const installationId = await runRecoveryGuardedSyncLocalOperation(
    loadRequiredCloudInstallationId,
    indexedDbOpenRecoveryState,
  );
  const nextDeck = {
    ...buildDeck(normalizedInput, input.clientUpdatedAt, installationId, operationId),
    workspaceId: input.workspaceId,
  };
  const nextOutboxRecord: PersistedOutboxRecord = {
    operationId,
    workspaceId: input.workspaceId,
    createdAt: input.clientUpdatedAt,
    attemptCount: 0,
    lastError: "",
    operation: buildDeckUpsertOperation(nextDeck),
  };

  await runRecoveryGuardedSyncLocalOperation(
    () => putDeck(nextDeck),
    indexedDbOpenRecoveryState,
  );
  await runRecoveryGuardedSyncLocalOperation(
    () => putOutboxRecord(nextOutboxRecord),
    indexedDbOpenRecoveryState,
  );
  return {
    deck: nextDeck,
  };
}

export async function updateCardLocally(
  input: UpdateCardLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardSaveResult> {
  indexedDbOpenRecoveryState.throwIfFailed();
  const normalizedInput = normalizeUpdateCardInput(input.input);
  const { frontText, backText, status, tagEdit } = normalizedInput;
  const buildOperation = status !== undefined && frontText === undefined && backText === undefined && tagEdit === undefined
    ? buildCardStatusUpsertOperation
    : (card: Card) => ({ ...buildCardUpsertOperation(card, status), contentOnly: true as const });
  const { previousTags, ...result } = await mutateExistingCardLocally(
    input,
    (card, installationId, operationId) => buildUpdatedCard(
      card, normalizedInput, input.clientUpdatedAt, installationId, operationId,
    ),
    buildOperation,
    indexedDbOpenRecoveryState,
  );
  return withCommittedTagChange(input.workspaceId, result, previousTags);
}

async function mutateExistingCardLocally(
  input: ExistingCardMutationInput,
  buildCard: (card: Card, installationId: string, operationId: string) => Card,
  buildOperation: (card: Card) => CardUpsertOperation,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardMutationResult & Readonly<{ previousTags: Card["tags"] }>> {
  const operationId = createBrowserUuidV4();
  const installationId = await runRecoveryGuardedSyncLocalOperation(
    loadRequiredCloudInstallationId,
    indexedDbOpenRecoveryState,
  );
  const { card, record, previousTags } = await runRecoveryGuardedSyncLocalOperation(
    () => updateCardWithOutboxRecord(input.workspaceId, input.cardId, (existingCard) => {
      const nextCard = buildCard(existingCard, installationId, operationId);
      return {
        card: nextCard,
        record: {
          operationId,
          workspaceId: input.workspaceId,
          createdAt: input.clientUpdatedAt,
          attemptCount: 0,
          lastError: "",
          affectsReviewSchedule: doesCardMutationAffectReviewSchedule(existingCard, nextCard),
          wasReviewEligible: isCardEligibleForReview(existingCard),
          operation: buildOperation(nextCard),
        },
      };
    }),
    indexedDbOpenRecoveryState,
  );
  return {
    card,
    previousTags,
    didChangeProgressHistory: false,
    didChangeReviewSchedule: record.affectsReviewSchedule,
  };
}

export async function updateDeckLocally(
  input: UpdateDeckLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalDeckMutationResult> {
  indexedDbOpenRecoveryState.throwIfFailed();
  const existingDeck = await runRecoveryGuardedSyncLocalOperation(
    () => requireDeck(input.workspaceId, input.deckId),
    indexedDbOpenRecoveryState,
  );
  const normalizedInput = normalizeUpdateDeckInput(input.input);
  const operationId = createBrowserUuidV4();
  const installationId = await runRecoveryGuardedSyncLocalOperation(
    loadRequiredCloudInstallationId,
    indexedDbOpenRecoveryState,
  );
  const nextDeck = buildUpdatedDeck(existingDeck, normalizedInput, input.clientUpdatedAt, installationId, operationId);
  const nextOutboxRecord: PersistedOutboxRecord = {
    operationId,
    workspaceId: input.workspaceId,
    createdAt: input.clientUpdatedAt,
    attemptCount: 0,
    lastError: "",
    operation: buildDeckUpsertOperation(nextDeck),
  };

  await runRecoveryGuardedSyncLocalOperation(
    () => putDeck(nextDeck),
    indexedDbOpenRecoveryState,
  );
  await runRecoveryGuardedSyncLocalOperation(
    () => putOutboxRecord(nextOutboxRecord),
    indexedDbOpenRecoveryState,
  );
  return {
    deck: nextDeck,
  };
}

export async function deleteCardLocally(
  input: ExistingCardMutationInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardMutationResult> {
  return mutateExistingCardLocally(
    input,
    (card, installationId, operationId) => buildDeletedCard(
      card, input.clientUpdatedAt, installationId, operationId,
    ),
    (card) => ({ ...buildCardUpsertOperation(card, undefined), contentOnly: true }),
    indexedDbOpenRecoveryState,
  );
}

export async function deleteDeckLocally(
  input: DeleteDeckLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalDeckMutationResult> {
  indexedDbOpenRecoveryState.throwIfFailed();
  const existingDeck = await runRecoveryGuardedSyncLocalOperation(
    () => requireDeck(input.workspaceId, input.deckId),
    indexedDbOpenRecoveryState,
  );
  const operationId = createBrowserUuidV4();
  const installationId = await runRecoveryGuardedSyncLocalOperation(
    loadRequiredCloudInstallationId,
    indexedDbOpenRecoveryState,
  );
  const nextDeck = buildDeletedDeck(existingDeck, input.clientUpdatedAt, installationId, operationId);
  const nextOutboxRecord: PersistedOutboxRecord = {
    operationId,
    workspaceId: input.workspaceId,
    createdAt: input.clientUpdatedAt,
    attemptCount: 0,
    lastError: "",
    operation: buildDeckUpsertOperation(nextDeck),
  };

  await runRecoveryGuardedSyncLocalOperation(
    () => putDeck(nextDeck),
    indexedDbOpenRecoveryState,
  );
  await runRecoveryGuardedSyncLocalOperation(
    () => putOutboxRecord(nextOutboxRecord),
    indexedDbOpenRecoveryState,
  );
  return {
    deck: nextDeck,
  };
}

async function runRecoveryGuardedSyncLocalOperation<ResultType>(
  createOperation: () => Promise<ResultType>,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<ResultType> {
  try {
    indexedDbOpenRecoveryState.throwIfFailed();
    const result = await createOperation();
    indexedDbOpenRecoveryState.throwIfFailed();
    return result;
  } catch (error) {
    indexedDbOpenRecoveryState.throwIfFailed();
    indexedDbOpenRecoveryState.markFailed(error);
    indexedDbOpenRecoveryState.throwIfFailed();
    throw error;
  }
}

function buildLocalReview(
  input: SubmitReviewLocallyInput,
  existingCard: Card,
  schedulerSettings: WorkspaceSchedulerSettings,
  installationId: string,
): LocalReviewWrite {
  const reviewEventId = createBrowserUuidV4();
  const clientEventId = createBrowserUuidV4();
  const cardOperationId = createBrowserUuidV4();
  const schedule = computeReviewSchedule(
    toReviewableCardState(existingCard),
    {
      algorithm: schedulerSettings.algorithm,
      desiredRetention: schedulerSettings.desiredRetention,
      learningStepsMinutes: schedulerSettings.learningStepsMinutes,
      relearningStepsMinutes: schedulerSettings.relearningStepsMinutes,
      maximumIntervalDays: schedulerSettings.maximumIntervalDays,
      enableFuzz: schedulerSettings.enableFuzz,
    },
    input.rating as ReviewRating,
    new Date(input.reviewedAtClient),
  );

  const nextCard = buildReviewedCard(existingCard, schedule, input.reviewedAtClient, installationId, cardOperationId);
  const nextReviewEvent = buildReviewEvent(
    input.workspaceId,
    input.cardId,
    installationId,
    input.rating,
    input.reviewedAtClient,
    input.reviewedTimeZone,
    reviewEventId,
    clientEventId,
  );

  const reviewEventOutboxRecord: PersistedOutboxRecord = {
    operationId: reviewEventId,
    workspaceId: input.workspaceId,
    createdAt: input.reviewedAtClient,
    attemptCount: 0,
    lastError: "",
    operation: buildReviewEventAppendOperation(nextReviewEvent),
  };
  const didChangeReviewSchedule = doesCardMutationAffectReviewSchedule(existingCard, nextCard);
  const cardOutboxRecord: LocalReviewWrite["cardOutboxRecord"] = {
    operationId: cardOperationId,
    workspaceId: input.workspaceId,
    createdAt: input.reviewedAtClient,
    attemptCount: 0,
    lastError: "",
    affectsReviewSchedule: didChangeReviewSchedule,
    wasReviewEligible: true,
    operation: buildCardUpsertOperation(nextCard, undefined),
  };

  return {
    card: nextCard,
    reviewEvent: nextReviewEvent,
    reviewEventOutboxRecord,
    cardOutboxRecord,
  };
}

export async function submitReviewLocally(
  input: SubmitReviewLocallyInput,
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState,
): Promise<LocalCardMutationResult & Readonly<{ localReviewSequence: number }>> {
  const [schedulerSettings, cloudSettings] = await Promise.all([
    runRecoveryGuardedSyncLocalOperation(
      () => loadWorkspaceSettings(input.workspaceId),
      indexedDbOpenRecoveryState,
    ),
    input.owner ?? runRecoveryGuardedSyncLocalOperation(loadCloudSettings, indexedDbOpenRecoveryState),
  ]);
  if (schedulerSettings === null) {
    throw new Error("Workspace scheduler settings are not loaded");
  }

  const installationId = requireCloudInstallationId(cloudSettings);
  const review = await runRecoveryGuardedSyncLocalOperation(
    () => putLocalReview(input.workspaceId, input.cardId, (existingCard, currentSettings) => {
      indexedDbOpenRecoveryState.throwIfFailed();
      input.requireCurrentWorkspace?.();
      requireReviewOwner(cloudSettings, currentSettings);
      // Linked tabs can select different workspaces. Guest ownership and conversion stay workspace-bound.
      if (input.owner !== undefined && currentSettings?.linkedWorkspaceId !== input.workspaceId
        && (input.owner.cloudState === "guest" || readPendingGuestConversion()?.destinationUserId === input.owner.linkedUserId)) {
        throw new SyncCacheOwnerChangedError("The local review workspace changed. Reload the page.");
      }
      return buildLocalReview(input, existingCard, schedulerSettings, installationId);
    }),
    indexedDbOpenRecoveryState,
  );
  return {
    card: review.card,
    localReviewSequence: review.localReviewSequence,
    didChangeProgressHistory: true,
    didChangeReviewSchedule: review.cardOutboxRecord.affectsReviewSchedule,
  };
}
