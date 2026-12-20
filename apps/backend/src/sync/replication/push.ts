import {
  appendReviewEventSnapshotInExecutor,
  applyCardStatusInExecutor,
  createManagedImageRestoreLedger,
  upsertCardSnapshotInExecutor,
  type ManagedImageRestoreLedger,
} from "../../cards";
import {
  createCurrentUserPublicProfileResolver,
  type CurrentUserPublicProfileResolver,
} from "../../community/reviewActivityFacts";
import { completeCardAdditionOnboardingForSnapshotsInExecutor } from "../../cards/additionOnboarding";
import { deleteMergedGuestDemoInExecutor } from "../../cards/mutations";
import { applySyncedReviewAfterResetInExecutor, loadSyncedReviewCardInExecutor } from "../../cards/review/reviews";
import type { DatabaseExecutor, WorkspaceDatabaseScope } from "../../database";
import { transactionWithWorkspaceScopeReportingContentWrites } from "../../productAnalytics/serverFacts/contentWrites";
import { createPostCommitAnalyticsBudget } from "../../productAnalytics/serverFacts/postCommitBudget";
import { runTransactionWithPostCommitDrain } from "../../productAnalytics/serverFacts/postCommitFactLifecycle";
import { collectPracticeAnswer, emitCollectedPracticeAnswers } from "../../productAnalytics/serverFacts/practiceAnswers";
import { runTransactionReportingReviewAnswers } from "../../productAnalytics/serverFacts/reviewAnswers";
import { HttpError } from "../../shared/errors";
import { processStudyOperation } from "../studyActions/push";
import { upsertDeckSnapshotInExecutor } from "../../decks";
import { normalizeIsoTimestamp } from "../conflicts/lww";
import { ensureWorkspaceReplicaInExecutor } from "../identity/replica";
import { appendPracticeAnswerInExecutor, matchesPracticeAnswerInExecutor } from "../practiceAnswers";
import { upsertReviewDeferralInExecutor } from "../reviewDeferrals";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor, type HotChangeWriteLock } from "./changes";
import { applyWorkspaceSchedulerSettingsSnapshotInExecutor } from "../../scheduling/workspaceSettings";
import type {
  SyncPushInput,
  SyncPushOperation,
} from "../contracts/input";
import {
  toCardMutationMetadata,
  toCardSnapshotInput,
  toDeckMutationMetadata,
  toDeckSnapshotInput,
  toWorkspaceSchedulerSettingsMutationMetadata,
  toWorkspaceSchedulerSettingsSnapshotInput,
} from "../contracts/snapshots";
import type {
  AppliedOperationRow,
  SyncEntityType,
  SyncPushOperationResult,
  SyncPushResult,
} from "../contracts/types";

const mediaAssetSyncWriteRejectedMessage = "media_asset sync writes are not accepted; use the media upload API to create or update media assets.";

function toNumber(value: string | number | null): number | null {
  if (value === null) {
    return null;
  }

  return typeof value === "number" ? value : Number.parseInt(value, 10);
}

async function loadExistingAppliedOperations(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  operationIds: ReadonlyArray<string>,
): Promise<Map<string, AppliedOperationRow>> {
  if (operationIds.length === 0) {
    return new Map();
  }

  // Legacy operations must not reuse a study ID after the bounded receipt expires.
  const result = await executor.query<AppliedOperationRow>(
    `(SELECT DISTINCT ON (operation_id) operation_id, operation_type, entity_type, entity_id,
             client_updated_at, resulting_hot_change_id
      FROM sync.applied_operations_current
      WHERE workspace_id = $1 AND replica_id = $2 AND operation_id = ANY($3::text[])
      ORDER BY operation_id ASC, applied_at DESC)
     UNION ALL
     SELECT action_id::text, 'append', 'study_action', action_id::text, occurred_at, resulting_hot_change_id
     FROM content.study_actions WHERE workspace_id = $1 AND action_id = ANY($4::uuid[])
     UNION ALL
     SELECT undo_operation_id::text, 'append', 'study_undo', action_id::text, client_updated_at, resulting_hot_change_id
     FROM content.study_cancellations WHERE workspace_id = $1 AND undo_operation_id = ANY($4::uuid[])`,
    [workspaceId, replicaId, [...operationIds], operationIds.filter((id) =>
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))],
  );

  return new Map(result.rows.map((row) => [row.operation_id, row]));
}

async function recordAppliedOperation(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  operation: SyncPushOperation,
  resultingHotChangeId: number | null,
): Promise<void> {
  await executor.query(
    [
      "INSERT INTO sync.applied_operations_current",
      "(",
      "workspace_id, replica_id, operation_id, operation_type, entity_type, entity_id, client_updated_at, resulting_hot_change_id, applied_at",
      ")",
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())",
    ].join(" "),
    [
      workspaceId,
      replicaId,
      operation.operationId,
      operation.action,
      operation.entityType,
      operation.entityId,
      normalizeIsoTimestamp(operation.clientUpdatedAt, "clientUpdatedAt"),
      resultingHotChangeId,
    ],
  );
}

