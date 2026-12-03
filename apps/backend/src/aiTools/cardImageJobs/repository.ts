import type { CardTextSide } from "../../cards";
import {
  transactionWithWorkspaceScopeDeadline,
  type DatabaseExecutor,
  type SqlValue,
} from "../../database";
import { unsafeQueryWithDeadline } from "../../database/unsafe";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import {
  extractMarkdownImageDestinationUrls,
  parseManagedMediaLifecycleReference,
} from "../../workspacePackages/markdownMedia";
import type { CardImageJobFenceRefusal } from "./retryPolicy";
import {
  cardImageJobItemStatuses,
  cardImageJobProvider,
  type CardImageJobItemStatus,
  type CardImageJobItemView,
  type CardImageJobProvider,
  type CardImageJobStatus,
  type CardImageJobSummary,
  type ClaimedCardImageJobItem,
  type SafeCardImageJobError,
} from "./types";

/**
 * SQL for the card image job queue (db/migrations/0268_card_image_jobs.sql). The worker half runs
 * unscoped through the migration's SECURITY DEFINER functions, each fenced by the item lease; the
 * owner half runs inside the request's workspace scope, where row level security shows a job only to
 * the person who requested it.
 */

type ClaimedItemRow = Readonly<{
  item_id: string;
  job_id: string;
  workspace_id: string;
  user_id: string;
  replica_id: string;
  provider: string;
  user_supplied_key: boolean;
  only_missing_images: boolean;
  max_attempts: number;
  cancel_requested: boolean;
  ordinal: number;
  card_id: string;
  target_side: string;
  image_prompt: string;
  alt_text: string;
  generation: number;
  attempt_count: number;
  provider_started_generation: number | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
}>;

export type ClaimCardImageJobItemsInput = Readonly<{
  leaseOwner: string;
  leaseDurationMs: number;
  limit: number;
  provider: CardImageJobProvider;
  /** Leases every worker together may hold for this provider. */
  providerMaxInFlight: number;
  /** Shared pacing: each claimed item pushes the provider's next allowed claim this far out. */
  providerMinStartIntervalMs: number;
  deadlineAtMs: number;
}>;

function readSide(value: string): CardTextSide {
  if (value !== "front" && value !== "back") {
    throw new TypeError(`PostgreSQL returned an invalid card side: ${value}`);
  }
  return value;
}

function readProvider(value: string): CardImageJobProvider {
  if (value !== cardImageJobProvider) {
    throw new TypeError(`PostgreSQL returned an unknown card image provider: ${value}`);
  }
  return value;
}

function toClaimedItem(row: ClaimedItemRow): ClaimedCardImageJobItem {
  if (row.lease_token === null || row.lease_expires_at === null) {
    throw new TypeError(`PostgreSQL returned a claimed card image job item without a lease. itemId=${row.item_id}`);
  }
  return {
    itemId: row.item_id,
    jobId: row.job_id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    replicaId: row.replica_id,
    provider: readProvider(row.provider),
    userSuppliedKey: row.user_supplied_key,
    onlyMissingImages: row.only_missing_images,
    maxAttempts: row.max_attempts,
    cancelRequested: row.cancel_requested,
    ordinal: row.ordinal,
    cardId: row.card_id,
    targetSide: readSide(row.target_side),
    imagePrompt: row.image_prompt,
    altText: row.alt_text,
    generation: row.generation,
    attemptCount: row.attempt_count,
    providerStartedGeneration: row.provider_started_generation,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at.toISOString(),
  };
}

export async function claimCardImageJobItems(
  input: ClaimCardImageJobItemsInput,
): Promise<ReadonlyArray<ClaimedCardImageJobItem>> {
  const result = await unsafeQueryWithDeadline<ClaimedItemRow>(
    input.deadlineAtMs,
    "SELECT * FROM ai.claim_card_image_job_items($1, $2, $3, $4, $5, $6)",
    [
      input.leaseOwner, input.leaseDurationMs, input.limit, input.provider,
      input.providerMaxInFlight, input.providerMinStartIntervalMs,
    ],
  );
  return result.rows.map(toClaimedItem);
}

type ItemLease = Pick<ClaimedCardImageJobItem, "itemId" | "leaseToken" | "generation">;

