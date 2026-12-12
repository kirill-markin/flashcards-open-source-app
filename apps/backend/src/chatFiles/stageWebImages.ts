import { createHash } from "node:crypto";
import {
  assertActiveChatRunClaimWithExecutor,
  InactiveChatRunClaimError,
  type ChatRunClaimFenceParams,
} from "../chat/runs/claimFence";
import { maximumWorkFiles } from "../chatSandbox/contract";
import { isDatabaseDeadlineExpiry, transactionWithWorkspaceScopeDeadline } from "../database";
import { unsafeRunDatabaseOperationsWithIndependentDeadline } from "../database/unsafe";
import { writeCloudWatchRecord } from "../observability/cloudWatch";
import type { BackendObservationScope } from "../observability/sentry";
import { logOrphanedChatFileUploads } from "./attachments";
import { enqueueFailedChatFileCopies } from "./cleanup";
import { findChatFilePathConflict } from "./paths";
import {
  insertChatWorkFileWithExecutor,
  listChatSessionFilesWithExecutor,
  lockChatSessionWithExecutor,
  type ChatSessionFile,
  type InsertChatWorkFileParams,
} from "./repository";
import { ChatFileStorageError, putChatFileObject } from "./storage";
import {
  downloadWebImage,
  WebImageDownloadError,
  type WebImageDownloadFailure,
} from "./webImageDownload";
import { createChatFileWriteSlots } from "./writeSlots";

const uploadBudgetMs = 15_000;
const cleanupReserveMs = 5_000;
const maximumStagedSessionWorkBytes = 512 * 1024 * 1024;

export type WebImageCandidate = Readonly<{
  imageUrl: string;
  sourcePageUrl: string;
}>;

export type StageWebImagesInput = Readonly<{
  candidates: ReadonlyArray<WebImageCandidate>;
  maxStagedImages?: number;
  operationId: string;
  claim: ChatRunClaimFenceParams;
  deadlineAtMs: number;
  signal: AbortSignal | null;
  observationScope: BackendObservationScope;
}>;

type StageWebImageFailure = WebImageDownloadFailure | StagedWorkFileRejectedError["reason"]
  | "inactive_claim" | "storage_failed" | "staging_failed";

export type StageWebImageOutcome =
  | Readonly<{ status: "staged"; candidate: WebImageCandidate; path: string }>
  | Readonly<{ status: "failed"; candidate: WebImageCandidate; reason: StageWebImageFailure; message: string }>;

class StagedWorkFileRejectedError extends Error {
  public constructor(public readonly reason: "work_file_limit" | "work_file_path_conflict", message: string) {
    super(message);
    this.name = "StagedWorkFileRejectedError";
  }
}

type StagedWebImageFile = Pick<ChatSessionFile, "path" | "s3Key">;

function findStagedWebImage(
  files: ReadonlyArray<ChatSessionFile>,
  candidatePath: string,
): ChatSessionFile | undefined {
  return files.find((file) => file.origin === "work" && file.path === candidatePath);
}

async function readStagedWebImage(
  input: StageWebImagesInput,
  candidatePath: string,
): Promise<ChatSessionFile | undefined> {
  const { claim, signal, deadlineAtMs } = input;
  signal?.throwIfAborted();
  return transactionWithWorkspaceScopeDeadline(claim, deadlineAtMs, async (executor) => {
    await assertActiveChatRunClaimWithExecutor(executor, claim);
    const files = await listChatSessionFilesWithExecutor(executor, claim, claim.sessionId);
    signal?.throwIfAborted();
    return findStagedWebImage(files, candidatePath);
  });
}

async function enqueueUnpublishedWebImage(
  input: StageWebImagesInput,
  upload: Readonly<{ s3Key: string }>,
  reason: "upload_failed" | "write_failed",
): Promise<void> {
  try {
    const cleanupDeadlineAtMs = Math.min(input.deadlineAtMs, Date.now() + cleanupReserveMs);
    await unsafeRunDatabaseOperationsWithIndependentDeadline(cleanupDeadlineAtMs, () =>
      enqueueFailedChatFileCopies([upload.s3Key], input.observationScope));
  } catch (error) {
    logOrphanedChatFileUploads(input.observationScope, [upload], reason, error);
  }
}

