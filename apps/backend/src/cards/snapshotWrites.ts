import { HttpError } from "../shared/errors";
import type { DatabaseExecutor } from "../database";
import {
  collectContentAuthoringUpdate,
  collectContentCreation,
  collectContentDeletion,
  transactionWithWorkspaceScopeReportingContentWrites,
} from "../productAnalytics/serverFacts/contentWrites";
import {
  createSyncConflictHttpError,
  findSyncConflictWorkspaceIdInExecutor,
} from "../sync/conflicts/fork";
import { incomingLwwMetadataWins, normalizeIsoTimestamp } from "../sync/conflicts/lww";
import {
  findLatestSyncChangeId,
  lockWorkspaceSyncMetadataForHotChangesInExecutor,
  type HotChangeWriteLock,
} from "../sync/replication/changes";
import {
  cardSnapshotAdditionTimestamp,
  completeCardAdditionOnboardingInExecutor,
  isUserAddedCardSnapshot,
} from "./additionOnboarding";
import {
  mergeManagedImageReferencesIntoCardSnapshot,
  type ManagedImageRestoreLedger,
} from "./managedMedia/managedImageSnapshotMerge";
import {
  advanceReviewDeferralRevisionSql,
  cardScheduleChanged,
  mergeMaintenanceIntoCardSnapshot,
  nextCardCorrectionTimestamp,
} from "./maintenanceSync";
import { writeCardUpdateInExecutor } from "./mutations";
import { establishOnboardingDemoMetadata, mergeCardMetadata } from "./onboardingDemo";
import { assertConsistentFsrsState } from "./review/fsrs";
import {
  CARD_COLUMNS,
  cardAuthoringFieldsChanged,
  createDefaultCardMetadata,
  dedupeCardTags,
  incomingStatusWins,
  loadCardSnapshotRowForMutation,
  mapCard,
  normalizeCardMetadata,
  normalizeCardMutationMetadata,
  normalizeCardType,
  normalizeOptionalCardText,
  normalizeRequiredCardText,
  recordCardSyncChange,
  toCardSnapshotLwwMetadata,
  type CardSnapshotRow,
} from "./shared";
import type { CardMutationMetadata, CardMutationResult, CardRow, CardSnapshotInput } from "./types";

function normalizeCardSnapshotInput(input: CardSnapshotInput): CardSnapshotInput {
  const normalizedSnapshot: CardSnapshotInput = {
    cardId: input.cardId,
    frontText: normalizeRequiredCardText(input.frontText, "frontText"),
    backText: normalizeOptionalCardText(input.backText),
    ...(input.cardType === undefined ? {} : { cardType: normalizeCardType(input.cardType) }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.metadata === undefined ? {} : { metadata: normalizeCardMetadata(input.metadata) }),
    tags: dedupeCardTags(input.tags),
    dueAt: input.dueAt === null ? null : normalizeIsoTimestamp(input.dueAt, "dueAt"),
    createdAt: normalizeIsoTimestamp(input.createdAt, "createdAt"),
    reps: input.reps,
    lapses: input.lapses,
    fsrsCardState: input.fsrsCardState,
    fsrsStepIndex: input.fsrsStepIndex,
    fsrsStability: input.fsrsStability,
    fsrsDifficulty: input.fsrsDifficulty,
    fsrsLastReviewedAt: input.fsrsLastReviewedAt === null
      ? null
      : normalizeIsoTimestamp(input.fsrsLastReviewedAt, "fsrsLastReviewedAt"),
    fsrsScheduledDays: input.fsrsScheduledDays,
    deletedAt: input.deletedAt === null ? null : normalizeIsoTimestamp(input.deletedAt, "deletedAt"),
  };

  assertConsistentFsrsState({
    due_at: normalizedSnapshot.dueAt,
    reps: normalizedSnapshot.reps,
    lapses: normalizedSnapshot.lapses,
    fsrs_card_state: normalizedSnapshot.fsrsCardState,
    fsrs_step_index: normalizedSnapshot.fsrsStepIndex,
    fsrs_stability: normalizedSnapshot.fsrsStability,
    fsrs_difficulty: normalizedSnapshot.fsrsDifficulty,
    fsrs_last_reviewed_at: normalizedSnapshot.fsrsLastReviewedAt,
    fsrs_scheduled_days: normalizedSnapshot.fsrsScheduledDays,
  });

  return normalizedSnapshot;
}

async function insertCardRowForSnapshotInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: CardSnapshotInput,
  metadata: CardMutationMetadata,
  statusMetadata: CardMutationMetadata | null,
  publishedAt: string,
): Promise<CardRow | null> {
  const cardType = input.cardType ?? "basic";
  const status = input.status ?? "active";
  const cardMetadata = establishOnboardingDemoMetadata(
    input.metadata ?? createDefaultCardMetadata(input.createdAt),
    { ...input, cardType, status },
  );
  const result = await executor.query<CardRow>(
    [
      "INSERT INTO content.cards",
      "(",
      "card_id, workspace_id, front_text, back_text, card_type, metadata, tags, effort_level, due_at, created_at, reps, lapses,",
      "fsrs_card_state, fsrs_step_index, fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at, fsrs_scheduled_days,",
      "client_updated_at, last_modified_by_replica_id, last_operation_id, deleted_at, status, status_lww,",
      "maintenance_snapshot_lww_at, maintenance_snapshot_published_at",
      ")",
      "VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'fast', $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24, CASE WHEN $24::timestamptz IS NULL THEN NULL ELSE $18::timestamptz END)",
      "ON CONFLICT DO NOTHING",
      "RETURNING",
      CARD_COLUMNS,
    ].join(" "),
    [
      input.cardId,
      workspaceId,
      input.frontText,
      input.backText,
      cardType,
      JSON.stringify(cardMetadata),
      input.tags,
      input.dueAt,
      input.createdAt,
      input.reps,
      input.lapses,
      input.fsrsCardState,
      input.fsrsStepIndex,
      input.fsrsStability,
      input.fsrsDifficulty,
      input.fsrsLastReviewedAt,
      input.fsrsScheduledDays,
      publishedAt,
      metadata.lastModifiedByReplicaId,
      metadata.lastOperationId,
      input.deletedAt,
      status,
      statusMetadata === null ? null : JSON.stringify(statusMetadata),
      publishedAt === metadata.clientUpdatedAt ? null : metadata.clientUpdatedAt,
    ],
  );

  return result.rows[0] ?? null;
}

async function resolveCardSnapshotInsertConflictInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
): Promise<CardSnapshotRow> {
  const conflictingWorkspaceId = await findSyncConflictWorkspaceIdInExecutor(executor, {
    entityType: "card",
    entityId: cardId,
  });

  if (conflictingWorkspaceId === null) {
    throw new Error(`Card insert was skipped but no conflicting workspace was found for ${cardId}`);
  }

  if (conflictingWorkspaceId !== workspaceId) {
    throw createSyncConflictHttpError({
      phase: "sync_write",
      entityType: "card",
      entityId: cardId,
      conflictingWorkspaceId,
      constraint: "cards_pkey",
      sqlState: "23505",
      table: "cards",
    });
  }

  const existingRow = await loadCardSnapshotRowForMutation(executor, workspaceId, cardId);
  if (existingRow === undefined) {
    throw new Error(`Card insert was skipped but the current workspace row was not found for ${cardId}`);
  }

  return existingRow;
}

export async function insertImportedCardInExecutor(
  executor: DatabaseExecutor,
  lock: HotChangeWriteLock,
  input: CardSnapshotInput,
  metadata: CardMutationMetadata,
): Promise<boolean> {
  const normalizedInput = normalizeCardSnapshotInput(input);
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);
  const row = await insertCardRowForSnapshotInExecutor(
    executor,
    lock.workspaceId,
    normalizedInput,
    normalizedMetadata,
    normalizedInput.status === undefined ? null : normalizedMetadata,
    normalizedMetadata.clientUpdatedAt,
  );
  if (row === null) {
    await resolveCardSnapshotInsertConflictInExecutor(executor, lock.workspaceId, input.cardId);
    return false;
  }

  const card = mapCard(row);
  await recordCardSyncChange(executor, lock.workspaceId, lock, card);
  collectContentCreation(executor, {
    entityType: "card",
    entityId: card.cardId,
    workspaceId: lock.workspaceId,
    replicaId: card.lastModifiedByReplicaId,
    clientUpdatedAt: card.clientUpdatedAt,
  });
  return true;
}

export type CardSnapshotUpsertOptions = Readonly<{
  contentOnly?: true;
  managedImageRestoreLedger?: ManagedImageRestoreLedger;
  onUserCardInserted?: (createdAt: string) => void;
  transferredVersion?: Readonly<{
    publishedAt: string;
    statusLww: CardMutationMetadata | null;
  }>;
}>;

