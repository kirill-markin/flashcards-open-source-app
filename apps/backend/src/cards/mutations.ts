import { randomUUID } from "node:crypto";
import {
  lockActiveChatRunClaimNowaitWithExecutor,
  readActiveChatRunClaimWithoutRowLocksWithExecutor,
  type ChatRunClaimFenceParams,
} from "../chat/runs/claimFence";
import { addChatRunCardCreationsWithExecutor } from "../chat/store/repository";
import type { DatabaseExecutor, SqlValue } from "../database";
import { setCardAdditionChatPlatformInExecutor } from "../productAnalytics/serverFacts/cardAdditions";
import {
  collectContentAuthoringUpdate,
  collectContentChangeForCommitReceipt,
  collectContentCreation,
  collectContentDeletion,
  declareContentWriteAiChatClient,
  transactionWithWorkspaceScopeReportingContentWrites,
} from "../productAnalytics/serverFacts/contentWrites";
import type { AiChatRunClientDevice } from "../productAnalytics/serverFacts/reviewAnswers";
import { HttpError } from "../shared/errors";
import {
  incomingLwwMetadataWins,
  normalizeIsoTimestamp,
} from "../sync/conflicts/lww";
import {
  findLatestSyncChangeId,
  insertSyncChange,
  lockWorkspaceSyncMetadataForHotChangesInExecutor,
  type HotChangeWriteLock,
} from "../sync/replication/changes";
import { reviewDeferralInvalidationCtes } from "../sync/reviewDeferrals";
import {
  completeServerCardAdditionOnboardingInExecutor,
} from "./additionOnboarding";
import {
  advanceReviewDeferralRevisionSql,
  nextAuthoritativeCardSnapshotVersion,
  nextCardCorrectionTimestamp,
  nextCardWriteTimestamp,
} from "./maintenanceSync";
import { assertSqlCardImagesInExecutor } from "./managedMedia/sqlCardImages";
import { establishOnboardingDemoMetadata, mergeCardMetadata } from "./onboardingDemo";
import type { CardStatus } from "./status";
import {
  CARD_COLUMNS,
  cardAuthoringFieldsChanged,
  createDefaultCardMetadata,
  dedupeCardTags,
  getCardWriteVersion,
  incomingStatusWins,
  loadCardSnapshotRowForMutation,
  mapCard,
  normalizeCardMetadata,
  normalizeCardMutationMetadata,
  normalizeCardType,
  normalizeOptionalCardText,
  normalizeRequiredCardText,
  orderedTagsChanged,
  recordCardSyncChange,
  toCardSnapshotLwwMetadata,
  type CardSnapshotRow,
} from "./shared";
import type {
  BulkCreateCardItem,
  BulkDeleteCardItem,
  BulkDeleteCardsResult,
  BulkUpdateCardItem,
  Card,
  CardMutationMetadata,
  CardMutationResult,
  CardRow,
  CreateCardInput,
  UpdateCardInput,
  UpdateQueryParts,
} from "./types";

const MAX_CARD_BATCH_SIZE = 100;

type UpdatedCardRow = CardRow & Readonly<{
  previous_front_text: string;
  previous_back_text: string;
  previous_tags: ReadonlyArray<string>;
  previous_card_type: CardRow["card_type"];
}>;

function normalizeCreateCardInput(input: CreateCardInput): CreateCardInput {
  return {
    frontText: normalizeRequiredCardText(input.frontText, "frontText"),
    backText: normalizeOptionalCardText(input.backText),
    cardType: input.cardType === undefined ? undefined : normalizeCardType(input.cardType),
    status: input.status,
    metadata: input.metadata === undefined ? undefined : normalizeCardMetadata(input.metadata),
    tags: dedupeCardTags(input.tags),
  };
}

