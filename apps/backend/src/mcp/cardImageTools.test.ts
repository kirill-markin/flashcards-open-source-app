import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  AttachCardImageResult,
  ListCardImagesResult,
  RemoveCardImageResult,
} from "../aiTools/cardImageAssets/service";
import {
  cardImageJobItemStatuses,
  cardImageJobStatusMaximumPageSize,
  type CardImageJobItemStatus,
  type CardImageJobPlan,
  type CardImageJobSummary,
} from "../aiTools/cardImageJobs/types";
import {
  CARD_IMAGE_ACTIONS,
  CARD_IMAGE_GENERATION_ACTIONS,
  CARD_IMAGES_TOOL_NAME,
  type AgentCardImageActions,
  type CardImageActor,
} from "../aiTools/toolRegistry/cardImageTools";
import type { AuthenticatedMcpAccessToken } from "../auth/mcpTokens";
import { HttpError } from "../shared/errors";
import { MAX_MCP_CARD_IMAGE_UPLOAD_BYTES, MAX_MCP_REQUEST_BODY_BYTES } from "./requestLimits";
import {
  createMcpServer,
  createMcpServerWithDependencies,
  type McpRequestTelemetryChannel,
  type McpServerDependencies,
} from "./server";

const WEBSITE_URL = "https://flashcards-open-source-app.com";
const ICON_URL = "https://mcp.flashcards-open-source-app.com/icon.svg";
const SELECTED_WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_WORKSPACE_ID = "22222222-2222-4222-8222-222222222222";
const FOREIGN_WORKSPACE_ID = "99999999-9999-4999-8999-999999999999";
const CARD_ID = "33333333-3333-4333-8333-333333333333";
const JOB_ID = "44444444-4444-4444-8444-444444444444";
const ASSET_ID = "55555555-5555-4555-8555-555555555555";
const OLD_ASSET_ID = "66666666-6666-4666-8666-666666666666";
const DECK_ID = "77777777-7777-4777-8777-777777777777";
const KEY = "88888888-8888-4888-8888-888888888888";
const REVISION = "0123456789abcdef0123456789abcdef";

const connection: AuthenticatedMcpAccessToken = {
  userId: "user-card-image",
  connectionId: "connection-card-image",
  selectedWorkspaceId: SELECTED_WORKSPACE_ID,
};

const actorFor = (workspaceId: string): CardImageActor => ({
  userId: connection.userId,
  connectionId: connection.connectionId,
  workspaceId,
  accountKind: "account",
  surface: "mcp",
});

type PortMethod = Exclude<keyof AgentCardImageActions, "generation"> | "admitJob" | "retryJob";
type PortCall = Readonly<{ method: PortMethod; actor: CardImageActor; request: unknown }>;
type Recorded = Array<Readonly<{ tool: string; args: string | null }>>;

function summary(workspaceId: string): CardImageJobSummary {
  const itemCounts = Object.fromEntries(cardImageJobItemStatuses.map((status) => [status, 0])) as Record<CardImageJobItemStatus, number>;
  return {
    jobId: JOB_ID,
    workspaceId,
    status: "running",
    totalItems: 1,
    itemCounts: { ...itemCounts, queued: 1 },
    concurrency: 2,
    funding: "platform",
    onlyMissingImages: true,
    cost: { perImageUsdMicros: null, totalUsdMicros: null, maxImages: null, maxUsdMicros: null },
    providerCallsStarted: 0,
    cancelRequestedAt: null,
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  };
}

const plan: CardImageJobPlan = {
  selectedCards: 1,
  plannedImages: 1,
  skipped: [],
  concurrency: 2,
  funding: "platform",
  cost: { perImageUsdMicros: null, totalUsdMicros: null, maxImages: null, maxUsdMicros: null },
  budget: { kind: "limited", remainingGenerations: 10, ceiling: "monthly", resetsAt: "2026-12-01T00:00:00.000Z" },
  refusal: null,
};

const imageView = { side: "back", position: 1, mediaAssetId: OLD_ASSET_ID, altText: "Old", status: "ready", metadata: null } as const;

