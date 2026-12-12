import assert from "node:assert/strict";
import test from "node:test";
import { deriveQueueItemGeneratedCardImageOperationMetadata } from "../../chat/cardImages/metadata";
import { GeneratedCardImageProviderOutcomeUnknownError } from "../../chat/cardImages/providerTypes";
import type { GeneratedCardImageResult, QueuedGeneratedCardImageInput } from "../../chat/cardImages/types";
import type { DatabaseExecutor } from "../../database";
import { TransientDatabaseHttpError } from "../../database/transient";
import { createBackendObservationScope } from "../../observability/sentry";
import { createMappedProviderError } from "./providerError.testSupport";
import type { CardImageJobItemInspection, CardImageJobItemSettlement } from "./repository";
import type { ClaimedCardImageJobItem } from "./types";
import {
  processClaimedCardImageJobItemWithDependencies,
  runCardImageJobBatchWithDependencies,
  type CardImageJobWorkerDependencies,
  type CardImageJobWorkerInput,
} from "./worker";

const itemId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const jobId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const workspaceId = "35274129-ef97-d366-954c-955b4bb0fbf0";
const cardId = "33333333-3333-4333-8333-333333333333";
const replicaId = "44444444-4444-4444-8444-444444444444";
const userId = "worker-test-user";

function createItem(overrides: Partial<ClaimedCardImageJobItem>): ClaimedCardImageJobItem {
  return {
    itemId, jobId, workspaceId, userId, replicaId, provider: "openai",
    userSuppliedKey: false, onlyMissingImages: true, maxAttempts: 4, cancelRequested: false,
    ordinal: 0, cardId, targetSide: "back",
    imagePrompt: "Draw a labeled plant cell.", altText: "Plant cell diagram",
    generation: 1, attemptCount: 1, providerStartedGeneration: null,
    leaseToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    ...overrides,
  };
}

function createInput(overrides: Partial<CardImageJobWorkerInput>): CardImageJobWorkerInput {
  return {
    leaseOwner: "worker-test", leaseDurationMs: 300_000, maximumItems: 10, parallelism: 2,
    provider: "openai", providerMaxInFlight: 4, providerMinStartIntervalMs: 0,
    deadlineAtMs: Date.now() + 600_000,
    observationScope: createBackendObservationScope(
      "generated-media-promotion", "worker-test", null, null, null, null, null, null, null, null, null,
    ),
    signal: new AbortController().signal,
    ...overrides,
  };
}

type Recorded = {
  settlements: Array<CardImageJobItemSettlement>;
  generated: Array<QueuedGeneratedCardImageInput>;
  providerStarts: number;
  usage: Array<unknown>;
  rateLimited: Array<number>;
  answered: number;
  logs: Array<string>;
};

type Fakes = Partial<CardImageJobWorkerDependencies> & Readonly<{
  inspection?: Partial<CardImageJobItemInspection>;
}>;

const allowedInspection: CardImageJobItemInspection = {
  actorAllowed: true, promotionJobExists: false, card: { targetSideShowsImage: false },
};

function queuedResult(input: QueuedGeneratedCardImageInput): GeneratedCardImageResult {
  return {
    status: "queued", cardId: input.cardId, targetSide: input.targetSide,
    mediaAssetId: deriveQueueItemGeneratedCardImageOperationMetadata(
      input.queue.itemId, input.queue.generation,
    ).mediaAssetId,
    mediaRegistrationApplied: false, cardAppendApplied: false, placeholderApplied: true,
    reused: false, sourceUrl: null,
  };
}

function createDependencies(fakes: Fakes): Readonly<{
  dependencies: CardImageJobWorkerDependencies;
  recorded: Recorded;
}> {
  const recorded: Recorded = {
    settlements: [], generated: [], providerStarts: 0, usage: [], rateLimited: [], answered: 0, logs: [],
  };
  const { inspection, ...overrides } = fakes;
  const dependencies: CardImageJobWorkerDependencies = {
    claimItemsFn: async () => [],
    inspectItemFn: async () => ({ ...allowedInspection, ...inspection }),
    resolveEntitlementFn: async () => ({ allowed: true, tierAtCall: "premium" }),
    resolveProviderCredentialFn: async () => ({ kind: "platform" }),
    startProviderFn: async () => {
      recorded.providerStarts += 1;
      return "started";
    },
    recordUsageFn: async (_item, usage) => {
      recorded.usage.push(usage);
      return true;
    },
    assertLeaseInExecutorFn: async () => true,
    loadCardTargetTextForPlacementInExecutorFn: async () => "Original answer",
    generateFn: async (input) => {
      recorded.generated.push(input);
      await input.queue.beforeProviderAttempt();
      await input.queue.afterProviderImage({
        providerRequestId: "req_worker_1",
        usageCounters: {
          inputTokens: 12, outputTokens: 340, cacheReadTokens: null, cacheWriteTokens: null,
          reasoningTokens: null, audioSeconds: null,
        },
      });
      await input.queue.assertPlacementInExecutor({} as DatabaseExecutor);
      return queuedResult(input);
    },
    settleItemFn: async (_item, settlement) => {
      recorded.settlements.push(settlement);
      return true;
    },
    noteProviderRateLimitedFn: async (_provider, delayMs) => { recorded.rateLimited.push(delayMs); },
    noteProviderAnsweredFn: async () => { recorded.answered += 1; },
    nowFn: Date.now,
    log: (record) => { recorded.logs.push(record.action); },
    ...overrides,
  };
  return { dependencies, recorded };
}

