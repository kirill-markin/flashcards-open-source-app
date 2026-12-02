import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  assertGeneratedCardImageGenerationBudgetAvailable,
  assertOwnKeyGeneratedCardImageGenerationBudgetAvailable,
} from "../../chat/cardImages/generationBudget";
import { deriveQueueItemGeneratedCardImageOperationMetadata } from "../../chat/cardImages/metadata";
import {
  createGeneratedCardImageOperationDependencies,
  generateQueuedCardImageWithDependencies,
  type GeneratedCardImageExternalDependencies,
} from "../../chat/cardImages/operation";
import {
  enqueueGeneratedMediaPromotionJob,
  enqueueRunlessGeneratedMediaPromotionJob,
} from "../../chat/cardImages/promotion/jobs";
import { transactionWithWorkspaceScope } from "../../database";
import { closeSessionAdvisoryLockPoolForTests } from "../../database/sessionAdvisoryLock";
import type { GeneratedMediaStagingObject } from "../../mediaAssets/storage";
import { createBackendObservationScope } from "../../observability/sentry";
import { HttpError } from "../../shared/errors";
import { type PostgresIntegrationFixture, withPostgresIntegrationFixture } from "../../testSupport/postgresIntegration";
import {
  admitCardImageJobWithDependencies,
  defaultCardImageJobAdmissionDependencies,
  type CardImageJobAdmissionDependencies,
} from "./admission";
import { cancelCardImageJob, getCardImageJobStatus, retryFailedCardImageJobItems } from "./control";
import { createMappedProviderError } from "./providerError.testSupport";
import {
  assertCardImageJobItemLeaseInExecutor,
  claimCardImageJobItems,
  noteCardImageProviderRateLimited,
  settleCardImageJobItem,
  startCardImageJobItemProvider,
} from "./repository";
import type {
  CardImageJobActor,
  CardImageJobAdmissionRequest,
  CardImageJobItemStatus,
  ClaimedCardImageJobItem,
} from "./types";
import {
  defaultCardImageJobWorkerDependencies,
  runCardImageJobBatchWithDependencies,
  type CardImageJobBatchResult,
  type CardImageJobWorkerDependencies,
} from "./worker";

type CardRow = Readonly<{ front_text: string; back_text: string }>;
type ItemRow = Readonly<{
  item_id: string; ordinal: number; card_id: string; target_side: string; image_prompt: string;
  alt_text: string; state: string; generation: number; attempt_count: number;
  provider_started_generation: number | null; provider_call_count: number; paid_image_count: number;
  promotion_job_id: string | null; last_error_code: string | null;
}>;

function actorOf(fixture: PostgresIntegrationFixture, overrides: Partial<CardImageJobActor>): CardImageJobActor {
  return {
    userId: fixture.userId, workspaceId: fixture.workspaceId, connectionId: "connection-1",
    accountKind: "account", surface: "mcp", ...overrides,
  };
}

function admissionDependencies(fixture: PostgresIntegrationFixture): CardImageJobAdmissionDependencies {
  return {
    ...defaultCardImageJobAdmissionDependencies,
    ensureReplicaFn: async () => fixture.replicaId,
    assertFundingAdmissibleFn: () => undefined,
    resolveEntitlementFn: async () => ({ allowed: true, tierAtCall: "free" }),
  };
}

function request(overrides: Partial<CardImageJobAdmissionRequest>): CardImageJobAdmissionRequest {
  return {
    idempotencyKey: `key-${randomUUID()}`,
    selection: { kind: "tags", tags: ["biology"] },
    targetSide: null,
    template: { imagePrompt: "Illustrate: {{back}}", altText: "Illustration of {{front}}" },
    cardPrompts: [],
    onlyMissingImages: true,
    dryRun: false,
    costCap: { maxImages: null, maxUsd: null },
    concurrency: null,
    funding: "platform",
    ...overrides,
  };
}

async function createCard(
  fixture: PostgresIntegrationFixture,
  frontText: string,
  backText: string,
  tags: ReadonlyArray<string>,
): Promise<string> {
  const cardId = randomUUID();
  await fixture.ownerPool.query(
    `INSERT INTO content.cards (
       card_id, workspace_id, front_text, back_text, card_type, metadata, tags, effort_level, due_at, created_at,
       reps, lapses, fsrs_card_state, fsrs_step_index, fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at,
       fsrs_scheduled_days, client_updated_at, last_modified_by_replica_id, last_operation_id
     ) VALUES ($1, $2, $3, $4, 'basic', $5::jsonb, $6::text[], 'fast', NULL, clock_timestamp(), 0, 0, 'new',
       NULL, NULL, NULL, NULL, NULL, clock_timestamp(), $7, $8)`,
    [
      cardId, fixture.workspaceId, frontText, backText, JSON.stringify({ version: 1, source: null }),
      tags, fixture.replicaId, `card-image-jobs-integration-${cardId}`,
    ],
  );
  return cardId;
}

async function loadItems(fixture: PostgresIntegrationFixture, jobId: string): Promise<ReadonlyArray<ItemRow>> {
  const result = await fixture.ownerPool.query<ItemRow>(
    `SELECT item_id, ordinal, card_id, target_side, image_prompt, alt_text, state, generation, attempt_count,
       provider_started_generation, provider_call_count, paid_image_count, promotion_job_id, last_error_code
     FROM ai.card_image_job_items WHERE job_id = $1 ORDER BY ordinal`,
    [jobId],
  );
  return result.rows;
}