function rejectOperation(
  operation: Pick<SyncPushOperation, "operationId" | "entityType" | "entityId">,
  error: string,
): SyncPushOperationResult {
  return {
    operationId: operation.operationId,
    entityType: operation.entityType,
    entityId: operation.entityId,
    status: "rejected",
    resultingHotChangeId: null,
    error,
  };
}

function isPrivateOperation(entityType: SyncEntityType): boolean {
  return entityType === "practice_answer" || entityType === "review_deferral";
}

async function replayAppliedOperation(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  operation: SyncPushOperation,
  receipt: AppliedOperationRow,
): Promise<SyncPushOperationResult> {
  if (receipt.entity_type === "study_action" || receipt.entity_type === "study_undo") {
    return rejectOperation(operation, "operationId belongs to a study operation");
  }
  if (isPrivateOperation(operation.entityType) || isPrivateOperation(receipt.entity_type)) {
    if (receipt.operation_type !== operation.action || receipt.entity_type !== operation.entityType
      || receipt.entity_id !== operation.entityId
      || new Date(receipt.client_updated_at).getTime() !== Date.parse(operation.clientUpdatedAt)) {
      return rejectOperation(operation, "operationId is already in use for a different sync operation");
    }
    if (operation.entityType === "review_deferral") {
      if (operation.entityId !== operation.payload.cardId) {
        return rejectOperation(operation, "review_deferral entityId must match payload.cardId");
      }
      if (Date.parse(operation.payload.deferredUntil) <= Date.parse(operation.clientUpdatedAt)) {
        return rejectOperation(operation, "review_deferral deferredUntil must be after the tap time");
      }
    }
    if (operation.entityType === "practice_answer"
      && !await matchesPracticeAnswerInExecutor(executor, scope, operation.payload)) {
      return rejectOperation(operation, "practice_answer receipt does not match the stored answer");
    }
  }

  // An ignored Later receipt can refer to another operation's change, even after union removed it.
  return {
    operationId: operation.operationId,
    entityType: operation.entityType,
    entityId: operation.entityId,
    status: "duplicate",
    resultingHotChangeId: toNumber(receipt.resulting_hot_change_id),
    error: null,
  };
}

