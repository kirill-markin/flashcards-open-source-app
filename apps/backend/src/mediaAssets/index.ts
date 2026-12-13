import {
  queryWithWorkspaceScopeReadOnly,
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeDeadline,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
} from "../database";
import { unsafeTransactionWithDeadline } from "../database/unsafe";
import { HttpError } from "../shared/errors";
import { findSyncConflictWorkspaceIdInExecutor } from "../sync/conflicts/fork";
import {
  applyDirectMediaBlobWriterScopeInExecutor,
  fenceDirectMediaBlobWriterAttemptApplyWithOwnerInExecutor,
  finishDirectMediaBlobWriterAttemptApplyWithOwnerInExecutor,
  mediaBlobCleanupDelayMs,
  MediaBlobLifecycleBusyError,
  MediaBlobWriterFenceError,
  transactionWithDirectMediaBlobWriterApplyDeadline,
  type DirectMediaBlobWriterAttemptExactInput,
  type DirectMediaBlobWriterAttemptFenceStatus,
  type DirectMediaBlobWriterAttemptFinishStatus,
} from "./blobLifecycle";
import {
  assertMediaBlobMatchesMetadata,
  findMediaAssetRowForUpdateInExecutor,
  findMediaBlobRowBySha256InExecutor,
  LIVE_MEDIA_ASSET_LOOKUP_SQL,
  MEDIA_ASSET_COLUMNS,
  MEDIA_ASSET_JOIN_CLAUSE,
  mapMediaAssetRow,
  mapMediaAssetWithBlobRow,
  mapMediaBlobRow,
  normalizeMediaAssetSnapshotInput,
  toIsoString,
  upsertMediaAssetSnapshotInExecutor,
  upsertMediaAssetSnapshotWithBlobNormalizationInExecutor,
} from "./persistence";
import {
  imageJpegCardMediaBlobMimeType,
  imageJpegCardMediaBlobNormalizationVersion,
} from "./types";
import { assertReplicaBelongsToWorkspaceInExecutor } from "./workspaceReplicas";
import type {
  CompleteMediaAssetUploadInput,
  MediaAsset,
  MediaAssetWithBlob,
  MediaAssetMutationMetadata,
  MediaAssetMutationResult,
  MediaAssetRow,
  MediaAssetSnapshotInput,
  MediaAssetImageIngestionMetadataInput,
  NormalizedImageMediaAssetInput,
} from "./types";

export {
  MEDIA_ASSET_COLUMNS,
  MEDIA_ASSET_JOIN_CLAUSE,
  mapMediaAssetRow,
  mapMediaBlobRow,
  upsertMediaAssetSnapshotInExecutor,
};

type ExistingMediaAssetIntentRow = Readonly<{
  ok: number;
}>;

export async function assertMediaAssetUploadIntentAvailableForWorkspace(
  userId: string,
  workspaceId: string,
  mediaAssetId: string,
): Promise<void> {
  const result = await queryWithWorkspaceScopeReadOnly<ExistingMediaAssetIntentRow>(
    { userId, workspaceId },
    [
      "SELECT 1 AS ok",
      "FROM content.media_assets",
      "WHERE workspace_id = $1",
      "AND media_asset_id = $2",
      "LIMIT 1",
    ].join(" "),
    [workspaceId, mediaAssetId],
  );

  const existingRow = result.rows[0];
  if (existingRow === undefined) {
    return;
  }

  throw new HttpError(
    409,
    [
      "Media asset is already registered; create a new mediaAssetId before requesting another upload session.",
      `workspaceId=${workspaceId}`,
      `mediaAssetId=${mediaAssetId}`,
    ].join(" "),
    "MEDIA_ASSET_ALREADY_REGISTERED",
  );
}

export async function completeMediaAssetUploadForWorkspace(
  userId: string,
  workspaceId: string,
  input: CompleteMediaAssetUploadInput,
): Promise<MediaAssetMutationResult> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    await assertReplicaBelongsToWorkspaceInExecutor(executor, workspaceId, input.lastModifiedByReplicaId);
    const result = await upsertMediaAssetSnapshotInExecutor(
      executor,
      workspaceId,
      toLiveMediaAssetSnapshotInput(input),
      toMediaAssetMutationMetadata(input),
    );

    return {
      mediaAsset: result.mediaAsset,
      applied: result.applied,
    };
  });
}

function toLiveMediaAssetSnapshotInput(
  input: CompleteMediaAssetUploadInput,
): MediaAssetSnapshotInput {
  return {
    mediaAssetId: input.mediaAssetId,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    sourceUrl: input.sourceUrl,
    createdAt: input.createdAt,
    deletedAt: null,
  };
}

function toMediaAssetMutationMetadata(
  input: CompleteMediaAssetUploadInput,
): MediaAssetMutationMetadata {
  return {
    clientUpdatedAt: input.clientUpdatedAt,
    lastModifiedByReplicaId: input.lastModifiedByReplicaId,
    lastOperationId: input.lastOperationId,
  };
}

