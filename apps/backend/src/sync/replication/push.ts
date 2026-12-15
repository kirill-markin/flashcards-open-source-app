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
import type { DatabaseExecutor } from "../../database";
import { transactionWithWorkspaceScopeReportingContentWrites } from "../../productAnalytics/serverFacts/contentWrites";
import { createPostCommitAnalyticsBudget } from "../../productAnalytics/serverFacts/postCommitBudget";
import { runTransactionReportingReviewAnswers } from "../../productAnalytics/serverFacts/reviewAnswers";
import { upsertDeckSnapshotInExecutor } from "../../decks";
import { normalizeIsoTimestamp } from "../conflicts/lww";
import { ensureWorkspaceReplicaInExecutor } from "../identity/replica";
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
): Promise<Map<string, number | null>> {
  if (operationIds.length === 0) {
    return new Map();
  }

  const result = await executor.query<AppliedOperationRow>(
    [
      "SELECT DISTINCT ON (operation_id) operation_id, resulting_hot_change_id",
      "FROM sync.applied_operations_current",
      "WHERE workspace_id = $1 AND replica_id = $2 AND operation_id = ANY($3::text[])",
      "ORDER BY operation_id ASC, applied_at DESC",
    ].join(" "),
    [workspaceId, replicaId, [...operationIds]],
  );

  return new Map(result.rows.map((row) => [row.operation_id, toNumber(row.resulting_hot_change_id)]));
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

export async function processOperationInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  operation: SyncPushOperation,
  resolveReviewedBy: CurrentUserPublicProfileResolver,
  batch?: Readonly<{
    managedImageRestoreLedger: ManagedImageRestoreLedger;
    hotChangeWriteLock: HotChangeWriteLock;
    onUserCardInserted: (createdAt: string) => void;
  }>,
): Promise<SyncPushOperationResult> {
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
  } else {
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
  workspaceId: string,
  replicaId: string,
  operations: ReadonlyArray<SyncPushOperation>,
  onUserCardInserted: (createdAt: string) => void,
): Promise<ReadonlyArray<SyncPushOperationResult>> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const existingAppliedOperations = await loadExistingAppliedOperations(
    executor,
    workspaceId,
    replicaId,
    operations.map((operation) => operation.operationId),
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
    const existingResultingHotChangeId = existingAppliedOperations.get(operation.operationId);
    if (existingAppliedOperations.has(operation.operationId)) {
      results.push({
        operationId: operation.operationId,
        entityType: operation.entityType,
        entityId: operation.entityId,
        status: "duplicate",
        resultingHotChangeId: existingResultingHotChangeId ?? null,
        error: null,
      });
      continue;
    }

    const result = await processOperationInExecutor(
      executor,
      workspaceId,
      replicaId,
      operation,
      resolveReviewedBy,
      { managedImageRestoreLedger, hotChangeWriteLock, onUserCardInserted },
    );
    if (result.status === "applied" || result.status === "ignored") {
      existingAppliedOperations.set(result.operationId, result.resultingHotChangeId);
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
  // The whole push batch is one transaction, so the review_answered rows its review events collect
  // are emitted together once it has committed, and a batch that fails partway emits nothing.
  //
  // A push reports two producers in sequence - the content writes drain inside the wrapper, then
  // the review answers drain - so both draw on one post-commit analytics budget created here.
  // Separate budgets would sum, which is the whole reason this one is threaded rather than defaulted.
  const analyticsBudget = createPostCommitAnalyticsBudget();
  const operationResults = await runTransactionReportingReviewAnswers<ReadonlyArray<SyncPushOperationResult>>(
    analyticsBudget,
    null,
    (runInTransaction) => transactionWithWorkspaceScopeReportingContentWrites(
      { userId, workspaceId },
      runInTransaction,
      analyticsBudget,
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
        executor, workspaceId, replicaId, input.operations,
        (createdAt) => { createdAts.push(createdAt); },
      );
      await completeCardAdditionOnboardingForSnapshotsInExecutor(executor, createdAts);
      return results;
    },
  );

  return {
    operations: operationResults,
  };
}