export async function processOperationInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  operation: SyncPushOperation,
  resolveReviewedBy: CurrentUserPublicProfileResolver,
  batch?: Readonly<{
    userId: string;
    receipt: AppliedOperationRow | undefined;
    managedImageRestoreLedger: ManagedImageRestoreLedger;
    hotChangeWriteLock: HotChangeWriteLock;
    onUserCardInserted: (createdAt: string) => void;
  }>,
): Promise<SyncPushOperationResult> {
  if (operation.entityType === "study_action" || operation.entityType === "study_undo") {
    if (!batch) throw new Error("Study operations require an authenticated sync push batch");
    const result = await processStudyOperation({
      executor, lock: batch.hotChangeWriteLock, replicaId,
      operationId: operation.operationId, clientUpdatedAt: operation.clientUpdatedAt,
    }, batch.userId, operation, batch.receipt);
    if (result.status === "applied") {
      await recordAppliedOperation(executor, workspaceId, replicaId, operation, result.resultingHotChangeId);
    }
    return result;
  }
  if (operation.entityType === "practice_answer") {
    if (operation.entityId !== operation.payload.attemptId) {
      return rejectOperation(operation, "practice_answer entityId must match payload.attemptId");
    }
    if (normalizeIsoTimestamp(operation.clientUpdatedAt, "clientUpdatedAt")
      !== normalizeIsoTimestamp(operation.payload.answeredAtClient, "answeredAtClient")) {
      return rejectOperation(operation, "practice_answer clientUpdatedAt must match payload.answeredAtClient");
    }
  }
  if (batch?.receipt !== undefined) {
    return replayAppliedOperation(executor, { userId: batch.userId, workspaceId }, operation, batch.receipt);
  }

  let resultingHotChangeId: number | null = null;
  let status: SyncPushOperationResult["status"] = "applied";

  if (operation.entityType === "card" && operation.action === "delete_guest_demo") {
    const mutation = await deleteMergedGuestDemoInExecutor(executor, workspaceId, operation.entityId, operation.payload, {
      clientUpdatedAt: operation.clientUpdatedAt,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: operation.operationId,
    });
    status = mutation === null ? "ignored" : "applied";
    resultingHotChangeId = mutation?.changeId ?? null;
  } else if (operation.entityType === "card") {
    if (operation.entityId !== operation.payload.cardId) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "card entityId must match payload.cardId",
      };
    }

    const metadata = toCardMutationMetadata({
      clientUpdatedAt: operation.clientUpdatedAt,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: operation.operationId,
    });
    const mutation = operation.statusOnly === true
      ? await applyCardStatusInExecutor(
        executor,
        batch?.hotChangeWriteLock ?? await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId),
        operation.entityId,
        operation.payload.status,
        metadata,
      )
      : await upsertCardSnapshotInExecutor(
        executor,
        workspaceId,
        toCardSnapshotInput(operation.payload),
        metadata,
        {
          contentOnly: operation.contentOnly,
          managedImageRestoreLedger: batch?.managedImageRestoreLedger,
          onUserCardInserted: batch?.onUserCardInserted,
        },
      );
    status = mutation.applied ? "applied" : "ignored";
    resultingHotChangeId = mutation.changeId;
  } else if (operation.entityType === "deck") {
    if (operation.entityId !== operation.payload.deckId) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "deck entityId must match payload.deckId",
      };
    }

    const mutation = await upsertDeckSnapshotInExecutor(
      executor,
      workspaceId,
      toDeckSnapshotInput(operation.payload),
      toDeckMutationMetadata({
        clientUpdatedAt: operation.clientUpdatedAt,
        lastModifiedByReplicaId: replicaId,
        lastOperationId: operation.operationId,
      }),
    );
    status = mutation.applied ? "applied" : "ignored";
    resultingHotChangeId = mutation.changeId;
  } else if (operation.entityType === "workspace_scheduler_settings") {
    if (operation.entityId !== workspaceId) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "workspace_scheduler_settings entityId must match the authenticated workspaceId",
      };
    }

    const mutation = await applyWorkspaceSchedulerSettingsSnapshotInExecutor(
      executor,
      workspaceId,
      toWorkspaceSchedulerSettingsSnapshotInput(operation.payload),
      toWorkspaceSchedulerSettingsMutationMetadata({
        clientUpdatedAt: operation.clientUpdatedAt,
        lastModifiedByReplicaId: replicaId,
        lastOperationId: operation.operationId,
      }),
    );
    status = mutation.applied ? "applied" : "ignored";
    resultingHotChangeId = mutation.changeId;
  } else if (operation.entityType === "media_asset") {
    if (operation.entityId !== operation.payload.mediaAssetId) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "media_asset entityId must match payload.mediaAssetId",
      };
    }

    if (operation.payload.workspaceId !== workspaceId) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "media_asset payload.workspaceId must match the authenticated workspaceId",
      };
    }

    return {
      operationId: operation.operationId,
      entityType: operation.entityType,
      entityId: operation.entityId,
      status: "rejected",
      resultingHotChangeId: null,
      error: mediaAssetSyncWriteRejectedMessage,
    };
  } else if (operation.entityType === "review_deferral") {
    const mutation = await upsertReviewDeferralInExecutor(
      executor,
      batch?.hotChangeWriteLock ?? await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId),
      replicaId,
      operation,
    );
    if (mutation.status === "rejected") {
      return rejectOperation(operation, mutation.error);
    }
    status = mutation.status;
    resultingHotChangeId = mutation.resultingHotChangeId;
  } else if (operation.entityType === "practice_answer") {
    if (batch === undefined) {
      throw new Error("Practice answers require an authenticated sync push batch");
    }
    const mutation = await appendPracticeAnswerInExecutor(
      executor, batch.userId, batch.hotChangeWriteLock, replicaId, operation.payload,
    );
    if (mutation.status === "rejected") {
      return rejectOperation(operation, mutation.error);
    }
    status = mutation.status;
    if (mutation.status === "applied") {
      collectPracticeAnswer(executor, replicaId, operation.payload, mutation.answeredAtServer);
    }
  } else if (operation.entityType === "review_event") {
    if (operation.entityId !== operation.payload.reviewEventId) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "review_event entityId must match payload.reviewEventId",
      };
    }

    const normalizedClientUpdatedAt = normalizeIsoTimestamp(operation.clientUpdatedAt, "clientUpdatedAt");
    const normalizedReviewedAtClient = normalizeIsoTimestamp(operation.payload.reviewedAtClient, "reviewedAtClient");
    if (normalizedClientUpdatedAt !== normalizedReviewedAtClient) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "review_event clientUpdatedAt must match reviewedAtClient",
      };
    }

    const hotChangeWriteLock = batch?.hotChangeWriteLock
      ?? await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
    const card = await loadSyncedReviewCardInExecutor(executor, hotChangeWriteLock, operation.payload.cardId);
    if (card === undefined) {
      return {
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "rejected",
        resultingHotChangeId: null,
        error: "review_event payload.cardId must reference an existing card",
      };
    }

    // appendReviewEventSnapshotInExecutor stamps immutable reviewed_by_user_id from
    // the authenticated syncing user (the request scope, not mutable replica labels)
    // and upserts the public activity fact in this same operation transaction.
    const mutation = await appendReviewEventSnapshotInExecutor(
      executor,
      workspaceId,
      {
        reviewEventId: operation.payload.reviewEventId,
        workspaceId,
        cardId: operation.payload.cardId,
        replicaId,
        clientEventId: operation.payload.clientEventId,
        rating: operation.payload.rating,
        reviewedAtClient: normalizedReviewedAtClient,
        reviewedAtServer: new Date().toISOString(),
        reviewedTimeZone: operation.payload.reviewedTimeZone,
      },
      operation.operationId,
      resolveReviewedBy,
      // The reviewedAtServer field above is this request's own new Date(); a push payload carries no
      // server timestamp of its own.
      "server_stamped",
    );
    status = mutation.applied ? "applied" : "ignored";
    if (mutation.applied) {
      resultingHotChangeId = await applySyncedReviewAfterResetInExecutor(
        executor, workspaceId, hotChangeWriteLock, card,
        { rating: operation.payload.rating, reviewedAtClient: normalizedReviewedAtClient, replicaId, operationId: operation.operationId },
      );
    }
  } else {
    throw new Error(`Unsupported sync push operation: ${JSON.stringify(operation satisfies never)}`);
  }

  await recordAppliedOperation(executor, workspaceId, replicaId, operation, resultingHotChangeId);

  return {
    operationId: operation.operationId,
    entityType: operation.entityType,
    entityId: operation.entityId,
    status,
    resultingHotChangeId,
    error: null,
  };
}