function createFakePort(calls: Array<PortCall>, generation: boolean = true, upload: boolean = true): AgentCardImageActions {
  return {
    uploadImage: upload
      ? async (actor, input, callContext) => {
        assert.ok(callContext.signal instanceof AbortSignal, "the surface hands the request's abort signal through");
        calls.push({ method: "uploadImage", actor, request: input });
        return { workspaceId: actor.workspaceId, mediaAssetId: ASSET_ID, mimeType: "image/jpeg", sizeBytes: 3, sha256: "a".repeat(64) };
      }
      : null,
    listImages: async (actor, input) => {
      calls.push({ method: "listImages", actor, request: input });
      const result: ListCardImagesResult = { workspaceId: actor.workspaceId, cardId: input.cardId, revision: REVISION, images: [imageView] };
      return result;
    },
    attachImage: async (actor, input) => {
      calls.push({ method: "attachImage", actor, request: input });
      const result: AttachCardImageResult = {
        workspaceId: actor.workspaceId, cardId: input.cardId, side: "back", applied: true, revision: REVISION,
        image: { ...imageView, mediaAssetId: input.mediaAssetId, altText: input.altText },
      };
      return result;
    },
    removeImage: async (actor, input) => {
      calls.push({ method: "removeImage", actor, request: input });
      const result: RemoveCardImageResult = {
        workspaceId: actor.workspaceId, cardId: input.cardId, side: "back", revision: REVISION,
        removed: { position: input.position, mediaAssetId: input.expectedMediaAssetId, altText: "Old" },
        remainingImageCount: 0, mediaAssetRetained: true,
      };
      return result;
    },

    readJob: async (actor, query) => {
      calls.push({ method: "readJob", actor, request: query });
      if (query.jobId !== JOB_ID) {
        throw new HttpError(404, "Card image job not found.", "CARD_IMAGE_JOB_NOT_FOUND");
      }
      return { job: summary(actor.workspaceId), items: [], nextCursor: null };
    },
    cancelJob: async (actor, jobId) => {
      calls.push({ method: "cancelJob", actor, request: jobId });
      return { cancelledItems: 1, job: summary(actor.workspaceId) };
    },
    generation: generation
      ? {
        admitJob: async (actor, request) => {
          calls.push({ method: "admitJob", actor, request });
          return request.dryRun ? { outcome: "dry_run", plan } : { outcome: "created", plan, job: summary(actor.workspaceId) };
        },
        retryJob: async (actor, request) => {
          calls.push({ method: "retryJob", actor, request });
          return { retriedItems: 0, job: summary(actor.workspaceId) };
        },
      }
      : null,
  };
}

function createDependencies(
  resolved: Array<string | undefined>,
  cardImages: AgentCardImageActions | null,
): McpServerDependencies {
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected non-card-image dependency call");
  };
  return {
    nextReviewCard: unexpected,
    revealAnswer: unexpected,
    submitAgentReview: unexpected,
    runSqlQuery: unexpected,
    runSqlExecute: unexpected,
    listUserWorkspacesWithStatsForSelectedWorkspace: unexpected,
    loadAiUsageStatus: unexpected,
    // Stands in for the real access check: only the two workspaces this user belongs to resolve.
    resolveAccessibleAgentWorkspaceId: async (requestContext, explicitWorkspaceId) => {
      resolved.push(explicitWorkspaceId);
      assert.equal(requestContext.userId, connection.userId);
      const workspaceId = explicitWorkspaceId ?? requestContext.selectedWorkspaceId;
      if (workspaceId !== SELECTED_WORKSPACE_ID && workspaceId !== OTHER_WORKSPACE_ID) {
        throw new HttpError(404, "Workspace not found.", "WORKSPACE_NOT_FOUND");
      }
      return workspaceId;
    },
    cardImages,
  };
}

function createTelemetry(recorded: Recorded): McpRequestTelemetryChannel {
  return {
    caller: "card-image-protocol-test/1.0.0",
    recordInvokedTool: (tool, args) => {
      recorded.push({ tool, args });
    },
    recordToolOutcome: () => {},
  };
}

type Harness = Readonly<{ client: Client; calls: Array<PortCall>; resolved: Array<string | undefined>; recorded: Recorded }>;

