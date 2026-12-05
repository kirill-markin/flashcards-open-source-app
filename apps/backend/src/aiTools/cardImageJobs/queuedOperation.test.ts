import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseExecutor } from "../../database";
import {
  deriveGeneratedCardImageOperationMetadata,
  deriveQueueItemGeneratedCardImageOperationMetadata,
} from "../../chat/cardImages/metadata";
import {
  createGeneratedCardImageOperationDependencies,
  generateQueuedCardImageWithDependencies,
  type GeneratedCardImageExternalDependencies,
  type GeneratedCardImageOperationDependencies,
} from "../../chat/cardImages/operation";
import { GeneratedCardImageProviderOutcomeUnknownError } from "../../chat/cardImages/providerTypes";
import type {
  GeneratedCardImageQueueBinding,
  QueuedGeneratedCardImageInput,
} from "../../chat/cardImages/types";
import { createBackendObservationScope } from "../../observability/sentry";

const itemId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const workspaceId = "35274129-ef97-d366-954c-955b4bb0fbf0";
const cardId = "33333333-3333-4333-8333-333333333333";
const replicaId = "44444444-4444-4444-8444-444444444444";
const userId = "queued-operation-test-user";

type Calls = Array<string>;

function createBinding(
  calls: Calls,
  overrides: Partial<GeneratedCardImageQueueBinding>,
): GeneratedCardImageQueueBinding {
  return {
    itemId,
    generation: 1,
    beforeProviderAttempt: async () => { calls.push("before-provider"); },
    afterProviderImage: async () => { calls.push("after-provider"); },
    assertPlacementInExecutor: async () => { calls.push("placement-fence"); },
    ...overrides,
  };
}

function createInput(queue: GeneratedCardImageQueueBinding): QueuedGeneratedCardImageInput {
  return {
    queue,
    userId,
    workspaceId,
    cardId,
    targetSide: "back",
    imagePrompt: "Draw a labeled plant cell.",
    altText: "Plant cell diagram",
    replicaId,
    tierAtCall: "free",
    userOpenAIApiKey: null,
    observationContext: {
      scope: createBackendObservationScope(
        "generated-media-promotion", "queued-operation-test", null, null, userId, workspaceId,
        null, null, null, null, null,
      ),
    },
    signal: new AbortController().signal,
    operationDeadlineMs: Date.now() + 120_000,
  };
}

type ExternalOverrides = Partial<GeneratedCardImageExternalDependencies>;

function createDependencies(
  calls: Calls,
  overrides: ExternalOverrides,
): GeneratedCardImageOperationDependencies {
  const refuse = (name: string) => async (): Promise<never> => {
    throw new Error(`${name} must not be reached by a queued generation.`);
  };
  const external: GeneratedCardImageExternalDependencies = {
    assertGenerationBudgetAvailableFn: async () => { calls.push("budget"); },
    assertOwnKeyGenerationBudgetAvailableFn: refuse("own-key budget"),
    markProviderStartedFn: refuse("chat provider-start flag"),
    markGeneratedMediaProviderStartedObjectFn: async () => {
      calls.push("marker");
      return { status: "first_started" };
    },
    generateProviderImageFn: async (providerInput) => {
      calls.push(`provider:maximumAttempts=${String(providerInput.maximumAttempts)}`);
      await providerInput.beforeProviderAttempt?.();
      return {
        bytes: Buffer.from("provider-image"),
        providerRequestId: "req_test_1",
        usageCounters: {
          inputTokens: 11, outputTokens: 222, cacheReadTokens: null, cacheWriteTokens: null,
          reasoningTokens: null, audioSeconds: null,
        },
      };
    },
    appendAiUsageEventFn: async () => { calls.push("usage-fact"); },
    normalizeImageBytesForCardFn: async (bytes) => ({
      bytes, mimeType: "image/jpeg", sizeBytes: bytes.byteLength,
    }) as Awaited<ReturnType<GeneratedCardImageExternalDependencies["normalizeImageBytesForCardFn"]>>,
    loadGeneratedMediaStagingObjectFn: async () => null,
    storeGeneratedMediaStagingObjectFn: async (storeInput) => {
      calls.push("stage");
      return {
        stagingStorageKey: storeInput.stagingStorageKey, mimeType: storeInput.mimeType,
        sizeBytes: storeInput.sizeBytes, sha256: storeInput.sha256,
      };
    },
    enqueueGeneratedMediaPromotionJobFn: refuse("chat promotion enqueue"),
    enqueueRunlessGeneratedMediaPromotionJobFn: async (job, assertFenceInExecutorFn) => {
      calls.push("enqueue");
      assert.equal(typeof assertFenceInExecutorFn, "function");
      await assertFenceInExecutorFn?.({} as DatabaseExecutor);
      return { outcome: "created", jobId: job.jobId, placeholderApplied: true };
    },
    ...overrides,
  };
  return {
    ...createGeneratedCardImageOperationDependencies(external),
    assertPreconditionsFn: async () => { calls.push("preconditions"); },
    withOperationLockFn: async (lockInput, callback) => {
      calls.push(`lock:${lockInput.mediaAssetId}`);
      return callback(lockInput.signal);
    },
  };
}

