import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import {
  hasOperatorOpenAIApiKey,
  readChatDeploymentMode,
  readStandaloneAiFunding,
  standaloneAiProviderNotConfiguredCode,
  standaloneOwnOpenAIKeyRequiredCode,
  type ChatDeploymentMode,
} from "../../chat/deployment";
import type { BackendObservationScope } from "../../observability/sentry";
import { cardImageJobProvider } from "./types";
import type { CardImageJobBatchResult, CardImageJobWorkerInput } from "./worker";

/**
 * Self-hosted card image jobs: the opt-in switch every process reads, and the generation loop the
 * standalone chat worker (entrypoints/chat-worker-node.ts) runs beside its chat dispatch loop. The loop
 * only calls `runCardImageJobBatch`; a generated image ends `promotion_pending`, and the media
 * maintenance process attaches it through the existing generated-media promotion job.
 */

/** Strict opt-in. Unset or "false" keeps the `card_images` tool and the worker loop off. */
export const cardImageJobsEnabledEnv = "NIBOMO_MCP_CARD_IMAGES_ENABLED";
/**
 * Declared by the self-hosted Compose overlays: `operator` only in compose.ai.yml, `user-key` only in
 * compose.ai-user-key.yml, `none` otherwise. A process that never sees the provider key (MCP) decides
 * from this alone; the worker also checks it against the key and funding it actually has.
 */
export const cardImageGenerationFundingEnv = "NIBOMO_CARD_IMAGE_GENERATION_FUNDING";

export type CardImageGenerationFunding = "none" | "operator" | "user-key";

export type CardImageJobsMode =
  | Readonly<{ enabled: false }>
  | Readonly<{
    enabled: true;
    deployment: ChatDeploymentMode;
    /**
     * `available`: jobs may be admitted and run on the operator's key. `refused`: generation answers
     * `code`, while the asset actions (list, attach, remove, status, cancel) stay served.
     */
    generation:
      | Readonly<{ status: "available" }>
      | Readonly<{ status: "refused"; code: string; message: string }>;
  }>;

export function readCardImageJobsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[cardImageJobsEnabledEnv]?.trim() ?? "";
  if (value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${cardImageJobsEnabledEnv} must be "true" or "false"; got ${JSON.stringify(value)}`);
}

export function readCardImageGenerationFunding(env: NodeJS.ProcessEnv = process.env): CardImageGenerationFunding {
  const value = env[cardImageGenerationFundingEnv]?.trim() ?? "";
  if (value === "" || value === "none") return "none";
  if (value === "operator" || value === "user-key") return value;
  throw new Error(
    `${cardImageGenerationFundingEnv} must be "none", "operator" or "user-key"; got ${JSON.stringify(value)}`,
  );
}

const userKeyRefusal = {
  status: "refused",
  code: standaloneOwnOpenAIKeyRequiredCode,
  message: "This self-hosted server runs AI only with each person's own OpenAI API key, which queued card image jobs cannot use; nothing was queued.",
} as const;

const notConfiguredRefusal = {
  status: "refused",
  code: standaloneAiProviderNotConfiguredCode,
  message: "Card image generation is not configured on this self-hosted server: the operator has not enabled operator-funded AI.",
} as const;

/**
 * The mode for one process. Throws (the caller refuses to start) for a malformed value, or for a
 * standalone-only process (`requireStandalone`, i.e. mcp-node and chat-worker-node) that is enabled
 * without NIBOMO_DEPLOYMENT=standalone. On AWS the flag only turns the tool on: funding there stays
 * decided by the existing admission check, unchanged.
 */
export function readCardImageJobsMode(
  env: NodeJS.ProcessEnv,
  options: Readonly<{ requireStandalone: boolean }>,
): CardImageJobsMode {
  if (!readCardImageJobsEnabled(env)) return { enabled: false };
  const deployment = readChatDeploymentMode(env);
  if (deployment !== "standalone") {
    if (options.requireStandalone) {
      throw new Error(
        `${cardImageJobsEnabledEnv}=true in a self-hosted process requires NIBOMO_DEPLOYMENT=standalone.`,
      );
    }
    return { enabled: true, deployment, generation: { status: "available" } };
  }
  const funding = readCardImageGenerationFunding(env);
  return {
    enabled: true,
    deployment,
    generation: funding === "operator"
      ? { status: "available" }
      : funding === "user-key" ? userKeyRefusal : notConfiguredRefusal,
  };
}

/**
 * The worker's own cross-check of the declared funding against what it can actually pay with. A
 * declaration of `operator` without the operator key, or with `user-key` chat funding, is a
 * configuration error: the worker refuses to start rather than leave admitted jobs to fail.
 */
export function assertCardImageWorkerFundingConsistent(env: NodeJS.ProcessEnv): void {
  if (readCardImageGenerationFunding(env) !== "operator") return;
  if (readStandaloneAiFunding(env) !== "operator") {
    throw new Error(
      `${cardImageGenerationFundingEnv}=operator contradicts NIBOMO_STANDALONE_AI_FUNDING=user-key.`,
    );
  }
  if (!hasOperatorOpenAIApiKey(env)) {
    throw new Error(
      `${cardImageGenerationFundingEnv}=operator needs the operator's OPENAI_API_KEY on the worker.`,
    );
  }
}

