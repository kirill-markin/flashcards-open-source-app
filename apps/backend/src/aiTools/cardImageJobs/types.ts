import type { CardTextSide } from "../../cards";

/**
 * Durable asynchronous card image generation for surfaces without a chat run. The queue lives in
 * `ai.card_image_jobs` / `ai.card_image_job_items` (db/migrations/0277_card_image_jobs.sql); the
 * generation itself is the existing image operation under a queue identity
 * (`generateQueuedCardImage` in apps/backend/src/chat/cardImages/operation.ts), and attaching the
 * image to the card stays the existing promotion job.
 */

export const cardImageJobMaximumCards = 1000;
export const cardImageJobMaximumConcurrency = 8;
export const cardImageJobDefaultConcurrency = 2;
/** Executions one item gets between two explicit retries, lease recoveries included. */
export const cardImageJobMaximumAttempts = 4;
export const cardImageJobProvider = "openai";
export const cardImageJobDefaultTargetSide: CardTextSide = "back";

export type CardImageJobProvider = typeof cardImageJobProvider;

/**
 * Who asks. Every field comes from the surface's authenticated credential and its access-checked
 * workspace resolution, never from tool arguments. `connectionId` scopes idempotency keys beside the
 * user and the workspace, so two connections of one person cannot collide on a key.
 */
export type CardImageJobActor = Readonly<{
  userId: string;
  workspaceId: string;
  connectionId: string;
  accountKind: "account" | "guest";
  surface: string;
}>;

/** Which cards a request covers. `tags` matches a card carrying any of them, as a deck filter does. */
export type CardImageJobSelection =
  | Readonly<{ kind: "cards"; cardIds: ReadonlyArray<string> }>
  | Readonly<{ kind: "deck"; deckId: string }>
  | Readonly<{ kind: "tags"; tags: ReadonlyArray<string> }>;

/**
 * `{{front}}`, `{{back}}` and `{{tags}}` are replaced with the card's own text when the job is
 * admitted; the rendered text is stored on the item and never rendered again.
 */
export type CardImageJobPromptTemplate = Readonly<{
  imagePrompt: string;
  altText: string;
}>;

export type CardImageJobCardPrompt = Readonly<{
  cardId: string;
  imagePrompt: string;
  altText: string;
  /** Overrides the request's side for this card. */
  targetSide: CardTextSide | null;
}>;

export type CardImageJobFunding = "platform" | "user_key";

export type CardImageJobCostCap = Readonly<{
  /** Hard bound on provider image requests the job may ever start, explicit retries included. */
  maxImages: number | null;
  /** Hard bound in US dollars. Refused when no per-image price is known. */
  maxUsd: number | null;
}>;

export type CardImageJobAdmissionRequest = Readonly<{
  idempotencyKey: string;
  selection: CardImageJobSelection;
  /** Null attaches to the back. */
  targetSide: CardTextSide | null;
  template: CardImageJobPromptTemplate | null;
  cardPrompts: ReadonlyArray<CardImageJobCardPrompt>;
  /** Skip a card whose target side already shows an image; rechecked by the worker before it pays and before it writes. */
  onlyMissingImages: boolean;
  /** Resolve, price and bound the request without storing or generating anything. */
  dryRun: boolean;
  costCap: CardImageJobCostCap;
  /** Null uses the default. */
  concurrency: number | null;
  funding: CardImageJobFunding;
}>;

export type CardImageJobRefusal = Readonly<{ code: string; message: string }>;

export type CardImageJobSkippedCard = Readonly<{
  cardId: string;
  targetSide: CardTextSide;
  reason: "IMAGE_ALREADY_PRESENT";
}>;

/** Money as integer micro-dollars, so nothing here is floating point. Null where no price is known. */
export type CardImageJobCostEstimate = Readonly<{
  perImageUsdMicros: number | null;
  totalUsdMicros: number | null;
  maxImages: number | null;
  maxUsdMicros: number | null;
}>;

/**
 * `limited`: generations the platform or own-key ceilings still allow, minus this workspace's queued
 * items. `unlimited`: a self-hosted operator lifted every local platform-key ceiling
 * (chat/cardImages/generationQuotaPolicy.ts); the provider's own limits stay unknown (`upstreamLimit`),
 * and cost is reported only by `cost`.
 */
export type CardImageJobBudget =
  | Readonly<{
    kind: "limited";
    remainingGenerations: number;
    ceiling: "daily" | "monthly";
    resetsAt: string;
  }>
  | Readonly<{
    kind: "unlimited";
    remainingGenerations: null;
    ceiling: null;
    resetsAt: null;
    upstreamLimit: "unknown";
  }>;

export type CardImageJobPlan = Readonly<{
  selectedCards: number;
  plannedImages: number;
  skipped: ReadonlyArray<CardImageJobSkippedCard>;
  concurrency: number;
  funding: CardImageJobFunding;
  cost: CardImageJobCostEstimate;
  budget: CardImageJobBudget;
  /** Null when the request would be admitted as planned. */
  refusal: CardImageJobRefusal | null;
}>;