export async function upsertCardSnapshotInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: CardSnapshotInput,
  metadata: CardMutationMetadata,
  options?: CardSnapshotUpsertOptions,
): Promise<CardMutationResult> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const normalizedInput = normalizeCardSnapshotInput(input);
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);

  const transfer = options?.transferredVersion;
  const statusMetadata = normalizedInput.status === undefined ? null
    : transfer === undefined ? normalizedMetadata : transfer.statusLww;

  let existingRow = await loadCardSnapshotRowForMutation(executor, workspaceId, normalizedInput.cardId);

  if (existingRow === undefined) {
    if (options?.contentOnly) {
      throw new HttpError(409, `contentOnly requires existing card ${input.cardId}`, "SYNC_CARD_MISSING");
    }
    const insertedRow = await insertCardRowForSnapshotInExecutor(
      executor,
      workspaceId,
      normalizedInput,
      normalizedMetadata,
      statusMetadata,
      transfer?.publishedAt ?? normalizedMetadata.clientUpdatedAt,
    );

    if (insertedRow === null) {
      existingRow = await resolveCardSnapshotInsertConflictInExecutor(
        executor,
        workspaceId,
        normalizedInput.cardId,
      );
    } else {
      const insertedCard = mapCard(insertedRow);
      const changeId = await recordCardSyncChange(executor, workspaceId, hotChangeWriteLock, insertedCard);
      if (options?.onUserCardInserted !== undefined && isUserAddedCardSnapshot(insertedCard)) {
        options.onUserCardInserted(cardSnapshotAdditionTimestamp(input.createdAt, insertedCard.createdAt));
      }
      // The insert above is ON CONFLICT DO NOTHING, so a returned row is a genuine creation. The
      // conflict branch below is the one that turns out to be an upsert of a card that already
      // existed, and the LWW-lost branch after it writes nothing at all.
      collectContentCreation(executor, {
        entityType: "card",
        entityId: insertedCard.cardId,
        workspaceId,
        replicaId: insertedCard.lastModifiedByReplicaId,
        clientUpdatedAt: insertedCard.clientUpdatedAt,
      });
      // A first sync that already carries a tombstone: the person created the card and deleted it
      // before it ever reached the server, which sees only the end state. Both facts are true, so
      // both are collected here - the transition branch below cannot also fire in this call, and
      // reporting the creation alone would leave card_created minus card_deleted overstating the
      // live library by exactly the cards that were never synced alive.
      if (insertedCard.deletedAt !== null) {
        collectContentDeletion(executor, {
          entityType: "card",
          entityId: insertedCard.cardId,
          workspaceId,
          replicaId: insertedCard.lastModifiedByReplicaId,
          clientUpdatedAt: insertedCard.clientUpdatedAt,
        });
      }

      return {
        card: insertedCard,
        applied: true,
        changeId,
      };
    }
  }

  const existingCard = mapCard(existingRow);
  const snapshotLwwAt = existingRow.maintenance_snapshot_lww_at;
  const snapshotMetadata = toCardSnapshotLwwMetadata(existingCard, snapshotLwwAt);
  if (!incomingLwwMetadataWins(normalizedMetadata, snapshotMetadata)) {
    return {
      card: existingCard,
      applied: false,
      changeId: await findLatestSyncChangeId(executor, workspaceId, "card", existingCard.cardId),
    };
  }

  const statusWins = statusMetadata === null
    ? existingRow.status_lww === null
    : incomingStatusWins(statusMetadata, existingRow);
  const explicitStatus = statusWins ? normalizedInput.status : undefined;

  // The snapshot wins last-write-wins, and that is not the same as the device knowing what it is
  // overwriting. A managed image the backend wrote into this card's text would be erased here by a
  // device that never pulled it, so those references are put back into the text about to be stored.
  // ./managedMedia/managedImageSnapshotMerge.ts owns the rule and the reasoning, including what it
  // does when the person removed the image on purpose, and how it settles a reference the snapshot
  // still carries in a lifecycle state the server has already moved past.
  //
  // It returns the `client_updated_at` to store as well, and that is not cosmetic: a restore has to
  // outrank the row the pushing device still holds, or iOS skips its own merged card on the next
  // pull and the reference dies on the push after this one. The merge returns the client's own
  // stamp untouched whenever it changed nothing.
  const mergedCardWrite = mergeManagedImageReferencesIntoCardSnapshot(
    existingRow,
    {
      frontText: normalizedInput.frontText,
      backText: normalizedInput.backText,
      clientUpdatedAt: normalizedMetadata.clientUpdatedAt,
    },
    normalizedMetadata.lastModifiedByReplicaId,
    options?.managedImageRestoreLedger,
  );

  const keepSchedule = options?.contentOnly === true || existingRow.study_fenced || existingRow.maintenance_reset_at !== null;
  const { tags, schedule, needsCorrection } = mergeMaintenanceIntoCardSnapshot(
    existingRow, existingCard, normalizedInput, input.metadata?.maintenanceRevision ?? 0,
    keepSchedule ? existingCard : normalizedInput,
  );
  const scheduleChanged = cardScheduleChanged(existingCard, schedule);
  // A forward grade has a new review instant. Resetting or reusing an older
  // instant could otherwise make a previously invalidated basis match again.
  const advanceRevision = (existingCard.deletedAt === null && normalizedInput.deletedAt !== null)
    || (existingCard.status === "active" && explicitStatus === "suspended")
    || (scheduleChanged && (schedule.fsrsLastReviewedAt === null
      || (existingCard.fsrsLastReviewedAt !== null && schedule.fsrsLastReviewedAt <= existingCard.fsrsLastReviewedAt)));
  const needsNewStamp = needsCorrection || advanceRevision
    || (normalizedInput.status !== undefined && explicitStatus === undefined && normalizedInput.status !== existingCard.status)
    || (snapshotLwwAt !== null && mergedCardWrite.clientUpdatedAt <= existingCard.clientUpdatedAt);
  const clientUpdatedAt = needsNewStamp
    ? nextCardCorrectionTimestamp(existingCard.clientUpdatedAt, normalizedMetadata.clientUpdatedAt)
    : mergedCardWrite.clientUpdatedAt;
  const maintenanceSnapshotLwwAt = clientUpdatedAt === normalizedMetadata.clientUpdatedAt
    ? null
    : normalizedMetadata.clientUpdatedAt;

  const updatedRow = await writeCardUpdateInExecutor<CardRow>(
    executor,
    [
      "UPDATE content.cards",
      "SET front_text = $1, back_text = $2, card_type = $3, metadata = $4::jsonb, tags = $5, effort_level = 'fast', due_at = CASE WHEN $24 THEN due_at ELSE $6 END, reps = $7, lapses = $8,",
      "fsrs_card_state = $9, fsrs_step_index = $10, fsrs_stability = $11, fsrs_difficulty = $12,",
      "fsrs_last_reviewed_at = CASE WHEN $24 THEN fsrs_last_reviewed_at ELSE $13 END, fsrs_scheduled_days = $14, deleted_at = $15, client_updated_at = $16,",
      "last_modified_by_replica_id = $17, last_operation_id = $18, updated_at = now(),",
      "status = COALESCE($22, status), status_lww = COALESCE($23::jsonb, status_lww),",
      advanceRevision ? advanceReviewDeferralRevisionSql : "",
      "maintenance_snapshot_lww_at = $21,",
      "maintenance_snapshot_published_at = CASE WHEN $21::timestamptz IS NULL THEN NULL ELSE $16::timestamptz END",
      "WHERE workspace_id = $19 AND card_id = $20",
      "RETURNING",
      CARD_COLUMNS,
    ].join(" "),
    [
      mergedCardWrite.frontText,
      mergedCardWrite.backText,
      normalizedInput.cardType ?? existingCard.cardType,
      JSON.stringify(mergeCardMetadata(
        existingCard,
        normalizedInput.metadata ?? existingCard.metadata,
        {
          ...mergedCardWrite,
          cardType: normalizedInput.cardType ?? existingCard.cardType,
          status: explicitStatus ?? existingCard.status,
          tags,
        },
      )),
      tags,
      schedule.dueAt,
      schedule.reps,
      schedule.lapses,
      schedule.fsrsCardState,
      schedule.fsrsStepIndex,
      schedule.fsrsStability,
      schedule.fsrsDifficulty,
      schedule.fsrsLastReviewedAt,
      schedule.fsrsScheduledDays,
      normalizedInput.deletedAt,
      clientUpdatedAt,
      normalizedMetadata.lastModifiedByReplicaId,
      normalizedMetadata.lastOperationId,
      workspaceId,
      normalizedInput.cardId,
      maintenanceSnapshotLwwAt,
      explicitStatus ?? null,
      explicitStatus === undefined || statusMetadata === null ? null : JSON.stringify(statusMetadata),
      keepSchedule,
    ],
    advanceRevision || scheduleChanged ? normalizedMetadata : null,
  );

  if (updatedRow === undefined) {
    throw new Error("Card update did not return a row");
  }

  const updatedCard = mapCard(updatedRow);
  const changeId = await recordCardSyncChange(executor, workspaceId, hotChangeWriteLock, updatedCard);
  // The snapshot that turned a live card into a tombstone, which is how a deletion a person made
  // offline reaches the server. Only the transition counts: a snapshot re-sending a tombstone the
  // server already holds leaves existingCard deleted and reports nothing, so a client re-syncing
  // its whole library cannot count one deletion again.
  if (existingCard.deletedAt === null && updatedCard.deletedAt !== null) {
    collectContentDeletion(executor, {
      entityType: "card",
      entityId: updatedCard.cardId,
      workspaceId,
      replicaId: updatedCard.lastModifiedByReplicaId,
      clientUpdatedAt: updatedCard.clientUpdatedAt,
    });
  }

  // The authoring edit, and the only place a client's own card edits are counted at all: all three
  // clients are offline-first and push their edits as snapshots through this function rather than
  // through any card-update route.
  //
  // Both sides of the comparison are rows the database returned, which is what makes it an edit
  // test rather than a write test. A push carrying a review's new scheduling, a progress reset
  // syncing back, or a settled managed image the device pulled and re-sent leaves the authored
  // fields identical and reports nothing.
  //
  // That holds for the text the pushing device was holding, not for the text the server was
  // holding, and the two are the same only while the device is caught up. A client freezes the
  // whole snapshot into its outbox when it queues the write, so a device that has not pulled a
  // newer text sends the stale text in the next snapshot it pushes for any reason at all, and
  // pulling before pushing cannot refresh an already-queued payload. That snapshot is stamped with
  // the moment of the action that queued it, so it wins last-write-wins, reverts the stored text a
  // few lines above, and is collected here as an edit - correctly by this function's definition,
  // and attributed to a review rather than to a person.
  //
  // The newer text it reverts most often came from another of the person's own devices, and no
  // server-side writer is needed for any of it: phone edits, laptop is behind, laptop reviews and
  // pushes. Backend managed-image append and settlement opens the same window from the server side
  // (./managedMedia/managedImageSettlement.ts) and is one instance of the mechanism rather than its
  // cause - and the one instance this no longer counts, because the merge a few lines above puts
  // those references back, so a stale push whose only difference from the stored text was the
  // missing reference now reproduces that text and reports nothing. Only that case: the restore
  // appends a trailing block, so once anything was written after the image on that side the merged
  // text matches neither side, one row is stored, and it is the ordinary over-count again.
  // ../productAnalytics/catalog.ts discloses all of it to readers of the table.
  //
  // `updatedCard.deletedAt === null` is what keeps deletion and authoring apart. A write that
  // tombstoned the card is the deletion collected just above and nothing else, even if it also
  // carried different text, and a write over a card the server already held tombstoned is not
  // authoring. The one write that passes this guard having found a tombstone is a card coming back
  // alive with different text, which is a real edit and is counted: the row is live again and
  // carries text a person wrote. `card_deleted` is keyed on the card alone and so does not count
  // that card's second deletion, which is why the two series can show an edit after a deletion for
  // one card.
  if (updatedCard.deletedAt === null && cardAuthoringFieldsChanged(existingCard, updatedCard)) {
    collectContentAuthoringUpdate(executor, {
      entityType: "card",
      entityId: updatedCard.cardId,
      workspaceId,
      replicaId: updatedCard.lastModifiedByReplicaId,
      clientUpdatedAt: updatedCard.clientUpdatedAt,
      operationId: updatedCard.lastOperationId,
    });
  }

  return {
    card: updatedCard,
    applied: true,
    changeId,
  };
}

export async function upsertCardSnapshot(
  userId: string,
  workspaceId: string,
  input: CardSnapshotInput,
  metadata: CardMutationMetadata,
): Promise<CardMutationResult> {
  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    let createdAt: string | null = null;
    const result = await upsertCardSnapshotInExecutor(executor, workspaceId, input, metadata, {
      onUserCardInserted: (value) => { createdAt = value; },
    });
    if (createdAt !== null) {
      await completeCardAdditionOnboardingInExecutor(executor, createdAt);
    }
    return result;
  });
}