async function loadCard(fixture: PostgresIntegrationFixture, cardId: string): Promise<CardRow> {
  const result = await fixture.ownerPool.query<CardRow>(
    "SELECT front_text, back_text FROM content.cards WHERE card_id = $1", [cardId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error(`Card fixture is missing. cardId=${cardId}`);
  return row;
}

/** The provider gate is one row per provider for the whole database, so every test starts it open. */
async function openProviderGate(fixture: PostgresIntegrationFixture): Promise<void> {
  await fixture.ownerPool.query(
    `UPDATE ai.card_image_provider_throttles
     SET next_start_at = clock_timestamp(), backoff_until = NULL, consecutive_rate_limits = 0`,
  );
}

function claim(
  overrides: Partial<Parameters<typeof claimCardImageJobItems>[0]>,
): Promise<ReadonlyArray<ClaimedCardImageJobItem>> {
  return claimCardImageJobItems({
    leaseOwner: "card-image-jobs-integration", leaseDurationMs: 60_000, limit: 10, provider: "openai",
    providerMaxInFlight: 64, providerMinStartIntervalMs: 0, deadlineAtMs: Date.now() + 10_000,
    ...overrides,
  });
}

async function admit(
  fixture: PostgresIntegrationFixture,
  overrides: Partial<CardImageJobAdmissionRequest>,
  actorOverrides: Partial<CardImageJobActor> = {},
): Promise<string> {
  const result = await admitCardImageJobWithDependencies(
    actorOf(fixture, actorOverrides), request(overrides), admissionDependencies(fixture),
  );
  if (result.outcome === "dry_run") throw new Error("Expected a stored card image job.");
  return result.job.jobId;
}

async function statusCounts(
  fixture: PostgresIntegrationFixture,
  jobId: string,
): Promise<Readonly<{ status: string; counts: Readonly<Record<CardImageJobItemStatus, number>> }>> {
  const page = await getCardImageJobStatus(actorOf(fixture, {}), { jobId, cursor: null, limit: 1, statuses: null });
  return { status: page.job.status, counts: page.job.itemCounts };
}

async function assertRefused(run: Promise<unknown>, statusCode: number, code: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof HttpError, `Expected an HttpError, got ${String(error)}`);
    assert.deepEqual([error.statusCode, error.code], [statusCode, code]);
    return true;
  });
}

type FakeImageBackend = Readonly<{
  external: GeneratedCardImageExternalDependencies;
  providerCalls: () => number;
}>;

/**
 * The image operation's outside world held in memory: the provider and object storage. Everything
 * that touches PostgreSQL - the budget, the operation lock, the promotion job and the card
 * placeholder - stays the real implementation.
 */
function createFakeImageBackend(
  beforeImage: (call: number) => Promise<void>,
): FakeImageBackend {
  const staged = new Map<string, GeneratedMediaStagingObject>();
  const started = new Set<string>();
  let providerCalls = 0;
  const refuse = (name: string) => async (): Promise<never> => {
    throw new Error(`${name} must not be reached by a queued generation.`);
  };
  return {
    providerCalls: () => providerCalls,
    external: {
      assertGenerationBudgetAvailableFn: assertGeneratedCardImageGenerationBudgetAvailable,
      assertOwnKeyGenerationBudgetAvailableFn: assertOwnKeyGeneratedCardImageGenerationBudgetAvailable,
      markProviderStartedFn: refuse("chat provider-start flag"),
      markGeneratedMediaProviderStartedObjectFn: async (input) => {
        if (started.has(input.stagingStorageKey)) return { status: "previously_started" };
        started.add(input.stagingStorageKey);
        return { status: "first_started" };
      },
      generateProviderImageFn: async (providerInput) => {
        assert.equal(providerInput.maximumAttempts, 1);
        await providerInput.beforeProviderAttempt?.();
        providerCalls += 1;
        await beforeImage(providerCalls);
        return {
          bytes: Buffer.from(`generated-image-${randomUUID()}`),
          providerRequestId: `req_integration_${providerCalls}`,
          usageCounters: {
            inputTokens: 10, outputTokens: 200, cacheReadTokens: null, cacheWriteTokens: null,
            reasoningTokens: null, audioSeconds: null,
          },
        };
      },
      appendAiUsageEventFn: async () => undefined,
      normalizeImageBytesForCardFn: async (bytes) => ({
        bytes, mimeType: "image/jpeg", sizeBytes: bytes.byteLength,
      }) as Awaited<ReturnType<GeneratedCardImageExternalDependencies["normalizeImageBytesForCardFn"]>>,
      loadGeneratedMediaStagingObjectFn: async (input) => staged.get(input.stagingStorageKey) ?? null,
      storeGeneratedMediaStagingObjectFn: async (input) => {
        const object: GeneratedMediaStagingObject = {
          stagingStorageKey: input.stagingStorageKey, mimeType: input.mimeType,
          sizeBytes: input.sizeBytes, sha256: createHash("sha256").update(input.bytes).digest("hex"),
        };
        staged.set(input.stagingStorageKey, object);
        return object;
      },
      enqueueGeneratedMediaPromotionJobFn: enqueueGeneratedMediaPromotionJob,
      enqueueRunlessGeneratedMediaPromotionJobFn: enqueueRunlessGeneratedMediaPromotionJob,
    },
  };
}

function workerDependencies(backend: FakeImageBackend): CardImageJobWorkerDependencies {
  const operationDependencies = createGeneratedCardImageOperationDependencies(backend.external);
  return {
    ...defaultCardImageJobWorkerDependencies,
    resolveEntitlementFn: async () => ({ allowed: true, tierAtCall: "free" }),
    generateFn: async (input) => generateQueuedCardImageWithDependencies(input, operationDependencies),
    log: () => undefined,
  };
}

