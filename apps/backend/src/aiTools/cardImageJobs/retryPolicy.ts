import { DatabaseDeadlineExceededError, isDatabaseDeadlineExpiry } from "../../database";
import {
  DatabaseCommitOutcomeUnknownError,
  getDatabaseErrorFields,
  isTransientDatabaseError,
  TransientDatabaseHttpError,
} from "../../database/transient";
import {
  GeneratedCardImageOperationLockAbortedError,
  GeneratedCardImageOperationLockTimeoutError,
} from "../../chat/cardImages/operationLock";
import { GeneratedMediaPromotionJobConflictError } from "../../chat/cardImages/promotion/jobs";
import {
  isOpenAIImageGenerationProviderError,
  OpenAIImageGenerationResponseError,
} from "../../chat/cardImages/provider/openaiAdapter";
import {
  GeneratedCardImageDeadlineExceededError,
  GeneratedCardImageGenerationLimitReachedError,
  GeneratedCardImageProviderOutcomeUnknownError,
  GeneratedCardImageStagingOutcomeUnknownError,
} from "../../chat/cardImages/providerTypes";
import { GeneratedMediaPromotionStorageTransientError } from "../../mediaAssets/storage";
import { HttpError } from "../../shared/errors";
import type { SafeCardImageJobError } from "./types";

const retryBaseDelayMs = 15_000;
const retryMaximumDelayMs = 15 * 60_000;
const rateLimitBaseDelayMs = 5_000;
const rateLimitMaximumDelayMs = 15 * 60_000;
// Deadlock and serialization failure: two placements on one card can meet on the card row and the
// workspace sync row in opposite order, and PostgreSQL ends one of them.
const retriedSqlStates: ReadonlySet<string> = new Set(["40P01", "40001"]);

/** Why the paid-call fence (`ai.start_card_image_job_item_provider`) sent nothing to the provider. */
export type CardImageJobFenceRefusal = "lease_lost" | "cancel_requested" | "cost_cap_reached" | "already_started";

export class CardImageJobFenceRefusedError extends Error {
  constructor(readonly refusal: CardImageJobFenceRefusal) {
    super(`The card image job item may not request the provider: ${refusal}.`);
    this.name = "CardImageJobFenceRefusedError";
  }
}

/** Why the placement transaction wrote nothing to the card. */
export type CardImageJobPlacementRefusal = "LEASE_LOST" | "CARD_NOT_FOUND" | "IMAGE_ALREADY_PRESENT";

export class CardImageJobPlacementRefusedError extends Error {
  constructor(readonly refusal: CardImageJobPlacementRefusal) {
    super(`The generated image was not placed on the card: ${refusal}.`);
    this.name = "CardImageJobPlacementRefusedError";
  }
}

export type CardImageJobFailureContext = Readonly<{
  /** An earlier attempt recorded the provider start of this generation. */
  providerStartedBefore: boolean;
  /** This attempt's own paid-call fence answered `started`, so the provider was requested. */
  providerStartedNow: boolean;
  /** Executions so far, this one included. */
  attemptCount: number;
  maxAttempts: number;
  /** The worker itself is stopping; the failure says nothing about the item. */
  workerAborted: boolean;
}>;

export type CardImageJobFailureDecision =
  /**
   * `nextGeneration` false replays the same operation identity, which can never pay twice: it finds
   * the staged bytes or stops at the recorded start. True starts a new paid identity and is chosen
   * only when this failure proves the current one produced nothing.
   */
  | Readonly<{
    action: "retry";
    nextGeneration: boolean;
    delayMs: number;
    error: SafeCardImageJobError;
    /** Set when the provider itself refused for rate: the delay every worker's claims should honor. */
    providerRateLimitDelayMs: number | null;
  }>
  | Readonly<{ action: "failed" | "outcome_unknown" | "skipped"; error: SafeCardImageJobError }>
  | Readonly<{ action: "cancelled" }>
  | Readonly<{ action: "lease_lost" }>;

/** Exponential from 15 seconds, bounded at 15 minutes. `attemptCount` is the execution that just failed. */
export function computeCardImageJobRetryDelayMs(attemptCount: number): number {
  return Math.min(retryBaseDelayMs * (2 ** Math.max(0, attemptCount - 1)), retryMaximumDelayMs);
}

function readHeader(source: unknown, name: string): string | null {
  if (typeof source !== "object" || source === null || !("headers" in source)) {
    return null;
  }
  const headers = source.headers;
  return headers instanceof Headers ? headers.get(name) : null;
}