/** The paid-call fence: only `started` permits the provider request, and it is answered once per generation. */
export async function startCardImageJobItemProvider(
  item: ItemLease,
  deadlineAtMs: number,
): Promise<"started" | CardImageJobFenceRefusal> {
  const result = await unsafeQueryWithDeadline<Readonly<{ outcome: string }>>(
    deadlineAtMs,
    "SELECT ai.start_card_image_job_item_provider($1, $2, $3) AS outcome",
    [item.itemId, item.leaseToken, item.generation],
  );
  const outcome = result.rows[0]?.outcome;
  if (
    outcome === "started" || outcome === "lease_lost" || outcome === "cancel_requested"
    || outcome === "cost_cap_reached" || outcome === "already_started"
  ) {
    return outcome;
  }
  throw new TypeError(`PostgreSQL returned an invalid provider start outcome. itemId=${item.itemId}`);
}

export type CardImageJobItemProviderUsage = Readonly<{
  providerRequestId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}>;

export async function recordCardImageJobItemUsage(
  item: Pick<ClaimedCardImageJobItem, "itemId" | "generation">,
  usage: CardImageJobItemProviderUsage,
  deadlineAtMs: number,
): Promise<boolean> {
  const result = await unsafeQueryWithDeadline<Readonly<{ recorded: boolean }>>(
    deadlineAtMs,
    "SELECT ai.record_card_image_job_item_usage($1, $2, $3, $4, $5) AS recorded",
    [item.itemId, item.generation, usage.providerRequestId, usage.inputTokens, usage.outputTokens],
  );
  return result.rows[0]?.recorded === true;
}

export type CardImageJobItemSettlement =
  | Readonly<{ outcome: "promotion_pending"; promotionJobId: string; mediaAssetId: string }>
  | Readonly<{ outcome: "retry"; nextAttemptAt: Date; nextGeneration: boolean; error: SafeCardImageJobError }>
  | Readonly<{ outcome: "skipped" | "failed" | "outcome_unknown"; error: SafeCardImageJobError }>
  | Readonly<{ outcome: "cancelled" }>;

/** False when the lease was taken over: the item belongs to its next holder and nothing was changed. */
export async function settleCardImageJobItem(
  item: Pick<ClaimedCardImageJobItem, "itemId" | "leaseToken">,
  settlement: CardImageJobItemSettlement,
  deadlineAtMs: number,
): Promise<boolean> {
  const error = "error" in settlement ? settlement.error : null;
  const params: ReadonlyArray<SqlValue> = [
    item.itemId,
    item.leaseToken,
    settlement.outcome,
    error?.code ?? null,
    error?.message ?? null,
    settlement.outcome === "promotion_pending" ? settlement.promotionJobId : null,
    settlement.outcome === "promotion_pending" ? settlement.mediaAssetId : null,
    settlement.outcome === "retry" ? settlement.nextAttemptAt : null,
    settlement.outcome === "retry" ? settlement.nextGeneration : null,
  ];
  const result = await unsafeQueryWithDeadline<Readonly<{ settled: boolean }>>(
    deadlineAtMs,
    "SELECT ai.settle_card_image_job_item($1, $2, $3, $4, $5, $6, $7, $8, $9) AS settled",
    params,
  );
  return result.rows[0]?.settled === true;
}

/** Locks the item for the caller's transaction and reports whether its lease is still exactly held. */
export async function assertCardImageJobItemLeaseInExecutor(
  executor: DatabaseExecutor,
  item: ItemLease,
): Promise<boolean> {
  const result = await executor.query<Readonly<{ held: boolean }>>(
    "SELECT ai.assert_card_image_job_item_lease($1, $2, $3) AS held",
    [item.itemId, item.leaseToken, item.generation],
  );
  return result.rows[0]?.held === true;
}

export async function noteCardImageProviderRateLimited(
  provider: CardImageJobProvider,
  delayMs: number,
  deadlineAtMs: number,
): Promise<void> {
  await unsafeQueryWithDeadline(
    deadlineAtMs,
    "SELECT ai.note_card_image_provider_rate_limited($1, $2)",
    [provider, Math.max(1, Math.min(900_000, Math.ceil(delayMs)))],
  );
}

