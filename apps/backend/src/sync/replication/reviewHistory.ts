import { appendReviewEventSnapshotInExecutor } from "../../cards";
import { createCurrentUserPublicProfileResolver } from "../../community/reviewActivityFacts";
import {
  transactionWithWorkspaceScope,
  type DatabaseExecutor,
} from "../../database";
import { createPostCommitAnalyticsBudget } from "../../productAnalytics/serverFacts/postCommitBudget";
import { runTransactionReportingReviewAnswers } from "../../productAnalytics/serverFacts/reviewAnswers";
import { HttpError } from "../../shared/errors";
import { ensureWorkspaceReplicaInExecutor } from "../identity/replica";
import { annotateSyncConflictHttpError } from "../conflicts/fork";
import type {
  SyncReviewHistoryImportInput,
  SyncReviewHistoryPullInput,
} from "../contracts/input";
import type {
  PracticeHistoryAnswer,
  PracticeHistoryPage,
  PracticeHistoryRow,
  ReviewHistoryRow,
  ReviewSequenceRow,
  SyncReviewHistoryImportResult,
  SyncReviewHistoryPullResult,
  TimestampValue,
} from "../contracts/types";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "./changes";

function toNumber(value: string | number | null): number | null {
  if (value === null) {
    return null;
  }

  return typeof value === "number" ? value : Number.parseInt(value, 10);
}