export async function assertImageMediaAssetIngestionPreconditionsForWorkspace(
  userId: string,
  workspaceId: string,
  input: MediaAssetImageIngestionMetadataInput,
  deadlineAtMs: number,
): Promise<void> {
  await transactionWithWorkspaceScopeDeadline({ userId, workspaceId }, deadlineAtMs, async (executor) => {
    await assertReplicaBelongsToWorkspaceInExecutor(executor, workspaceId, input.lastModifiedByReplicaId);
  });
}

export async function assertExistingMediaBlobMatchesForWorkspace(
  userId: string,
  workspaceId: string,
  input: CompleteMediaAssetUploadInput,
  deadlineAtMs: number,
): Promise<void> {
  const normalizedInput = normalizeMediaAssetSnapshotInput(toLiveMediaAssetSnapshotInput(input));
  await unsafeTransactionWithDeadline(deadlineAtMs, async (executor) => {
    await applyDirectMediaBlobWriterScopeInExecutor(executor, { userId, workspaceId });
    const row = await findMediaBlobRowBySha256InExecutor(executor, normalizedInput.sha256);
    if (row !== null) {
      assertMediaBlobMatchesMetadata(row, normalizedInput);
    }
  });
}

export async function createImageNormalizedMediaAssetForWorkspace(
  userId: string,
  workspaceId: string,
  input: NormalizedImageMediaAssetInput,
): Promise<MediaAssetMutationResult> {
  const uploadInput = { ...input, mimeType: imageJpegCardMediaBlobMimeType };
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    await assertReplicaBelongsToWorkspaceInExecutor(executor, workspaceId, input.lastModifiedByReplicaId);
    const result = await upsertMediaAssetSnapshotWithBlobNormalizationInExecutor(
      executor,
      workspaceId,
      toLiveMediaAssetSnapshotInput(uploadInput),
      toMediaAssetMutationMetadata(uploadInput),
      imageJpegCardMediaBlobNormalizationVersion,
    );

    return {
      mediaAsset: result.mediaAsset,
      applied: result.applied,
    };
  });
}

type DirectWriterApplyStatus =
  | DirectMediaBlobWriterAttemptFenceStatus
  | DirectMediaBlobWriterAttemptFinishStatus;

export type DirectMediaAssetApplyHook = (executor: DatabaseExecutor, mediaAsset: MediaAsset) => Promise<void>;

export class DirectMediaAssetReplayUnconfirmedError extends HttpError {
  constructor() {
    super(
      409,
      "Could not confirm that this upload operation applied to the media asset.",
      "MEDIA_ASSET_ID_CONFLICT",
    );
    this.name = "DirectMediaAssetReplayUnconfirmedError";
  }
}

async function loadReplayedDirectMediaAssetInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: CompleteMediaAssetUploadInput,
  status: "already_applied" | "live_applied" | "referenced" | "peer_conflict",
): Promise<MediaAssetMutationResult> {
  const row = await findMediaAssetRowForUpdateInExecutor(
    executor,
    workspaceId,
    input.mediaAssetId,
  );
  if (row === null) {
    if (status === "referenced") throw new DirectMediaAssetReplayUnconfirmedError();
    const conflictWorkspaceId = await findSyncConflictWorkspaceIdInExecutor(
      executor,
      { entityType: "media_asset", entityId: input.mediaAssetId },
    );
    if (status !== "peer_conflict" || conflictWorkspaceId === null) {
      throw new MediaBlobWriterFenceError("direct_terminal_asset");
    }
    throw new HttpError(
      409,
      "mediaAssetId conflicts with an existing media asset.",
      "MEDIA_ASSET_ID_CONFLICT",
    );
  }
  const matchesFileMetadata = row.sha256 === input.sha256
    && row.mime_type === input.mimeType
    && Number(row.size_bytes) === input.sizeBytes;
  // A referenced blob can belong to a prior operation on the same asset.
  if (status === "referenced" && (
    !matchesFileMetadata
    || row.deleted_at !== null
    || row.last_operation_id !== input.lastOperationId
    || row.last_modified_by_replica_id !== input.lastModifiedByReplicaId
    || toIsoString(row.client_updated_at) !== toIsoString(input.clientUpdatedAt)
    || toIsoString(row.created_at) !== toIsoString(input.createdAt)
    || row.source_url !== input.sourceUrl
  )) {
    throw new DirectMediaAssetReplayUnconfirmedError();
  }
  if (!matchesFileMetadata) {
    throw new HttpError(
      409,
      "mediaAssetId is already registered with different file metadata.",
      "MEDIA_ASSET_ID_CONFLICT",
    );
  }
  return { mediaAsset: mapMediaAssetRow(row), applied: false };
}