function runBatch(
  dependencies: CardImageJobWorkerDependencies,
  maximumItems: number,
): Promise<CardImageJobBatchResult> {
  return runCardImageJobBatchWithDependencies({
    leaseOwner: "card-image-jobs-integration-worker", leaseDurationMs: 180_000, maximumItems,
    parallelism: 2, provider: "openai", providerMaxInFlight: 8, providerMinStartIntervalMs: 0,
    deadlineAtMs: Date.now() + 600_000,
    observationScope: createBackendObservationScope(
      "generated-media-promotion", "card-image-jobs-integration", null, null, null, null, null, null,
      null, null, null,
    ),
    signal: new AbortController().signal,
  }, dependencies);
}

test.after(async () => {
  await closeSessionAdvisoryLockPoolForTests();
});

test("admission plans, bounds and stores a batch once per idempotency key", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const actor = actorOf(fixture, {});
    const dependencies = admissionDependencies(fixture);
    const plain = await createCard(fixture, "What is osmosis?", "Water crossing a membrane.", ["biology"]);
    const second = await createCard(fixture, "What is ATP?", "The cell's energy carrier.", ["Biology "]);
    const illustrated = await createCard(
      fixture, "What is a ribosome?", "Builds proteins.\n\n![drawn](https://example.com/ribosome.png)", ["biology"],
    );
    await createCard(fixture, "Capital of France?", "Paris.", ["geography"]);

    // A dry run answers with the whole plan and stores nothing.
    const dryRun = await admitCardImageJobWithDependencies(actor, request({ dryRun: true }), dependencies);
    assert.equal(dryRun.outcome, "dry_run");
    assert.ok(dryRun.outcome === "dry_run");
    assert.equal(dryRun.plan.selectedCards, 3);
    assert.equal(dryRun.plan.plannedImages, 2);
    assert.deepEqual(dryRun.plan.skipped, [
      { cardId: illustrated, targetSide: "back", reason: "IMAGE_ALREADY_PRESENT" },
    ]);
    assert.equal(dryRun.plan.refusal, null);
    assert.equal(dryRun.plan.cost.perImageUsdMicros, null);
    assert.equal(dryRun.plan.budget.remainingGenerations, 100);
    const stored = await fixture.ownerPool.query(
      "SELECT 1 FROM ai.card_image_jobs WHERE workspace_id = $1", [fixture.workspaceId],
    );
    assert.equal(stored.rows.length, 0);

    // Caps refuse the request whole.
    await assertRefused(
      admitCardImageJobWithDependencies(actor, request({ costCap: { maxImages: 1, maxUsd: null } }), dependencies),
      422, "CARD_IMAGE_JOB_IMAGE_CAP_EXCEEDED",
    );
    await assertRefused(
      admitCardImageJobWithDependencies(actor, request({ costCap: { maxImages: null, maxUsd: 5 } }), dependencies),
      422, "CARD_IMAGE_JOB_COST_UNKNOWN",
    );
    const unknownCostDryRun = await admitCardImageJobWithDependencies(
      actor, request({ dryRun: true, costCap: { maxImages: null, maxUsd: 5 } }), dependencies,
    );
    assert.equal(
      unknownCostDryRun.outcome === "dry_run" ? unknownCostDryRun.plan.refusal?.code : null,
      "CARD_IMAGE_JOB_COST_UNKNOWN",
    );
    await assertRefused(
      admitCardImageJobWithDependencies(
        actor, request({ selection: { kind: "cards", cardIds: [plain, randomUUID()] } }), dependencies,
      ),
      404, "CARD_IMAGE_JOB_CARD_NOT_FOUND",
    );
    await assertRefused(
      admitCardImageJobWithDependencies(
        actor, request({ selection: { kind: "cards", cardIds: [plain, second] }, template: null, cardPrompts: [
          { cardId: plain, imagePrompt: "A membrane", altText: "Membrane", targetSide: null },
        ] }),
        dependencies,
      ),
      400, "CARD_IMAGE_JOB_PROMPT_MISSING",
    );

    // The same key and request are admitted once; the replay plans and stores nothing.
    const batch = request({
      idempotencyKey: "batch-biology",
      cardPrompts: [{ cardId: second, imagePrompt: "An ATP molecule", altText: "ATP molecule", targetSide: "front" }],
    });
    const created = await admitCardImageJobWithDependencies(actor, batch, dependencies);
    assert.ok(created.outcome === "created");
    assert.equal(created.job.totalItems, 2);
    assert.equal(created.job.status, "running");
    assert.equal(created.job.itemCounts.queued, 2);
    const items = await loadItems(fixture, created.job.jobId);
    assert.deepEqual(items.map((item) => [item.ordinal, item.card_id, item.target_side, item.image_prompt, item.alt_text]), [
      [0, plain, "back", "Illustrate: Water crossing a membrane.", "Illustration of What is osmosis?"],
      [1, second, "front", "An ATP molecule", "ATP molecule"],
    ]);
    const replay = await admitCardImageJobWithDependencies(actor, batch, dependencies);
    assert.ok(replay.outcome === "existing");
    assert.equal(replay.job.jobId, created.job.jobId);
    assert.equal((await loadItems(fixture, created.job.jobId)).length, 2);
    await assertRefused(
      admitCardImageJobWithDependencies(actor, { ...batch, onlyMissingImages: false }, dependencies),
      409, "CARD_IMAGE_JOB_IDEMPOTENCY_KEY_REUSED",
    );
    // Another connection of the same person has its own key space.
    const otherConnection = await admitCardImageJobWithDependencies(
      actorOf(fixture, { connectionId: "connection-2" }), batch, dependencies,
    );
    assert.equal(otherConnection.outcome, "created");

    // Items already queued in the workspace count against the budget a later request sees.
    const afterQueue = await admitCardImageJobWithDependencies(actor, request({ dryRun: true }), dependencies);
    assert.equal(afterQueue.outcome === "dry_run" ? afterQueue.plan.budget.remainingGenerations : null, 96);

    // A deck selects through its tag filter, and a single card is the same request with one id.
    const deckId = randomUUID();
    await fixture.ownerPool.query(
      `INSERT INTO content.decks (
         deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,
         last_modified_by_replica_id, last_operation_id, updated_at, deleted_at
       ) VALUES ($1, $2, 'Geography', $3::jsonb, now(), now(), $4, $5, now(), NULL)`,
      [deckId, fixture.workspaceId, JSON.stringify({ version: 2, tags: ["geography"] }), fixture.replicaId,
        `card-image-jobs-integration-deck-${deckId}`],
    );
    const deckPlan = await admitCardImageJobWithDependencies(
      actor, request({ dryRun: true, selection: { kind: "deck", deckId } }), dependencies,
    );
    assert.equal(deckPlan.outcome === "dry_run" ? deckPlan.plan.plannedImages : null, 1);
    const single = await admitCardImageJobWithDependencies(
      actor, request({ selection: { kind: "cards", cardIds: [fixture.cardId] }, onlyMissingImages: false }),
      dependencies,
    );
    assert.equal(single.outcome === "created" ? single.job.totalItems : null, 1);

    // A dollar cap is admitted only against a known per-image price, and is stored with it.
    await fixture.ownerPool.query(
      `INSERT INTO ai.model_prices (provider, model_id, unit_kind, unit_price_usd, unit_amount, effective_from)
       VALUES ('openai', 'gpt-image-2', 'image_count', 0.02, 1, now() - interval '1 day')`,
    );
    try {
      await assertRefused(
        admitCardImageJobWithDependencies(actor, request({ costCap: { maxImages: null, maxUsd: 0.03 } }), dependencies),
        422, "CARD_IMAGE_JOB_COST_CAP_EXCEEDED",
      );
      const priced = await admitCardImageJobWithDependencies(
        actor, request({ costCap: { maxImages: null, maxUsd: 0.04 } }), dependencies,
      );
      assert.ok(priced.outcome === "created");
      assert.deepEqual(priced.job.cost, {
        perImageUsdMicros: 20_000, totalUsdMicros: 40_000, maxImages: null, maxUsdMicros: 40_000,
      });
    } finally {
      await fixture.ownerPool.query(
        "DELETE FROM ai.model_prices WHERE provider = 'openai' AND model_id = 'gpt-image-2' AND unit_kind = 'image_count'",
      );
    }
  });
});