async function processOne(
  item: ClaimedCardImageJobItem,
  fakes: Fakes,
): Promise<Readonly<{ outcome: string; errorCode: string | null; recorded: Recorded }>> {
  const { dependencies, recorded } = createDependencies(fakes);
  const result = await processClaimedCardImageJobItemWithDependencies(item, createInput({}), dependencies);
  return { outcome: result.outcome, errorCode: result.errorCode, recorded };
}

test("a claimed item is generated once under its queue identity and left waiting for promotion", async () => {
  const item = createItem({ generation: 2 });
  const metadata = deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 2);
  const { outcome, recorded } = await processOne(item, {});

  assert.equal(outcome, "promotion_pending");
  assert.deepEqual(recorded.settlements, [{
    outcome: "promotion_pending", promotionJobId: metadata.operationId, mediaAssetId: metadata.mediaAssetId,
  }]);
  const generated = recorded.generated[0];
  assert.ok(generated !== undefined);
  assert.equal(generated.queue.itemId, itemId);
  assert.equal(generated.queue.generation, 2);
  assert.equal(generated.userId, userId);
  assert.equal(generated.replicaId, replicaId);
  assert.equal(generated.tierAtCall, "premium");
  assert.equal(generated.userOpenAIApiKey, null);
  // The operation must end before the lease does, with room left to settle.
  assert.ok(generated.operationDeadlineMs < Date.parse(item.leaseExpiresAt));
  assert.equal(recorded.providerStarts, 1);
  assert.deepEqual(recorded.usage, [{ providerRequestId: "req_worker_1", inputTokens: 12, outputTokens: 340 }]);
  assert.equal(recorded.answered, 1);
});

test("the worker rechecks actor, card, only-if-missing, entitlement and key before anything is paid", async () => {
  const refusals: ReadonlyArray<readonly [Fakes, string, string]> = [
    [{ inspection: { actorAllowed: false } }, "failed", "ACTOR_ACCESS_REVOKED"],
    [{ inspection: { card: null } }, "failed", "CARD_NOT_FOUND"],
    [{ inspection: { card: { targetSideShowsImage: true } } }, "skipped", "IMAGE_ALREADY_PRESENT"],
    [
      { resolveEntitlementFn: async () => ({ allowed: false, code: "SIGN_IN_REQUIRED", message: "Sign in." }) },
      "failed", "SIGN_IN_REQUIRED",
    ],
    [
      { resolveProviderCredentialFn: async () => ({ kind: "unavailable", code: "USER_KEY_UNAVAILABLE", message: "No key." }) },
      "failed", "USER_KEY_UNAVAILABLE",
    ],
  ];
  for (const [fakes, expectedOutcome, expectedCode] of refusals) {
    const { outcome, errorCode, recorded } = await processOne(createItem({}), fakes);
    assert.deepEqual([outcome, errorCode], [expectedOutcome, expectedCode]);
    assert.equal(recorded.generated.length, 0);
    assert.equal(recorded.providerStarts, 0);
  }
});

test("only-if-missing is not applied to a job that did not ask for it", async () => {
  const { outcome } = await processOne(
    createItem({ onlyMissingImages: false }),
    { inspection: { card: { targetSideShowsImage: true } } },
  );
  assert.equal(outcome, "promotion_pending");
});

