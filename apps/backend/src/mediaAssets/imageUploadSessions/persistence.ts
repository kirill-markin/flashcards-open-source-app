import { transactionWithWorkspaceScopeDeadline, type DatabaseExecutor } from "../../database";
import { HttpError } from "../../shared/errors";
import { lockWorkspaceAccessLifecycleInExecutor } from "../../workspaces/accessLocks";
import type { DirectImageIngestionRequestDeadline } from "../ingestion";
import type { SupportedImageIngestionMimeType } from "../ingestion/imageNormalization";
import type { MediaAsset, TimestampValue } from "../types";

export type ImageUploadSessionScope = Readonly<{
  userId: string;
  workspaceId: string;
  connectionId: string;
}>;

type ImageUploadSessionCompletionScope = ImageUploadSessionScope & Readonly<{
  mcpRequestSha256: string | null;
}>;

export type ImageUploadSessionMetadata = Readonly<{
  sessionId: string;
  mediaAssetId: string;
  operationId: string;
  replicaId: string;
  mimeType: SupportedImageIngestionMimeType;
  sizeBytes: number;
  sha256: string;
  mcpRequestSha256: string | null;
  expiresAt: string;
}>;

type ImageUploadSessionRow = Readonly<{
  media_asset_id: string;
  operation_id: string;
  replica_id: string;
  expected_mime_type: SupportedImageIngestionMimeType;
  expected_size_bytes: number;
  expected_sha256: string;
  mcp_request_sha256: string | null;
  created_at: TimestampValue;
  expired: boolean;
  aborted: boolean;
  stored_mime_type: string | null;
  stored_size_bytes: number | null;
}>;

export function withImageUploadSessionScope<Result>(
  scope: ImageUploadSessionScope,
  deadline: DirectImageIngestionRequestDeadline,
  operation: (executor: DatabaseExecutor) => Promise<Result>,
): Promise<Result> {
  deadline.requestSignal.throwIfAborted();
  return transactionWithWorkspaceScopeDeadline(scope, deadline.requestDeadlineAtMs, async (executor) => {
    await lockWorkspaceAccessLifecycleInExecutor(executor, scope.userId, scope.workspaceId);
    const access = await executor.query<{ allowed: boolean }>(
      "SELECT security.current_workspace_access_allowed($1) AS allowed",
      [scope.workspaceId],
    );
    if (access.rows[0]?.allowed !== true) {
      throw new HttpError(403, "Workspace access is required for image uploads.", "WORKSPACE_ACCESS_DENIED");
    }
    deadline.requestSignal.throwIfAborted();
    return operation(executor);
  });
}

export async function insertImageUploadSessionInExecutor(
  executor: DatabaseExecutor,
  scope: ImageUploadSessionScope,
  metadata: ImageUploadSessionMetadata,
): Promise<void> {
  const result = await executor.query(
    `INSERT INTO content.image_upload_sessions (
       session_id, workspace_id, user_id, connection_id, media_asset_id, operation_id, replica_id,
       expected_mime_type, expected_size_bytes, expected_sha256, expires_at, mcp_request_sha256
     )
     SELECT $1, $2, $3, $4, $5, $6, replicas.replica_id, $8, $9, $10, $11, $12
     FROM sync.workspace_replicas AS replicas
     WHERE replicas.workspace_id = $2 AND replicas.user_id = $3 AND replicas.replica_id = $7`,
    [
      metadata.sessionId, scope.workspaceId, scope.userId, scope.connectionId,
      metadata.mediaAssetId, metadata.operationId, metadata.replicaId,
      metadata.mimeType, metadata.sizeBytes, metadata.sha256, metadata.expiresAt, metadata.mcpRequestSha256,
    ],
  );
  if (result.rowCount !== 1) {
    throw new HttpError(400, "The image upload requires a workspace replica owned by the initiating account.", "MEDIA_ASSET_REPLICA_INVALID");
  }
}