test("a job is paged in admission order and visible only to its requester", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    const actor = actorOf(fixture, {});
    for (const name of ["one", "two", "three", "four", "five"]) {
      await createCard(fixture, `Question ${name}?`, `Answer ${name}.`, ["biology"]);
    }
    const jobId = await admit(fixture, {});
    const seen: Array<number> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await getCardImageJobStatus(actor, { jobId, cursor, limit: 2, statuses: null });
      assert.equal(page.job.totalItems, 5);
      seen.push(...page.items.map((item) => item.ordinal));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null);
    assert.deepEqual(seen, [0, 1, 2, 3, 4]);
    assert.equal(pages, 3);
    const filtered = await getCardImageJobStatus(actor, { jobId, cursor: null, limit: 10, statuses: ["failed"] });
    assert.equal(filtered.items.length, 0);

    // Another member of the same workspace neither reads nor controls the job.
    const otherUserId = `card-image-jobs-other-${randomUUID()}`;
    await fixture.ownerPool.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [otherUserId]);
    try {
      await fixture.ownerPool.query(
        "INSERT INTO org.workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
        [fixture.workspaceId, otherUserId],
      );
      const other = actorOf(fixture, { userId: otherUserId });
      await assertRefused(
        getCardImageJobStatus(other, { jobId, cursor: null, limit: 10, statuses: null }),
        404, "CARD_IMAGE_JOB_NOT_FOUND",
      );
      await assertRefused(cancelCardImageJob(other, jobId), 404, "CARD_IMAGE_JOB_NOT_FOUND");
      await assertRefused(
        retryFailedCardImageJobItems(other, { jobId, includeOutcomeUnknown: true }),
        404, "CARD_IMAGE_JOB_NOT_FOUND",
      );
      assert.equal((await statusCounts(fixture, jobId)).counts.queued, 5);
    } finally {
      await fixture.ownerPool.query(
        "DELETE FROM org.workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
        [fixture.workspaceId, otherUserId],
      );
      await fixture.ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [otherUserId]);
    }
  });
});

test("claims honor each job's concurrency and the provider's shared bound, pacing and backoff", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    for (let index = 0; index < 5; index += 1) {
      await createCard(fixture, `Wide ${index}?`, `Wide answer ${index}.`, ["wide"]);
    }
    for (let index = 0; index < 3; index += 1) {
      await createCard(fixture, `Narrow ${index}?`, `Narrow answer ${index}.`, ["narrow"]);
    }
    const wide = await admit(fixture, { selection: { kind: "tags", tags: ["wide"] }, concurrency: 2 });
    const narrow = await admit(fixture, { selection: { kind: "tags", tags: ["narrow"] }, concurrency: 1 });

    const first = await claim({});
    assert.deepEqual(
      [first.filter((item) => item.jobId === wide).length, first.filter((item) => item.jobId === narrow).length],
      [2, 1],
    );
    assert.deepEqual(first.map((item) => item.attemptCount), [1, 1, 1]);
    assert.equal((await claim({})).length, 0);

    // A finished item frees one slot of its own job only, and the provider's bound counts every lease:
    // with two still held, a bound of two admits nobody whatever the job would allow.
    const finished = first.find((item) => item.jobId === wide);
    assert.ok(finished !== undefined);
    assert.equal(await settleCardImageJobItem(finished, {
      outcome: "failed", error: { code: "TEST_FAILED", message: "Failed by the integration test." },
    }, Date.now() + 10_000), true);
    assert.equal((await claim({ providerMaxInFlight: 2 })).length, 0);
    const refill = await claim({});
    assert.deepEqual(refill.map((item) => item.jobId), [wide]);

    // Pacing: a claim pushes the provider's next start out for every worker.
    const leased = [...first.filter((item) => item !== finished), ...refill];
    for (const item of leased) {
      await settleCardImageJobItem(item, {
        outcome: "retry", nextAttemptAt: new Date(), nextGeneration: false,
        error: { code: "TEST_RETRY", message: "Requeued by the integration test." },
      }, Date.now() + 10_000);
    }
    assert.equal((await claim({ limit: 1, providerMinStartIntervalMs: 60_000 })).length, 1);
    assert.equal((await claim({ providerMinStartIntervalMs: 60_000 })).length, 0);
    await openProviderGate(fixture);

    // Backoff: a provider rate limit closes the gate for every worker until it passes.
    await noteCardImageProviderRateLimited("openai", 60_000, Date.now() + 10_000);
    assert.equal((await claim({})).length, 0);
    await openProviderGate(fixture);
    assert.ok((await claim({})).length > 0);
  });
});