test("a cancelled job stops an unpaid item, at the claim and at the paid-call fence", async () => {
  const atClaim = await processOne(createItem({ cancelRequested: true }), {});
  assert.equal(atClaim.outcome, "cancelled");
  assert.equal(atClaim.recorded.generated.length, 0);

  const atFence = await processOne(createItem({}), { startProviderFn: async () => "cancel_requested" });
  assert.equal(atFence.outcome, "cancelled");
  assert.deepEqual(atFence.recorded.settlements, [{ outcome: "cancelled" }]);
  assert.equal(atFence.recorded.usage.length, 0);
});

test("the paid-call fence refuses a spent cap and a lost lease without a provider request", async () => {
  const capped = await processOne(createItem({}), { startProviderFn: async () => "cost_cap_reached" });
  assert.deepEqual([capped.outcome, capped.errorCode], ["failed", "COST_CAP_REACHED"]);
  assert.equal(capped.recorded.usage.length, 0);

  const lost = await processOne(createItem({}), { startProviderFn: async () => "lease_lost" });
  assert.equal(lost.outcome, "lease_lost");
  // The item belongs to its next holder: this worker writes nothing more about it.
  assert.deepEqual(lost.recorded.settlements, []);
});

test("an item out of attempts ends unpaid", async () => {
  const { outcome, errorCode, recorded } = await processOne(createItem({ attemptCount: 5 }), {});
  assert.deepEqual([outcome, errorCode], ["failed", "RETRY_EXHAUSTED"]);
  assert.equal(recorded.generated.length, 0);
});

test("a restarted worker records the promotion job an earlier holder already enqueued", async () => {
  const metadata = deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 1);
  const { outcome, recorded } = await processOne(
    createItem({ providerStartedGeneration: 1, attemptCount: 9, cancelRequested: true }),
    { inspection: { promotionJobExists: true } },
  );
  assert.equal(outcome, "promotion_pending");
  assert.deepEqual(recorded.settlements, [{
    outcome: "promotion_pending", promotionJobId: metadata.operationId, mediaAssetId: metadata.mediaAssetId,
  }]);
  assert.equal(recorded.generated.length, 0);
});

test("a restarted worker resumes a started generation under the same identity and never pays again", async () => {
  // Cancelled, out of attempts and with an image now on the card: none of that may strand a paid image.
  const item = createItem({
    providerStartedGeneration: 1, attemptCount: 9, cancelRequested: true, onlyMissingImages: true,
  });
  const resumed = await processOne(item, {
    inspection: { card: { targetSideShowsImage: true } },
    generateFn: async (input) => queuedResult(input),
  });
  assert.equal(resumed.outcome, "promotion_pending");
  assert.equal(resumed.recorded.providerStarts, 0);

  const unknown = await processOne(item, {
    generateFn: async (input) => {
      throw new GeneratedCardImageProviderOutcomeUnknownError({
        identityKind: "queue_item", itemId: input.queue.itemId, generation: input.queue.generation,
        operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      });
    },
  });
  assert.deepEqual([unknown.outcome, unknown.errorCode], ["outcome_unknown", "PROVIDER_OUTCOME_UNKNOWN"]);
  assert.equal(unknown.recorded.settlements[0]?.outcome, "outcome_unknown");
});

test("a provider rate limit closes the shared gate and retries under a new identity", async () => {
  const rateLimit = await createMappedProviderError(429, "rate_limit_exceeded", new Headers({ "retry-after": "9" }));
  const { outcome, errorCode, recorded } = await processOne(createItem({}), {
    generateFn: async (input) => {
      await input.queue.beforeProviderAttempt();
      throw rateLimit;
    },
  });
  assert.deepEqual([outcome, errorCode], ["retry_scheduled", "PROVIDER_RATE_LIMITED"]);
  assert.deepEqual(recorded.rateLimited, [9_000]);
  const settlement = recorded.settlements[0];
  assert.ok(settlement !== undefined && settlement.outcome === "retry");
  assert.equal(settlement.nextGeneration, true);
  assert.ok(settlement.nextAttemptAt.getTime() >= Date.now() + 8_000);
});

test("an unanswered provider request is never retried", async () => {
  const serverError = await createMappedProviderError(500, null, null);
  const { outcome, recorded } = await processOne(createItem({}), {
    generateFn: async (input) => {
      await input.queue.beforeProviderAttempt();
      throw serverError;
    },
  });
  assert.equal(outcome, "outcome_unknown");
  assert.deepEqual(recorded.settlements.map((settlement) => settlement.outcome), ["outcome_unknown"]);
  assert.deepEqual(recorded.rateLimited, []);
});