test("queue item identity is stable per generation and separate from every other identity", () => {
  const first = deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 1);
  assert.deepEqual(deriveQueueItemGeneratedCardImageOperationMetadata(itemId.toUpperCase(), 1), first);
  const second = deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 2);
  assert.notEqual(second.operationId, first.operationId);
  assert.notEqual(second.mediaAssetId, first.mediaAssetId);
  const chatRun = deriveGeneratedCardImageOperationMetadata(itemId, "generated-image:1");
  assert.notEqual(chatRun.operationId, first.operationId);
  assert.throws(() => deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 0), RangeError);
  assert.throws(() => deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 1.5), RangeError);
});

test("a queued generation pays once under its item identity and fences the placement", async () => {
  const calls: Calls = [];
  const metadata = deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 3);
  const usage: Array<unknown> = [];
  const result = await generateQueuedCardImageWithDependencies(
    createInput(createBinding(calls, {
      generation: 3,
      afterProviderImage: async (image) => {
        calls.push("after-provider");
        usage.push(image);
      },
    })),
    createDependencies(calls, {}),
  );

  assert.deepEqual(calls, [
    "preconditions", `lock:${metadata.mediaAssetId}`, "budget", "marker",
    "provider:maximumAttempts=1", "before-provider", "usage-fact", "after-provider", "stage",
    "enqueue", "placement-fence",
  ]);
  assert.equal(result.status, "queued");
  assert.equal(result.mediaAssetId, metadata.mediaAssetId);
  assert.deepEqual(usage, [{
    providerRequestId: "req_test_1",
    usageCounters: {
      inputTokens: 11, outputTokens: 222, cacheReadTokens: null, cacheWriteTokens: null,
      reasoningTokens: null, audioSeconds: null,
    },
  }]);
});

test("a queued generation whose start is already recorded never reaches the provider again", async () => {
  const calls: Calls = [];
  await assert.rejects(
    generateQueuedCardImageWithDependencies(
      createInput(createBinding(calls, {})),
      createDependencies(calls, {
        markGeneratedMediaProviderStartedObjectFn: async () => {
          calls.push("marker");
          return { status: "previously_started" };
        },
      }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof GeneratedCardImageProviderOutcomeUnknownError);
      assert.match(error.message, new RegExp(`queueItemId=${itemId}; generation=1`, "u"));
      return true;
    },
  );
  assert.equal(calls.some((call) => call.startsWith("provider")), false);
  assert.equal(calls.includes("enqueue"), false);
});

test("a refused provider-start fence stops a queued generation before anything is paid", async () => {
  const calls: Calls = [];
  const refusal = new Error("lease lost");
  let providerRequested = false;
  await assert.rejects(
    generateQueuedCardImageWithDependencies(
      createInput(createBinding(calls, { beforeProviderAttempt: async () => { throw refusal; } })),
      createDependencies(calls, {
        generateProviderImageFn: async (providerInput) => {
          await providerInput.beforeProviderAttempt?.();
          providerRequested = true;
          throw new Error("The provider request must not be sent.");
        },
      }),
    ),
    (error: unknown) => error === refusal,
  );
  assert.equal(providerRequested, false);
  assert.equal(calls.includes("usage-fact"), false);
  assert.equal(calls.includes("stage"), false);
});

test("a usage hook that fails cannot lose a paid image", async () => {
  const calls: Calls = [];
  const result = await generateQueuedCardImageWithDependencies(
    createInput(createBinding(calls, {
      afterProviderImage: async () => { throw new Error("usage row write failed"); },
    })),
    createDependencies(calls, {}),
  );
  assert.equal(result.status, "queued");
  assert.equal(calls.includes("stage"), true);
  assert.equal(calls.includes("enqueue"), true);
});

test("a queued generation rejects an invalid item identity before any work", async () => {
  const calls: Calls = [];
  await assert.rejects(
    generateQueuedCardImageWithDependencies(
      createInput(createBinding(calls, { itemId: "not-a-uuid" })),
      createDependencies(calls, {}),
    ),
    /queue\.itemId/u,
  );
  assert.deepEqual(calls, []);
});
