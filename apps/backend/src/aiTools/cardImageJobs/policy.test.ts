import assert from "node:assert/strict";
import test from "node:test";
import OpenAI from "openai";
import { DatabaseDeadlineExceededError } from "../../database";
import { DatabaseCommitOutcomeUnknownError, TransientDatabaseHttpError } from "../../database/transient";
import {
  GeneratedCardImageDeadlineExceededError,
  GeneratedCardImageGenerationLimitReachedError,
  GeneratedCardImageProviderOutcomeUnknownError,
  GeneratedCardImageStagingOutcomeUnknownError,
} from "../../chat/cardImages/providerTypes";
import { OpenAIImageGenerationResponseError } from "../../chat/cardImages/provider/openaiAdapter";
import { HttpError } from "../../shared/errors";
import { decideCardImageJobCaps, priceToPerImageUsdMicros, usdToMicros } from "./cost";
import { createMappedProviderError } from "./providerError.testSupport";
import {
  renderCardImageAltTextTemplate,
  renderCardImagePromptTemplate,
  templateUsesPlaceholder,
} from "./prompts";
import {
  buildCardImageJobActorScope,
  hashCardImageJobRequest,
  normalizeCardImageJobAdmissionRequest,
} from "./request";
import {
  CardImageJobFenceRefusedError,
  CardImageJobPlacementRefusedError,
  classifyCardImageJobFailure,
  computeCardImageJobRetryDelayMs,
  type CardImageJobFailureContext,
} from "./retryPolicy";
import type { CardImageJobAdmissionRequest } from "./types";

const cardA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const cardB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function createRequest(overrides: Partial<CardImageJobAdmissionRequest>): CardImageJobAdmissionRequest {
  return {
    idempotencyKey: "batch-1",
    selection: { kind: "cards", cardIds: [cardA, cardB] },
    targetSide: null,
    template: { imagePrompt: "Illustrate: {{back}}", altText: "Illustration for {{front}}" },
    cardPrompts: [],
    onlyMissingImages: true,
    dryRun: false,
    costCap: { maxImages: null, maxUsd: null },
    concurrency: null,
    funding: "platform",
    ...overrides,
  };
}

function assertInvalid(overrides: Partial<CardImageJobAdmissionRequest>, pattern: RegExp): void {
  assert.throws(
    () => normalizeCardImageJobAdmissionRequest(createRequest(overrides)),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, "CARD_IMAGE_JOB_REQUEST_INVALID");
      assert.match(error.message, pattern);
      return true;
    },
  );
}

test("admission defaults attach to the back with bounded concurrency", () => {
  const normalized = normalizeCardImageJobAdmissionRequest(createRequest({
    selection: { kind: "cards", cardIds: [cardA.toUpperCase(), cardB] },
    idempotencyKey: "  batch-1  ",
  }));
  assert.equal(normalized.targetSide, "back");
  assert.equal(normalized.concurrency, 2);
  assert.equal(normalized.idempotencyKey, "batch-1");
  assert.deepEqual(normalized.selection, { kind: "cards", cardIds: [cardA, cardB] });
  assert.equal(normalized.maxUsdMicros, null);
});

test("admission refuses requests it cannot bound or attribute", () => {
  assertInvalid({ idempotencyKey: " " }, /idempotencyKey/u);
  assertInvalid({ selection: { kind: "cards", cardIds: [] } }, /cardIds/u);
  assertInvalid({ selection: { kind: "cards", cardIds: [cardA, cardA] } }, /more than once/u);
  assertInvalid({
    selection: { kind: "cards", cardIds: Array.from({ length: 1001 }, (_, index) =>
      `${index.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`) },
  }, /at most 1000/u);
  assertInvalid({ selection: { kind: "tags", tags: ["  "] } }, /tags/u);
  assertInvalid({ concurrency: 9 }, /concurrency/u);
  assertInvalid({ costCap: { maxImages: 0, maxUsd: null } }, /maxImages/u);
  assertInvalid({ costCap: { maxImages: null, maxUsd: Number.NaN } }, /maxUsd/u);
  assertInvalid({ template: null, cardPrompts: [] }, /template or cardPrompts/u);
  assertInvalid({ template: { imagePrompt: "{{answer}}", altText: "x" } }, /\{\{answer\}\}/u);
  assertInvalid({
    targetSide: "front",
    template: { imagePrompt: "Cue for {{front}}", altText: "Shows {{back}}" },
  }, /front.*\{\{back\}\}/u);
  assertInvalid({
    cardPrompts: [
      { cardId: cardA, imagePrompt: "One", altText: "One", targetSide: null },
      { cardId: cardA, imagePrompt: "Two", altText: "Two", targetSide: null },
    ],
  }, /more than once/u);
  assertInvalid({
    cardPrompts: [{ cardId: cardA, imagePrompt: "One", altText: "line\nbreak", targetSide: null }],
  }, /altText/u);
});

