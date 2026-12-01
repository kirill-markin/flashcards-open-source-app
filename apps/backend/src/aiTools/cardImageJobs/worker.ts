import { freeEntitlementTier } from "../../billing/tiers";
import { deriveQueueItemGeneratedCardImageOperationMetadata } from "../../chat/cardImages/metadata";
import { generateQueuedCardImage } from "../../chat/cardImages/operation";
import type { BackendObservationScope } from "../../observability/sentry";
import {
  resolveCardImageJobEntitlement,
  resolveCardImageJobProviderCredential,
} from "./entitlement";
import {
  assertCardImageJobItemLeaseInExecutor,
  cardSideShowsImage,
  claimCardImageJobItems,
  inspectCardImageJobItem,
  loadCardTargetTextForPlacementInExecutor,
  noteCardImageProviderAnswered,
  noteCardImageProviderRateLimited,
  recordCardImageJobItemUsage,
  settleCardImageJobItem,
  startCardImageJobItemProvider,
  type CardImageJobItemSettlement,
} from "./repository";
import {
  CardImageJobFenceRefusedError,
  CardImageJobPlacementRefusedError,
  classifyCardImageJobFailure,
} from "./retryPolicy";
import type { CardImageJobProvider, ClaimedCardImageJobItem, SafeCardImageJobError } from "./types";

/**
 * The worker half of the card image job queue. One batch leases due items and runs each through the
 * existing image operation under its queue identity; a long-running process or a scheduled function
 * calls `runCardImageJobBatch` in a loop. Attaching a generated image stays the promotion job's work
 * (apps/backend/src/chat/cardImages/promotion/processor.ts): an item this worker finishes is
 * `promotion_pending`, never "attached".
 *
 * Recovery needs no separate sweep. A lease that ran out is claimable again, and the next holder
 * replays the same operation identity, which either finds what the previous holder left (the staged
 * bytes, or the promotion job) or stops where the provider start was recorded.
 */

/** Left between the operation's deadline and the lease's end, so the holder can still settle. */
const settleReserveMs = 15_000;
/** Bookkeeping writes get their own short deadline: they must work after the operation's has passed. */
const bookkeepingDeadlineMs = 10_000;
/** A new item is not claimed with less than this left: the provider request alone can take minutes. */
const minimumItemBudgetMs = 120_000;
const maximumBatchItems = 1_000;
const maximumParallelism = 16;

export type CardImageJobWorkerInput = Readonly<{
  leaseOwner: string;
  /** How long one item may be held. The operation's own deadline is this minus the settle reserve. */
  leaseDurationMs: number;
  /** Items this batch may claim in total. */
  maximumItems: number;
  /** Items this batch runs at once. */
  parallelism: number;
  provider: CardImageJobProvider;
  /** Shared across every worker process: leases all of them together may hold for the provider. */
  providerMaxInFlight: number;
  /** Shared pacing between provider starts; zero disables it. */
  providerMinStartIntervalMs: number;
  /** When the batch itself must be done. No item is given a deadline past it. */
  deadlineAtMs: number;
  observationScope: BackendObservationScope;
  /**
   * Stops new claims. Items already running finish on their own deadline: aborting a provider request
   * in flight would only turn a paid image into an unknown outcome.
   */
  signal: AbortSignal;
}>;

export type CardImageJobItemOutcome =
  | "promotion_pending"
  | "retry_scheduled"
  | "skipped"
  | "failed"
  | "outcome_unknown"
  | "cancelled"
  /** Another holder took the item over; this worker wrote nothing more about it. */
  | "lease_lost"
  /** The outcome is decided but could not be written; lease recovery will reach the same one. */
  | "unsettled";

export type CardImageJobItemResult = Readonly<{
  itemId: string;
  jobId: string;
  workspaceId: string;
  outcome: CardImageJobItemOutcome;
  errorCode: string | null;
  generation: number;
  attemptCount: number;
  /** This execution sent a request to the provider. */
  providerRequested: boolean;
}>;

export type CardImageJobBatchResult = Readonly<{
  claimed: number;
  promotionPending: number;
  retryScheduled: number;
  skipped: number;
  failed: number;
  outcomeUnknown: number;
  cancelled: number;
  leaseLost: number;
  unsettled: number;
  results: ReadonlyArray<CardImageJobItemResult>;
}>;

export type CardImageJobWorkerLogRecord = Readonly<{
  action: "card_image_job_item_usage_unrecorded" | "card_image_job_item_unsettled"
    | "card_image_job_provider_gate_unrecorded" | "card_image_job_item_unexpected_error";
  itemId: string;
  jobId: string;
  workspaceId: string;
  generation: number;
  outcome: string | null;
  errorClass: string;
  errorMessage: string;
}>;