test("a worker generates a batch once and leaves it promotion-pending, not attached", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    const cards: Array<string> = [];
    for (const name of ["alpha", "beta", "gamma"]) {
      cards.push(await createCard(fixture, `Question ${name}?`, `Answer ${name}.`, ["biology"]));
    }
    const jobId = await admit(fixture, { concurrency: 2 });
    const backend = createFakeImageBackend(async () => undefined);

    const batch = await runBatch(workerDependencies(backend), 10);
    assert.deepEqual([batch.claimed, batch.promotionPending], [3, 3]);
    assert.equal(backend.providerCalls(), 3);
    // Nothing is left to claim, so a second batch pays for nothing.
    assert.equal((await runBatch(workerDependencies(backend), 10)).claimed, 0);
    assert.equal(backend.providerCalls(), 3);

    const items = await loadItems(fixture, jobId);
    for (const item of items) {
      const operation = deriveQueueItemGeneratedCardImageOperationMetadata(item.item_id, 1);
      assert.deepEqual(
        [item.state, item.promotion_job_id, item.provider_started_generation, item.provider_call_count, item.paid_image_count],
        ["promotion_pending", operation.operationId, 1, 1, 1],
      );
      const card = await loadCard(fixture, item.card_id);
      assert.match(card.back_text, new RegExp(`fcasset:${operation.mediaAssetId}\\?state=pending`, "u"));
    }
    const promotions = await fixture.ownerPool.query<Readonly<{ job_id: string; state: string }>>(
      "SELECT job_id, state FROM content.generated_media_promotion_jobs WHERE workspace_id = $1", [fixture.workspaceId],
    );
    assert.deepEqual(promotions.rows.map((row) => row.state), ["pending", "pending", "pending"]);
    const before = await getCardImageJobStatus(actorOf(fixture, {}), { jobId, cursor: null, limit: 10, statuses: null });
    assert.equal(before.job.status, "running");
    assert.equal(before.job.providerCallsStarted, 3);
    assert.deepEqual(before.items.map((item) => item.status), ["promotion_pending", "promotion_pending", "promotion_pending"]);
    assert.deepEqual(before.items[0]?.usage, {
      providerCallsStarted: 1, paidImages: 1, inputTokens: 10, outputTokens: 200,
      providerRequestId: before.items[0]?.usage.providerRequestId ?? null,
    });

    // "Attached" and "promotion failed" are read from the promotion job, never stored on the item.
    const [applied, failed] = [items[0], items[1]];
    assert.ok(applied !== undefined && failed !== undefined);
    await fixture.ownerPool.query(
      `UPDATE content.generated_media_promotion_jobs
       SET state = 'applied', next_attempt_at = NULL, applied_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE job_id = $1`,
      [applied.promotion_job_id],
    );
    await fixture.ownerPool.query(
      `UPDATE content.generated_media_promotion_jobs
       SET state = 'failed', next_attempt_at = NULL, last_error_code = 'S3_TERMINAL',
           last_error_message = 'Failed by the integration test.', updated_at = clock_timestamp()
       WHERE job_id = $1`,
      [failed.promotion_job_id],
    );
    // A failed promotion also turns the card's pending placeholder into a failed marker
    // (failGeneratedMediaPromotionJob), which is what makes the side "missing an image" again.
    await fixture.ownerPool.query(
      "UPDATE content.cards SET back_text = replace(back_text, '?state=pending', '?state=failed') WHERE card_id = $1",
      [failed.card_id],
    );
    const after = await getCardImageJobStatus(actorOf(fixture, {}), { jobId, cursor: null, limit: 10, statuses: null });
    assert.deepEqual(after.items.map((item) => item.status), ["attached", "promotion_failed", "promotion_pending"]);
    assert.equal(after.items[1]?.error?.code, "S3_TERMINAL");
    assert.equal(after.items[0]?.mediaAssetId, deriveQueueItemGeneratedCardImageOperationMetadata(applied.item_id, 1).mediaAssetId);

    // Retry requeues only the failed one, under a new paid identity.
    const retried = await retryFailedCardImageJobItems(actorOf(fixture, {}), { jobId, includeOutcomeUnknown: false });
    assert.equal(retried.retriedItems, 1);
    assert.deepEqual(
      (await loadItems(fixture, jobId)).map((item) => [item.state, item.generation]),
      [["promotion_pending", 1], ["pending", 2], ["promotion_pending", 1]],
    );
    const second = await runBatch(workerDependencies(backend), 10);
    assert.deepEqual([second.claimed, second.promotionPending], [1, 1]);
    assert.equal(backend.providerCalls(), 4);
  });
});