test("the request hash covers what would be generated and nothing else", () => {
  const base = normalizeCardImageJobAdmissionRequest(createRequest({}));
  const hash = hashCardImageJobRequest(base);
  assert.match(hash, /^[0-9a-f]{64}$/u);
  const same = normalizeCardImageJobAdmissionRequest(createRequest({
    idempotencyKey: "another-key", dryRun: true,
    selection: { kind: "cards", cardIds: [cardA.toUpperCase(), cardB] },
  }));
  assert.equal(hashCardImageJobRequest(same), hash);
  for (const changed of [
    createRequest({ selection: { kind: "cards", cardIds: [cardB, cardA] } }),
    createRequest({ targetSide: "front", template: { imagePrompt: "Illustrate: {{back}}", altText: "Cue" } }),
    createRequest({ template: { imagePrompt: "Draw: {{back}}", altText: "Illustration for {{front}}" } }),
    createRequest({ onlyMissingImages: false }),
    createRequest({ costCap: { maxImages: 2, maxUsd: null } }),
    createRequest({ concurrency: 3 }),
    createRequest({ funding: "user_key" }),
  ]) {
    assert.notEqual(hashCardImageJobRequest(normalizeCardImageJobAdmissionRequest(changed)), hash);
  }
});

test("the idempotency scope separates surfaces and connections", () => {
  const actor = {
    userId: "user-1", workspaceId: "35274129-ef97-d366-954c-955b4bb0fbf0",
    connectionId: "conn-1", accountKind: "account" as const, surface: "mcp",
  };
  assert.equal(buildCardImageJobActorScope(actor), "mcp:conn-1");
  assert.notEqual(
    buildCardImageJobActorScope({ ...actor, connectionId: "conn-2" }),
    buildCardImageJobActorScope(actor),
  );
});

test("templates render the card's own text and keep alt text one bounded line", () => {
  const card = {
    frontText: "What is osmosis?",
    backText: "Water moving across a membrane.\n\n![old](fcasset:11111111-1111-4111-8111-111111111111)",
    tags: ["biology", "cells"],
  };
  assert.equal(
    renderCardImagePromptTemplate("Q: {{front}} A: {{back}} [{{tags}}]", card),
    "Q: What is osmosis? A: Water moving across a membrane. [biology, cells]",
  );
  assert.equal(
    renderCardImageAltTextTemplate("Diagram:\t{{back}}", card),
    "Diagram: Water moving across a membrane.",
  );
  const long = renderCardImageAltTextTemplate("{{back}}", { ...card, backText: "é".repeat(5000) });
  assert.equal(Array.from(long).length, 2000);
  assert.equal(templateUsesPlaceholder("x {{ back }} y", "back"), true);
  assert.equal(templateUsesPlaceholder("x {{front}} y", "back"), false);
});

test("money stays in integer micro-dollars and rounds a price up", () => {
  assert.equal(usdToMicros(1.5), 1_500_000);
  assert.equal(priceToPerImageUsdMicros("0.011", 1), 11_000);
  assert.equal(priceToPerImageUsdMicros("0.0000004", 1), 1);
  assert.equal(priceToPerImageUsdMicros("1", 3), 333_334);
  assert.equal(priceToPerImageUsdMicros("not-a-price", 1), null);
  assert.equal(priceToPerImageUsdMicros("0.011", 0), null);
});

test("caps fail closed in a fixed order", () => {
  const within = {
    selectedCards: 10, plannedImages: 10, maxImages: null, maxUsdMicros: null,
    perImageUsdMicros: null, remainingGenerations: 50,
  };
  assert.equal(decideCardImageJobCaps(within), null);
  assert.equal(decideCardImageJobCaps({ ...within, selectedCards: 1001 })?.code, "CARD_IMAGE_JOB_TOO_MANY_CARDS");
  assert.equal(decideCardImageJobCaps({ ...within, plannedImages: 0 })?.code, "CARD_IMAGE_JOB_NOTHING_TO_GENERATE");
  assert.equal(decideCardImageJobCaps({ ...within, maxImages: 9 })?.code, "CARD_IMAGE_JOB_IMAGE_CAP_EXCEEDED");
  assert.equal(decideCardImageJobCaps({ ...within, maxUsdMicros: 5_000_000 })?.code, "CARD_IMAGE_JOB_COST_UNKNOWN");
  assert.equal(
    decideCardImageJobCaps({ ...within, maxUsdMicros: 99_999, perImageUsdMicros: 10_000 })?.code,
    "CARD_IMAGE_JOB_COST_CAP_EXCEEDED",
  );
  assert.equal(decideCardImageJobCaps({ ...within, maxUsdMicros: 100_000, perImageUsdMicros: 10_000 }), null);
  assert.equal(
    decideCardImageJobCaps({ ...within, remainingGenerations: 9 })?.code,
    "CARD_IMAGE_JOB_GENERATION_BUDGET_EXCEEDED",
  );
});