export type CardImageJobWorkerDependencies = Readonly<{
  claimItemsFn: typeof claimCardImageJobItems;
  inspectItemFn: typeof inspectCardImageJobItem;
  resolveEntitlementFn: typeof resolveCardImageJobEntitlement;
  resolveProviderCredentialFn: typeof resolveCardImageJobProviderCredential;
  startProviderFn: typeof startCardImageJobItemProvider;
  recordUsageFn: typeof recordCardImageJobItemUsage;
  assertLeaseInExecutorFn: typeof assertCardImageJobItemLeaseInExecutor;
  loadCardTargetTextForPlacementInExecutorFn: typeof loadCardTargetTextForPlacementInExecutor;
  generateFn: typeof generateQueuedCardImage;
  settleItemFn: typeof settleCardImageJobItem;
  noteProviderRateLimitedFn: typeof noteCardImageProviderRateLimited;
  noteProviderAnsweredFn: typeof noteCardImageProviderAnswered;
  nowFn: () => number;
  log: (record: CardImageJobWorkerLogRecord) => void;
}>;

function describeError(error: unknown): Readonly<{ errorClass: string; errorMessage: string }> {
  return error instanceof Error
    ? { errorClass: error.name, errorMessage: error.message }
    : { errorClass: "NonError", errorMessage: String(error) };
}

type Decided = Readonly<{
  outcome: Exclude<CardImageJobItemOutcome, "lease_lost" | "unsettled">;
  settlement: CardImageJobItemSettlement;
  errorCode: string | null;
}>;

function decideTerminal(
  outcome: "skipped" | "failed" | "outcome_unknown",
  error: SafeCardImageJobError,
): Decided {
  return { outcome, settlement: { outcome, error }, errorCode: error.code };
}

const cancelledDecision: Decided = {
  outcome: "cancelled", settlement: { outcome: "cancelled" }, errorCode: null,
};

/**
 * Runs one leased item to a settled outcome. Nothing here throws for the item's own failure: every
 * failure becomes an outcome, so one item cannot end a batch.
 */