export type StandaloneCardImageJobWorkerConfig = Readonly<{
  workerId: string;
  leaseDurationMs: number;
  maximumItemsPerBatch: number;
  parallelism: number;
  providerMaxInFlight: number;
  providerMinStartIntervalMs: number;
  batchBudgetMs: number;
  pollIntervalMs: number;
  shutdownGraceMs: number;
}>;

function readBoundedInteger(
  env: NodeJS.ProcessEnv, name: string, defaultValue: number, minimum: number, maximum: number,
): number {
  const raw = env[name]?.trim() ?? "";
  if (raw === "") return defaultValue;
  const value = /^[0-9]+$/u.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

/** Bounds follow `runCardImageJobBatch`'s own (lease 120 s-900 s, parallelism ≤ 16, items ≤ 1000). */
export function readStandaloneCardImageJobWorkerConfig(
  env: NodeJS.ProcessEnv,
  shutdownGraceMs: number,
): StandaloneCardImageJobWorkerConfig {
  const explicitId = env.CARD_IMAGE_WORKER_ID?.trim() ?? "";
  const workerId = explicitId !== ""
    ? explicitId
    : `card-image:${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  if (workerId.length > 200 || /[\u0000-\u001f\u007f]/u.test(workerId)) {
    throw new Error("CARD_IMAGE_WORKER_ID must be at most 200 printable characters");
  }
  const leaseDurationMs = readBoundedInteger(env, "CARD_IMAGE_WORKER_LEASE_MS", 300_000, 120_000, 900_000);
  const batchBudgetMs = readBoundedInteger(env, "CARD_IMAGE_WORKER_BATCH_BUDGET_MS", 600_000, 180_000, 3_600_000);
  return {
    workerId,
    leaseDurationMs,
    maximumItemsPerBatch: readBoundedInteger(env, "CARD_IMAGE_WORKER_BATCH_ITEMS", 20, 1, 1_000),
    parallelism: readBoundedInteger(env, "CARD_IMAGE_WORKER_PARALLELISM", 2, 1, 16),
    providerMaxInFlight: readBoundedInteger(env, "CARD_IMAGE_WORKER_PROVIDER_MAX_IN_FLIGHT", 4, 1, 64),
    providerMinStartIntervalMs: readBoundedInteger(env, "CARD_IMAGE_WORKER_PROVIDER_MIN_START_INTERVAL_MS", 0, 0, 60_000),
    batchBudgetMs,
    pollIntervalMs: readBoundedInteger(env, "CARD_IMAGE_WORKER_POLL_INTERVAL_MS", 5_000, 1_000, 300_000),
    shutdownGraceMs,
  };
}

export type StandaloneCardImageJobWorkerDependencies = Readonly<{
  runBatchFn: (input: CardImageJobWorkerInput) => Promise<CardImageJobBatchResult>;
  observationScope: BackendObservationScope;
  nowFn: () => number;
  log: (record: Readonly<Record<string, unknown>>) => void;
}>;

export type StandaloneCardImageJobWorkerHealth = Readonly<{
  started: boolean;
  stopping: boolean;
  batchRunning: boolean;
  lastBatchSucceededAtMs: number | null;
  lastBatchFailed: boolean;
}>;

export type StandaloneCardImageJobWorker = Readonly<{
  run: () => Promise<void>;
  /**
   * Stops new claims and waits up to the grace for the running batch. Items still running past it keep
   * their lease; when it expires, the next holder replays the same operation identity. Returns whether
   * the batch drained.
   */
  stop: () => Promise<boolean>;
  health: () => StandaloneCardImageJobWorkerHealth;
}>;

function describeError(error: unknown): Readonly<{ errorClass: string; errorMessage: string }> {
  return error instanceof Error
    ? { errorClass: error.name, errorMessage: error.message }
    : { errorClass: "NonError", errorMessage: String(error) };
}

export function createStandaloneCardImageJobWorker(
  config: StandaloneCardImageJobWorkerConfig,
  dependencies: StandaloneCardImageJobWorkerDependencies,
): StandaloneCardImageJobWorker {
  const stopController = new AbortController();
  let started = false;
  let batchRunning = false;
  let lastBatchSucceededAtMs: number | null = null;
  let lastBatchFailed = false;
  let loopDone: Promise<void> | null = null;

  const idle = (delayMs: number): Promise<void> => new Promise<void>((resolve) => {
    if (stopController.signal.aborted) { resolve(); return; }
    const timer = setTimeout(done, delayMs);
    function done(): void {
      clearTimeout(timer);
      stopController.signal.removeEventListener("abort", done);
      resolve();
    }
    stopController.signal.addEventListener("abort", done, { once: true });
  });

  async function loop(): Promise<void> {
    while (!stopController.signal.aborted) {
      let claimed = 0;
      batchRunning = true;
      try {
        const result = await dependencies.runBatchFn({
          leaseOwner: config.workerId,
          leaseDurationMs: config.leaseDurationMs,
          maximumItems: config.maximumItemsPerBatch,
          parallelism: config.parallelism,
          provider: cardImageJobProvider,
          providerMaxInFlight: config.providerMaxInFlight,
          providerMinStartIntervalMs: config.providerMinStartIntervalMs,
          deadlineAtMs: dependencies.nowFn() + config.batchBudgetMs,
          observationScope: dependencies.observationScope,
          signal: stopController.signal,
        });
        claimed = result.claimed;
        lastBatchSucceededAtMs = dependencies.nowFn();
        lastBatchFailed = false;
        if (result.claimed > 0) {
          const { results: _results, ...counts } = result;
          dependencies.log({ action: "card_image_worker_batch_done", ...counts });
        }
      } catch (error) {
        // Leases this batch held expire on their own; the next holder replays the same identity.
        lastBatchFailed = true;
        dependencies.log({ action: "card_image_worker_batch_failed", ...describeError(error) });
      } finally {
        batchRunning = false;
      }
      // A batch that claimed work goes straight on; an empty or failed one waits the poll interval.
      if (claimed === 0) await idle(config.pollIntervalMs);
    }
  }

  return {
    run: async () => {
      if (started) throw new Error("The card image job worker is already running");
      started = true;
      dependencies.log({ action: "card_image_worker_started", workerId: config.workerId });
      loopDone = loop();
      await loopDone;
    },
    stop: async () => {
      stopController.abort();
      if (loopDone === null) return true;
      let timer: NodeJS.Timeout | undefined;
      const drained = await Promise.race([
        loopDone.then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), config.shutdownGraceMs); }),
      ]);
      clearTimeout(timer);
      dependencies.log({ action: "card_image_worker_stopped", drained });
      return drained;
    },
    health: () => ({
      started,
      stopping: stopController.signal.aborted,
      batchRunning,
      lastBatchSucceededAtMs,
      lastBatchFailed,
    }),
  };
}