export async function applyMediaAssetWithDirectWriterForWorkspace(
  userId: string,
  workspaceId: string,
  input: CompleteMediaAssetUploadInput,
  writer: DirectMediaBlobWriterAttemptExactInput,
  operationDeadlineAt: string,
  onApply?: DirectMediaAssetApplyHook,
): Promise<MediaAssetMutationResult> {
  if (workspaceId !== writer.workspaceId) {
    throw new MediaBlobWriterFenceError("direct_apply_scope");
  }
  return transactionWithDirectMediaBlobWriterApplyDeadline(
    writer,
    operationDeadlineAt,
    async (executor, snapshot, exactOperationDeadlineAt) => {
      const scope = await executor.query<{ matches: boolean }>(
        "SELECT security.current_user_id() = auth.canonical_account_id($1) AS matches",
        [userId],
      );
      if (scope.rows[0]?.matches !== true) {
        throw new MediaBlobWriterFenceError("direct_apply_scope");
      }
      const fence = await fenceDirectMediaBlobWriterAttemptApplyWithOwnerInExecutor(
        executor,
        snapshot,
        mediaBlobCleanupDelayMs,
        exactOperationDeadlineAt,
      );
      const terminalReplay = fence === "already_applied" || fence === "live_applied"
        || fence === "referenced" || fence === "peer_conflict";
      if (fence !== "ready" && !terminalReplay) {
        throwDirectWriterAttemptStatus(fence);
      }
      if (terminalReplay) {
        return loadReplayedDirectMediaAssetInExecutor(
          executor,
          workspaceId,
          input,
          fence,
        );
      }
      const result = await upsertMediaAssetSnapshotWithBlobNormalizationInExecutor(
        executor,
        workspaceId,
        toLiveMediaAssetSnapshotInput(input),
        toMediaAssetMutationMetadata(input),
        snapshot.normalizationVersion,
      );
      const finish = await finishDirectMediaBlobWriterAttemptApplyWithOwnerInExecutor(
        executor,
        snapshot,
        mediaBlobCleanupDelayMs,
        exactOperationDeadlineAt,
      );
      if (
        finish === "already_applied"
        || finish === "referenced"
        || finish === "peer_conflict"
      ) {
        return loadReplayedDirectMediaAssetInExecutor(
          executor,
          workspaceId,
          input,
          finish,
        );
      }
      if (finish !== "live_applied") throwDirectWriterAttemptStatus(finish);
      // The upload receipt and the published asset must commit together.
      await onApply?.(executor, result.mediaAsset);
      return { mediaAsset: result.mediaAsset, applied: true };
    },
  );
}

function throwDirectWriterAttemptStatus(
  status: DirectWriterApplyStatus,
): never {
  if (status === "cleanup_claimed") throw new MediaBlobLifecycleBusyError();
  if (status === "access_denied") {
    throw new HttpError(
      403, "Workspace access changed during media ingestion.", "WORKSPACE_ACCESS_DENIED",
    );
  }
  if (status === "replica_mismatch") {
    throw new HttpError(
      400,
      "lastModifiedByReplicaId must reference a workspace replica accessible to the authenticated user.",
      "MEDIA_ASSET_REPLICA_INVALID",
    );
  }
  if (status === "ready") {
    throw new MediaBlobWriterFenceError(`direct_attempt_${status}`);
  }
  throw new HttpError(
    409,
    `Media ingestion conflicts with its current writer state. status=${status}`,
    "MEDIA_ASSET_ID_CONFLICT",
  );
}

export async function replayDirectMediaAssetForWorkspace(
  userId: string,
  workspaceId: string,
  input: CompleteMediaAssetUploadInput,
  status: "already_applied" | "live_applied" | "referenced" | "peer_conflict",
  requestDeadlineAtMs: number,
): Promise<MediaAssetMutationResult> {
  return unsafeTransactionWithDeadline(requestDeadlineAtMs, async (executor) => {
    await applyDirectMediaBlobWriterScopeInExecutor(executor, { userId, workspaceId });
    return loadReplayedDirectMediaAssetInExecutor(executor, workspaceId, input, status);
  });
}

export async function loadMediaAssetForWorkspace(
  userId: string,
  workspaceId: string,
  mediaAssetId: string,
): Promise<MediaAsset> {
  const result = await queryWithWorkspaceScopeReadOnly<MediaAssetRow>(
    { userId, workspaceId },
    `${LIVE_MEDIA_ASSET_LOOKUP_SQL} AND media_assets.media_asset_id = $2 LIMIT 1`,
    [workspaceId, mediaAssetId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, "Media asset not found.", "MEDIA_ASSET_NOT_FOUND");
  }

  return mapMediaAssetRow(row);
}

export async function loadMediaAssetWithBlobForWorkspace(
  userId: string,
  workspaceId: string,
  mediaAssetId: string,
): Promise<MediaAssetWithBlob> {
  const result = await queryWithWorkspaceScopeReadOnly<MediaAssetRow>(
    { userId, workspaceId },
    `${LIVE_MEDIA_ASSET_LOOKUP_SQL} AND media_assets.media_asset_id = $2 LIMIT 1`,
    [workspaceId, mediaAssetId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, "Media asset not found.", "MEDIA_ASSET_NOT_FOUND");
  }

  return mapMediaAssetWithBlobRow(row);
}