export async function processClaimedCardImageJobItemWithDependencies(
  item: ClaimedCardImageJobItem,
  input: CardImageJobWorkerInput,
  dependencies: CardImageJobWorkerDependencies,
): Promise<CardImageJobItemResult> {
  const operation = deriveQueueItemGeneratedCardImageOperationMetadata(item.itemId, item.generation);
  // An earlier holder got as far as requesting the provider for this identity. Everything below then
  // only resumes: cancellation, exhausted attempts and the only-if-missing recheck decide what may
  // still be paid, and none of them may strand an image that already was.
  const providerStartedBefore = item.providerStartedGeneration === item.generation;
  let providerStartedNow = false;
  const operationDeadlineMs = Math.min(
    Date.parse(item.leaseExpiresAt) - settleReserveMs,
    input.deadlineAtMs,
  );
  const bookkeepingDeadline = (): number => dependencies.nowFn() + bookkeepingDeadlineMs;
  const logContext = {
    itemId: item.itemId, jobId: item.jobId, workspaceId: item.workspaceId, generation: item.generation,
  };
  const promotionPending: Decided = {
    outcome: "promotion_pending",
    settlement: {
      outcome: "promotion_pending", promotionJobId: operation.operationId, mediaAssetId: operation.mediaAssetId,
    },
    errorCode: null,
  };

  const decide = async (): Promise<Decided | "lease_lost"> => {
    try {
      const inspection = await dependencies.inspectItemFn(item, operation, operationDeadlineMs);
      if (!inspection.actorAllowed) {
        return decideTerminal("failed", {
          code: "ACTOR_ACCESS_REVOKED",
          message: "The requester no longer has access to the workspace, so nothing more was generated or attached.",
        });
      }
      if (inspection.promotionJobExists) {
        return promotionPending;
      }
      if (inspection.card === null) {
        return decideTerminal("failed", { code: "CARD_NOT_FOUND", message: "The card no longer exists." });
      }
      const entitlement = await dependencies.resolveEntitlementFn({
        userId: item.userId, userSuppliedKey: item.userSuppliedKey, deadlineAtMs: operationDeadlineMs,
      });
      const credential = await dependencies.resolveProviderCredentialFn(item);
      if (!providerStartedBefore) {
        if (item.cancelRequested) {
          return cancelledDecision;
        }
        if (item.attemptCount > item.maxAttempts) {
          return decideTerminal("failed", {
            code: "RETRY_EXHAUSTED",
            message: `Card image generation did not complete within its ${item.maxAttempts} bounded attempts.`,
          });
        }
        if (item.onlyMissingImages && inspection.card.targetSideShowsImage) {
          return decideTerminal("skipped", {
            code: "IMAGE_ALREADY_PRESENT",
            message: "The card side already shows an image, so none was generated.",
          });
        }
        if (!entitlement.allowed) {
          return decideTerminal("failed", { code: entitlement.code, message: entitlement.message });
        }
        if (credential.kind === "unavailable") {
          return decideTerminal("failed", { code: credential.code, message: credential.message });
        }
      }

      await dependencies.generateFn({
        queue: {
          itemId: item.itemId,
          generation: item.generation,
          beforeProviderAttempt: async () => {
            const started = await dependencies.startProviderFn(item, bookkeepingDeadline());
            if (started !== "started") {
              throw new CardImageJobFenceRefusedError(started);
            }
            providerStartedNow = true;
          },
          afterProviderImage: async (image) => {
            try {
              await dependencies.recordUsageFn(item, {
                providerRequestId: image.providerRequestId,
                inputTokens: image.usageCounters?.inputTokens ?? null,
                outputTokens: image.usageCounters?.outputTokens ?? null,
              }, bookkeepingDeadline());
            } catch (error) {
              dependencies.log({
                action: "card_image_job_item_usage_unrecorded", ...logContext, outcome: null,
                ...describeError(error),
              });
            }
            try {
              await dependencies.noteProviderAnsweredFn(item.provider, bookkeepingDeadline());
            } catch (error) {
              dependencies.log({
                action: "card_image_job_provider_gate_unrecorded", ...logContext, outcome: null,
                ...describeError(error),
              });
            }
          },
          assertPlacementInExecutor: async (executor) => {
            if (!(await dependencies.assertLeaseInExecutorFn(executor, item))) {
              throw new CardImageJobPlacementRefusedError("LEASE_LOST");
            }
            const targetText = await dependencies.loadCardTargetTextForPlacementInExecutorFn(executor, item);
            if (targetText === null) {
              throw new CardImageJobPlacementRefusedError("CARD_NOT_FOUND");
            }
            if (item.onlyMissingImages && cardSideShowsImage(targetText, operation.mediaAssetId)) {
              throw new CardImageJobPlacementRefusedError("IMAGE_ALREADY_PRESENT");
            }
          },
        },
        userId: item.userId,
        workspaceId: item.workspaceId,
        cardId: item.cardId,
        targetSide: item.targetSide,
        imagePrompt: item.imagePrompt,
        altText: item.altText,
        replicaId: item.replicaId,
        // Only a resumed generation can reach here unentitled, and it never requests the provider.
        tierAtCall: entitlement.allowed ? entitlement.tierAtCall : freeEntitlementTier,
        userOpenAIApiKey: credential.kind === "user_key" ? credential.key : null,
        aiConsentId: null,
        observationContext: {
          scope: {
            ...input.observationScope,
            userId: item.userId,
            workspaceId: item.workspaceId,
            // One id for every paid call of the item, so its usage facts and logs line up with it.
            requestId: `card-image-job-item:${item.itemId}`,
          },
        },
        signal: new AbortController().signal,
        operationDeadlineMs,
      });
      return promotionPending;
    } catch (error) {
      const decision = classifyCardImageJobFailure(error, {
        providerStartedBefore,
        providerStartedNow,
        attemptCount: item.attemptCount,
        maxAttempts: item.maxAttempts,
        workerAborted: input.signal.aborted,
      });
      if (decision.action === "lease_lost") {
        return "lease_lost";
      }
      if (decision.action === "cancelled") {
        return cancelledDecision;
      }
      if (decision.action !== "retry") {
        if (decision.error.code === "UNEXPECTED_ERROR" || decision.action === "outcome_unknown") {
          dependencies.log({
            action: "card_image_job_item_unexpected_error", ...logContext, outcome: decision.action,
            ...describeError(error),
          });
        }
        return decideTerminal(decision.action, decision.error);
      }
      if (decision.providerRateLimitDelayMs !== null) {
        try {
          await dependencies.noteProviderRateLimitedFn(
            item.provider, decision.providerRateLimitDelayMs, bookkeepingDeadline(),
          );
        } catch (gateError) {
          dependencies.log({
            action: "card_image_job_provider_gate_unrecorded", ...logContext, outcome: "retry",
            ...describeError(gateError),
          });
        }
      }
      return {
        outcome: "retry_scheduled",
        settlement: {
          outcome: "retry",
          nextAttemptAt: new Date(dependencies.nowFn() + decision.delayMs),
          nextGeneration: decision.nextGeneration,
          error: decision.error,
        },
        errorCode: decision.error.code,
      };
    }
  };

  const decided = await decide();
  const result = (outcome: CardImageJobItemOutcome, errorCode: string | null): CardImageJobItemResult => ({
    itemId: item.itemId, jobId: item.jobId, workspaceId: item.workspaceId, outcome, errorCode,
    generation: item.generation, attemptCount: item.attemptCount, providerRequested: providerStartedNow,
  });
  if (decided === "lease_lost") {
    return result("lease_lost", null);
  }
  try {
    const settled = await dependencies.settleItemFn(item, decided.settlement, bookkeepingDeadline());
    return settled ? result(decided.outcome, decided.errorCode) : result("lease_lost", null);
  } catch (error) {
    dependencies.log({
      action: "card_image_job_item_unsettled", ...logContext, outcome: decided.outcome,
      ...describeError(error),
    });
    return result("unsettled", decided.errorCode);
  }
}

