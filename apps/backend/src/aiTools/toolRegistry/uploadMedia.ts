import { randomUUID } from "node:crypto";
import { z } from "zod";
import { runDatabaseOperationsWithDeadline } from "../../database";
import { resolveAmbientDatabaseCallDeadline } from "../../database/core";
import type { DirectMediaAssetApplyHook } from "../../mediaAssets";
import {
  abortImageUploadSession,
  beginImageUploadSession,
  completeImageUploadSession,
  type BeginImageUploadSessionResult,
  type CompleteImageUploadSessionResult,
  type ImageUploadSessionScope,
} from "../../mediaAssets/imageUploadSessions";
import { ingestImageMediaAssetWithRequestDeadline } from "../../mediaAssets/ingestion";
import {
  createDirectImageIngestionDeadlineError,
  createDirectImageIngestionRequestDeadline,
  matchesLocalMediaDatabaseDeadlineExpiry,
  type DirectImageIngestionRequestDeadline,
} from "../../mediaAssets/ingestion/deadline";
import { fetchRemoteImageBytes } from "../../mediaAssets/ingestion/remoteImage";
import type { BackendObservationScope } from "../../observability/sentry/events";
import {
  directImageIngestionMinimumAcquisitionBudgetMs,
  directImageIngestionRequestBudgetMs,
} from "../../server/mediaRequests/directImageIngestionRequestTiming";
import { HttpError } from "../../shared/errors";

export const UPLOAD_MEDIA_TOOL_NAME = "upload_media";

const sourceUrl = z.string().min(1).max(8192).meta({ minLength: undefined, maxLength: undefined });
const sessionId = z.guid().meta({ pattern: undefined });
const begin = z.strictObject({
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().positive().meta({ maximum: undefined }),
  sha256: z.string().toLowerCase().regex(/^[0-9a-f]{64}$/),
});

export const uploadMediaSourceArguments = {
  url: sourceUrl.optional().describe("Public HTTPS image source."),
  file: z.strictObject({
    download_url: sourceUrl,
    file_id: z.string().min(1).meta({ minLength: undefined }),
    mime_type: z.string().optional(),
    file_name: z.string().optional(),
  }).optional().describe("ChatGPT file reference."),
  begin: begin.optional().describe("Request a signed PUT."),
  complete: sessionId.optional().describe("Session ID after PUT."),
  abort: sessionId.optional().describe("Unused session ID."),
  attachmentPath: z.string().startsWith("/files/").optional().describe("Image attachment path in this conversation."),
};

type UploadMediaSourceFields = z.output<z.ZodObject<typeof uploadMediaSourceArguments>>;
export type UploadMediaOperation =
  | Readonly<{ kind: "url"; url: string }>
  | Readonly<{ kind: "attachment"; path: string }>
  | Readonly<{ kind: "begin"; input: z.output<typeof begin>; mcpRequestSha256?: string }>
  | Readonly<{ kind: "complete"; sessionId: string; mcpRequestSha256?: string }>
  | Readonly<{ kind: "abort"; sessionId: string }>;

export function readUploadMediaOperation(input: UploadMediaSourceFields): UploadMediaOperation {
  const { url, file, begin, complete, abort, attachmentPath } = input;
  const supplied = [url, file, begin, complete, abort, attachmentPath].filter((value) => value !== undefined);
  if (supplied.length !== 1) {
    throw new HttpError(400, "Provide exactly one source or signed upload phase.", "UPLOAD_MEDIA_ARGUMENTS_INVALID");
  }
  if (begin !== undefined) return { kind: "begin", input: begin };
  if (complete !== undefined) return { kind: "complete", sessionId: complete };
  if (abort !== undefined) return { kind: "abort", sessionId: abort };
  if (attachmentPath !== undefined) return { kind: "attachment", path: attachmentPath };
  if (file !== undefined) return { kind: "url", url: file.download_url };
  if (url !== undefined) return { kind: "url", url };
  throw new Error("Missing validated image source.");
}