/** The provider's own `retry-after-ms` / `retry-after` on the response a mapped error wraps. */
function readProviderRetryAfterMs(error: Error): number | null {
  const milliseconds = Number(readHeader(error.cause, "retry-after-ms") ?? Number.NaN);
  if (Number.isFinite(milliseconds) && milliseconds >= 0) {
    return Math.min(milliseconds, rateLimitMaximumDelayMs);
  }
  const retryAfter = readHeader(error.cause, "retry-after");
  if (retryAfter === null) {
    return null;
  }
  const seconds = /^\d+(?:\.\d+)?$/u.test(retryAfter.trim())
    ? Number(retryAfter) * 1_000
    : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, rateLimitMaximumDelayMs) : null;
}

function isTransientInfrastructureFailure(error: unknown): boolean {
  return error instanceof TransientDatabaseHttpError
    || error instanceof DatabaseCommitOutcomeUnknownError
    || error instanceof DatabaseDeadlineExceededError
    || error instanceof GeneratedCardImageDeadlineExceededError
    || error instanceof GeneratedCardImageOperationLockTimeoutError
    || error instanceof GeneratedCardImageOperationLockAbortedError
    || error instanceof GeneratedMediaPromotionStorageTransientError
    || error instanceof GeneratedCardImageStagingOutcomeUnknownError
    // The account fence answers "changed or busy": a retirement in progress passes, and one that
    // finished keeps refusing until the bounded attempts end the item unpaid.
    || (error instanceof HttpError
      && (error.code === "MEDIA_BLOB_LIFECYCLE_BUSY" || error.code === "ACCOUNT_SCOPE_CHANGED"))
    || retriedSqlStates.has(getDatabaseErrorFields(error).sqlState ?? "")
    || isDatabaseDeadlineExpiry(error)
    || isTransientDatabaseError(error);
}

const outcomeUnknownError: SafeCardImageJobError = {
  code: "PROVIDER_OUTCOME_UNKNOWN",
  message: "The image provider may have generated and billed an image that never reached storage, so it was not requested again.",
};

function replay(context: CardImageJobFailureContext, error: SafeCardImageJobError): CardImageJobFailureDecision {
  if (context.attemptCount >= context.maxAttempts) {
    // A started generation that could not be recovered inside its bounded attempts is unaccounted
    // for, not failed: calling it failed would invite a retry that pays a second time.
    return context.providerStartedBefore || context.providerStartedNow
      ? { action: "outcome_unknown", error: outcomeUnknownError }
      : {
        action: "failed",
        error: {
          code: "RETRY_EXHAUSTED",
          message: `Card image generation did not start within its ${context.maxAttempts} bounded attempts; last cause: ${error.code}.`,
        },
      };
  }
  return {
    action: "retry",
    nextGeneration: false,
    delayMs: computeCardImageJobRetryDelayMs(context.attemptCount),
    error,
    providerRateLimitDelayMs: null,
  };
}

/**
 * Decides what one failed execution means for its item. The rule the whole queue rests on: the
 * provider has no idempotency key that makes a repeated image request free, so a new paid identity is
 * started only on proof that the current one generated nothing. Proof is a provider answer that says
 * so (HTTP 429, or a 4xx refusal) or a start the queue never recorded. A 5xx, a dropped connection, a
 * timeout and any unexpected error after the request was sent are not proof.
 */
