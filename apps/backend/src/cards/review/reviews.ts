import { randomUUID } from "node:crypto";
import { transactionWithWorkspaceScope, type DatabaseExecutor } from "../../database";
import {
  createCurrentUserPublicProfileResolver,
  recordQualifiedReviewActivityFactInExecutor,
  recordQualifiedReviewActivityFactsInExecutor,
  type CurrentUserPublicProfileResolver,
} from "../../community/reviewActivityFacts";
import type { CurrentUserPublicProfileId } from "../../community/publicProfiles";
import { HttpError } from "../../shared/errors";
import {
  storeActiveReviewDayForReviewEventInExecutor,
  storeActiveReviewDaysForReviewEventsInExecutor,
} from "../../progress/activeReviewDays/activeReviewDays";
import {
  computeReviewSchedule,
  type ReviewableCardScheduleState,
  type ReviewRating,
  type ReviewSchedule,
} from "../../scheduling";
import {
  createSyncConflictHttpError,
  findSyncConflictWorkspaceIdInExecutor,
} from "../../sync/conflicts/fork";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor, type HotChangeWriteLock } from "../../sync/replication/changes";
import { getWorkspaceSchedulerConfig } from "../../scheduling/workspaceSettings";
import { createPostCommitAnalyticsBudget } from "../../productAnalytics/serverFacts/postCommitBudget";
import {
  collectReviewAnswer,
  runTransactionReportingReviewAnswers,
  type ReviewAnsweredServerAnchor,
} from "../../productAnalytics/serverFacts/reviewAnswers";
import {
  advanceReviewDeferralRevisionSql,
  type SnapshotSchedule,
  nextAuthoritativeCardSnapshotVersion,
  nextCardCorrectionTimestamp,
} from "../maintenanceSync";
import { writeCardUpdateInExecutor } from "../mutations";
import { assertConsistentFsrsState } from "./fsrs";
import {
  ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL,
  CARD_COLUMNS,
  REVIEWABLE_CARD_COLUMNS,
  mapCard,
  mapReviewHistoryItem,
  normalizeCardMutationMetadata,
  recordCardSyncChange,
  toDate,
  toIsoString,
} from "../shared";
import type {
  CardMaintenanceRow,
  CardMutationMetadata,
  CardRow,
  ReviewEvent,
  ReviewEventAppendResult,
  ReviewHistoryRow,
  ReviewResult,
  ReviewableCardRow,
  SubmitReviewInput,
  TimestampValue,
} from "../types";

type ReviewableCardForUpdateRow = ReviewableCardRow & Pick<
  CardMaintenanceRow, "client_updated_at" | "maintenance_snapshot_lww_at"
>;

type SyncedReviewCardRow = ReviewableCardForUpdateRow & { fenced_at: TimestampValue | null } & Pick<CardMaintenanceRow,
  "maintenance_reset_at" | "deleted_at" | "last_modified_by_replica_id" | "last_operation_id"
>;

type ProgressTimeZoneRow = Readonly<{
  progress_time_zone: string | null;
}>;

// Keep in sync with apps/ios/Flashcards/Flashcards/Review/Scheduling/FsrsScheduler.swift::makeReviewableCardScheduleState(card:).
export function toReviewableCardScheduleState(
  card: ReviewableCardRow,
): ReviewableCardScheduleState {
  return {
    cardId: card.card_id,
    reps: card.reps,
    lapses: card.lapses,
    fsrsCardState: card.fsrs_card_state,
    fsrsStepIndex: card.fsrs_step_index,
    fsrsStability: card.fsrs_stability,
    fsrsDifficulty: card.fsrs_difficulty,
    fsrsLastReviewedAt: card.fsrs_last_reviewed_at === null
      ? null
      : toDate(card.fsrs_last_reviewed_at),
    fsrsScheduledDays: card.fsrs_scheduled_days,
  };
}