export type UploadMediaResult =
  | CompleteImageUploadSessionResult
  | BeginImageUploadSessionResult
  | Awaited<ReturnType<typeof abortImageUploadSession>>;

export type UploadMediaRequestTiming = Readonly<{
  deadlineAtMs: number;
  getRemainingInvocationTimeMs: () => number;
}>;

type UploadMediaRuntime = UploadMediaRequestTiming & Readonly<{
  signal: AbortSignal;
  observationScope: (scope: ImageUploadSessionScope) => BackendObservationScope;
  resolveReplicaId: (scope: ImageUploadSessionScope, deadlineAtMs: number, signal: AbortSignal) => Promise<string>;
  loadAttachment?: (path: string, signal: AbortSignal) => Promise<Buffer>;
  assertActive?: (deadlineAtMs: number) => Promise<void>;
  onApply?: (scope: ImageUploadSessionScope, ...args: Parameters<DirectMediaAssetApplyHook>) => Promise<void>;
}>;

function createUploadDeadline(
  runtime: UploadMediaRuntime,
  requestDeadlineAtMs: number,
): DirectImageIngestionRequestDeadline {
  const deadline = createDirectImageIngestionRequestDeadline({
    requestDeadlineAtMs,
    preprocessingDeadlineAtMs: requestDeadlineAtMs - directImageIngestionMinimumAcquisitionBudgetMs,
    getRemainingInvocationTimeMs: runtime.getRemainingInvocationTimeMs,
  });
  return {
    ...deadline,
    requestSignal: AbortSignal.any([runtime.signal, deadline.requestSignal]),
    preprocessingSignal: AbortSignal.any([runtime.signal, deadline.preprocessingSignal]),
  };
}

function assertUploadBudget(deadlineAtMs: number, signal: AbortSignal, phase: string): void {
  signal.throwIfAborted();
  if (Date.now() >= deadlineAtMs) throw createDirectImageIngestionDeadlineError(phase);
}

async function runUploadDatabaseStep<Result>(
  deadlineAtMs: number,
  signal: AbortSignal,
  phase: string,
  work: () => Promise<Result>,
): Promise<Result> {
  const parentDeadlineAtMs = resolveAmbientDatabaseCallDeadline();
  try {
    return await runDatabaseOperationsWithDeadline(deadlineAtMs, work);
  } catch (error) {
    if (!matchesLocalMediaDatabaseDeadlineExpiry(error, deadlineAtMs, parentDeadlineAtMs)) {
      throw error;
    }
    signal.throwIfAborted();
    throw createDirectImageIngestionDeadlineError(phase);
  }
}