test("an expired lease is recovered under the same identity and never paid twice", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    await createCard(fixture, "Recovered?", "Recovered answer.", ["biology"]);
    const jobId = await admit(fixture, {});

    // The first holder records its provider start and dies before staging anything.
    const [crashed] = await claim({ leaseDurationMs: 1_000 });
    assert.ok(crashed !== undefined);
    assert.equal(await startCardImageJobItemProvider(crashed, Date.now() + 10_000), "started");
    await new Promise<void>((resolve) => { setTimeout(resolve, 1_200); });
    // Its lease is over: it may neither start the provider nor write to the card.
    assert.equal(await startCardImageJobItemProvider(crashed, Date.now() + 10_000), "lease_lost");
    assert.equal(
      await transactionWithWorkspaceScope(
        { userId: fixture.userId, workspaceId: fixture.workspaceId },
        (executor) => assertCardImageJobItemLeaseInExecutor(executor, crashed),
      ),
      false,
    );

    const [recovered] = await claim({ leaseDurationMs: 180_000 });
    assert.ok(recovered !== undefined);
    assert.deepEqual(
      [recovered.itemId, recovered.attemptCount, recovered.generation, recovered.providerStartedGeneration],
      [crashed.itemId, 2, 1, 1],
    );
    assert.notEqual(recovered.leaseToken, crashed.leaseToken);
    // The fence answers a second start of the same generation with a refusal, not with "started".
    assert.equal(await startCardImageJobItemProvider(recovered, Date.now() + 10_000), "already_started");
    // The superseded holder can no longer settle the item.
    assert.equal(await settleCardImageJobItem(crashed, { outcome: "cancelled" }, Date.now() + 10_000), false);
    await settleCardImageJobItem(recovered, {
      outcome: "retry", nextAttemptAt: new Date(), nextGeneration: false,
      error: { code: "TEST_RETRY", message: "Requeued by the integration test." },
    }, Date.now() + 10_000);

    // A worker resuming it finds the start recorded and no staged bytes: the outcome is unknown.
    const backend = createFakeImageBackend(async () => undefined);
    const batch = await runBatch(workerDependencies(backend), 10);
    assert.deepEqual([batch.claimed, batch.outcomeUnknown], [1, 1]);
    assert.equal(backend.providerCalls(), 0);
    assert.equal((await statusCounts(fixture, jobId)).status, "completed_with_failures");

    // It is retried only on the owner's explicit acceptance of a possible second charge.
    const actor = actorOf(fixture, {});
    assert.equal((await retryFailedCardImageJobItems(actor, { jobId, includeOutcomeUnknown: false })).retriedItems, 0);
    assert.equal((await retryFailedCardImageJobItems(actor, { jobId, includeOutcomeUnknown: true })).retriedItems, 1);
    const resumed = await runBatch(workerDependencies(backend), 10);
    assert.deepEqual([resumed.claimed, resumed.promotionPending], [1, 1]);
    assert.equal(backend.providerCalls(), 1);
    assert.deepEqual(
      (await loadItems(fixture, jobId)).map((item) => [item.state, item.generation, item.provider_call_count, item.paid_image_count]),
      [["promotion_pending", 2, 2, 1]],
    );
  });
});

test("a provider rate limit is retried under a new identity; an unanswered request is not", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    await createCard(fixture, "Rate limited?", "Rate limited answer.", ["limited"]);
    await createCard(fixture, "Unanswered?", "Unanswered answer.", ["unanswered"]);
    const limited = await admit(fixture, { selection: { kind: "tags", tags: ["limited"] } });
    const unanswered = await admit(fixture, { selection: { kind: "tags", tags: ["unanswered"] } });
    const rateLimit = await createMappedProviderError(429, "rate_limit_exceeded", new Headers({ "retry-after-ms": "50" }));
    const serverError = await createMappedProviderError(503, null, null);

    const limitedBackend = createFakeImageBackend(async (call) => {
      if (call === 1) throw rateLimit;
    });
    // Only the rate-limited job's item is due first: the other job is held back until later.
    await fixture.ownerPool.query(
      "UPDATE ai.card_image_job_items SET next_attempt_at = clock_timestamp() + interval '1 hour' WHERE job_id = $1",
      [unanswered],
    );
    const first = await runBatch(workerDependencies(limitedBackend), 10);
    assert.deepEqual([first.claimed, first.retryScheduled], [1, 1]);
    const [afterLimit] = await loadItems(fixture, limited);
    assert.deepEqual(
      [afterLimit?.state, afterLimit?.generation, afterLimit?.provider_call_count, afterLimit?.paid_image_count, afterLimit?.last_error_code],
      ["pending", 2, 1, 0, "PROVIDER_RATE_LIMITED"],
    );
    const gate = await fixture.ownerPool.query<Readonly<{ closed: boolean; consecutive_rate_limits: number }>>(
      `SELECT backoff_until > clock_timestamp() - interval '1 second' AS closed, consecutive_rate_limits
       FROM ai.card_image_provider_throttles WHERE provider = 'openai'`,
    );
    assert.deepEqual([gate.rows[0]?.closed, gate.rows[0]?.consecutive_rate_limits], [true, 1]);

    // Once due again, the new identity is generated and the gate's failure count is cleared.
    await openProviderGate(fixture);
    await fixture.ownerPool.query(
      "UPDATE ai.card_image_job_items SET next_attempt_at = clock_timestamp() WHERE job_id = $1", [limited],
    );
    await noteCardImageProviderRateLimited("openai", 1, Date.now() + 10_000);
    await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
    const second = await runBatch(workerDependencies(limitedBackend), 10);
    assert.deepEqual([second.claimed, second.promotionPending], [1, 1]);
    const cleared = await fixture.ownerPool.query<Readonly<{ consecutive_rate_limits: number }>>(
      "SELECT consecutive_rate_limits FROM ai.card_image_provider_throttles WHERE provider = 'openai'",
    );
    assert.equal(cleared.rows[0]?.consecutive_rate_limits, 0);

    // A 5xx says nothing about whether an image was generated: the item is never requested again.
    await fixture.ownerPool.query(
      "UPDATE ai.card_image_job_items SET next_attempt_at = clock_timestamp() WHERE job_id = $1", [unanswered],
    );
    const unansweredBackend = createFakeImageBackend(async () => { throw serverError; });
    const third = await runBatch(workerDependencies(unansweredBackend), 10);
    assert.deepEqual([third.claimed, third.outcomeUnknown], [1, 1]);
    assert.equal((await runBatch(workerDependencies(unansweredBackend), 10)).claimed, 0);
    assert.equal(unansweredBackend.providerCalls(), 1);
    const [afterUnknown] = await loadItems(fixture, unanswered);
    assert.deepEqual(
      [afterUnknown?.state, afterUnknown?.generation, afterUnknown?.provider_call_count, afterUnknown?.last_error_code],
      ["outcome_unknown", 1, 1, "PROVIDER_OUTCOME_UNKNOWN"],
    );
  });
});

