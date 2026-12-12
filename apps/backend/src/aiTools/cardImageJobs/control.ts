import {
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
} from "../../database";
import { HttpError } from "../../shared/errors";
import { decodeOpaqueCursor, encodeOpaqueCursor } from "../../shared/pagination";
import { listCardImageJobItemsInExecutor, loadCardImageJobSummaryInExecutor } from "./repository";
import {
  cardImageJobItemStatuses,
  cardImageJobStatusMaximumPageSize,
  type CardImageJobActor,
  type CardImageJobCancelResult,
  type CardImageJobRetryRequest,
  type CardImageJobRetryResult,
  type CardImageJobStatusPage,
  type CardImageJobStatusQuery,
  type CardImageJobSummary,
} from "./types";

/**
 * What the requester does with a job after admission. Everything here runs inside that person's own
 * workspace scope, so another member of the workspace, a removed member and a wrong job id all get the
 * same not-found answer.
 */

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function normalizeJobId(jobId: string): string {
  const normalized = typeof jobId === "string" ? jobId.trim().toLowerCase() : "";
  if (!uuidPattern.test(normalized)) {
    throw new HttpError(400, "jobId must be a UUID", "CARD_IMAGE_JOB_REQUEST_INVALID");
  }
  return normalized;
}

function jobNotFound(): HttpError {
  return new HttpError(404, "Card image job not found.", "CARD_IMAGE_JOB_NOT_FOUND");
}

async function requireSummaryInExecutor(
  executor: DatabaseExecutor,
  actor: CardImageJobActor,
  jobId: string,
): Promise<CardImageJobSummary> {
  const job = await loadCardImageJobSummaryInExecutor(executor, actor.workspaceId, jobId);
  if (job === null) {
    throw jobNotFound();
  }
  return job;
}

function decodeStatusCursor(cursor: string | null): number {
  if (cursor === null) {
    return -1;
  }
  const ordinal = decodeOpaqueCursor(cursor, "cursor").values[0];
  if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new HttpError(400, "cursor is invalid: it does not name a job item", "CARD_IMAGE_JOB_REQUEST_INVALID");
  }
  return ordinal;
}

/**
 * The job and one page of its items in admission order. Summary and page come from one snapshot, so
 * the counts always describe the items beside them. Safe to poll and to resume after a disconnect:
 * the cursor names a position in a list that never reorders.
 */
export async function getCardImageJobStatus(
  actor: CardImageJobActor,
  query: CardImageJobStatusQuery,
): Promise<CardImageJobStatusPage> {
  const jobId = normalizeJobId(query.jobId);
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > cardImageJobStatusMaximumPageSize) {
    throw new HttpError(
      400,
      `limit must be an integer from 1 to ${cardImageJobStatusMaximumPageSize}`,
      "CARD_IMAGE_JOB_REQUEST_INVALID",
    );
  }
  const statuses = query.statuses;
  if (statuses !== null && (statuses.length === 0
    || statuses.some((status) => !cardImageJobItemStatuses.includes(status)))) {
    throw new HttpError(
      400,
      `statuses must name at least one of: ${cardImageJobItemStatuses.join(", ")}`,
      "CARD_IMAGE_JOB_REQUEST_INVALID",
    );
  }
  const afterOrdinal = decodeStatusCursor(query.cursor);
  return transactionWithWorkspaceScopeReadOnly(
    { userId: actor.userId, workspaceId: actor.workspaceId },
    async (executor) => {
      const job = await requireSummaryInExecutor(executor, actor, jobId);
      const rows = await listCardImageJobItemsInExecutor(executor, jobId, afterOrdinal, query.limit, statuses);
      const items = rows.slice(0, query.limit);
      const last = items[items.length - 1];
      return {
        job,
        items,
        nextCursor: rows.length > query.limit && last !== undefined ? encodeOpaqueCursor([last.ordinal]) : null,
      };
    },
  );
}

type ControlRow = Readonly<{ outcome: string; affected_items: number }>;

/**
 * Stops everything not yet paid for. Pending items become cancelled at once; an item a worker holds is
 * refused at the paid-call fence unless its provider request was already sent, in which case that one
 * image finishes. Attached, promotion-pending and failed items are left exactly as they are, and a
 * repeated cancel changes nothing.
 */
export async function cancelCardImageJob(
  actor: CardImageJobActor,
  rawJobId: string,
): Promise<CardImageJobCancelResult> {
  const jobId = normalizeJobId(rawJobId);
  return transactionWithWorkspaceScope(
    { userId: actor.userId, workspaceId: actor.workspaceId },
    async (executor) => {
      const result = await executor.query<ControlRow>(
        "SELECT outcome, cancelled_items AS affected_items FROM ai.cancel_card_image_job($1)",
        [jobId],
      );
      const row = result.rows[0];
      if (row === undefined || row.outcome === "not_found") {
        throw jobNotFound();
      }
      return {
        cancelledItems: row.affected_items,
        job: await requireSummaryInExecutor(executor, actor, jobId),
      };
    },
  );
}

/**
 * Queues a new paid generation for the items that failed, and for nothing else: an attached, skipped,
 * cancelled or still-running item is never touched. `outcome_unknown` items join only on the caller's
 * explicit word, because each may already have been generated and billed once.
 */
export async function retryFailedCardImageJobItems(
  actor: CardImageJobActor,
  request: CardImageJobRetryRequest,
): Promise<CardImageJobRetryResult> {
  const jobId = normalizeJobId(request.jobId);
  if (typeof request.includeOutcomeUnknown !== "boolean") {
    throw new HttpError(400, "includeOutcomeUnknown must be a boolean", "CARD_IMAGE_JOB_REQUEST_INVALID");
  }
  return transactionWithWorkspaceScope(
    { userId: actor.userId, workspaceId: actor.workspaceId },
    async (executor) => {
      const result = await executor.query<ControlRow>(
        "SELECT outcome, retried_items AS affected_items FROM ai.retry_failed_card_image_job_items($1, $2)",
        [jobId, request.includeOutcomeUnknown],
      );
      const row = result.rows[0];
      if (row === undefined || row.outcome === "not_found") {
        throw jobNotFound();
      }
      if (row.outcome === "job_cancelled") {
        throw new HttpError(
          409,
          "The job was cancelled, so its failed items cannot be retried; admit a new job for them.",
          "CARD_IMAGE_JOB_CANCELLED",
        );
      }
      return {
        retriedItems: row.affected_items,
        job: await requireSummaryInExecutor(executor, actor, jobId),
      };
    },
  );
}