function imageUploadSessionNotFound(): HttpError {
  return new HttpError(404, "Image upload session not found.", "IMAGE_UPLOAD_SESSION_NOT_FOUND");
}

async function readImageUploadSessionInExecutor(
  executor: DatabaseExecutor,
  scope: ImageUploadSessionScope,
  sessionId: string,
): Promise<ImageUploadSessionRow> {
  const result = await executor.query<ImageUploadSessionRow>(
    `SELECT media_asset_id, operation_id, replica_id, expected_mime_type, expected_size_bytes, expected_sha256,
         mcp_request_sha256,
         created_at, expires_at <= clock_timestamp() AS expired, aborted_at IS NOT NULL AS aborted,
         stored_mime_type, stored_size_bytes
     FROM content.image_upload_sessions
     WHERE session_id = $1 AND workspace_id = $2 AND user_id = $3 AND connection_id = $4`,
    [sessionId, scope.workspaceId, scope.userId, scope.connectionId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw imageUploadSessionNotFound();
  }
  return row;
}

export async function readImageUploadSessionForCompletionInExecutor(
  executor: DatabaseExecutor,
  scope: ImageUploadSessionCompletionScope,
  sessionId: string,
): Promise<ImageUploadSessionRow> {
  const session = await readImageUploadSessionInExecutor(executor, scope, sessionId);
  if (session.mcp_request_sha256 !== scope.mcpRequestSha256) {
    throw imageUploadSessionNotFound();
  }
  return session;
}

export function assertImageUploadSessionCanComplete(session: ImageUploadSessionRow): void {
  if (session.aborted) {
    throw new HttpError(409, "Image upload session was aborted. Begin a new session to upload a file.", "IMAGE_UPLOAD_SESSION_ABORTED");
  }
  if (session.expired) {
    throw new HttpError(410, "Image upload session expired. Begin a new session to upload a file.", "IMAGE_UPLOAD_SESSION_EXPIRED");
  }
}

export async function recordCompletedImageUploadSessionInExecutor(
  executor: DatabaseExecutor,
  scope: ImageUploadSessionCompletionScope,
  sessionId: string,
  asset: MediaAsset,
): Promise<void> {
  const result = await executor.query(
    `UPDATE content.image_upload_sessions
     SET completed_at = clock_timestamp(), stored_mime_type = $6, stored_size_bytes = $7
     WHERE session_id = $1 AND workspace_id = $2 AND user_id = $3 AND connection_id = $4 AND media_asset_id = $5
       AND mcp_request_sha256 IS NOT DISTINCT FROM $8
       AND completed_at IS NULL AND aborted_at IS NULL AND expires_at > clock_timestamp()`,
    [
      sessionId, scope.workspaceId, scope.userId, scope.connectionId,
      asset.mediaAssetId, asset.mimeType, asset.sizeBytes, scope.mcpRequestSha256,
    ],
  );
  if (result.rowCount !== 1) {
    const session = await readImageUploadSessionForCompletionInExecutor(executor, scope, sessionId);
    assertImageUploadSessionCanComplete(session);
    throw new Error("Image upload completion could not record its asset in the active session.");
  }
}

export async function abortImageUploadSessionInExecutor(
  executor: DatabaseExecutor,
  scope: ImageUploadSessionScope,
  sessionId: string,
): Promise<void> {
  const result = await executor.query(
    `UPDATE content.image_upload_sessions
     SET aborted_at = clock_timestamp()
     WHERE session_id = $1 AND workspace_id = $2 AND user_id = $3 AND connection_id = $4
       AND completed_at IS NULL AND aborted_at IS NULL`,
    [sessionId, scope.workspaceId, scope.userId, scope.connectionId],
  );
  if (result.rowCount === 1) return;
  const session = await readImageUploadSessionInExecutor(executor, scope, sessionId);
  if (session.aborted) return;
  throw new HttpError(409, "Image upload session already committed its media asset.", "IMAGE_UPLOAD_SESSION_COMPLETED");
}