test("cancel stops what is unpaid and preserves what is done", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    for (const name of ["done", "held", "waiting", "idle"]) {
      await createCard(fixture, `Question ${name}?`, `Answer ${name}.`, ["biology"]);
    }
    const jobId = await admit(fixture, { concurrency: 1 });
    const actor = actorOf(fixture, {});
    const backend = createFakeImageBackend(async () => undefined);
    assert.equal((await runBatch(workerDependencies(backend), 1)).promotionPending, 1);
    const [held] = await claim({});
    assert.ok(held !== undefined);

    const cancelled = await cancelCardImageJob(actor, jobId);
    assert.equal(cancelled.cancelledItems, 2);
    assert.equal(cancelled.job.status, "cancelling");
    assert.deepEqual(
      [cancelled.job.itemCounts.promotion_pending, cancelled.job.itemCounts.generating, cancelled.job.itemCounts.cancelled],
      [1, 1, 2],
    );
    // The held item is refused at the paid-call fence, so nothing is spent on it.
    assert.equal(await startCardImageJobItemProvider(held, Date.now() + 10_000), "cancel_requested");
    assert.equal(await settleCardImageJobItem(held, { outcome: "cancelled" }, Date.now() + 10_000), true);
    const after = await statusCounts(fixture, jobId);
    assert.equal(after.status, "cancelled");
    assert.deepEqual([after.counts.promotion_pending, after.counts.cancelled], [1, 3]);

    assert.equal((await cancelCardImageJob(actor, jobId)).cancelledItems, 0);
    await assertRefused(
      retryFailedCardImageJobItems(actor, { jobId, includeOutcomeUnknown: true }), 409, "CARD_IMAGE_JOB_CANCELLED",
    );
    assert.equal((await runBatch(workerDependencies(backend), 10)).claimed, 0);
    assert.equal(backend.providerCalls(), 1);
  });
});

test("the job's hard cap holds at the paid-call fence across explicit retries", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    await createCard(fixture, "Capped?", "Capped answer.", ["biology"]);
    const jobId = await admit(fixture, { costCap: { maxImages: 1, maxUsd: null } });
    const serverError = await createMappedProviderError(400, "invalid_request", null);
    const backend = createFakeImageBackend(async () => { throw serverError; });

    const first = await runBatch(workerDependencies(backend), 10);
    assert.deepEqual([first.claimed, first.failed], [1, 1]);
    assert.equal((await retryFailedCardImageJobItems(actorOf(fixture, {}), { jobId, includeOutcomeUnknown: false })).retriedItems, 1);
    const second = await runBatch(workerDependencies(backend), 10);
    assert.deepEqual([second.claimed, second.failed], [1, 1]);
    assert.equal(backend.providerCalls(), 1);
    const [item] = await loadItems(fixture, jobId);
    assert.deepEqual([item?.state, item?.last_error_code, item?.provider_call_count], ["failed", "COST_CAP_REACHED", 1]);
  });
});