async function importImage(
  scope: ImageUploadSessionScope,
  operation: Extract<UploadMediaOperation, { kind: "url" | "attachment" }>,
  runtime: UploadMediaRuntime,
): Promise<CompleteImageUploadSessionResult> {
  const deadline = createUploadDeadline(runtime, runtime.deadlineAtMs);
  const sourceDeadline = deadline.preprocessingDeadlineAtMs;
  const signal = deadline.preprocessingSignal;
  try {
    assertUploadBudget(sourceDeadline, signal, "before_source_read");
    const { assertActive, loadAttachment } = runtime;
    if (assertActive !== undefined) {
      await runUploadDatabaseStep(sourceDeadline, runtime.signal, "claim_read", () => assertActive(sourceDeadline));
      assertUploadBudget(sourceDeadline, signal, "before_source_read");
    }
    let bytes: Buffer;
    if (operation.kind === "attachment") {
      if (loadAttachment === undefined) {
        throw new HttpError(400, "Conversation attachments are available in Nibomo chat.", "UPLOAD_MEDIA_ARGUMENTS_INVALID");
      }
      bytes = await runUploadDatabaseStep(sourceDeadline, runtime.signal, "attachment_read", () =>
        loadAttachment(operation.path, signal));
    } else {
      bytes = await fetchRemoteImageBytes(operation.url, sourceDeadline, signal);
    }

    assertUploadBudget(sourceDeadline, signal, "before_replica");
    const replicaId = await runUploadDatabaseStep(sourceDeadline, runtime.signal, "replica_resolution", () =>
      runtime.resolveReplicaId(scope, sourceDeadline, signal));
    assertUploadBudget(sourceDeadline, signal, "before_ingestion");
    // The source read uses the wider worker budget. Once bytes are local, keep the direct writer's time bounds.
    const now = Date.now();
    const ingestionDeadline = createUploadDeadline(
      runtime,
      Math.min(deadline.requestDeadlineAtMs, now + directImageIngestionRequestBudgetMs),
    );
    try {
      const timestamp = new Date(now).toISOString();
      const { mediaAsset } = await ingestImageMediaAssetWithRequestDeadline({
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        imageBytes: bytes,
        observationScope: runtime.observationScope(scope),
        metadata: {
          mediaAssetId: randomUUID(),
          sourceUrl: null,
          createdAt: timestamp,
          clientUpdatedAt: timestamp,
          lastModifiedByReplicaId: replicaId,
          lastOperationId: randomUUID(),
        },
        onApply: async (executor, asset) => {
          assertUploadBudget(ingestionDeadline.requestDeadlineAtMs, ingestionDeadline.requestSignal, "before_apply");
          await runtime.onApply?.(scope, executor, asset);
          ingestionDeadline.requestSignal.throwIfAborted();
        },
      }, ingestionDeadline);
      return {
        mediaAssetId: mediaAsset.mediaAssetId,
        mimeType: mediaAsset.mimeType,
        sizeBytes: mediaAsset.sizeBytes,
      };
    } finally {
      ingestionDeadline.dispose();
    }
  } finally {
    deadline.dispose();
  }
}

export async function executeUploadMedia(
  resolveScope: () => Promise<ImageUploadSessionScope>,
  operation: UploadMediaOperation,
  runtime: UploadMediaRuntime,
): Promise<UploadMediaResult> {
  const importsImage = operation.kind === "url" || operation.kind === "attachment";
  const operationDeadlineAtMs = importsImage
    ? runtime.deadlineAtMs
    : Math.min(runtime.deadlineAtMs, Date.now() + directImageIngestionRequestBudgetMs);
  assertUploadBudget(operationDeadlineAtMs, runtime.signal, "before_workspace_resolution");
  const scope = await runUploadDatabaseStep(
    operationDeadlineAtMs, runtime.signal, "workspace_resolution", resolveScope,
  );

  if (importsImage) {
    return importImage(scope, operation, runtime);
  }

  const deadline = createUploadDeadline(runtime, operationDeadlineAtMs);
  const request = { ...scope, requestDeadline: deadline };
  try {
    assertUploadBudget(deadline.requestDeadlineAtMs, deadline.requestSignal, "before_upload_session");
    if (operation.kind === "begin") {
      const replicaId = await runUploadDatabaseStep(
        deadline.requestDeadlineAtMs, runtime.signal, "replica_resolution",
        () => runtime.resolveReplicaId(scope, deadline.requestDeadlineAtMs, deadline.requestSignal),
      );
      assertUploadBudget(deadline.requestDeadlineAtMs, deadline.requestSignal, "before_upload_session");
      return await beginImageUploadSession({
        ...request,
        ...operation.input,
        mcpRequestSha256: operation.mcpRequestSha256,
        lastModifiedByReplicaId: replicaId,
        observationScope: runtime.observationScope(scope),
      });
    }
    if (operation.kind === "abort") {
      return await abortImageUploadSession({ ...request, sessionId: operation.sessionId });
    }
    return await completeImageUploadSession({
      ...request,
      sessionId: operation.sessionId,
      mcpRequestSha256: operation.mcpRequestSha256,
      observationScope: runtime.observationScope(scope),
    });
  } finally {
    deadline.dispose();
  }
}