export async function noteCardImageProviderAnswered(
  provider: CardImageJobProvider,
  deadlineAtMs: number,
): Promise<void> {
  await unsafeQueryWithDeadline(deadlineAtMs, "SELECT ai.note_card_image_provider_answered($1)", [provider]);
}

/**
 * Whether a card side already shows an image. A failed generated-image marker is not an image, and
 * `ignoredMediaAssetId` leaves out the caller's own placeholder so a resumed placement does not see
 * itself. Text the Markdown parser refuses counts as showing one: an unreadable side is never paid for.
 */
export function cardSideShowsImage(text: string, ignoredMediaAssetId: string | null): boolean {
  let destinations: ReadonlyArray<string>;
  try {
    destinations = extractMarkdownImageDestinationUrls(text);
  } catch {
    return true;
  }
  return destinations.some((destination) => {
    const managed = parseManagedMediaLifecycleReference(destination);
    if (managed === null) {
      return true;
    }
    return managed.state !== "failed" && managed.mediaAssetId.toLowerCase() !== ignoredMediaAssetId;
  });
}

export type CardImageJobItemInspection = Readonly<{
  /** The requester still reaches the workspace and still owns the job. */
  actorAllowed: boolean;
  /** The promotion job of this item's current operation identity already exists. */
  promotionJobExists: boolean;
  /** Null when the card is gone. */
  card: Readonly<{ targetSideShowsImage: boolean }> | null;
}>;

type InspectionRow = Readonly<{
  actor_allowed: boolean;
  promotion_job_exists: boolean;
  front_text: string | null;
  back_text: string | null;
}>;

/**
 * Everything the worker rechecks about one item before it may spend, read in one transaction under the
 * requester's own scope: row level security answers for the actor, so a removed workspace member or a
 * retired account sees nothing here.
 */
export async function inspectCardImageJobItem(
  item: ClaimedCardImageJobItem,
  operation: Readonly<{ operationId: string; mediaAssetId: string }>,
  deadlineAtMs: number,
): Promise<CardImageJobItemInspection> {
  return transactionWithWorkspaceScopeDeadline(
    { userId: item.userId, workspaceId: item.workspaceId },
    deadlineAtMs,
    async (executor) => {
      const result = await executor.query<InspectionRow>(
        `SELECT
           EXISTS (SELECT 1 FROM ai.card_image_jobs AS jobs WHERE jobs.job_id = $1) AS actor_allowed,
           EXISTS (
             SELECT 1 FROM content.generated_media_promotion_jobs AS promotions
             WHERE promotions.workspace_id = $2 AND promotions.job_id = $4
           ) AS promotion_job_exists,
           cards.front_text, cards.back_text
         FROM (SELECT 1) AS one
         LEFT JOIN content.cards AS cards
           ON cards.workspace_id = $2 AND cards.card_id = $3 AND cards.deleted_at IS NULL`,
        [item.jobId, item.workspaceId, item.cardId, operation.operationId],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new TypeError(`Card image job item inspection returned no row. itemId=${item.itemId}`);
      }
      const targetText = item.targetSide === "front" ? row.front_text : row.back_text;
      return {
        actorAllowed: row.actor_allowed,
        promotionJobExists: row.promotion_job_exists,
        card: targetText === null
          ? null
          : { targetSideShowsImage: cardSideShowsImage(targetText, operation.mediaAssetId) },
      };
    },
  );
}

type PlacementCardRow = Readonly<{ front_text: string; back_text: string }>;

/**
 * The card side as the placement transaction must see it, or null when the card is gone. The workspace
 * sync row is locked first and the card row second, the order every card write takes, and the card row
 * stays locked against text changes until that transaction ends, so the placeholder is appended to
 * exactly the text this returned.
 */