const queueReference = {
  identityKind: "queue_item" as const, itemId: cardA, generation: 1,
  operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};

function context(overrides: Partial<CardImageJobFailureContext>): CardImageJobFailureContext {
  return {
    providerStartedBefore: false, providerStartedNow: false,
    attemptCount: 1, maxAttempts: 4, workerAborted: false,
    ...overrides,
  };
}

async function providerError(status: number | null, code: string | null, headers?: Headers): Promise<unknown> {
  return createMappedProviderError(status, code, headers ?? null);
}

test("retry delays grow exponentially and stay bounded", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 20].map((attempt) => computeCardImageJobRetryDelayMs(attempt)),
    [15_000, 30_000, 60_000, 120_000, 900_000],
  );
});

test("a failure before the provider was requested is replayed under the same identity", () => {
  for (const error of [
    new TransientDatabaseHttpError(new Error("pg")),
    new DatabaseDeadlineExceededError("statement", Date.now(), null),
    new GeneratedCardImageDeadlineExceededError(null),
  ]) {
    const decision = classifyCardImageJobFailure(error, context({}));
    assert.equal(decision.action, "retry");
    assert.equal(decision.action === "retry" && decision.nextGeneration, false);
  }
});

test("a burnt start marker with no recorded provider start proves nothing was paid", () => {
  const decision = classifyCardImageJobFailure(
    new GeneratedCardImageProviderOutcomeUnknownError(queueReference), context({}),
  );
  assert.deepEqual(
    decision.action === "retry" ? [decision.nextGeneration, decision.delayMs] : null,
    [true, 0],
  );
});

test("a recorded provider start without staged bytes is never replayed", () => {
  for (const startedContext of [
    context({ providerStartedBefore: true }), context({ providerStartedNow: true }),
  ]) {
    const decision = classifyCardImageJobFailure(
      new GeneratedCardImageProviderOutcomeUnknownError(queueReference), startedContext,
    );
    assert.equal(decision.action, "outcome_unknown");
  }
});

test("only a provider answer that proves rejection may start a new paid identity", async () => {
  const rateLimited = classifyCardImageJobFailure(
    await providerError(429, "rate_limit_exceeded", new Headers({ "retry-after": "7" })),
    context({ providerStartedNow: true }),
  );
  assert.equal(rateLimited.action, "retry");
  assert.deepEqual(
    rateLimited.action === "retry"
      ? [rateLimited.nextGeneration, rateLimited.providerRateLimitDelayMs, rateLimited.error.code]
      : null,
    [true, 7_000, "PROVIDER_RATE_LIMITED"],
  );
  for (const [status, code, expected] of [
    [400, "moderation_blocked", "PROVIDER_MODERATION_BLOCKED"],
    [401, null, "PROVIDER_PERMISSION_DENIED"],
    [403, null, "PROVIDER_PERMISSION_DENIED"],
    [400, "invalid_request", "PROVIDER_REJECTED"],
  ] as const) {
    const decision = classifyCardImageJobFailure(
      await providerError(status, code), context({ providerStartedNow: true }),
    );
    assert.deepEqual(
      decision.action === "failed" ? decision.error.code : decision.action, expected,
    );
  }
  for (const ambiguous of [
    await providerError(500, null), await providerError(502, null), await providerError(504, null),
    await providerError(null, null), new OpenAI.APIConnectionTimeoutError(), new Error("socket hang up"),
  ]) {
    assert.equal(
      classifyCardImageJobFailure(ambiguous, context({ providerStartedNow: true })).action,
      "outcome_unknown",
    );
  }
  // A deadline can fall before or after the bytes were staged, so the same identity is resumed: it
  // either finds them or stops at the recorded start. It is never a new paid identity.
  const deadline = classifyCardImageJobFailure(
    new GeneratedCardImageDeadlineExceededError(new Error("timeout")), context({ providerStartedNow: true }),
  );
  assert.equal(deadline.action === "retry" && deadline.nextGeneration, false);
});