async function publishStagedWebImage(
  input: StageWebImagesInput,
  publicationDeadlineAtMs: number,
  candidatePath: string,
  upload: InsertChatWorkFileParams,
): Promise<StagedWebImageFile> {
  const { claim, signal } = input;
  let readyToCommit = false;
  try {
    return await transactionWithWorkspaceScopeDeadline(claim, publicationDeadlineAtMs, async (executor) => {
      signal?.throwIfAborted();
      await assertActiveChatRunClaimWithExecutor(executor, claim);
      const files = await listChatSessionFilesWithExecutor(executor, claim, claim.sessionId);
      signal?.throwIfAborted();
      const existing = findStagedWebImage(files, candidatePath);
      if (existing !== undefined) return existing;

      const workFiles = files.filter((file) => file.origin === "work");
      const sizeBytes = workFiles.reduce((sum, file) => sum + file.sizeBytes, upload.sizeBytes);
      if (workFiles.length >= maximumWorkFiles || sizeBytes > maximumStagedSessionWorkBytes) {
        throw new StagedWorkFileRejectedError(
          "work_file_limit",
          `Staging must fit within ${maximumWorkFiles} work files and ${maximumStagedSessionWorkBytes} total work file bytes. Delete work files to free space.`,
        );
      }
      if (findChatFilePathConflict([...workFiles.map((file) => file.path), upload.path]) !== null) {
        throw new StagedWorkFileRejectedError("work_file_path_conflict", "A work file path conflicts with an existing file or directory.");
      }
      await insertChatWorkFileWithExecutor(executor, claim, upload);
      signal?.throwIfAborted();
      readyToCommit = true;
      return upload;
    });
  } catch (error) {
    if (readyToCommit) {
      try {
        const cleanupDeadlineAtMs = Math.min(input.deadlineAtMs, Date.now() + cleanupReserveMs);
        const existing = await unsafeRunDatabaseOperationsWithIndependentDeadline(cleanupDeadlineAtMs, () =>
          transactionWithWorkspaceScopeDeadline(claim, cleanupDeadlineAtMs, async (executor) => {
            // Wait for the publishing transaction's session lock before reading its outcome.
            await lockChatSessionWithExecutor(executor, claim, claim.sessionId);
            const files = await listChatSessionFilesWithExecutor(executor, claim, claim.sessionId);
            return findStagedWebImage(files, candidatePath);
          }));
        if (existing !== undefined) return existing;
      } catch (reconciliationError) {
        logOrphanedChatFileUploads(input.observationScope, [upload], "write_failed", reconciliationError);
        throw error;
      }
    }
    await enqueueUnpublishedWebImage(input, upload, "write_failed");
    throw error;
  }
}

async function stageWebImage(
  candidate: WebImageCandidate,
  input: StageWebImagesInput,
): Promise<string> {
  const { claim, deadlineAtMs, observationScope, operationId, signal } = input;
  const candidateId = createHash("sha256").update(JSON.stringify([claim.runId, operationId, candidate.imageUrl])).digest("hex");
  const candidatePath = `/work/web-image-${candidateId}-source`;
  const existing = await readStagedWebImage(input, candidatePath);
  if (existing !== undefined) return existing.path;

  const publicationDeadlineAtMs = deadlineAtMs - cleanupReserveMs;
  let image: Awaited<ReturnType<typeof downloadWebImage>>;
  try {
    image = await downloadWebImage(candidate.imageUrl, publicationDeadlineAtMs, signal, observationScope);
  } catch (error) {
    if (!signal?.aborted && Date.now() < deadlineAtMs) {
      const concurrentlyStaged = await readStagedWebImage(input, candidatePath);
      if (concurrentlyStaged !== undefined) return concurrentlyStaged.path;
    }
    throw error;
  }
  const [slot] = createChatFileWriteSlots(claim.sessionId, 1).values();
  const remainingMs = publicationDeadlineAtMs - Date.now();
  if (remainingMs <= 0) {
    throw new WebImageDownloadError("deadline_exceeded", "There is no time left to stage the image.");
  }
  const timeout = AbortSignal.timeout(Math.min(uploadBudgetMs, remainingMs));
  const uploadSignal = signal === null ? timeout : AbortSignal.any([signal, timeout]);
  uploadSignal.throwIfAborted();
  try {
    await putChatFileObject(slot.s3Key, image.bytes, image.mediaType, uploadSignal);
  } catch (error) {
    const timedOut = timeout.aborted;
    await enqueueUnpublishedWebImage(input, slot, "upload_failed");
    if (timedOut) {
      throw new WebImageDownloadError("deadline_exceeded", "Saving the image to chat storage ran out of time.");
    }
    throw error;
  }

  const staged = await publishStagedWebImage(input, publicationDeadlineAtMs, candidatePath, {
    ...slot,
    sessionId: claim.sessionId,
    path: candidatePath,
    mediaType: image.mediaType,
    sizeBytes: image.bytes.byteLength,
    sha256: createHash("sha256").update(image.bytes).digest("hex"),
  });
  if (staged.s3Key !== slot.s3Key) {
    await enqueueUnpublishedWebImage(input, slot, "write_failed");
  }
  return staged.path;
}