function normalizeUpdateCardInput(input: UpdateCardInput): UpdateCardInput {
  return {
    frontText: input.frontText === undefined
      ? undefined
      : normalizeRequiredCardText(input.frontText, "frontText"),
    backText: input.backText === undefined ? undefined : normalizeOptionalCardText(input.backText),
    cardType: input.cardType === undefined ? undefined : normalizeCardType(input.cardType),
    status: input.status,
    metadata: input.metadata === undefined ? undefined : normalizeCardMetadata(input.metadata),
    tags: input.tags === undefined ? undefined : dedupeCardTags(input.tags),
  };
}

function buildCardUpdateQueryParts(input: UpdateCardInput): UpdateQueryParts {
  const assignments: Array<string> = [];
  const params: Array<string | ReadonlyArray<string>> = [];

  if (input.frontText !== undefined) {
    assignments.push(`front_text = $${assignments.length + 1}`);
    params.push(input.frontText);
  }

  if (input.backText !== undefined) {
    assignments.push(`back_text = $${assignments.length + 1}`);
    params.push(input.backText);
  }

  if (input.cardType !== undefined) {
    assignments.push(`card_type = $${assignments.length + 1}`);
    params.push(input.cardType);
  }

  if (input.metadata !== undefined) {
    assignments.push(`metadata = $${assignments.length + 1}::jsonb`);
    params.push(JSON.stringify(input.metadata));
  }

  if (input.tags !== undefined) {
    assignments.push(`tags = $${assignments.length + 1}`);
    params.push(input.tags);
  }

  if (input.status !== undefined) {
    assignments.push(`status = $${assignments.length + 1}`);
    params.push(input.status);
  }

  return { assignments, params };
}

function validateCardBatchCount(count: number): void {
  if (count < 1) {
    throw new HttpError(400, "Card batch must contain at least one item");
  }

  if (count > MAX_CARD_BATCH_SIZE) {
    throw new HttpError(400, `Card batch must contain at most ${MAX_CARD_BATCH_SIZE} items`);
  }
}

function validateUniqueCardIds(cardIds: ReadonlyArray<string>): void {
  const uniqueCardIds = new Set(cardIds);
  if (uniqueCardIds.size !== cardIds.length) {
    throw new HttpError(400, "Card batch must not contain duplicate cardId values");
  }
}

// Status-only writes and post-reset grades preserve the snapshot author's
// version. A private tombstone must instead be signed by the current actor.
export async function writeCardUpdateInExecutor<Row extends CardRow>(
  executor: DatabaseExecutor,
  updateReturningCard: string,
  params: ReadonlyArray<SqlValue>,
  invalidatingActor: (Pick<CardMutationMetadata, "lastModifiedByReplicaId" | "lastOperationId"> & {
    studyReason?: "other_reviewer";
  }) | null,
): Promise<Row | undefined> {
  if (invalidatingActor === null) {
    return (await executor.query<Row>(updateReturningCard, params)).rows[0];
  }
  const result = await executor.query<Row>(
    `WITH invalidated_cards AS (
       ${updateReturningCard}, workspace_id, $${params.length + 1}::uuid AS replica_id,
         $${params.length + 2}::text AS operation_id,
         content.invalidate_study_actions(workspace_id, card_id,
           CASE WHEN deleted_at IS NOT NULL OR status = 'suspended' THEN 'inactive'
                ELSE $${params.length + 3}::text END)
     ), ${reviewDeferralInvalidationCtes}
     SELECT * FROM invalidated_cards`,
    [...params, invalidatingActor.lastModifiedByReplicaId, invalidatingActor.lastOperationId,
      invalidatingActor.studyReason ?? "external_review"],
  );
  return result.rows[0];
}