export async function processSyncPushOperationsInExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  replicaId: string,
  operations: ReadonlyArray<SyncPushInput["operations"][number]>,
  onUserCardInserted: (createdAt: string) => void,
): Promise<ReadonlyArray<SyncPushOperationResult>> {
  const { workspaceId, userId } = scope;
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const existingAppliedOperations = await loadExistingAppliedOperations(
    executor,
    workspaceId,
    replicaId,
    operations.flatMap((operation) => "validationError" in operation ? [] : [operation.operationId]),
  );
  // Resolve the syncing user's public profile at most once for the whole push batch;
  // the resolver stays lazy, so a push with no applied review event never creates one.
  const resolveReviewedBy = createCurrentUserPublicProfileResolver(executor);
  // One ledger for the whole batch. A client queues one snapshot per action and coalesces nothing,
  // so two ratings of the same card in one offline session arrive here as two operations carrying
  // the same stale text; the second must not read the first one's merge as the device catching up.
  const managedImageRestoreLedger = createManagedImageRestoreLedger();
  const results: Array<SyncPushOperationResult> = [];

  for (const operation of operations) {
    if ("validationError" in operation) {
      results.push(rejectOperation(operation, operation.validationError));
      continue;
    }

    const receipt = existingAppliedOperations.get(operation.operationId);
    let result: SyncPushOperationResult;
    try {
      result = await processOperationInExecutor(
        executor, workspaceId, replicaId, operation, resolveReviewedBy,
        { userId, receipt, managedImageRestoreLedger, hotChangeWriteLock, onUserCardInserted },
      );
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== "SYNC_CARD_MISSING") throw error;
      result = rejectOperation(operation, error.message);
    }
    if (receipt === undefined && result.status !== "rejected") {
      existingAppliedOperations.set(result.operationId, {
        operation_id: operation.operationId,
        operation_type: operation.action,
        entity_type: operation.entityType,
        entity_id: operation.entityId,
        client_updated_at: operation.clientUpdatedAt,
        resulting_hot_change_id: result.resultingHotChangeId,
      });
    }
    results.push(result);
  }

  return results;
}

export async function processSyncPush(
  workspaceId: string,
  userId: string,
  input: SyncPushInput,
): Promise<SyncPushResult> {
  const scope = { userId, workspaceId };
  // All three producers share one post-commit deadline. Preserve priority for existing facts.
  const analyticsBudget = createPostCommitAnalyticsBudget();
  const operationResults = await runTransactionWithPostCommitDrain<ReadonlyArray<SyncPushOperationResult>>(
    (runInTransaction) => runTransactionReportingReviewAnswers(
      analyticsBudget,
      null,
      (body) => transactionWithWorkspaceScopeReportingContentWrites(scope, body, analyticsBudget),
      runInTransaction,
    ),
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

      const createdAts: Array<string> = [];
      const results = await processSyncPushOperationsInExecutor(
        executor, scope, replicaId, input.operations,
        (createdAt) => { createdAts.push(createdAt); },
      );
      await completeCardAdditionOnboardingForSnapshotsInExecutor(executor, createdAts);
      return results;
    },
    ({ executor }) => emitCollectedPracticeAnswers(executor, scope, analyticsBudget),
  );

  return {
    operations: operationResults,
  };
}