export function classifyCardImageJobFailure(
  error: unknown,
  context: CardImageJobFailureContext,
): CardImageJobFailureDecision {
  const providerStarted = context.providerStartedBefore || context.providerStartedNow;

  if (error instanceof CardImageJobFenceRefusedError) {
    if (error.refusal === "lease_lost") return { action: "lease_lost" };
    if (error.refusal === "cancel_requested") return { action: "cancelled" };
    if (error.refusal === "already_started") return { action: "outcome_unknown", error: outcomeUnknownError };
    return {
      action: "failed",
      error: { code: "COST_CAP_REACHED", message: "The job reached its hard cost cap before this image was requested." },
    };
  }
  if (error instanceof CardImageJobPlacementRefusedError) {
    if (error.refusal === "LEASE_LOST") return { action: "lease_lost" };
    if (error.refusal === "IMAGE_ALREADY_PRESENT") {
      return {
        action: "skipped",
        error: {
          code: "IMAGE_ALREADY_PRESENT",
          message: "The card side gained an image while this one was generated, so the generated image was not attached.",
        },
      };
    }
    return {
      action: "failed",
      error: { code: "CARD_NOT_FOUND", message: "The card was deleted before the generated image could be attached." },
    };
  }

  if (error instanceof GeneratedCardImageProviderOutcomeUnknownError) {
    // The storage start marker of this identity is spent. Without a start recorded by the queue's own
    // fence, the request was never sent, so only the identity is lost and a new one is safe at once.
    return providerStarted
      ? { action: "outcome_unknown", error: outcomeUnknownError }
      : context.attemptCount >= context.maxAttempts
        ? replay(context, { code: "PROVIDER_START_UNCONFIRMED", message: "The provider start marker could not be confirmed." })
        : {
          action: "retry", nextGeneration: true, delayMs: 0,
          error: { code: "PROVIDER_START_UNCONFIRMED", message: "The provider start marker was taken without a request being sent." },
          providerRateLimitDelayMs: null,
        };
  }

  if (isOpenAIImageGenerationProviderError(error)) {
    if (error.status === 429) {
      const rateLimitDelayMs = readProviderRetryAfterMs(error) ?? rateLimitBaseDelayMs;
      const rateLimited: SafeCardImageJobError = {
        code: "PROVIDER_RATE_LIMITED",
        message: "The image provider refused the request for rate; it will be requested again later.",
      };
      return context.attemptCount >= context.maxAttempts
        ? {
          action: "failed",
          error: {
            code: "RETRY_EXHAUSTED",
            message: `The image provider kept refusing for rate through ${context.maxAttempts} bounded attempts.`,
          },
        }
        : {
          action: "retry", nextGeneration: true,
          delayMs: Math.max(rateLimitDelayMs, computeCardImageJobRetryDelayMs(context.attemptCount)),
          error: rateLimited, providerRateLimitDelayMs: rateLimitDelayMs,
        };
    }
    if (error.status !== null && error.status >= 400 && error.status <= 499) {
      if (error.code === "moderation_blocked") {
        return {
          action: "failed",
          error: { code: "PROVIDER_MODERATION_BLOCKED", message: "The image provider's safety system blocked this image prompt." },
        };
      }
      return error.status === 401 || error.status === 403
        ? {
          action: "failed",
          error: { code: "PROVIDER_PERMISSION_DENIED", message: "The image provider refused the API key or its image-model access." },
        }
        : {
          action: "failed",
          error: { code: "PROVIDER_REJECTED", message: `The image provider rejected the request (HTTP ${error.status}).` },
        };
    }
    return { action: "outcome_unknown", error: outcomeUnknownError };
  }
  if (error instanceof OpenAIImageGenerationResponseError) {
    return {
      action: "failed",
      error: { code: "PROVIDER_INVALID_RESPONSE", message: "The image provider answered without a usable image." },
    };
  }

  if (error instanceof GeneratedCardImageGenerationLimitReachedError && !providerStarted) {
    return {
      action: "failed",
      error: {
        code: "GENERATION_LIMIT_REACHED",
        message: `The ${error.ceiling} limit of ${error.limit} generated card images is used up; it resets at ${error.resetsAt}.`,
      },
    };
  }
  if (error instanceof HttpError && error.code === "GENERATED_CARD_IMAGE_CARD_NOT_FOUND" && !providerStarted) {
    return { action: "failed", error: { code: "CARD_NOT_FOUND", message: "The card no longer exists." } };
  }
  if (error instanceof HttpError && error.code === "GENERATED_IMAGE_PLACEHOLDER_CONFLICT") {
    return {
      action: "failed",
      error: { code: "PLACEHOLDER_CONFLICT", message: "The card already references this generated image in a conflicting state." },
    };
  }
  if (error instanceof GeneratedMediaPromotionJobConflictError) {
    return {
      action: "failed",
      error: { code: "PROMOTION_JOB_CONFLICT", message: "A promotion job with this identity already exists with a different payload." },
    };
  }

  if (isTransientInfrastructureFailure(error)) {
    return replay(context, {
      code: "TEMPORARILY_UNAVAILABLE",
      message: "Storage or the database was temporarily unavailable; the same generation will be resumed.",
    });
  }
  if (providerStarted) {
    // Anything else after the request was sent leaves the paid outcome unaccounted for.
    return { action: "outcome_unknown", error: outcomeUnknownError };
  }
  if (context.workerAborted) {
    return {
      action: "retry", nextGeneration: false, delayMs: 0,
      error: { code: "WORKER_STOPPING", message: "The worker stopped before the provider was requested." },
      providerRateLimitDelayMs: null,
    };
  }
  if (error instanceof HttpError && error.statusCode >= 400 && error.statusCode <= 499) {
    return {
      action: "failed",
      error: { code: "REQUEST_REFUSED", message: `The generation was refused before the provider was requested (${error.code ?? `HTTP ${error.statusCode}`}).` },
    };
  }
  return {
    action: "failed",
    error: { code: "UNEXPECTED_ERROR", message: "Card image generation failed unexpectedly before the provider was requested." },
  };
}