async function writeCardStatusInExecutor(
  executor: DatabaseExecutor,
  hotChangeWriteLock: HotChangeWriteLock,
  row: CardSnapshotRow,
  card: Card,
  status: CardStatus,
  metadata: CardMutationMetadata,
): Promise<Readonly<{ card: Card; changeId: number }>> {
  const { workspaceId } = hotChangeWriteLock;
  const clientUpdatedAt = nextCardCorrectionTimestamp(card.clientUpdatedAt, metadata.clientUpdatedAt);
  const { onboardingDemo } = mergeCardMetadata(card, card.metadata, { ...card, status });
  const markDemoEdited = onboardingDemo?.wasEdited === true && card.metadata.onboardingDemo?.wasEdited !== true;
  const suspending = card.status !== status && status === "suspended";
  const updatedRow = await writeCardUpdateInExecutor<CardRow>(
    executor,
    [
      "UPDATE content.cards",
      "SET status = $1, metadata = CASE WHEN $2 THEN jsonb_set(metadata, '{onboardingDemo,wasEdited}', 'true') ELSE metadata END,",
      suspending ? advanceReviewDeferralRevisionSql : "",
      "client_updated_at = $3, updated_at = now(), status_lww = $4::jsonb,",
      "maintenance_snapshot_lww_at = $5, maintenance_snapshot_published_at = $3",
      "WHERE workspace_id = $6 AND card_id = $7 AND deleted_at IS NULL",
      "RETURNING", CARD_COLUMNS,
    ].join(" "),
    [
      status,
      markDemoEdited,
      clientUpdatedAt,
      JSON.stringify(metadata),
      row.maintenance_snapshot_lww_at ?? row.client_updated_at,
      workspaceId,
      card.cardId,
    ],
    suspending ? metadata : null,
  );
  if (updatedRow === undefined) {
    throw new Error(`Status update did not return the locked card ${card.cardId}`);
  }

  const changeId = await insertSyncChange(
    executor, workspaceId, hotChangeWriteLock, "card", card.cardId, "upsert",
    metadata.lastModifiedByReplicaId, metadata.lastOperationId, clientUpdatedAt,
  );
  return { card: mapCard(updatedRow), changeId };
}

export async function applyCardStatusInExecutor(
  executor: DatabaseExecutor,
  hotChangeWriteLock: HotChangeWriteLock,
  cardId: string,
  status: CardStatus,
  metadata: CardMutationMetadata,
): Promise<Pick<CardMutationResult, "applied" | "changeId">> {
  const { workspaceId } = hotChangeWriteLock;
  const existingRow = await loadCardSnapshotRowForMutation(executor, workspaceId, cardId);
  if (existingRow === undefined) {
    return { applied: false, changeId: null };
  }

  const normalizedMetadata = normalizeCardMutationMetadata(metadata);
  if (existingRow.deleted_at !== null || !incomingStatusWins(normalizedMetadata, existingRow)) {
    return { applied: false, changeId: await findLatestSyncChangeId(executor, workspaceId, "card", cardId) };
  }

  const { changeId } = await writeCardStatusInExecutor(
    executor, hotChangeWriteLock, existingRow, mapCard(existingRow), status, normalizedMetadata,
  );
  return { applied: true, changeId };
}

async function insertCardInExecutor(
  executor: DatabaseExecutor,
  hotChangeWriteLock: HotChangeWriteLock,
  normalizedInput: CreateCardInput,
  metadata: CardMutationMetadata,
): Promise<Card> {
  const { workspaceId } = hotChangeWriteLock;
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);
  const createdAt = normalizeIsoTimestamp(normalizedMetadata.clientUpdatedAt, "clientUpdatedAt");
  const status = normalizedInput.status ?? "active";

  const result = await executor.query<CardRow>(
    [
      "INSERT INTO content.cards",
      "(",
      "card_id, workspace_id, front_text, back_text, card_type, metadata, tags, effort_level, due_at, created_at,",
      "reps, lapses, fsrs_card_state, fsrs_step_index, fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at, fsrs_scheduled_days,",
      "client_updated_at, last_modified_by_replica_id, last_operation_id, status, status_lww",
      ")",
      "VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'fast', NULL, $8, 0, 0, 'new', NULL, NULL, NULL, NULL, NULL, $9, $10, $11, $12, $13::jsonb)",
      "RETURNING",
      CARD_COLUMNS,
    ].join(" "),
    [
      randomUUID(),
      workspaceId,
      normalizedInput.frontText,
      normalizedInput.backText,
      normalizedInput.cardType ?? "basic",
      JSON.stringify(establishOnboardingDemoMetadata(
        normalizedInput.metadata ?? createDefaultCardMetadata(createdAt),
        { ...normalizedInput, cardType: normalizedInput.cardType ?? "basic", status },
      )),
      normalizedInput.tags,
      createdAt,
      normalizedMetadata.clientUpdatedAt,
      normalizedMetadata.lastModifiedByReplicaId,
      normalizedMetadata.lastOperationId,
      status,
      normalizedInput.status === undefined ? null : JSON.stringify(normalizedMetadata),
    ],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("Card insert did not return a row");
  }

  const card = mapCard(row);
  await recordCardSyncChange(executor, workspaceId, hotChangeWriteLock, card);
  // This path inserts unconditionally on a freshly minted card id, so it is always a creation.
  collectContentCreation(executor, {
    entityType: "card",
    entityId: card.cardId,
    workspaceId,
    replicaId: card.lastModifiedByReplicaId,
    clientUpdatedAt: card.clientUpdatedAt,
  });
  return card;
}