async function connectClient(server: ReturnType<typeof createMcpServer>): Promise<Client> {
  const client = new Client({ name: "card-image-protocol-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function connectWithPort(generation: boolean = true, upload: boolean = true): Promise<Harness> {
  const calls: Array<PortCall> = [];
  const resolved: Array<string | undefined> = [];
  const recorded: Recorded = [];
  const server = createMcpServerWithDependencies(
    connection, WEBSITE_URL, ICON_URL, createTelemetry(recorded),
    createDependencies(resolved, createFakePort(calls, generation, upload)),
  );
  return { client: await connectClient(server), calls, resolved, recorded };
}

function readEnvelope(result: Awaited<ReturnType<Client["callTool"]>>): Readonly<Record<string, unknown>> {
  const content = (result as { content: ReadonlyArray<{ type: string; text?: string }> }).content;
  assert.equal(content.length, 1);
  assert.equal(content[0]?.type, "text");
  return JSON.parse(content[0]?.text ?? "null") as Readonly<Record<string, unknown>>;
}

async function call(client: Client, args: Readonly<Record<string, unknown>>): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  return client.callTool({ name: CARD_IMAGES_TOOL_NAME, arguments: args });
}

/** Calls an action and checks the text envelope and structured content both carry `{ action, ...result }`. */
async function expectAction(client: Client, args: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
  const result = await call(client, args);
  const envelope = readEnvelope(result);
  assert.notEqual(result.isError, true, JSON.stringify(envelope));
  assert.equal(envelope.ok, true);
  assert.deepEqual(result.structuredContent, { data: envelope.data });
  const data = envelope.data as Readonly<Record<string, unknown>>;
  assert.equal(data.action, args.action);
  return data;
}

test("card_images is not listed by the production server or without an injected port", async () => {
  const telemetry = createTelemetry([]);
  for (const server of [
    createMcpServer(connection, WEBSITE_URL, ICON_URL, telemetry),
    createMcpServerWithDependencies(connection, WEBSITE_URL, ICON_URL, telemetry, createDependencies([], null)),
  ]) {
    const client = await connectClient(server);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      assert.equal(names.includes(CARD_IMAGES_TOOL_NAME), false);
      assert.equal(names.some((name) => name.includes("image")), false);
    } finally {
      await client.close();
    }
  }
});

test("an injected port lists one strict card_images tool with a compact action contract", async () => {
  const { client } = await connectWithPort();
  try {
    const tools = (await client.listTools()).tools.filter((tool) => tool.name.includes("image"));
    assert.deepEqual(tools.map((tool) => tool.name), [CARD_IMAGES_TOOL_NAME]);
    const tool = tools[0];
    assert.ok(tool !== undefined);
    const inputSchema = tool.inputSchema as {
      properties: Record<string, { enum?: ReadonlyArray<string> }>;
      required?: ReadonlyArray<string>;
      additionalProperties?: unknown;
    };
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(inputSchema.required, ["action"]);
    assert.deepEqual(inputSchema.properties.action?.enum, [...CARD_IMAGE_ACTIONS]);
    // Trusted identity never travels as an argument; the only byte-carrying field is upload's bounded imageBase64.
    for (const property of Object.keys(inputSchema.properties)) {
      assert.equal(/user|connection|accountKind|tier|entitlement|replica|funding|url|^(bytes|data|content|image)$/iu.test(property), false, property);
    }
    assert.deepEqual(Object.keys(inputSchema.properties).filter((property) => /base64/iu.test(property)), ["imageBase64"]);
    assert.equal(tool.annotations?.readOnlyHint, false);
    assert.equal(tool.annotations?.destructiveHint, true);
    assert.equal(tool.outputSchema?.type, "object");
    assert.equal(MAX_MCP_REQUEST_BODY_BYTES, 1024 * 1024, "the global MCP body limit must not grow for images");
    // The largest accepted upload, base64-encoded, still leaves room for the JSON-RPC envelope.
    assert.ok(Math.ceil(MAX_MCP_CARD_IMAGE_UPLOAD_BYTES / 3) * 4 + 64 * 1024 < MAX_MCP_REQUEST_BODY_BYTES);
  } finally {
    await client.close();
  }
});