async function loadReviewableCardForUpdate(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
): Promise<ReviewableCardForUpdateRow> {
  const cardResult = await executor.query<ReviewableCardForUpdateRow>(
    [
      "SELECT",
      REVIEWABLE_CARD_COLUMNS, ", client_updated_at,",
      `${ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL} AS maintenance_snapshot_lww_at`,
      "FROM content.cards",
      "WHERE workspace_id = $1 AND card_id = $2 AND deleted_at IS NULL",
      "FOR UPDATE",
    ].join(" "),
    [workspaceId, cardId],
  );

  const existingCard = cardResult.rows[0];
  if (existingCard === undefined) {
    throw new HttpError(404, "Card not found");
  }

  try {
    assertConsistentFsrsState(existingCard);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HttpError(
      500,
      `Card ${cardId} has invalid persisted FSRS state and cannot be reviewed: ${message}`,
      "CARD_FSRS_STATE_INVALID",
    );
  }

  return existingCard;
}

async function loadProgressTimeZoneForUserInExecutor(
  executor: DatabaseExecutor,
  userId: string,
): Promise<string | null> {
  const result = await executor.query<ProgressTimeZoneRow>(
    [
      "SELECT progress_time_zone",
      "FROM org.user_settings",
      "WHERE user_id = $1",
      "LIMIT 1",
    ].join(" "),
    [userId],
  );

  return result.rows[0]?.progress_time_zone ?? null;
}

function collectInsertedReviewAnswer(
  executor: DatabaseExecutor,
  event: ReviewEvent,
  reviewedByUserId: string,
  serverAnchor: ReviewAnsweredServerAnchor,
  collect: typeof collectReviewAnswer,
): void {
  collect(executor, {
    reviewEventId: event.reviewEventId,
    workspaceId: event.workspaceId,
    replicaId: event.replicaId,
    reviewedByUserId,
    rating: event.rating,
    reviewedAtClient: event.reviewedAtClient,
    reviewedAtServer: event.reviewedAtServer,
    serverAnchor,
  });
}

export async function projectTransferredReviewsInExecutor(
  executor: DatabaseExecutor,
  reviewedBy: CurrentUserPublicProfileId,
  inserted: ReadonlyArray<ReviewEvent>,
): Promise<void> {
  const fallbackProgressTimeZone = inserted.some((event) => event.reviewedTimeZone === undefined)
    ? await loadProgressTimeZoneForUserInExecutor(executor, reviewedBy.userId)
    : null;
  await storeActiveReviewDaysForReviewEventsInExecutor(executor, reviewedBy.userId, fallbackProgressTimeZone, inserted);
  await recordQualifiedReviewActivityFactsInExecutor(executor, reviewedBy, inserted);
  for (const event of inserted) {
    // A guest history import can supply its own reviewedAtServer.
    collectInsertedReviewAnswer(executor, event, reviewedBy.userId, "stored_unverified", collectReviewAnswer);
  }
}

/**
 * Appends one review event, or reports the stored one it deduped against.
 *
 * serverAnchor names where reviewEvent.reviewedAtServer came from. It is required because nothing
 * downstream can tell a server clock reading from a value a request body claimed, and the product
 * analytics row this write produces is anchored on it; see ReviewAnsweredServerAnchor. The row is
 * only collected here and reaches analytics through runTransactionReportingReviewAnswers, so the
 * transaction around this call has to be opened through that wrapper.
 */
export async function appendReviewEventSnapshotInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  reviewEvent: ReviewEvent,
  operationId: string,
  resolveReviewedBy: CurrentUserPublicProfileResolver,
  serverAnchor: ReviewAnsweredServerAnchor,
  collect?: typeof collectReviewAnswer,
): Promise<ReviewEventAppendResult> {
  const insertResult = await executor.query<ReviewHistoryRow>(
    [
      "INSERT INTO content.review_events",
      "(review_event_id, workspace_id, card_id, replica_id, client_event_id, rating, reviewed_at_client, reviewed_at_server, reviewed_by_user_id)",
      "VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, now()), security.current_user_id())",
      "ON CONFLICT DO NOTHING",
      "RETURNING review_event_id, workspace_id, replica_id, client_event_id, card_id, rating, reviewed_at_client, reviewed_at_server, reviewed_time_zone",
    ].join(" "),
    [
      reviewEvent.reviewEventId,
      workspaceId,
      reviewEvent.cardId,
      reviewEvent.replicaId,
      reviewEvent.clientEventId,
      reviewEvent.rating,
      reviewEvent.reviewedAtClient,
      reviewEvent.reviewedAtServer,
    ],
  );

  const insertedRow = insertResult.rows[0];
  if (insertedRow !== undefined) {
    const insertedReviewEvent = mapReviewHistoryItem(insertedRow);
    const reviewedBy = await resolveReviewedBy();
    const reviewedTimeZone = reviewEvent.reviewedTimeZone ?? null;
    const fallbackProgressTimeZone = reviewedTimeZone === null
      ? await loadProgressTimeZoneForUserInExecutor(executor, reviewedBy.userId)
      : null;
    const activeDayWrite = await storeActiveReviewDayForReviewEventInExecutor(executor, {
      reviewEventId: insertedReviewEvent.reviewEventId,
      reviewedByUserId: reviewedBy.userId,
      reviewedAtClient: insertedReviewEvent.reviewedAtClient,
      reviewedTimeZone,
      fallbackProgressTimeZone,
    });
    await recordQualifiedReviewActivityFactInExecutor(executor, reviewedBy, insertedReviewEvent);
    collectInsertedReviewAnswer(executor, insertedReviewEvent, reviewedBy.userId, serverAnchor, collect ?? collectReviewAnswer);

    return {
      reviewEvent: {
        ...insertedReviewEvent,
        reviewedTimeZone: activeDayWrite.reviewedTimeZone ?? undefined,
      },
      applied: true,
      changeId: null,
    };
  }

  const conflictingWorkspaceId = await findSyncConflictWorkspaceIdInExecutor(executor, {
    entityType: "review_event",
    entityId: reviewEvent.reviewEventId,
  });
  if (conflictingWorkspaceId !== null && conflictingWorkspaceId !== workspaceId) {
    throw createSyncConflictHttpError({
      phase: "review_event_write",
      entityType: "review_event",
      entityId: reviewEvent.reviewEventId,
      conflictingWorkspaceId,
      constraint: "review_events_pkey",
      sqlState: "23505",
      table: "review_events",
    });
  }

  const existingResult = await executor.query<ReviewHistoryRow>(
    [
      "SELECT review_event_id, workspace_id, replica_id, client_event_id, card_id, rating, reviewed_at_client, reviewed_at_server, reviewed_time_zone",
      "FROM content.review_events",
      "WHERE workspace_id = $1 AND (review_event_id = $2 OR (replica_id = $3 AND client_event_id = $4))",
      "ORDER BY reviewed_at_server DESC",
      "LIMIT 1",
      "FOR UPDATE",
    ].join(" "),
    [workspaceId, reviewEvent.reviewEventId, reviewEvent.replicaId, reviewEvent.clientEventId],
  );

  const existingRow = existingResult.rows[0];
  if (existingRow === undefined) {
    throw new Error(`Review event insert deduped but no stored review event was found for ${operationId}`);
  }

  const existingReviewEvent = mapReviewHistoryItem(existingRow);
  return {
    reviewEvent: existingReviewEvent,
    applied: false,
    changeId: null,
  };
}

export async function submitReview(
  userId: string,
  workspaceId: string,
  replicaId: string,
  input: SubmitReviewInput,
  metadata: CardMutationMetadata,
): Promise<ReviewResult> {
  // Keep in sync with apps/ios/Flashcards/Flashcards/Database/LocalDatabase/LocalDatabase+Review.swift::submitReview(workspaceId:reviewSubmission:).
  const reviewedAtClient = new Date(input.reviewedAtClient);
  if (Number.isNaN(reviewedAtClient.getTime())) {
    throw new HttpError(400, "reviewedAtClient must be a valid ISO timestamp");
  }

  const normalizedMetadata = normalizeCardMutationMetadata(metadata);

  // The review_answered row this review collects is emitted once the transaction below has
  // committed, and never if it throws. One review is one chunk, and this drain is the only
  // post-commit analytics stage the path opens, so the tail is the two operations a fresh budget
  // always admits: the drain's platform resolution first, then the one chunk - about 6s at worst,
  // and microseconds in practice.
  return runTransactionReportingReviewAnswers<ReviewResult>(
    createPostCommitAnalyticsBudget(),
    null,
    (runInTransaction) => transactionWithWorkspaceScope({ userId, workspaceId }, runInTransaction),
    async (executor) => {
      const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
      return submitReviewInExecutor(executor, workspaceId, replicaId, input, normalizedMetadata, hotChangeWriteLock);
    },
  );
}