export async function createCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: CreateCardInput,
  metadata: CardMutationMetadata,
): Promise<Card> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  return insertCardInExecutor(executor, hotChangeWriteLock, normalizeCreateCardInput(input), metadata);
}

export async function createSqlCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: CreateCardInput,
  metadata: CardMutationMetadata,
): Promise<Card> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const normalizedInput = normalizeCreateCardInput(input);
  await assertSqlCardImagesInExecutor(executor, hotChangeWriteLock, null, normalizedInput, null);
  return insertCardInExecutor(executor, hotChangeWriteLock, normalizedInput, metadata);
}

export async function createCard(
  userId: string,
  workspaceId: string,
  input: CreateCardInput,
  metadata: CardMutationMetadata,
): Promise<Card> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => {
      const card = await createCardInExecutor(executor, workspaceId, input, metadata);
      if (card.metadata.onboardingDemo === undefined) {
        await completeServerCardAdditionOnboardingInExecutor(executor);
      }
      return card;
    },
  );
}

export function countNonDemoCardCreations(cards: ReadonlyArray<Card>): number {
  return cards.filter((card) => card.metadata.onboardingDemo === undefined).length;
}

export async function createCards(
  userId: string,
  workspaceId: string,
  items: ReadonlyArray<BulkCreateCardItem>,
  aiChatClient: AiChatRunClientDevice | null,
  chatClaim?: ChatRunClaimFenceParams,
): Promise<ReadonlyArray<Card>> {
  validateCardBatchCount(items.length);

  const scope = { userId, workspaceId };
  return transactionWithWorkspaceScopeReportingContentWrites(scope, async (executor) => {
    if (chatClaim !== undefined) {
      await readActiveChatRunClaimWithoutRowLocksWithExecutor(executor, chatClaim, scope);
    }
    declareContentWriteAiChatClient(executor, aiChatClient);
    await setCardAdditionChatPlatformInExecutor(executor, aiChatClient?.platform ?? null);
    const createdCards: Array<Card> = [];
    for (const item of items) {
      createdCards.push(await createSqlCardInExecutor(executor, workspaceId, item.input, item.metadata));
    }

    const createdCardCount = countNonDemoCardCreations(createdCards);
    if (createdCardCount > 0) {
      await completeServerCardAdditionOnboardingInExecutor(executor);
    }
    if (chatClaim !== undefined) {
      await addChatRunCardCreationsWithExecutor(executor, chatClaim, workspaceId, createdCardCount);
      await lockActiveChatRunClaimNowaitWithExecutor(executor, chatClaim, scope);
    }
    return createdCards;
  });
}