test("guide answers on demand without the port or a workspace lookup", async () => {
  const { client, calls, resolved } = await connectWithPort();
  try {
    const data = await expectAction(client, { action: "guide" });
    assert.equal(typeof data.guide, "string");
    for (const action of CARD_IMAGE_ACTIONS) {
      assert.match(String(data.guide), new RegExp(`- ${action}\\b`, "u"), action);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(resolved, []);
  } finally {
    await client.close();
  }
});

test("every port action receives the connection actor, the access-checked workspace and the service's own request", async () => {
  const { client, calls, resolved, recorded } = await connectWithPort();
  try {
    assert.deepEqual(await expectAction(client, { action: "list", cardId: CARD_ID.toUpperCase() }), {
      action: "list", workspaceId: SELECTED_WORKSPACE_ID, cardId: CARD_ID, revision: REVISION, images: [imageView],
    });
    await expectAction(client, { action: "attach", cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: " New " });
    await expectAction(client, {
      action: "attach", cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "Fix", side: "front",
      placement: "replace", position: 1, expectedMediaAssetId: OLD_ASSET_ID, expectedRevision: REVISION,
    });
    await expectAction(client, { action: "remove", cardId: CARD_ID, position: 1, expectedMediaAssetId: OLD_ASSET_ID });
    const dryRun = await expectAction(client, {
      action: "generate", idempotencyKey: KEY, deckId: DECK_ID, imagePrompt: " Teach {{back}} ", altText: "About {{front}}",
      dryRun: true, workspaceId: OTHER_WORKSPACE_ID,
    });
    await expectAction(client, { action: "upload", imageBase64: "/9j/" });
    assert.equal(dryRun.outcome, "dry_run");
    const created = await expectAction(client, {
      action: "generate", idempotencyKey: KEY, cardIds: [CARD_ID],
      cardPrompts: [{ cardId: CARD_ID, imagePrompt: "Cell", altText: "Cell", side: "front" }],
      onlyMissingImages: false, maxImages: 1, maxUsd: 0.5, concurrency: 1, side: "back",
    });
    assert.equal(created.outcome, "created");
    await expectAction(client, { action: "generate", idempotencyKey: KEY, tags: [" biology "], imagePrompt: "x", altText: "y" });
    await expectAction(client, { action: "status", jobId: JOB_ID });
    await expectAction(client, { action: "status", jobId: JOB_ID, cursor: "c1", limit: 5, statuses: ["failed", "outcome_unknown"] });
    await expectAction(client, { action: "cancel", jobId: JOB_ID });
    await expectAction(client, { action: "retry", jobId: JOB_ID });
    await expectAction(client, { action: "retry", jobId: JOB_ID, includeOutcomeUnknown: true });

    const selected = actorFor(SELECTED_WORKSPACE_ID);
    const noCap = { maxImages: null, maxUsd: null };
    assert.deepEqual(calls, [
      { method: "listImages", actor: selected, request: { cardId: CARD_ID } },
      { method: "attachImage", actor: selected, request: { cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "New" } },
      {
        method: "attachImage",
        actor: selected,
        request: {
          cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "Fix", side: "front", expectedRevision: REVISION,
          placement: { mode: "replace", position: 1, expectedMediaAssetId: OLD_ASSET_ID },
        },
      },
      { method: "removeImage", actor: selected, request: { cardId: CARD_ID, position: 1, expectedMediaAssetId: OLD_ASSET_ID } },
      {
        method: "admitJob",
        actor: actorFor(OTHER_WORKSPACE_ID),
        request: {
          idempotencyKey: KEY, selection: { kind: "deck", deckId: DECK_ID }, targetSide: null,
          template: { imagePrompt: "Teach {{back}}", altText: "About {{front}}" }, cardPrompts: [],
          onlyMissingImages: true, dryRun: true, costCap: noCap, concurrency: null, funding: "platform",
        },
      },
      { method: "uploadImage", actor: selected, request: { imageBase64: "/9j/" } },
      {
        method: "admitJob",
        actor: selected,
        request: {
          idempotencyKey: KEY, selection: { kind: "cards", cardIds: [CARD_ID] }, targetSide: "back", template: null,
          cardPrompts: [{ cardId: CARD_ID, imagePrompt: "Cell", altText: "Cell", targetSide: "front" }],
          onlyMissingImages: false, dryRun: false, costCap: { maxImages: 1, maxUsd: 0.5 }, concurrency: 1, funding: "platform",
        },
      },
      {
        method: "admitJob",
        actor: selected,
        request: {
          idempotencyKey: KEY, selection: { kind: "tags", tags: ["biology"] }, targetSide: null,
          template: { imagePrompt: "x", altText: "y" }, cardPrompts: [],
          onlyMissingImages: true, dryRun: false, costCap: noCap, concurrency: null, funding: "platform",
        },
      },
      { method: "readJob", actor: selected, request: { jobId: JOB_ID, cursor: null, limit: cardImageJobStatusMaximumPageSize, statuses: null } },
      { method: "readJob", actor: selected, request: { jobId: JOB_ID, cursor: "c1", limit: 5, statuses: ["failed", "outcome_unknown"] } },
      { method: "cancelJob", actor: selected, request: JOB_ID },
      { method: "retryJob", actor: selected, request: { jobId: JOB_ID, includeOutcomeUnknown: false } },
      { method: "retryJob", actor: selected, request: { jobId: JOB_ID, includeOutcomeUnknown: true } },
    ]);
    assert.equal(resolved.length, calls.length);
    assert.deepEqual(resolved.filter((workspaceId) => workspaceId !== undefined), [OTHER_WORKSPACE_ID]);
    // Prompts and alt text are user content bound for a log group that never expires, like SQL text.
    assert.ok(recorded.every((entry) => entry.tool === CARD_IMAGES_TOOL_NAME && entry.args === null));
  } finally {
    await client.close();
  }
});

test("arguments outside the chosen action, identity and inline bytes are refused before the port", async () => {
  const { client, calls, resolved } = await connectWithPort();
  const generate = { action: "generate", idempotencyKey: KEY, deckId: DECK_ID, imagePrompt: "cue", altText: "cue" };
  try {
    for (const args of [
      {},
      { action: "delete_all" },
      { ...generate, userId: "someone-else" },
      { ...generate, accountKind: "account" },
      { ...generate, tier: "premium" },
      { ...generate, connectionId: "other-connection" },
      { ...generate, replicaId: KEY },
      { ...generate, imageBase64: "AAAA" },
      { ...generate, jobId: JOB_ID },
      { ...generate, mediaAssetId: ASSET_ID },
      { ...generate, cardIds: [CARD_ID] },
      { ...generate, deckId: undefined },
      { ...generate, altText: undefined },
      { action: "generate", idempotencyKey: KEY, deckId: DECK_ID },
      { ...generate, idempotencyKey: undefined },
      { ...generate, imagePrompt: "   " },
      { ...generate, altText: "line\nbreak" },
      { ...generate, cardPrompts: [{ cardId: CARD_ID, imagePrompt: "x", altText: "y", extra: 1 }] },
      { ...generate, cardPrompts: [] },
      { ...generate, cardIds: [], deckId: undefined },
      { ...generate, concurrency: 99 },
      { ...generate, maxImages: 1.5 },
      { ...generate, maxUsd: 0 },
      { ...generate, funding: "free" },
      { ...generate, funding: "user_key" },
      { action: "upload" },
      { action: "upload", imageBase64: "" },
      { action: "upload", imageBase64: "A".repeat(Math.ceil(MAX_MCP_CARD_IMAGE_UPLOAD_BYTES / 3) * 4 + 64) },
      { action: "upload", imageBase64: "/9j/", cardId: CARD_ID },
      { action: "upload", imageBase64: "/9j/", imageUrl: "https://example.invalid/a.png" },
      { action: "attach", cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "x", imageBase64: "/9j/" },
      { action: "guide", cardId: CARD_ID },
      { action: "guide", workspaceId: SELECTED_WORKSPACE_ID },
      { action: "list" },
      { action: "list", cardId: "not-a-uuid" },
      { action: "attach", cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "x", placement: "replace" },
      { action: "attach", cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "x", position: 1 },
      { action: "attach", cardId: CARD_ID, altText: "x" },
      { action: "remove", cardId: CARD_ID, position: 1 },
      { action: "remove", cardId: CARD_ID, position: 0, expectedMediaAssetId: ASSET_ID },
      { action: "remove", cardId: CARD_ID, position: 1, expectedMediaAssetId: ASSET_ID, placement: "append" },
      { action: "status" },
      { action: "status", jobId: JOB_ID, limit: cardImageJobStatusMaximumPageSize + 1 },
      { action: "status", jobId: JOB_ID, statuses: ["done"] },
      { action: "cancel", jobId: JOB_ID, includeOutcomeUnknown: true },
      { action: "retry", jobId: JOB_ID, dryRun: true },
    ]) {
      const result = await call(client, args);
      assert.equal(result.isError, true, JSON.stringify(args));
    }
    assert.deepEqual(calls, [], "the port must never run for a rejected call");
    assert.deepEqual(resolved, [], "a rejected call must not even resolve a workspace");
  } finally {
    await client.close();
  }
});

test("an inaccessible workspace and the port's refusals reach the caller as stable codes", async () => {
  const { client, calls } = await connectWithPort();
  try {
    const foreign = await call(client, { action: "list", cardId: CARD_ID, workspaceId: FOREIGN_WORKSPACE_ID });
    assert.equal(foreign.isError, true);
    assert.equal((readEnvelope(foreign).error as { code: string }).code, "WORKSPACE_NOT_FOUND");
    assert.deepEqual(calls, []);

    const missing = await call(client, { action: "status", jobId: OLD_ASSET_ID });
    assert.equal(missing.isError, true);
    assert.equal((readEnvelope(missing).error as { code: string }).code, "CARD_IMAGE_JOB_NOT_FOUND");
  } finally {
    await client.close();
  }
});

test("without a job consumer the listing, the guide and the accepted actions carry no generation", async () => {
  const { client, calls, resolved } = await connectWithPort(false);
  try {
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === CARD_IMAGES_TOOL_NAME);
    assert.ok(tool !== undefined);
    const properties = (tool.inputSchema as { properties: Record<string, { enum?: ReadonlyArray<string> }> }).properties;
    assert.deepEqual(
      properties.action?.enum,
      CARD_IMAGE_ACTIONS.filter((action) => !CARD_IMAGE_GENERATION_ACTIONS.includes(action)),
    );
    assert.doesNotMatch(tool.description ?? "", /generat/iu);

    const guide = String((await expectAction(client, { action: "guide" })).guide);
    for (const action of CARD_IMAGE_GENERATION_ACTIONS) {
      assert.doesNotMatch(guide, new RegExp(`- ${action}\\b`, "u"), action);
    }
    assert.match(guide, /- status\b/u);

    for (const args of [
      { action: "generate", idempotencyKey: KEY, deckId: DECK_ID, imagePrompt: "cue", altText: "cue" },
      { action: "retry", jobId: JOB_ID },
    ]) {
      assert.equal((await call(client, args)).isError, true, JSON.stringify(args));
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(resolved, []);

    // Jobs admitted while generation was on can still be read and stopped.
    await expectAction(client, { action: "status", jobId: JOB_ID });
    await expectAction(client, { action: "cancel", jobId: JOB_ID });
    assert.deepEqual((calls as Array<PortCall>).map((entry) => entry.method), ["readJob", "cancelJob"]);
  } finally {
    await client.close();
  }
});

test("without media storage the listing, the guide and the accepted actions carry no upload", async () => {
  const { client, calls, resolved } = await connectWithPort(true, false);
  try {
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === CARD_IMAGES_TOOL_NAME);
    assert.ok(tool !== undefined);
    const properties = (tool.inputSchema as { properties: Record<string, { enum?: ReadonlyArray<string> }> }).properties;
    assert.deepEqual(properties.action?.enum, CARD_IMAGE_ACTIONS.filter((action) => action !== "upload"));
    assert.equal("imageBase64" in properties, false, "no byte-carrying field is listed without storage");
    assert.doesNotMatch(tool.description ?? "", /upload/iu);

    const guide = String((await expectAction(client, { action: "guide" })).guide);
    assert.doesNotMatch(guide, /- upload\b/u);
    assert.doesNotMatch(guide, /imageBase64/u);
    // The on-demand alternative: an image already added in the app, found by list and placed by attach.
    assert.match(guide, /no image storage for MCP uploads/u);
    assert.match(guide, /Nibomo app/u);

    for (const args of [{ action: "upload", imageBase64: "/9j/" }, { action: "list", cardId: CARD_ID, imageBase64: "/9j/" }]) {
      assert.equal((await call(client, args)).isError, true, JSON.stringify(args));
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(resolved, []);

    await expectAction(client, { action: "list", cardId: CARD_ID });
    await expectAction(client, { action: "attach", cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "Cell" });
    assert.deepEqual((calls as Array<PortCall>).map((entry) => entry.method), ["listImages", "attachImage"]);
  } finally {
    await client.close();
  }
});

test("the guide states only capabilities the queue has: no personal key, unpriced cost is null", async () => {
  const { client } = await connectWithPort();
  try {
    const guide = String((await expectAction(client, { action: "guide" })).guide);
    assert.doesNotMatch(guide, /user_key|funding|own key|BYOK/iu);
    assert.match(guide, /cost is null when the server has no image price/u);
    assert.match(guide, new RegExp(`at most ${MAX_MCP_CARD_IMAGE_UPLOAD_BYTES} bytes`, "u"));
    assert.match(guide, /never fetches a URL/u);
  } finally {
    await client.close();
  }
});