test("a paid image that could not be stored or placed is recovered under the same identity", () => {
  for (const error of [
    new GeneratedCardImageStagingOutcomeUnknownError(queueReference, new Error("s3")),
    new DatabaseCommitOutcomeUnknownError(new Error("commit")),
    new TransientDatabaseHttpError(new Error("pg")),
  ]) {
    const decision = classifyCardImageJobFailure(error, context({ providerStartedNow: true }));
    assert.equal(decision.action, "retry");
    assert.equal(decision.action === "retry" && decision.nextGeneration, false);
  }
  // Once the bounded attempts are spent the paid image stays unaccounted for, which is not "failed".
  assert.equal(
    classifyCardImageJobFailure(
      new GeneratedCardImageStagingOutcomeUnknownError(queueReference, new Error("s3")),
      context({ providerStartedNow: true, attemptCount: 4 }),
    ).action,
    "outcome_unknown",
  );
});

test("a paid answer with no usable image is a known failure", () => {
  const decision = classifyCardImageJobFailure(
    new OpenAIImageGenerationResponseError("invalid", 200, "req_1", new Error("empty")),
    context({ providerStartedNow: true }),
  );
  assert.equal(decision.action === "failed" ? decision.error.code : null, "PROVIDER_INVALID_RESPONSE");
});

test("known refusals end the item without a replay", () => {
  const limit = classifyCardImageJobFailure(
    new GeneratedCardImageGenerationLimitReachedError("daily", 100, "2026-12-01T00:00:00.000Z"),
    context({}),
  );
  assert.equal(limit.action === "failed" ? limit.error.code : null, "GENERATION_LIMIT_REACHED");
  const missing = classifyCardImageJobFailure(
    new HttpError(404, "Card not found", "GENERATED_CARD_IMAGE_CARD_NOT_FOUND"), context({}),
  );
  assert.equal(missing.action === "failed" ? missing.error.code : null, "CARD_NOT_FOUND");
  assert.equal(
    classifyCardImageJobFailure(new CardImageJobFenceRefusedError("cancel_requested"), context({})).action,
    "cancelled",
  );
  assert.equal(
    classifyCardImageJobFailure(new CardImageJobFenceRefusedError("lease_lost"), context({})).action,
    "lease_lost",
  );
  const capped = classifyCardImageJobFailure(new CardImageJobFenceRefusedError("cost_cap_reached"), context({}));
  assert.equal(capped.action === "failed" ? capped.error.code : null, "COST_CAP_REACHED");
  assert.equal(
    classifyCardImageJobFailure(new CardImageJobFenceRefusedError("already_started"), context({})).action,
    "outcome_unknown",
  );
  const placed = classifyCardImageJobFailure(
    new CardImageJobPlacementRefusedError("IMAGE_ALREADY_PRESENT"), context({ providerStartedNow: true }),
  );
  assert.equal(placed.action === "skipped" ? placed.error.code : null, "IMAGE_ALREADY_PRESENT");
  const gone = classifyCardImageJobFailure(
    new CardImageJobPlacementRefusedError("CARD_NOT_FOUND"), context({ providerStartedNow: true }),
  );
  assert.equal(gone.action === "failed" ? gone.error.code : null, "CARD_NOT_FOUND");
  assert.equal(
    classifyCardImageJobFailure(
      new CardImageJobPlacementRefusedError("LEASE_LOST"), context({ providerStartedNow: true }),
    ).action,
    "lease_lost",
  );
});

test("bounded attempts end an unpaid item as failed", () => {
  const decision = classifyCardImageJobFailure(
    new TransientDatabaseHttpError(new Error("pg")), context({ attemptCount: 4 }),
  );
  assert.equal(decision.action === "failed" ? decision.error.code : null, "RETRY_EXHAUSTED");
});

test("an unexpected error is never treated as proof that nothing was paid", () => {
  const before = classifyCardImageJobFailure(new Error("bug"), context({}));
  assert.equal(before.action === "failed" ? before.error.code : null, "UNEXPECTED_ERROR");
  assert.equal(
    classifyCardImageJobFailure(new Error("bug"), context({ providerStartedNow: true })).action,
    "outcome_unknown",
  );
});

test("a stopping worker hands an unpaid item back at once", () => {
  const decision = classifyCardImageJobFailure(
    new Error("aborted"), context({ workerAborted: true }),
  );
  assert.deepEqual(
    decision.action === "retry" ? [decision.nextGeneration, decision.delayMs] : null,
    [false, 0],
  );
});