export async function updateCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
  input: UpdateCardInput,
  metadata: CardMutationMetadata,
  sqlWrite?: Readonly<{ expectedVersion: string | null }>,
): Promise<Card> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const normalizedInput = normalizeUpdateCardInput(input);
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);

  const { status: requestedStatus, ...edits } = normalizedInput;
  const hasSnapshotEdit = buildCardUpdateQueryParts(edits).assignments.length > 0;
  if (!hasSnapshotEdit && requestedStatus === undefined) {
    throw new HttpError(400, "At least one editable field must be provided");
  }

  const existingRow = await loadCardSnapshotRowForMutation(executor, workspaceId, cardId);
  const existingCard = existingRow === undefined || existingRow.deleted_at !== null ? null : mapCard(existingRow);
  const expectedVersion = sqlWrite?.expectedVersion ?? null;
  if (expectedVersion !== null && (existingCard === null || getCardWriteVersion(existingCard) !== expectedVersion)) {
    throw new HttpError(
      409,
      `Card ${cardId} changed or was removed. Re-read it with sql_query before retrying the edit.`,
      "CARD_VERSION_CONFLICT",
    );
  }
  if (existingRow === undefined || existingCard === null) {
    throw new HttpError(404, "Card not found");
  }
  if (sqlWrite !== undefined) {
    await assertSqlCardImagesInExecutor(executor, hotChangeWriteLock, existingCard, {
      frontText: edits.frontText ?? existingCard.frontText,
      backText: edits.backText ?? existingCard.backText,
    }, expectedVersion);
  }
  const statusMetadata = requestedStatus === undefined || existingRow.status_lww === null
    ? normalizedMetadata
    : {
      ...normalizedMetadata,
      clientUpdatedAt: nextCardWriteTimestamp(normalizedMetadata.clientUpdatedAt, existingRow.status_lww.clientUpdatedAt),
    };
  if (!hasSnapshotEdit && requestedStatus !== undefined) {
    const updated = await writeCardStatusInExecutor(
      executor, hotChangeWriteLock, existingRow, existingCard, requestedStatus, statusMetadata,
    );
    if (existingCard.status !== updated.card.status) {
      collectContentChangeForCommitReceipt(executor);
    }
    return updated.card;
  }

  const updateParts = buildCardUpdateQueryParts({
    ...edits,
    status: requestedStatus,
    metadata: mergeCardMetadata(
      existingCard,
      edits.metadata ?? existingCard.metadata,
      {
        frontText: edits.frontText ?? existingCard.frontText,
        backText: edits.backText ?? existingCard.backText,
        cardType: edits.cardType ?? existingCard.cardType,
        status: requestedStatus ?? existingCard.status,
        tags: edits.tags ?? existingCard.tags,
      },
    ),
  });
  const { clientUpdatedAt, snapshotLwwAt } = nextAuthoritativeCardSnapshotVersion(
    existingRow, normalizedMetadata.clientUpdatedAt,
  );
  const offset = updateParts.params.length;
  const params = [
    ...updateParts.params,
    clientUpdatedAt,
    normalizedMetadata.lastModifiedByReplicaId,
    normalizedMetadata.lastOperationId,
    workspaceId,
    cardId,
    snapshotLwwAt,
    requestedStatus === undefined ? null : JSON.stringify(statusMetadata),
  ];

  const workspaceIdParam = `$${offset + 4}`;
  const cardIdParam = `$${offset + 5}`;
  const suspending = requestedStatus === "suspended" && existingCard.status !== requestedStatus;
  const row = await writeCardUpdateInExecutor<UpdatedCardRow>(
    executor,
    [
      "WITH previous AS (",
      "SELECT card_id AS previous_card_id, front_text AS previous_front_text,",
      "back_text AS previous_back_text, tags AS previous_tags, card_type AS previous_card_type",
      "FROM content.cards",
      `WHERE workspace_id = ${workspaceIdParam} AND card_id = ${cardIdParam} AND deleted_at IS NULL`,
      ")",
      "UPDATE content.cards",
      `SET ${updateParts.assignments.join(", ")}, status_lww = COALESCE($${offset + 7}::jsonb, status_lww),`,
      suspending ? advanceReviewDeferralRevisionSql : "",
      `client_updated_at = $${offset + 1}, maintenance_snapshot_lww_at = $${offset + 6},`,
      `maintenance_snapshot_published_at = CASE WHEN $${offset + 6}::timestamptz IS NULL THEN NULL ELSE $${offset + 1}::timestamptz END,`,
      `last_modified_by_replica_id = $${offset + 2}, last_operation_id = $${offset + 3}, updated_at = now()`,
      "FROM previous",
      `WHERE workspace_id = ${workspaceIdParam} AND card_id = ${cardIdParam} AND deleted_at IS NULL`,
      "AND card_id = previous.previous_card_id",
      "RETURNING",
      `${CARD_COLUMNS},`,
      "previous.previous_front_text, previous.previous_back_text, previous.previous_tags, previous.previous_card_type",
    ].join(" "),
    params,
    suspending ? statusMetadata : null,
  );

  if (row === undefined) {
    throw new HttpError(404, "Card not found");
  }

  const card = mapCard(row);
  await recordCardSyncChange(executor, workspaceId, hotChangeWriteLock, card);
  // The authoring edit for the agent surfaces, which are the only callers of this path: the sync
  // push and the sync bootstrap push write through upsertCardSnapshotInExecutor instead and collect
  // their own. The statement matches on deleted_at IS NULL and 404s otherwise, so a card reached
  // here was alive before the write and is alive after it, and neither the deletion nor the
  // tombstone-edit case the snapshot path has to rule out can occur.
  if (cardAuthoringFieldsChanged(
    {
      frontText: row.previous_front_text,
      backText: row.previous_back_text,
      tags: row.previous_tags,
    },
    card,
  )) {
    collectContentAuthoringUpdate(executor, {
      entityType: "card",
      entityId: card.cardId,
      workspaceId,
      replicaId: card.lastModifiedByReplicaId,
      clientUpdatedAt: card.clientUpdatedAt,
      operationId: card.lastOperationId,
    });
  } else if (
    existingCard.status !== card.status
    || normalizeCardType(row.previous_card_type) !== card.cardType
    || orderedTagsChanged(row.previous_tags, row.tags)
  ) {
    collectContentChangeForCommitReceipt(executor);
  }

  return card;
}