test("a failure before the provider was requested is retried under the same identity with backoff", async () => {
  const { outcome, recorded } = await processOne(createItem({ attemptCount: 2 }), {
    inspectItemFn: async () => { throw new TransientDatabaseHttpError(new Error("pg down")); },
  });
  assert.equal(outcome, "retry_scheduled");
  const settlement = recorded.settlements[0];
  assert.ok(settlement !== undefined && settlement.outcome === "retry");
  assert.equal(settlement.nextGeneration, false);
  assert.ok(settlement.nextAttemptAt.getTime() >= Date.now() + 25_000);
});

test("the placement fence refuses a lost lease, a deleted card and a side that gained an image", async () => {
  const placementCases: ReadonlyArray<readonly [Fakes, string, string | null]> = [
    [{ assertLeaseInExecutorFn: async () => false }, "lease_lost", null],
    [{ loadCardTargetTextForPlacementInExecutorFn: async () => null }, "failed", "CARD_NOT_FOUND"],
    [
      { loadCardTargetTextForPlacementInExecutorFn: async () => "Answer\n\n![other](https://example.com/x.png)" },
      "skipped", "IMAGE_ALREADY_PRESENT",
    ],
  ];
  for (const [fakes, expectedOutcome, expectedCode] of placementCases) {
    const { outcome, errorCode } = await processOne(createItem({}), fakes);
    assert.deepEqual([outcome, errorCode], [expectedOutcome, expectedCode]);
  }
  // Its own placeholder is not "an image already present": a resumed placement must not refuse itself.
  const own = deriveQueueItemGeneratedCardImageOperationMetadata(itemId, 1).mediaAssetId;
  const resumed = await processOne(createItem({}), {
    loadCardTargetTextForPlacementInExecutorFn: async () => `Answer\n\n![alt](fcasset:${own}?state=pending)`,
  });
  assert.equal(resumed.outcome, "promotion_pending");
});

test("a failed usage note never loses the paid image", async () => {
  const { outcome, recorded } = await processOne(createItem({}), {
    recordUsageFn: async () => { throw new Error("usage write failed"); },
  });
  assert.equal(outcome, "promotion_pending");
  assert.deepEqual(recorded.logs, ["card_image_job_item_usage_unrecorded"]);
});

test("a settlement another holder already superseded is reported as a lost lease", async () => {
  const { outcome } = await processOne(createItem({}), { settleItemFn: async () => false });
  assert.equal(outcome, "lease_lost");
});

test("a settlement that cannot be written leaves the item to lease recovery", async () => {
  const { outcome, recorded } = await processOne(createItem({}), {
    settleItemFn: async () => { throw new TransientDatabaseHttpError(new Error("pg down")); },
  });
  assert.equal(outcome, "unsettled");
  assert.deepEqual(recorded.logs, ["card_image_job_item_unsettled"]);
});

test("a batch keeps its parallelism, its item budget and stops when nothing is claimable", async () => {
  const queue = Array.from({ length: 5 }, (_, index) => createItem({
    itemId: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${index}`, ordinal: index,
  }));
  const claimLimits: Array<number> = [];
  let inFlight = 0;
  let maximumInFlight = 0;
  const { dependencies } = createDependencies({
    claimItemsFn: async (claimInput) => {
      claimLimits.push(claimInput.limit);
      assert.equal(claimInput.providerMaxInFlight, 4);
      return queue.splice(0, claimInput.limit);
    },
    generateFn: async (input) => {
      inFlight += 1;
      maximumInFlight = Math.max(maximumInFlight, inFlight);
      await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
      inFlight -= 1;
      return queuedResult(input);
    },
  });

  const result = await runCardImageJobBatchWithDependencies(
    createInput({ parallelism: 2, maximumItems: 4 }), dependencies,
  );

  assert.equal(result.claimed, 4);
  assert.equal(result.promotionPending, 4);
  assert.equal(maximumInFlight, 2);
  assert.ok(claimLimits.every((limit) => limit >= 1 && limit <= 2));
  assert.equal(queue.length, 1);
});

test("a batch claims nothing once it is stopping or out of time", async () => {
  let claims = 0;
  const { dependencies } = createDependencies({
    claimItemsFn: async () => {
      claims += 1;
      return [];
    },
  });
  const stopping = new AbortController();
  stopping.abort();
  assert.equal(
    (await runCardImageJobBatchWithDependencies(createInput({ signal: stopping.signal }), dependencies)).claimed,
    0,
  );
  assert.equal(
    (await runCardImageJobBatchWithDependencies(
      createInput({ deadlineAtMs: Date.now() + 5_000 }), dependencies,
    )).claimed,
    0,
  );
  assert.equal(claims, 0);
});