export async function loadCardTargetTextForPlacementInExecutor(
  executor: DatabaseExecutor,
  item: Pick<ClaimedCardImageJobItem, "workspaceId" | "cardId" | "targetSide">,
): Promise<string | null> {
  await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, item.workspaceId);
  const result = await executor.query<PlacementCardRow>(
    `SELECT front_text, back_text FROM content.cards
     WHERE workspace_id = $1 AND card_id = $2 AND deleted_at IS NULL
     FOR NO KEY UPDATE`,
    [item.workspaceId, item.cardId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  return item.targetSide === "front" ? row.front_text : row.back_text;
}

/**
 * The item's public status. A `promotion_pending` row is split three ways by the promotion job it
 * names, read live rather than copied; a promotion job that no longer exists reads as still pending.
 */
export const cardImageJobItemStatusSql = `CASE
  WHEN items.state = 'pending' THEN 'queued'
  WHEN items.state = 'leased' THEN 'generating'
  WHEN items.state = 'promotion_pending' AND promotions.state = 'applied' THEN 'attached'
  WHEN items.state = 'promotion_pending' AND promotions.state = 'failed' THEN 'promotion_failed'
  ELSE items.state
END`;

export const cardImageJobItemPromotionJoinSql = `LEFT JOIN content.generated_media_promotion_jobs AS promotions
  ON promotions.workspace_id = items.workspace_id AND promotions.job_id = items.promotion_job_id`;

type JobRow = Readonly<{
  job_id: string;
  workspace_id: string;
  user_supplied_key: boolean;
  only_missing_images: boolean;
  concurrency: number;
  item_count: number;
  max_images: number | null;
  max_cost_usd_micros: string | null;
  per_image_cost_usd_micros: string | null;
  provider_calls_started: number;
  cancel_requested_at: Date | null;
  created_at: Date;
  updated_at: Date;
}>;

type StatusCountRow = Readonly<{ status: string; item_count: number }>;

function readItemStatus(value: string): CardImageJobItemStatus {
  const status = cardImageJobItemStatuses.find((candidate) => candidate === value);
  if (status === undefined) {
    throw new TypeError(`PostgreSQL returned an invalid card image job item status: ${value}`);
  }
  return status;
}

function readNullableSafeInteger(value: string | null, fieldName: string): number | null {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError(`PostgreSQL returned an invalid ${fieldName}.`);
  }
  return parsed;
}

export function deriveCardImageJobStatus(
  counts: Readonly<Record<CardImageJobItemStatus, number>>,
  cancelRequested: boolean,
): CardImageJobStatus {
  if (cancelRequested) {
    return counts.generating > 0 ? "cancelling" : "cancelled";
  }
  if (counts.queued + counts.generating + counts.promotion_pending > 0) {
    return "running";
  }
  return counts.failed + counts.outcome_unknown + counts.promotion_failed > 0
    ? "completed_with_failures"
    : "completed";
}

/** Null when the caller's scope does not show the job: absent and another person's job look the same. */
export async function loadCardImageJobSummaryInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  jobId: string,
): Promise<CardImageJobSummary | null> {
  const jobResult = await executor.query<JobRow>(
    `SELECT job_id, workspace_id, user_supplied_key, only_missing_images, concurrency, item_count,
       max_images, max_cost_usd_micros::text AS max_cost_usd_micros,
       per_image_cost_usd_micros::text AS per_image_cost_usd_micros, provider_calls_started,
       cancel_requested_at, created_at, updated_at
     FROM ai.card_image_jobs
     WHERE workspace_id = $1 AND job_id = $2`,
    [workspaceId, jobId],
  );
  const job = jobResult.rows[0];
  if (job === undefined) {
    return null;
  }
  const countResult = await executor.query<StatusCountRow>(
    `SELECT ${cardImageJobItemStatusSql} AS status, count(*)::int AS item_count
     FROM ai.card_image_job_items AS items
     ${cardImageJobItemPromotionJoinSql}
     WHERE items.job_id = $1
     GROUP BY 1`,
    [jobId],
  );
  const itemCounts: Record<CardImageJobItemStatus, number> = {
    queued: 0, generating: 0, promotion_pending: 0, attached: 0, promotion_failed: 0, skipped: 0,
    failed: 0, outcome_unknown: 0, cancelled: 0,
  };
  let latestItemUpdate = job.updated_at;
  for (const row of countResult.rows) {
    itemCounts[readItemStatus(row.status)] = row.item_count;
  }
  const latest = await executor.query<Readonly<{ updated_at: Date | null }>>(
    "SELECT max(updated_at) AS updated_at FROM ai.card_image_job_items WHERE job_id = $1",
    [jobId],
  );
  const itemUpdatedAt = latest.rows[0]?.updated_at ?? null;
  if (itemUpdatedAt !== null && itemUpdatedAt > latestItemUpdate) {
    latestItemUpdate = itemUpdatedAt;
  }
  const perImageUsdMicros = readNullableSafeInteger(job.per_image_cost_usd_micros, "per-image cost");
  return {
    jobId: job.job_id,
    workspaceId: job.workspace_id,
    status: deriveCardImageJobStatus(itemCounts, job.cancel_requested_at !== null),
    totalItems: job.item_count,
    itemCounts,
    concurrency: job.concurrency,
    funding: job.user_supplied_key ? "user_key" : "platform",
    onlyMissingImages: job.only_missing_images,
    cost: {
      perImageUsdMicros,
      totalUsdMicros: perImageUsdMicros === null ? null : perImageUsdMicros * job.item_count,
      maxImages: job.max_images,
      maxUsdMicros: readNullableSafeInteger(job.max_cost_usd_micros, "cost cap"),
    },
    providerCallsStarted: job.provider_calls_started,
    cancelRequestedAt: job.cancel_requested_at?.toISOString() ?? null,
    createdAt: job.created_at.toISOString(),
    updatedAt: latestItemUpdate.toISOString(),
  };
}