// The card update transactions below are on the reporting wrapper, like the delete transactions
// further down: updateCardInExecutor collects an authoring edit when a write changed a card's
// authored fields, and that collection is dropped unless the wrapper's post-commit drain emits it.
// Neither of them can reach the snapshot upsert's insert branch, so neither ever reports a creation.
export async function updateCard(
  userId: string,
  workspaceId: string,
  cardId: string,
  input: UpdateCardInput,
  metadata: CardMutationMetadata,
): Promise<Card> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => updateCardInExecutor(executor, workspaceId, cardId, input, metadata),
  );
}

export async function updateCards(
  userId: string,
  workspaceId: string,
  items: ReadonlyArray<BulkUpdateCardItem>,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<ReadonlyArray<Card>> {
  validateCardBatchCount(items.length);
  validateUniqueCardIds(items.map((item) => item.cardId));

  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    declareContentWriteAiChatClient(executor, aiChatClient);
    const updatedCards: Array<Card> = [];
    for (const item of items) {
      updatedCards.push(
        await updateCardInExecutor(executor, workspaceId, item.cardId, item.input, item.metadata, {
          expectedVersion: item.expectedVersion,
        }),
      );
    }

    return updatedCards;
  });
}

async function tombstoneCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  hotChangeWriteLock: HotChangeWriteLock,
  cardId: string,
  existingRow: CardSnapshotRow,
  normalizedMetadata: CardMutationMetadata,
): Promise<CardMutationResult> {
  const { clientUpdatedAt, snapshotLwwAt } = nextAuthoritativeCardSnapshotVersion(
    existingRow, normalizedMetadata.clientUpdatedAt,
  );
  const row = await writeCardUpdateInExecutor<CardRow>(
    executor,
    [
      "UPDATE content.cards",
      "SET deleted_at = $1, client_updated_at = $2, maintenance_snapshot_lww_at = $7,",
      advanceReviewDeferralRevisionSql,
      "maintenance_snapshot_published_at = CASE WHEN $7::timestamptz IS NULL THEN NULL ELSE $2::timestamptz END,",
      "last_modified_by_replica_id = $3, last_operation_id = $4, updated_at = now()",
      "WHERE workspace_id = $5 AND card_id = $6 AND deleted_at IS NULL",
      "RETURNING", CARD_COLUMNS,
    ].join(" "),
    [
      normalizedMetadata.clientUpdatedAt,
      clientUpdatedAt,
      normalizedMetadata.lastModifiedByReplicaId,
      normalizedMetadata.lastOperationId,
      workspaceId,
      cardId,
      snapshotLwwAt,
    ],
    normalizedMetadata,
  );

  if (row === undefined) {
    throw new HttpError(404, "Card not found");
  }

  const card = mapCard(row);
  const changeId = await recordCardSyncChange(executor, workspaceId, hotChangeWriteLock, card);
  collectContentDeletion(executor, {
    entityType: "card",
    entityId: card.cardId,
    workspaceId,
    replicaId: card.lastModifiedByReplicaId,
    clientUpdatedAt: card.clientUpdatedAt,
  });
  return { card, applied: true, changeId };
}