/** Shared authoritative write path. The caller owns the workspace hot-change lock
 * and a runTransactionReportingReviewAnswers transaction. */
export async function submitReviewInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  input: SubmitReviewInput,
  metadata: CardMutationMetadata,
  hotChangeWriteLock: HotChangeWriteLock,
): Promise<ReviewResult> {
  const reviewedAtClient = new Date(input.reviewedAtClient);
  const normalizedMetadata = normalizeCardMutationMetadata(metadata);
  const existingCard = await loadReviewableCardForUpdate(executor, workspaceId, input.cardId);
  const schedulerConfig = await getWorkspaceSchedulerConfig(executor, workspaceId);
  const schedule = computeReviewSchedule(
    toReviewableCardScheduleState(existingCard),
    schedulerConfig,
    input.rating,
    reviewedAtClient,
  );

  const appended = await appendReviewEventSnapshotInExecutor(
    executor,
    workspaceId,
    {
      reviewEventId: input.reviewEventId ?? randomUUID(),
      workspaceId,
      cardId: input.cardId,
      replicaId,
      clientEventId: input.clientEventId ?? randomUUID(),
      rating: input.rating,
      reviewedAtClient: reviewedAtClient.toISOString(),
      reviewedAtServer: new Date().toISOString(),
      reviewedTimeZone: input.reviewedTimeZone,
    },
    normalizedMetadata.lastOperationId,
    createCurrentUserPublicProfileResolver(executor),
    // The reviewedAtServer field above is this request's own new Date(), so the anchor is a
    // server clock reading and not anything the client sent.
    "server_stamped",
  );

  // Never advance scheduling when the append-only history deduplicates an event.
  if (!appended.applied) {
    throw new HttpError(409, "Review event already exists", "REVIEW_EVENT_CONFLICT");
  }

  const { clientUpdatedAt, snapshotLwwAt } = nextAuthoritativeCardSnapshotVersion(
    existingCard, normalizedMetadata.clientUpdatedAt,
  );
  const updated = await writeReviewScheduleInExecutor(
    executor, hotChangeWriteLock, existingCard, schedule,
    { ...normalizedMetadata, clientUpdatedAt }, snapshotLwwAt,
    { lastModifiedByReplicaId: replicaId, lastOperationId: normalizedMetadata.lastOperationId },
  );
  return { card: updated.card, nextDueAt: schedule.dueAt.toISOString() };
}

export async function loadSyncedReviewCardInExecutor(
  executor: DatabaseExecutor,
  hotChangeWriteLock: HotChangeWriteLock,
  cardId: string,
): Promise<SyncedReviewCardRow | undefined> {
  const result = await executor.query<SyncedReviewCardRow>(
    [
      "SELECT", REVIEWABLE_CARD_COLUMNS,
      ", deleted_at, client_updated_at, last_modified_by_replica_id, last_operation_id, maintenance_reset_at,",
      "(SELECT fenced_at FROM content.study_card_fences WHERE workspace_id = $1 AND card_id = $2) AS fenced_at,",
      `${ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL} AS maintenance_snapshot_lww_at`,
      "FROM content.cards WHERE workspace_id = $1 AND card_id = $2",
    ].join(" "),
    [hotChangeWriteLock.workspaceId, cardId],
  );
  return result.rows[0];
}

export async function applySyncedReviewAfterResetInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  hotChangeWriteLock: HotChangeWriteLock,
  card: SyncedReviewCardRow,
  review: Readonly<{ rating: ReviewRating; reviewedAtClient: string; replicaId: string; operationId: string }>,
): Promise<number | null> {
  if ((card.maintenance_reset_at === null && card.fenced_at === null) || card.deleted_at !== null) {
    return null;
  }

  // Older clients supply only device time. Count forward from the latest reset and review,
  // regardless of when the companion snapshot arrives. Older ratings remain in history.
  if ((card.maintenance_reset_at !== null && review.reviewedAtClient <= toIsoString(card.maintenance_reset_at))
    || (card.fenced_at !== null && review.reviewedAtClient <= toIsoString(card.fenced_at))
    || (card.fsrs_last_reviewed_at !== null && review.reviewedAtClient <= toIsoString(card.fsrs_last_reviewed_at))) {
    return null;
  }

  assertConsistentFsrsState(card);
  const schedulerConfig = await getWorkspaceSchedulerConfig(executor, workspaceId);
  const schedule = computeReviewSchedule(
    toReviewableCardScheduleState(card), schedulerConfig, review.rating, new Date(review.reviewedAtClient),
  );
  const publishedAt = toIsoString(card.client_updated_at);
  const updated = await writeReviewScheduleInExecutor(
    executor, hotChangeWriteLock, card, schedule,
    {
      clientUpdatedAt: nextCardCorrectionTimestamp(publishedAt, review.reviewedAtClient),
      lastModifiedByReplicaId: card.last_modified_by_replica_id,
      lastOperationId: card.last_operation_id,
    },
    card.maintenance_snapshot_lww_at ?? card.client_updated_at,
    { lastModifiedByReplicaId: review.replicaId, lastOperationId: review.operationId },
  );
  return updated.changeId;
}

export async function writeReviewScheduleInExecutor(
  executor: DatabaseExecutor,
  hotChangeWriteLock: HotChangeWriteLock,
  previous: ReviewableCardRow,
  schedule: ReviewSchedule | SnapshotSchedule,
  metadata: CardMutationMetadata,
  snapshotLwwAt: TimestampValue | null,
  actor: Pick<CardMutationMetadata, "lastModifiedByReplicaId" | "lastOperationId"> & { studyReason?: "other_reviewer" },
): Promise<Readonly<{ card: ReviewResult["card"]; changeId: number }>> {
  const { workspaceId } = hotChangeWriteLock;
  const advanceRevision = actor.studyReason === "other_reviewer" || schedule.fsrsLastReviewedAt === null
    || (previous.fsrs_last_reviewed_at !== null && toDate(schedule.fsrsLastReviewedAt) <= toDate(previous.fsrs_last_reviewed_at));
  const updatedCard = await writeCardUpdateInExecutor<CardRow>(
    executor,
    [
      "UPDATE content.cards",
      "SET due_at = $1, reps = $2, lapses = $3, fsrs_card_state = $4, fsrs_step_index = $5,",
      "fsrs_stability = $6, fsrs_difficulty = $7, fsrs_last_reviewed_at = $8, fsrs_scheduled_days = $9,",
      "client_updated_at = $10, last_modified_by_replica_id = $11, last_operation_id = $12, updated_at = now(),",
      advanceRevision ? advanceReviewDeferralRevisionSql : "",
      "maintenance_snapshot_lww_at = $15,",
      "maintenance_snapshot_published_at = CASE WHEN $15::timestamptz IS NULL THEN NULL ELSE $10::timestamptz END",
      "WHERE workspace_id = $13 AND card_id = $14",
      "RETURNING",
      CARD_COLUMNS,
    ].join(" "),
    [
      schedule.dueAt,
      schedule.reps,
      schedule.lapses,
      schedule.fsrsCardState,
      schedule.fsrsStepIndex,
      schedule.fsrsStability,
      schedule.fsrsDifficulty,
      schedule.fsrsLastReviewedAt,
      schedule.fsrsScheduledDays,
      metadata.clientUpdatedAt,
      metadata.lastModifiedByReplicaId,
      metadata.lastOperationId,
      workspaceId,
      previous.card_id,
      snapshotLwwAt,
    ],
    actor,
  );

  if (updatedCard === undefined) {
    throw new Error("Card review update did not return a row");
  }

  const card = mapCard(updatedCard);
  const changeId = await recordCardSyncChange(executor, workspaceId, hotChangeWriteLock, card);
  return { card, changeId };
}