function describeFailure(error: unknown, input: StageWebImagesInput): Readonly<{
  reason: StageWebImageFailure;
  message: string;
}> {
  if (input.signal?.aborted) {
    return { reason: "canceled", message: "The chat canceled image staging." };
  }
  if (error instanceof WebImageDownloadError || error instanceof StagedWorkFileRejectedError) {
    return { reason: error.reason, message: error.message };
  }
  if (error instanceof InactiveChatRunClaimError) {
    return { reason: "inactive_claim", message: "The chat run is no longer active." };
  }
  if (Date.now() >= input.deadlineAtMs || isDatabaseDeadlineExpiry(error)) {
    return { reason: "deadline_exceeded", message: "The chat deadline passed before the image could be saved." };
  }
  if (error instanceof ChatFileStorageError) {
    return { reason: "storage_failed", message: "Chat file storage could not save the image. Retry the staging request." };
  }
  return { reason: "staging_failed", message: "The chat could not validate or record the image. Retry the staging request." };
}

/**
 * Returns outcomes for the candidates attempted in order. A retry in the same run with the same
 * operation ID and image URL reuses the saved path while it exists.
 */
export async function stageWebImages(input: StageWebImagesInput): Promise<ReadonlyArray<StageWebImageOutcome>> {
  if (input.operationId.trim() === "" || !Number.isSafeInteger(input.deadlineAtMs)) {
    throw new TypeError("Image staging requires a stable operation ID and an integer deadline.");
  }
  const outcomes: Array<StageWebImageOutcome> = [];
  const outcomesByImageUrl = new Map<string, StageWebImageOutcome>();
  const maxStagedImages = input.maxStagedImages ?? input.candidates.length;
  let stagedCount = 0;
  for (const [candidateIndex, candidate] of input.candidates.entries()) {
    if (stagedCount >= maxStagedImages || input.signal?.aborted || Date.now() >= input.deadlineAtMs) break;
    const previous = outcomesByImageUrl.get(candidate.imageUrl);
    if (previous !== undefined) {
      outcomes.push({ ...previous, candidate });
      continue;
    }

    let outcome: StageWebImageOutcome;
    try {
      const path = await stageWebImage(candidate, input);
      outcome = { status: "staged", candidate, path };
    } catch (error) {
      const failure = describeFailure(error, input);
      writeCloudWatchRecord({
        action: "chat_web_image_staging_failed",
        scope: input.observationScope,
        details: {
          operationId: input.operationId,
          candidateIndex,
          imageHost: URL.parse(candidate.imageUrl)?.hostname ?? null,
          reason: failure.reason,
          errorClass: error instanceof Error ? error.name : "UnknownError",
          errorMessage: error instanceof Error ? error.message : String(error),
        },
      }, "warning");
      outcome = { status: "failed", candidate, ...failure };
    }
    outcomesByImageUrl.set(candidate.imageUrl, outcome);
    outcomes.push(outcome);
    if (outcome.status === "staged") stagedCount += 1;
    if (outcome.status === "failed" && outcome.reason === "inactive_claim") break;
  }
  return outcomes;
}