type ItemViewRow = Readonly<{
  item_id: string;
  ordinal: number;
  card_id: string;
  target_side: string;
  status: string;
  attempt_count: number;
  retry_count: number;
  next_attempt_at: Date | null;
  media_asset_id: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  promotion_error_code: string | null;
  provider_call_count: number;
  paid_image_count: number;
  usage_input_tokens: string | null;
  usage_output_tokens: string | null;
  provider_request_id: string | null;
  updated_at: Date;
  finished_at: Date | null;
}>;

function toItemView(row: ItemViewRow): CardImageJobItemView {
  const status = readItemStatus(row.status);
  const error: SafeCardImageJobError | null = status === "promotion_failed"
    ? {
      code: row.promotion_error_code ?? "PROMOTION_FAILED",
      message: "The image was generated, but attaching it to the card failed; the card shows a failed image marker.",
    }
    : row.last_error_code === null || row.last_error_message === null
      ? null
      : { code: row.last_error_code, message: row.last_error_message };
  return {
    itemId: row.item_id,
    ordinal: row.ordinal,
    cardId: row.card_id,
    targetSide: readSide(row.target_side),
    status,
    attempts: row.attempt_count,
    explicitRetries: row.retry_count,
    nextAttemptAt: row.next_attempt_at?.toISOString() ?? null,
    mediaAssetId: row.media_asset_id,
    error,
    usage: {
      providerCallsStarted: row.provider_call_count,
      paidImages: row.paid_image_count,
      inputTokens: readNullableSafeInteger(row.usage_input_tokens, "input token count"),
      outputTokens: readNullableSafeInteger(row.usage_output_tokens, "output token count"),
      providerRequestId: row.provider_request_id,
    },
    updatedAt: row.updated_at.toISOString(),
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}

/** One page in ordinal order, one row past `limit` so the caller can tell whether more follow. */
export async function listCardImageJobItemsInExecutor(
  executor: DatabaseExecutor,
  jobId: string,
  afterOrdinal: number,
  limit: number,
  statuses: ReadonlyArray<CardImageJobItemStatus> | null,
): Promise<ReadonlyArray<CardImageJobItemView>> {
  const result = await executor.query<ItemViewRow>(
    `SELECT items.item_id, items.ordinal, items.card_id, items.target_side,
       ${cardImageJobItemStatusSql} AS status,
       items.attempt_count, items.retry_count, items.next_attempt_at, items.media_asset_id,
       items.last_error_code, items.last_error_message, promotions.last_error_code AS promotion_error_code,
       items.provider_call_count, items.paid_image_count,
       items.usage_input_tokens::text AS usage_input_tokens,
       items.usage_output_tokens::text AS usage_output_tokens,
       items.provider_request_id, items.updated_at, items.finished_at
     FROM ai.card_image_job_items AS items
     ${cardImageJobItemPromotionJoinSql}
     WHERE items.job_id = $1 AND items.ordinal > $2
       AND ($3::text[] IS NULL OR (${cardImageJobItemStatusSql}) = ANY($3::text[]))
     ORDER BY items.ordinal
     LIMIT $4`,
    [jobId, afterOrdinal, statuses, limit + 1],
  );
  return result.rows.map(toItemView);
}