export async function deleteCardInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
  metadata: CardMutationMetadata,
): Promise<Card> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);
  const existingRow = await loadCardSnapshotRowForMutation(executor, workspaceId, cardId);
  if (existingRow === undefined || existingRow.deleted_at !== null) {
    throw new HttpError(404, "Card not found");
  }
  return (await tombstoneCardInExecutor(executor, workspaceId, hotChangeWriteLock, cardId, existingRow, normalizedMetadata)).card;
}

export async function deleteMergedGuestDemoInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
  expected: Readonly<{ expectedLastOperationId: string; expectedClientUpdatedAt: string }>,
  metadata: CardMutationMetadata,
): Promise<CardMutationResult | null> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const row = await loadCardSnapshotRowForMutation(executor, workspaceId, cardId);
  if (row === undefined) return null;

  const card = mapCard(row);
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);
  if (card.deletedAt !== null || card.status !== "active"
    || card.lastOperationId !== expected.expectedLastOperationId
    || card.clientUpdatedAt !== normalizeIsoTimestamp(expected.expectedClientUpdatedAt, "expectedClientUpdatedAt")
    || card.tags.length !== 1 || card.tags[0] !== "demo"
    || establishOnboardingDemoMetadata(card.metadata, card).onboardingDemo?.wasEdited === true
    || !incomingLwwMetadataWins(normalizedMetadata, toCardSnapshotLwwMetadata(card, row.maintenance_snapshot_lww_at))) {
    return null;
  }

  // Match guest transfer eligibility even when no action remains undoable.
  const history = await executor.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM content.study_actions WHERE workspace_id = $1 AND card_id = $2)
        OR EXISTS (SELECT 1 FROM content.study_card_fences WHERE workspace_id = $1 AND card_id = $2)
        OR EXISTS (SELECT 1 FROM content.review_events AS event
          JOIN content.study_cancellations USING (workspace_id, review_event_id)
          WHERE event.workspace_id = $1 AND event.card_id = $2)`,
    [workspaceId, cardId],
  );
  if (history.rows.length > 0) return null;

  return tombstoneCardInExecutor(executor, workspaceId, hotChangeWriteLock, cardId, row, normalizedMetadata);
}

export async function deleteCard(
  userId: string,
  workspaceId: string,
  cardId: string,
  metadata: CardMutationMetadata,
): Promise<Card> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => deleteCardInExecutor(executor, workspaceId, cardId, metadata),
  );
}

export async function deleteCards(
  userId: string,
  workspaceId: string,
  items: ReadonlyArray<BulkDeleteCardItem>,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<BulkDeleteCardsResult> {
  validateCardBatchCount(items.length);
  validateUniqueCardIds(items.map((item) => item.cardId));

  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    declareContentWriteAiChatClient(executor, aiChatClient);
    const deletedCardIds: Array<string> = [];
    for (const item of items) {
      const deletedCard = await deleteCardInExecutor(executor, workspaceId, item.cardId, item.metadata);
      deletedCardIds.push(deletedCard.cardId);
    }

    return {
      deletedCardIds,
      deletedCount: deletedCardIds.length,
    };
  });
}
