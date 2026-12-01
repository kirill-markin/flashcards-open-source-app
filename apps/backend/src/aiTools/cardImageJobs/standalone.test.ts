import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { createBackendObservationScope } from "../../observability/sentry";
import type { CardImageJobItemSettlement } from "./repository";
import {
  assertCardImageWorkerFundingConsistent,
  createStandaloneCardImageJobWorker,
  readCardImageJobsMode,
  readStandaloneCardImageJobWorkerConfig,
  type StandaloneCardImageJobWorkerConfig,
} from "./standalone";
import type { ClaimedCardImageJobItem } from "./types";
import {
  runCardImageJobBatchWithDependencies,
  defaultCardImageJobWorkerDependencies,
  type CardImageJobBatchResult,
  type CardImageJobWorkerInput,
} from "./worker";

const backendRoot = join(__dirname, "..", "..", "..");
const observationScope = createBackendObservationScope(
  "chat-worker", "card-image-standalone-test", null, null, null, null, null, null, null, null, null,
);

test("the switch is strict opt-in and fails closed on any malformed or role-less value", () => {
  assert.deepEqual(readCardImageJobsMode({}, { requireStandalone: true }), { enabled: false });
  assert.deepEqual(
    readCardImageJobsMode({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "false" }, { requireStandalone: true }),
    { enabled: false },
  );
  for (const value of ["1", "yes", "TRUE", "on"]) {
    assert.throws(
      () => readCardImageJobsMode({ NIBOMO_MCP_CARD_IMAGES_ENABLED: value }, { requireStandalone: false }),
      /NIBOMO_MCP_CARD_IMAGES_ENABLED must be "true" or "false"/,
    );
  }
  // A self-hosted process enabled without a standalone deployment role refuses to start.
  assert.throws(
    () => readCardImageJobsMode({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" }, { requireStandalone: true }),
    /requires NIBOMO_DEPLOYMENT=standalone/,
  );
  assert.throws(
    () => readCardImageJobsMode(
      { NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", NIBOMO_DEPLOYMENT: "cloud" }, { requireStandalone: true },
    ),
    /NIBOMO_DEPLOYMENT must be/,
  );
  // AWS keeps its existing admission-time funding decision.
  assert.deepEqual(
    readCardImageJobsMode({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" }, { requireStandalone: false }),
    { enabled: true, deployment: "aws", generation: { status: "available" } },
  );
});

test("standalone generation runs only on declared operator funding; other funding keeps asset actions", () => {
  const base = { NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", NIBOMO_DEPLOYMENT: "standalone" };
  const mode = (extra: Record<string, string>) => readCardImageJobsMode({ ...base, ...extra }, { requireStandalone: true });
  assert.deepEqual(mode({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator" }), {
    enabled: true, deployment: "standalone", generation: { status: "available" },
  });
  const absent = mode({});
  assert.equal(absent.enabled && absent.generation.status === "refused" && absent.generation.code, "AI_PROVIDER_NOT_CONFIGURED");
  const none = mode({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "none" });
  assert.equal(none.enabled && none.generation.status === "refused" && none.generation.code, "AI_PROVIDER_NOT_CONFIGURED");
  const byok = mode({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "user-key" });
  assert.equal(byok.enabled && byok.generation.status === "refused" && byok.generation.code, "OPENAI_API_KEY_REQUIRED_STANDALONE");
  assert.throws(() => mode({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "platform" }), /must be "none", "operator" or "user-key"/);
});

test("the worker refuses an operator declaration it cannot pay for", () => {
  const declared = { NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator" };
  assert.throws(() => assertCardImageWorkerFundingConsistent(declared), /needs the operator's OPENAI_API_KEY/);
  assert.throws(
    () => assertCardImageWorkerFundingConsistent({ ...declared, NIBOMO_STANDALONE_AI_FUNDING: "user-key", OPENAI_API_KEY: "sk-test" }),
    /contradicts NIBOMO_STANDALONE_AI_FUNDING=user-key/,
  );
  assertCardImageWorkerFundingConsistent({ ...declared, OPENAI_API_KEY: "sk-test" });
  assertCardImageWorkerFundingConsistent({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "user-key" });
});

test("worker config stays inside runCardImageJobBatch's own bounds", () => {
  const config = readStandaloneCardImageJobWorkerConfig({}, 30_000);
  assert.equal(config.leaseDurationMs, 300_000);
  assert.equal(config.parallelism, 2);
  assert.equal(config.shutdownGraceMs, 30_000);
  assert.throws(() => readStandaloneCardImageJobWorkerConfig({ CARD_IMAGE_WORKER_LEASE_MS: "60000" }, 0), /CARD_IMAGE_WORKER_LEASE_MS/);
  assert.throws(() => readStandaloneCardImageJobWorkerConfig({ CARD_IMAGE_WORKER_PARALLELISM: "17" }, 0), /CARD_IMAGE_WORKER_PARALLELISM/);
  assert.throws(() => readStandaloneCardImageJobWorkerConfig({ CARD_IMAGE_WORKER_BATCH_ITEMS: "0" }, 0), /CARD_IMAGE_WORKER_BATCH_ITEMS/);
});

function testConfig(overrides: Partial<StandaloneCardImageJobWorkerConfig>): StandaloneCardImageJobWorkerConfig {
  return {
    ...readStandaloneCardImageJobWorkerConfig({ CARD_IMAGE_WORKER_ID: "card-image-test" }, 1_000),
    pollIntervalMs: 1_000,
    ...overrides,
  };
}

function claimedItem(): ClaimedCardImageJobItem {
  return {
    itemId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", jobId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    workspaceId: "35274129-ef97-d366-954c-955b4bb0fbf0", userId: "standalone-test-user",
    replicaId: "44444444-4444-4444-8444-444444444444", provider: "openai",
    userSuppliedKey: false, onlyMissingImages: true, maxAttempts: 4, cancelRequested: false,
    ordinal: 0, cardId: "33333333-3333-4333-8333-333333333333", targetSide: "back",
    imagePrompt: "Draw a labeled plant cell.", altText: "Plant cell diagram",
    generation: 1, attemptCount: 1, providerStartedGeneration: null,
    leaseToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
}

test("the loop drives runCardImageJobBatch: scoped lease, generation, promotion_pending, then drains on stop", async () => {
  const claims: Array<Readonly<{ leaseOwner: string; leaseDurationMs: number; limit: number }>> = [];
  const settlements: Array<CardImageJobItemSettlement> = [];
  const signals: Array<AbortSignal> = [];
  let providerStarts = 0;
  let firstClaim = true;
  const logs: Array<Readonly<Record<string, unknown>>> = [];
  let batchDone: () => void = () => {};
  const firstBatch = new Promise<void>((resolve) => { batchDone = resolve; });

  const worker = createStandaloneCardImageJobWorker(testConfig({}), {
    runBatchFn: async (input: CardImageJobWorkerInput): Promise<CardImageJobBatchResult> => {
      signals.push(input.signal);
      const result = await runCardImageJobBatchWithDependencies(input, {
        ...defaultCardImageJobWorkerDependencies,
        claimItemsFn: async (params) => {
          claims.push(params);
          if (!firstClaim) return [];
          firstClaim = false;
          return [claimedItem()];
        },
        inspectItemFn: async () => ({ actorAllowed: true, promotionJobExists: false, card: { targetSideShowsImage: false } }),
        resolveEntitlementFn: async () => ({ allowed: true, tierAtCall: "free" }),
        resolveProviderCredentialFn: async () => ({ kind: "platform" }),
        startProviderFn: async () => { providerStarts += 1; return "started"; },
        generateFn: async (generation) => {
          // The queued operation never carries a personal key on platform funding.
          assert.equal(generation.userOpenAIApiKey, null);
          await generation.queue.beforeProviderAttempt();
          return { status: "queued" } as never;
        },
        settleItemFn: async (_item, settlement) => { settlements.push(settlement); return true; },
        log: () => {},
      });
      batchDone();
      return result;
    },
    observationScope,
    nowFn: Date.now,
    log: (record) => { logs.push(record); },
  });

  const running = worker.run();
  await firstBatch;
  assert.equal(await worker.stop(), true);
  await running;

  assert.equal(claims[0]?.leaseOwner, "card-image-test");
  assert.equal(claims[0]?.leaseDurationMs, 300_000);
  assert.equal(providerStarts, 1);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0]?.outcome, "promotion_pending");
  assert.ok(signals.every((signal) => signal.aborted), "stop aborts the batch signal so no new item is claimed");
  assert.ok(logs.some((record) => record.action === "card_image_worker_batch_done" && record.promotionPending === 1));
  assert.equal(worker.health().stopping, true);
});

test("stop returns false when a batch outlives the shutdown grace", async () => {
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const inBatch = new Promise<void>((resolve) => { entered = resolve; });
  const worker = createStandaloneCardImageJobWorker(testConfig({ shutdownGraceMs: 50 }), {
    runBatchFn: () => new Promise<CardImageJobBatchResult>((resolve) => {
      entered();
      release = () => resolve({
        claimed: 0, promotionPending: 0, retryScheduled: 0, skipped: 0, failed: 0,
        outcomeUnknown: 0, cancelled: 0, leaseLost: 0, unsettled: 0, results: [],
      });
    }),
    observationScope,
    nowFn: Date.now,
    log: () => {},
  });
  const running = worker.run();
  await inBatch;
  assert.equal(worker.health().batchRunning, true);
  assert.equal(await worker.stop(), false);
  release();
  await running;
});

test("a failing batch marks the loop unhealthy without ending it", async () => {
  let calls = 0;
  let second: () => void = () => {};
  const reachedSecond = new Promise<void>((resolve) => { second = resolve; });
  const worker = createStandaloneCardImageJobWorker(testConfig({ pollIntervalMs: 1_000 }), {
    runBatchFn: async () => {
      calls += 1;
      if (calls === 1) throw new Error("database unavailable");
      second();
      return {
        claimed: 0, promotionPending: 0, retryScheduled: 0, skipped: 0, failed: 0,
        outcomeUnknown: 0, cancelled: 0, leaseLost: 0, unsettled: 0, results: [],
      };
    },
    observationScope,
    nowFn: Date.now,
    log: () => {},
  });
  const running = worker.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(worker.health().lastBatchFailed, true);
  await reachedSecond;
  await worker.stop();
  await running;
  assert.equal(worker.health().lastBatchFailed, false);
});

/** The real entrypoint process: every refusal here happens before it reaches Postgres or a provider. */
function startWorkerProcess(env: Record<string, string>): Readonly<{ status: number | null; output: string }> {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/entrypoints/chat-worker-node.ts"], {
    cwd: backendRoot,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NIBOMO_DEPLOYMENT: "standalone", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("chat-worker-node refuses to start on a malformed switch", () => {
  const result = startWorkerProcess({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "yes" });
  assert.equal(result.status, 78, result.output);
  assert.match(result.output, /NIBOMO_MCP_CARD_IMAGES_ENABLED must be/);
});

test("chat-worker-node refuses an operator declaration without the operator key", () => {
  const result = startWorkerProcess({
    NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator",
  });
  assert.equal(result.status, 78, result.output);
  assert.match(result.output, /NIBOMO_CARD_IMAGE_GENERATION_FUNDING=operator needs the operator's OPENAI_API_KEY/);
});

test("chat-worker-node refuses an operator declaration on BYOK-only chat funding, never touching the key", () => {
  const result = startWorkerProcess({
    NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator",
    NIBOMO_STANDALONE_AI_FUNDING: "user-key", OPENAI_API_KEY: "sk-must-not-appear-0123456789",
  });
  assert.equal(result.status, 78, result.output);
  assert.match(result.output, /contradicts NIBOMO_STANDALONE_AI_FUNDING=user-key/);
  assert.doesNotMatch(result.output, /sk-must-not-appear/);
});