test("the worker rechecks the card and the requester, and writes nothing stale", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    const raced = await createCard(fixture, "Raced?", "Raced answer.", ["raced"]);
    const deleted = await createCard(fixture, "Deleted?", "Deleted answer.", ["deleted"]);
    const revoked = await createCard(fixture, "Revoked?", "Revoked answer.", ["revoked"]);
    const racedJob = await admit(fixture, { selection: { kind: "tags", tags: ["raced"] } });
    const deletedJob = await admit(fixture, { selection: { kind: "tags", tags: ["deleted"] } });
    const revokedJob = await admit(fixture, { selection: { kind: "tags", tags: ["revoked"] } });
    const hold = async (jobIds: ReadonlyArray<string>): Promise<void> => {
      await fixture.ownerPool.query(
        `UPDATE ai.card_image_job_items
         SET next_attempt_at = CASE WHEN job_id = ANY($1::uuid[]) THEN clock_timestamp() + interval '1 hour'
           ELSE clock_timestamp() END
         WHERE state = 'pending' AND workspace_id = $2`,
        [jobIds, fixture.workspaceId],
      );
    };

    // The card gains an image while the provider is generating: the paid image is not written over it.
    await hold([deletedJob, revokedJob]);
    const racingBackend = createFakeImageBackend(async () => {
      await fixture.ownerPool.query(
        "UPDATE content.cards SET back_text = back_text || E'\\n\\n![mine](https://example.com/mine.png)' WHERE card_id = $1",
        [raced],
      );
    });
    const racedBatch = await runBatch(workerDependencies(racingBackend), 10);
    assert.deepEqual([racedBatch.claimed, racedBatch.skipped], [1, 1]);
    assert.equal(racingBackend.providerCalls(), 1);
    assert.equal((await loadCard(fixture, raced)).back_text, "Raced answer.\n\n![mine](https://example.com/mine.png)");
    const racedItem = (await loadItems(fixture, racedJob))[0];
    assert.deepEqual(
      [racedItem?.state, racedItem?.last_error_code, racedItem?.paid_image_count, racedItem?.promotion_job_id],
      ["skipped", "IMAGE_ALREADY_PRESENT", 1, null],
    );
    const promotions = await fixture.ownerPool.query(
      "SELECT 1 FROM content.generated_media_promotion_jobs WHERE workspace_id = $1", [fixture.workspaceId],
    );
    assert.equal(promotions.rows.length, 0);

    // A card deleted after admission is never paid for.
    await hold([revokedJob]);
    await fixture.ownerPool.query("UPDATE content.cards SET deleted_at = clock_timestamp() WHERE card_id = $1", [deleted]);
    const idleBackend = createFakeImageBackend(async () => undefined);
    const deletedBatch = await runBatch(workerDependencies(idleBackend), 10);
    assert.deepEqual([deletedBatch.claimed, deletedBatch.failed, deletedBatch.results[0]?.errorCode], [1, 1, "CARD_NOT_FOUND"]);

    // A requester removed from the workspace is never paid for either.
    await hold([]);
    await fixture.ownerPool.query(
      "DELETE FROM org.workspace_memberships WHERE workspace_id = $1 AND user_id = $2",
      [fixture.workspaceId, fixture.userId],
    );
    const revokedBatch = await runBatch(workerDependencies(idleBackend), 10);
    assert.deepEqual(
      [revokedBatch.claimed, revokedBatch.failed, revokedBatch.results[0]?.errorCode], [1, 1, "ACTOR_ACCESS_REVOKED"],
    );
    assert.equal(idleBackend.providerCalls(), 0);
    assert.equal((await loadCard(fixture, revoked)).back_text, "Revoked answer.");
    assert.equal((await loadItems(fixture, revokedJob))[0]?.state, "failed");
  });
});

test("a thousand cards are one job, a thousand and one are refused whole", async () => {
  await withPostgresIntegrationFixture(async (fixture) => {
    await openProviderGate(fixture);
    await fixture.ownerPool.query(
      `INSERT INTO content.cards (
         card_id, workspace_id, front_text, back_text, card_type, metadata, tags, effort_level, due_at, created_at,
         reps, lapses, fsrs_card_state, fsrs_step_index, fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at,
         fsrs_scheduled_days, client_updated_at, last_modified_by_replica_id, last_operation_id
       )
       SELECT gen_random_uuid(), $1, 'Question ' || series || '?', 'Answer ' || series || '.', 'basic', $2::jsonb,
         ARRAY['bulk'], 'fast', NULL, clock_timestamp() + series * interval '1 millisecond', 0, 0, 'new',
         NULL, NULL, NULL, NULL, NULL, clock_timestamp(), $3, 'card-image-jobs-integration-bulk-' || series
       FROM generate_series(1, 1000) AS series`,
      [fixture.workspaceId, JSON.stringify({ version: 1, source: null }), fixture.replicaId],
    );
    const actor = actorOf(fixture, {});
    const bulk = request({ selection: { kind: "tags", tags: ["bulk"] }, concurrency: 8 });

    // The platform key's own ceilings are far below a thousand, and the batch is refused against them.
    await assertRefused(
      admitCardImageJobWithDependencies(actor, bulk, admissionDependencies(fixture)),
      422, "CARD_IMAGE_JOB_GENERATION_BUDGET_EXCEEDED",
    );

    // With the budget out of the way, the queue itself takes exactly a thousand.
    const unbounded: CardImageJobAdmissionDependencies = {
      ...admissionDependencies(fixture),
      loadBudgetRemainingInExecutorFn: async () => ({
        kind: "limited", remaining: 5_000, ceiling: "monthly", resetsAt: "2026-12-01T00:00:00.000Z",
      }),
    };
    const created = await admitCardImageJobWithDependencies(actor, bulk, unbounded);
    assert.ok(created.outcome === "created");
    assert.equal(created.job.totalItems, 1_000);
    const stored = await fixture.ownerPool.query<Readonly<{ items: number; first: number; last: number }>>(
      `SELECT count(*)::int AS items, min(ordinal) AS first, max(ordinal) AS last
       FROM ai.card_image_job_items WHERE job_id = $1`,
      [created.job.jobId],
    );
    assert.deepEqual(stored.rows[0], { items: 1_000, first: 0, last: 999 });
    // A job this size still holds no more leases than its own concurrency.
    assert.equal((await claim({ limit: 64 })).length, 8);
    const page = await getCardImageJobStatus(actor, {
      jobId: created.job.jobId, cursor: null, limit: 200, statuses: ["queued"],
    });
    assert.equal(page.items.length, 200);
    assert.deepEqual([page.job.itemCounts.queued, page.job.itemCounts.generating], [992, 8]);
    assert.ok(page.nextCursor !== null);

    await createCard(fixture, "One too many?", "One too many.", ["bulk"]);
    const tooMany = await admitCardImageJobWithDependencies(
      actor, request({ dryRun: true, selection: { kind: "tags", tags: ["bulk"] } }), unbounded,
    );
    assert.equal(
      tooMany.outcome === "dry_run" ? tooMany.plan.refusal?.code : null, "CARD_IMAGE_JOB_TOO_MANY_CARDS",
    );
    await assertRefused(
      admitCardImageJobWithDependencies(
        actor, request({ selection: { kind: "tags", tags: ["bulk"] } }), unbounded,
      ),
      422, "CARD_IMAGE_JOB_TOO_MANY_CARDS",
    );
  });
});