function assertBoundedInteger(value: number, minimum: number, maximum: number, fieldName: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${fieldName} must be an integer from ${minimum} to ${maximum}.`);
  }
}

function countOutcome(
  results: ReadonlyArray<CardImageJobItemResult>,
  outcome: CardImageJobItemOutcome,
): number {
  return results.filter((item) => item.outcome === outcome).length;
}

/**
 * Claims and runs items until the batch's item budget is spent, nothing is claimable, the stop signal
 * fires or too little time is left to start another. An empty claim ends the batch even when the
 * queue is not empty: the provider's shared gate decides when the next item may start, and the caller
 * comes back on its own interval.
 */
export async function runCardImageJobBatchWithDependencies(
  input: CardImageJobWorkerInput,
  dependencies: CardImageJobWorkerDependencies,
): Promise<CardImageJobBatchResult> {
  assertBoundedInteger(input.maximumItems, 1, maximumBatchItems, "maximumItems");
  assertBoundedInteger(input.parallelism, 1, maximumParallelism, "parallelism");
  // The lease must leave the operation its settle reserve and still cover a provider request.
  assertBoundedInteger(input.leaseDurationMs, minimumItemBudgetMs, 900_000, "leaseDurationMs");

  const results: Array<CardImageJobItemResult> = [];
  const running = new Set<Promise<void>>();
  let claimed = 0;
  let claimable = true;
  for (;;) {
    const free = Math.min(input.parallelism - running.size, input.maximumItems - claimed);
    if (
      claimable && free > 0 && !input.signal.aborted
      && dependencies.nowFn() + minimumItemBudgetMs < input.deadlineAtMs
    ) {
      const items = await dependencies.claimItemsFn({
        leaseOwner: input.leaseOwner,
        leaseDurationMs: input.leaseDurationMs,
        limit: free,
        provider: input.provider,
        providerMaxInFlight: input.providerMaxInFlight,
        providerMinStartIntervalMs: input.providerMinStartIntervalMs,
        deadlineAtMs: dependencies.nowFn() + bookkeepingDeadlineMs,
      });
      claimed += items.length;
      claimable = items.length > 0;
      for (const item of items) {
        const run: Promise<void> = processClaimedCardImageJobItemWithDependencies(item, input, dependencies)
          .then((itemResult) => { results.push(itemResult); })
          .finally(() => { running.delete(run); });
        running.add(run);
      }
      if (items.length > 0) {
        continue;
      }
    }
    if (running.size === 0) {
      break;
    }
    await Promise.race(running);
    // A finished item frees a slot of this batch and of the provider's shared bound.
    claimable = true;
  }
  return {
    claimed,
    promotionPending: countOutcome(results, "promotion_pending"),
    retryScheduled: countOutcome(results, "retry_scheduled"),
    skipped: countOutcome(results, "skipped"),
    failed: countOutcome(results, "failed"),
    outcomeUnknown: countOutcome(results, "outcome_unknown"),
    cancelled: countOutcome(results, "cancelled"),
    leaseLost: countOutcome(results, "lease_lost"),
    unsettled: countOutcome(results, "unsettled"),
    results,
  };
}

export const defaultCardImageJobWorkerDependencies: CardImageJobWorkerDependencies = {
  claimItemsFn: claimCardImageJobItems,
  inspectItemFn: inspectCardImageJobItem,
  resolveEntitlementFn: resolveCardImageJobEntitlement,
  resolveProviderCredentialFn: resolveCardImageJobProviderCredential,
  startProviderFn: startCardImageJobItemProvider,
  recordUsageFn: recordCardImageJobItemUsage,
  assertLeaseInExecutorFn: assertCardImageJobItemLeaseInExecutor,
  loadCardTargetTextForPlacementInExecutorFn: loadCardTargetTextForPlacementInExecutor,
  generateFn: generateQueuedCardImage,
  settleItemFn: settleCardImageJobItem,
  noteProviderRateLimitedFn: noteCardImageProviderRateLimited,
  noteProviderAnsweredFn: noteCardImageProviderAnswered,
  nowFn: Date.now,
  log: (record) => { console.error(JSON.stringify({ domain: "card-image-jobs", ...record })); },
};

export async function runCardImageJobBatch(input: CardImageJobWorkerInput): Promise<CardImageJobBatchResult> {
  return runCardImageJobBatchWithDependencies(input, defaultCardImageJobWorkerDependencies);
}