/**
 * - `queued`: waiting for a worker, or for its next bounded retry.
 * - `generating`: a worker holds the item.
 * - `promotion_pending`: generated and staged; the card shows a pending placeholder until the
 *   promotion job attaches the image.
 * - `attached`: the promotion job applied; the image is on the card.
 * - `promotion_failed`: generated, but the promotion job failed; the card shows a failed marker.
 * - `skipped`: deliberately not attached (the reason is the error code).
 * - `failed`: ended with a known outcome.
 * - `outcome_unknown`: the provider may have generated and billed an image that never reached storage;
 *   never replayed without the owner's explicit acceptance.
 * - `cancelled`: cancelled before anything was paid for it.
 */
export type CardImageJobItemStatus =
  | "queued"
  | "generating"
  | "promotion_pending"
  | "attached"
  | "promotion_failed"
  | "skipped"
  | "failed"
  | "outcome_unknown"
  | "cancelled";

export const cardImageJobItemStatuses: ReadonlyArray<CardImageJobItemStatus> = Object.freeze([
  "queued", "generating", "promotion_pending", "attached", "promotion_failed", "skipped", "failed",
  "outcome_unknown", "cancelled",
]);

export type CardImageJobItemUsage = Readonly<{
  /** Provider requests started for this item; each may have been billed. */
  providerCallsStarted: number;
  /** Requests the provider answered with an image, so known to be billed. */
  paidImages: number;
  inputTokens: number | null;
  outputTokens: number | null;
  providerRequestId: string | null;
}>;

export type CardImageJobItemView = Readonly<{
  itemId: string;
  ordinal: number;
  cardId: string;
  targetSide: CardTextSide;
  status: CardImageJobItemStatus;
  /** Executions since the last explicit retry. */
  attempts: number;
  explicitRetries: number;
  nextAttemptAt: string | null;
  mediaAssetId: string | null;
  error: CardImageJobRefusal | null;
  usage: CardImageJobItemUsage;
  updatedAt: string;
  finishedAt: string | null;
}>;

/**
 * - `running`: something is queued, generating or waiting for promotion.
 * - `cancelling`: cancelled, with items a worker still holds.
 * - `cancelled`: cancelled and nothing is in flight.
 * - `completed`: every item is attached or skipped.
 * - `completed_with_failures`: nothing is in flight and at least one item failed or is unknown.
 */
export type CardImageJobStatus =
  | "running"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "completed_with_failures";

export type CardImageJobSummary = Readonly<{
  jobId: string;
  workspaceId: string;
  status: CardImageJobStatus;
  totalItems: number;
  itemCounts: Readonly<Record<CardImageJobItemStatus, number>>;
  concurrency: number;
  funding: CardImageJobFunding;
  onlyMissingImages: boolean;
  cost: CardImageJobCostEstimate;
  providerCallsStarted: number;
  cancelRequestedAt: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type CardImageJobAdmissionResult =
  | Readonly<{ outcome: "dry_run"; plan: CardImageJobPlan }>
  | Readonly<{ outcome: "created"; plan: CardImageJobPlan; job: CardImageJobSummary }>
  /** The same key and request were admitted before: nothing was planned or stored again. */
  | Readonly<{ outcome: "existing"; job: CardImageJobSummary }>;

export type CardImageJobStatusPage = Readonly<{
  job: CardImageJobSummary;
  items: ReadonlyArray<CardImageJobItemView>;
  nextCursor: string | null;
}>;

export type CardImageJobStatusQuery = Readonly<{
  jobId: string;
  cursor: string | null;
  limit: number;
  /** Null lists every item. */
  statuses: ReadonlyArray<CardImageJobItemStatus> | null;
}>;

export const cardImageJobStatusMaximumPageSize = 200;

export type CardImageJobCancelResult = Readonly<{
  /** Pending items this call cancelled; a repeated cancel reports zero. */
  cancelledItems: number;
  job: CardImageJobSummary;
}>;

export type CardImageJobRetryRequest = Readonly<{
  jobId: string;
  /**
   * Also retry `outcome_unknown` items. Each may already have been generated and billed once, so the
   * owner states this explicitly; it is never the default.
   */
  includeOutcomeUnknown: boolean;
}>;

export type CardImageJobRetryResult = Readonly<{
  retriedItems: number;
  job: CardImageJobSummary;
}>;

export type SafeCardImageJobError = Readonly<{ code: string; message: string }>;

/** One leased item, exactly as `ai.claim_card_image_job_items` returned it. */
export type ClaimedCardImageJobItem = Readonly<{
  itemId: string;
  jobId: string;
  workspaceId: string;
  userId: string;
  replicaId: string;
  provider: CardImageJobProvider;
  userSuppliedKey: boolean;
  onlyMissingImages: boolean;
  maxAttempts: number;
  cancelRequested: boolean;
  ordinal: number;
  cardId: string;
  targetSide: CardTextSide;
  imagePrompt: string;
  altText: string;
  generation: number;
  attemptCount: number;
  /** The generation whose provider request an earlier attempt started, if any. */
  providerStartedGeneration: number | null;
  leaseToken: string;
  leaseExpiresAt: string;
}>;