function toIsoString(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function loadCurrentReviewSequenceId(
  executor: DatabaseExecutor,
  workspaceId: string,
): Promise<number> {
  const result = await executor.query<ReviewSequenceRow>(
    [
      "SELECT COALESCE(MAX(review_sequence), 0) AS review_sequence",
      "FROM content.review_events",
      "WHERE workspace_id = $1",
    ].join(" "),
    [workspaceId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("Failed to load current review sequence id");
  }

  return toNumber(row.review_sequence) ?? 0;
}

export function mapReviewHistoryRows(rows: ReadonlyArray<ReviewHistoryRow>): ReadonlyArray<import("../../cards").ReviewEvent> {
  return rows.map((row) => ({
    reviewEventId: row.review_event_id,
    workspaceId: row.workspace_id,
    cardId: row.card_id,
    replicaId: row.replica_id,
    clientEventId: row.client_event_id,
    rating: row.rating,
    reviewedAtClient: toIsoString(row.reviewed_at_client),
    reviewedAtServer: toIsoString(row.reviewed_at_server),
    reviewedTimeZone: row.reviewed_time_zone ?? undefined,
  }));
}

export async function processSyncReviewHistoryImportInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  input: SyncReviewHistoryImportInput,
): Promise<SyncReviewHistoryImportResult> {
  // Serialize sequence allocation through commit so a history cursor cannot skip an uncommitted review.
  await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  let importedCount = 0;
  let duplicateCount = 0;
  // Resolve the importing user's public profile at most once for the whole import.
  const resolveReviewedBy = createCurrentUserPublicProfileResolver(executor);

  for (const [reviewEventIndex, reviewEvent] of input.reviewEvents.entries()) {
    try {
      const mutation = await appendReviewEventSnapshotInExecutor(
        executor,
        workspaceId,
        {
          reviewEventId: reviewEvent.reviewEventId,
          workspaceId,
          cardId: reviewEvent.cardId,
          replicaId,
          clientEventId: reviewEvent.clientEventId,
          rating: reviewEvent.rating,
          reviewedAtClient: reviewEvent.reviewedAtClient,
          reviewedAtServer: reviewEvent.reviewedAtServer,
          reviewedTimeZone: reviewEvent.reviewedTimeZone,
        },
        reviewEvent.reviewEventId,
        resolveReviewedBy,
        // reviewedAtServer here is whatever the request body claimed: reviewEventImportPayloadSchema
        // accepts any RFC 3339 instant and this forwards it verbatim, so it is not a server clock
        // reading and cannot anchor anything.
        "client_supplied",
      );

      if (mutation.applied) {
        importedCount += 1;
      } else {
        duplicateCount += 1;
      }
    } catch (error) {
      const annotatedError = annotateSyncConflictHttpError(error, {
        phase: "review_history_import",
        reviewEventIndex,
      });
      throw annotatedError ?? error;
    }
  }

  return {
    importedCount,
    duplicateCount,
    nextReviewSequenceId: await loadCurrentReviewSequenceId(executor, workspaceId),
  };
}

function mapPracticeHistoryRow(row: PracticeHistoryRow): PracticeHistoryAnswer {
  const practiceSequenceId = Number(row.practice_sequence);
  if (!Number.isSafeInteger(practiceSequenceId) || practiceSequenceId < 1) {
    throw new Error(`Invalid practice history sequence: ${row.practice_sequence}`);
  }
  return {
    attemptId: row.attempt_id,
    workspaceId: row.workspace_id,
    cardId: row.card_id,
    sessionId: row.session_id,
    rating: row.rating,
    answeredAtClient: toIsoString(row.answered_at_client),
    timeZone: row.time_zone,
    localDate: row.local_date,
    delaySeconds: row.delay_seconds,
    shownEarly: row.shown_early,
    answeredAtServer: toIsoString(row.answered_at_server),
    practiceSequenceId,
  };
}

async function loadPracticeHistoryPage(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
  afterPracticeSequenceId: number,
  limit: number,
): Promise<PracticeHistoryPage> {
  const result = await executor.query<PracticeHistoryRow>(
    `SELECT attempt_id, workspace_id, card_id, session_id, rating, answered_at_client, time_zone,
            to_char(local_date, 'YYYY-MM-DD') AS local_date, delay_seconds, shown_early,
            answered_at_server, practice_sequence
     FROM content.practice_answers
     WHERE user_id = $1 AND workspace_id = $2 AND practice_sequence > $3
     ORDER BY practice_sequence ASC
     LIMIT $4`,
    [userId, workspaceId, afterPracticeSequenceId, limit + 1],
  );
  const practiceAnswers = result.rows.slice(0, limit).map(mapPracticeHistoryRow);
  return {
    practiceAnswers,
    nextPracticeSequenceId: practiceAnswers.at(-1)?.practiceSequenceId ?? afterPracticeSequenceId,
    practiceHasMore: result.rows.length > limit,
  };
}

export async function processSyncReviewHistoryPull(
  workspaceId: string,
  userId: string,
  input: SyncReviewHistoryPullInput,
): Promise<SyncReviewHistoryPullResult> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    await ensureWorkspaceReplicaInExecutor(executor, {
      workspaceId,
      userId,
      installationId: input.installationId,
      platform: input.platform,
      appVersion: input.appVersion ?? null,
      osName: input.osName ?? null,
      deviceType: input.deviceType ?? null,
      isAutomation: input.isAutomation === true,
      isTestDistribution: input.isTestDistribution === true,
    });

    const result = await executor.query<ReviewHistoryRow>(
      [
        "SELECT review_event_id, workspace_id, replica_id, client_event_id, card_id, rating, reviewed_at_client, reviewed_at_server, reviewed_time_zone, review_sequence",
        "FROM content.review_events",
        "WHERE workspace_id = $1 AND review_sequence > $2",
        "ORDER BY review_sequence ASC",
        "LIMIT $3",
      ].join(" "),
      [workspaceId, input.afterReviewSequenceId, input.limit + 1],
    );

    const hasMore = result.rows.length > input.limit;
    const visibleRows = hasMore ? result.rows.slice(0, input.limit) : result.rows;
    const reviewEvents = mapReviewHistoryRows(visibleRows);
    const nextReviewSequenceId = visibleRows.length === 0
      ? input.afterReviewSequenceId
      : toNumber(visibleRows[visibleRows.length - 1].review_sequence) ?? input.afterReviewSequenceId;

    const reviews = { reviewEvents, nextReviewSequenceId, hasMore };
    if (input.afterPracticeSequenceId === undefined) {
      return reviews;
    }

    const practice = await loadPracticeHistoryPage(executor, userId, workspaceId, input.afterPracticeSequenceId, input.limit);
    return { ...reviews, ...practice };
  });
}

export async function processSyncReviewHistoryImport(
  workspaceId: string,
  userId: string,
  input: SyncReviewHistoryImportInput,
): Promise<SyncReviewHistoryImportResult> {
  // The whole import is one transaction - a fork conflict at any review event rolls back every one
  // before it - so the review_answered rows it collects are emitted together once it has committed,
  // and an import that fails partway emits nothing. This drain is the request's only post-commit
  // analytics stage, so it has the whole budget to itself.
  return runTransactionReportingReviewAnswers<SyncReviewHistoryImportResult>(
    createPostCommitAnalyticsBudget(),
    null,
    (runInTransaction) => transactionWithWorkspaceScope({ userId, workspaceId }, runInTransaction),
    async (executor) => {
      const replicaId = await ensureWorkspaceReplicaInExecutor(executor, {
        workspaceId,
        userId,
        installationId: input.installationId,
        platform: input.platform,
        appVersion: input.appVersion ?? null,
        osName: input.osName ?? null,
        deviceType: input.deviceType ?? null,
        isAutomation: input.isAutomation === true,
        isTestDistribution: input.isTestDistribution === true,
      });

      return processSyncReviewHistoryImportInExecutor(executor, workspaceId, replicaId, input);
    },
  );
}
