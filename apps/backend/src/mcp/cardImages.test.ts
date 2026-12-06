import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  uploadCardImageFromBase64,
  type CardImageUploadDependencies,
} from "../aiTools/cardImageAssets/upload";
import { CARD_IMAGES_TOOL_NAME, type CardImageActor } from "../aiTools/toolRegistry/cardImageTools";
import type { AuthenticatedMcpAccessToken } from "../auth/mcpTokens";
import type { MediaAsset } from "../mediaAssets/types";
import { HttpError } from "../shared/errors";
import {
  assertMcpCardImageSchemaReady,
  createMcpCardImageActions,
  describeMcpCardImageStartup,
  MCP_CARD_IMAGE_SCHEMA_PROBE_SQL,
  resolveMcpCardImageActions,
  type McpCardImageServices,
} from "./cardImages";
import { MAX_MCP_CARD_IMAGE_UPLOAD_BYTES } from "./requestLimits";
import {
  createMcpServer,
  createMcpServerWithDependencies,
  type McpServerDependencies,
} from "./server";

/**
 * The MCP binding of `card_images` to the real asset and job services: who the services are called as,
 * which replica writes carry, and what reaches the image ingestion. The services' own database work is
 * covered by their PostgreSQL integration suites; here each service boundary records its call.
 */

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const CARD_ID = "33333333-3333-4333-8333-333333333333";
const JOB_ID = "44444444-4444-4444-8444-444444444444";
const ASSET_ID = "55555555-5555-4555-8555-555555555555";
const REPLICA_ID = "66666666-6666-4666-8666-666666666666";

const connection: AuthenticatedMcpAccessToken = {
  userId: "user-card-image-adapter",
  connectionId: "connection-card-image-adapter",
  selectedWorkspaceId: WORKSPACE_ID,
};

const actor: CardImageActor = {
  userId: connection.userId,
  connectionId: connection.connectionId,
  workspaceId: WORKSPACE_ID,
  accountKind: "account",
  surface: "mcp",
};

type ServiceCall = Readonly<{ service: string; args: ReadonlyArray<unknown> }>;

// A 1x1 PNG: real image bytes, so the bounded decoder accepts them exactly as a caller would send them.
const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function fakeMediaAsset(sizeBytes: number): MediaAsset {
  return {
    mediaAssetId: ASSET_ID,
    mimeType: "image/jpeg",
    sizeBytes,
    sha256: "b".repeat(64),
  } as unknown as MediaAsset;
}

/**
 * The real `uploadCardImageFromBase64` (bounds, alphabet, data-URL type, location refusal) in front of
 * a recording ingestion, so the adapter's ceiling and scope reach the code that enforces them.
 */
function createServices(calls: Array<ServiceCall>): McpCardImageServices {
  const record = (service: string) => async (...args: ReadonlyArray<unknown>): Promise<never> => {
    calls.push({ service, args });
    return { service } as never;
  };
  const uploadDependencies: CardImageUploadDependencies = {
    assertUserHasWorkspaceAccess: async (userId, workspaceId) => {
      calls.push({ service: "assertUserHasWorkspaceAccess", args: [userId, workspaceId] });
    },
    ingestImageMediaAsset: async (input) => {
      calls.push({ service: "ingestImageMediaAsset", args: [input.userId, input.workspaceId, input.metadata, input.imageBytes.byteLength] });
      return { mediaAsset: fakeMediaAsset(input.imageBytes.byteLength) } as never;
    },
    createUploadSession: async () => {
      throw new Error("The MCP surface must not open a presigned upload session.");
    },
    presignUploadPart: async () => {
      throw new Error("The MCP surface must not presign an upload.");
    },
    loadUploadSession: async () => {
      throw new Error("The MCP surface must not complete a presigned upload.");
    },
    completeUploadSession: async () => {
      throw new Error("The MCP surface must not complete a presigned upload.");
    },
    createUuid: () => ASSET_ID,
    now: () => new Date("2026-12-01T00:00:00.000Z"),
  };
  return {
    ensureAgentSyncReplica: async (workspaceId, userId, connectionId) => {
      calls.push({ service: "ensureAgentSyncReplica", args: [workspaceId, userId, connectionId] });
      return REPLICA_ID;
    },
    listCardImages: record("listCardImages"),
    attachCardImage: record("attachCardImage"),
    removeCardImage: record("removeCardImage"),
    uploadCardImageFromBase64: async (scope, input, requestContext) => {
      calls.push({
        service: "uploadCardImageFromBase64",
        args: [scope, requestContext.maximumImageBytes, requestContext.observationScope.route],
      });
      return uploadCardImageFromBase64(scope, input, requestContext, uploadDependencies);
    },
    admitCardImageJob: record("admitCardImageJob"),
    getCardImageJobStatus: record("getCardImageJobStatus"),
    cancelCardImageJob: record("cancelCardImageJob"),
    retryFailedCardImageJobItems: record("retryFailedCardImageJobItems"),
    getRequestId: () => "request-card-image-adapter",
  };
}

const callContext = { signal: new AbortController().signal };

function bound<Action>(action: Action | null): Action {
  assert.ok(action !== null, "the action is bound");
  return action;
}

test("reads run without a replica; writes and uploads carry the connection's server-owned replica", async () => {
  const calls: Array<ServiceCall> = [];
  const actions = createMcpCardImageActions(createServices(calls), { generation: true, upload: true });

  await actions.listImages(actor, { cardId: CARD_ID });
  await actions.attachImage(actor, { cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "Cell" });
  await actions.removeImage(actor, { cardId: CARD_ID, position: 1, expectedMediaAssetId: ASSET_ID });
  const uploaded = await bound(actions.uploadImage)(actor, { imageBase64: ONE_PIXEL_PNG_BASE64 }, callContext);
  await actions.readJob(actor, { jobId: JOB_ID, cursor: null, limit: 10, statuses: null });
  await actions.cancelJob(actor, JOB_ID);
  assert.ok(actions.generation !== null);
  await actions.generation.retryJob(actor, { jobId: JOB_ID, includeOutcomeUnknown: false });

  const readScope = { userId: actor.userId, workspaceId: WORKSPACE_ID };
  const writeScope = { ...readScope, replicaId: REPLICA_ID };
  const replicaCall = { service: "ensureAgentSyncReplica", args: [WORKSPACE_ID, actor.userId, actor.connectionId] };
  assert.deepEqual(calls, [
    { service: "listCardImages", args: [readScope, { cardId: CARD_ID }] },
    replicaCall,
    { service: "attachCardImage", args: [writeScope, { cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "Cell" }] },
    replicaCall,
    { service: "removeCardImage", args: [writeScope, { cardId: CARD_ID, position: 1, expectedMediaAssetId: ASSET_ID }] },
    replicaCall,
    { service: "uploadCardImageFromBase64", args: [writeScope, MAX_MCP_CARD_IMAGE_UPLOAD_BYTES, "mcp/card_images"] },
    { service: "assertUserHasWorkspaceAccess", args: [actor.userId, WORKSPACE_ID] },
    {
      service: "ingestImageMediaAsset",
      args: [actor.userId, WORKSPACE_ID, {
        mediaAssetId: ASSET_ID,
        sourceUrl: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        clientUpdatedAt: "2026-12-01T00:00:00.000Z",
        lastModifiedByReplicaId: REPLICA_ID,
        lastOperationId: `card-image-upload:${ASSET_ID}`,
      }, Buffer.from(ONE_PIXEL_PNG_BASE64, "base64").byteLength],
    },
    { service: "getCardImageJobStatus", args: [actor, { jobId: JOB_ID, cursor: null, limit: 10, statuses: null }] },
    { service: "cancelCardImageJob", args: [actor, JOB_ID] },
    { service: "retryFailedCardImageJobItems", args: [actor, { jobId: JOB_ID, includeOutcomeUnknown: false }] },
  ]);
  assert.deepEqual(uploaded, {
    workspaceId: WORKSPACE_ID, mediaAssetId: ASSET_ID, mimeType: "image/jpeg",
    sizeBytes: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64").byteLength, sha256: "b".repeat(64),
  });
});

test("without generation the adapter binds no admission or retry at all", () => {
  const actions = createMcpCardImageActions(createServices([]), { generation: false, upload: true });
  assert.equal(actions.generation, null);
});

test("an actor from another surface or a guest is refused before any service runs", async () => {
  const calls: Array<ServiceCall> = [];
  const actions = createMcpCardImageActions(createServices(calls), { generation: true, upload: true });
  for (const wrong of [{ ...actor, surface: "chat" }, { ...actor, accountKind: "guest" as const }]) {
    await assert.rejects(actions.listImages(wrong, { cardId: CARD_ID }));
    await assert.rejects(bound(actions.uploadImage)(wrong, { imageBase64: ONE_PIXEL_PNG_BASE64 }, callContext));
  }
  assert.deepEqual(calls, []);
});

async function expectUploadRefused(imageBase64: string, code: string): Promise<void> {
  const calls: Array<ServiceCall> = [];
  const actions = createMcpCardImageActions(createServices(calls), { generation: false, upload: true });
  await assert.rejects(
    bound(actions.uploadImage)(actor, { imageBase64 }, callContext),
    (error: unknown) => error instanceof HttpError && error.code === code,
    code,
  );
  assert.equal(calls.some((entry) => entry.service === "ingestImageMediaAsset"), false, `${code}: nothing may reach ingestion`);
}

test("uploads past the MCP ceiling, locations and non-raster types never reach ingestion", async () => {
  // One byte over the MCP ceiling decodes as well-formed base64 but is still refused by size.
  await expectUploadRefused(Buffer.alloc(MAX_MCP_CARD_IMAGE_UPLOAD_BYTES + 1).toString("base64"), "CARD_IMAGE_BYTES_TOO_LARGE");
  await expectUploadRefused("https://example.invalid/card.png", "CARD_IMAGE_REMOTE_FETCH_UNSUPPORTED");
  await expectUploadRefused("file:///etc/hostname", "CARD_IMAGE_REMOTE_FETCH_UNSUPPORTED");
  await expectUploadRefused(`data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`, "CARD_IMAGE_MEDIA_TYPE_UNSUPPORTED");
  await expectUploadRefused("not base64!", "CARD_IMAGE_BASE64_INVALID");
});

test("the gate lists card_images only for an opted-in standalone deployment, generation only with a funded consumer", () => {
  const services = createServices([]);
  const standalone = { NIBOMO_DEPLOYMENT: "standalone", NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" };
  assert.equal(resolveMcpCardImageActions({}, services), null);
  assert.equal(resolveMcpCardImageActions({ NIBOMO_DEPLOYMENT: "standalone" }, services), null);
  assert.equal(resolveMcpCardImageActions({ ...standalone, NIBOMO_MCP_CARD_IMAGES_ENABLED: "false" }, services), null);
  // Hosted deployments run no card image consumer yet, so the flag there lists nothing.
  assert.equal(resolveMcpCardImageActions({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" }, services), null);
  // Anything but unset or exactly "standalone" is a configuration error, not a hosted deployment.
  assert.throws(() => resolveMcpCardImageActions({ ...standalone, NIBOMO_DEPLOYMENT: "aws" }, services), /NIBOMO_DEPLOYMENT/u);

  for (const funding of [undefined, "none", "user-key"]) {
    const actions = resolveMcpCardImageActions({ ...standalone, NIBOMO_AI_PROVIDER: funding }, services);
    assert.ok(actions !== null, String(funding));
    assert.equal(actions.generation, null, String(funding));
  }
  const funded = resolveMcpCardImageActions({ ...standalone, NIBOMO_AI_PROVIDER: "openai", OPENAI_API_KEY: "synthetic" }, services);
  assert.ok(funded !== null && funded.generation !== null);

  assert.throws(() => resolveMcpCardImageActions({ ...standalone, NIBOMO_MCP_CARD_IMAGES_ENABLED: "yes" }, services));
  assert.throws(() => resolveMcpCardImageActions({ ...standalone, NIBOMO_AI_PROVIDER: "free" }, services));
});

/**
 * The bucket-scoped media settings infra/selfhost/compose.yml gives the backend, with synthetic values: the
 * inputs mediaAssets/storage/config.ts reads, secret as a file. Only presence is read here.
 */
const RUSTFS_STORAGE: Readonly<Record<string, string>> = {
  MEDIA_ASSETS_S3_BUCKET_NAME: "nibomo-media",
  MEDIA_ASSETS_S3_ENDPOINT: "http://objectstore:9000",
  MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: "https://media.example.test",
  MEDIA_ASSETS_S3_REGION: "us-east-1",
  MEDIA_ASSETS_S3_ACCESS_KEY_ID: "synthetic-access-key-id",
  MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: "/run/credentials/synthetic-secret-access-key",
};

test("upload is bound only with the complete standalone media storage inputs; a partial set refuses", () => {
  const services = createServices([]);
  const standalone = { NIBOMO_DEPLOYMENT: "standalone", NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" };

  // Without a storage configuration, upload is not offered.
  const withoutStorage = resolveMcpCardImageActions(standalone, services);
  assert.ok(withoutStorage !== null);
  assert.equal(withoutStorage.uploadImage, null);

  const withStorage = resolveMcpCardImageActions({ ...standalone, ...RUSTFS_STORAGE }, services);
  assert.ok(withStorage !== null);
  assert.notEqual(withStorage.uploadImage, null);

  // Storage settings without the opt-in still list nothing.
  assert.equal(resolveMcpCardImageActions({ NIBOMO_DEPLOYMENT: "standalone", ...RUSTFS_STORAGE }, services), null);

  for (const name of Object.keys(RUSTFS_STORAGE)) {
    const partial = { ...standalone, ...RUSTFS_STORAGE, [name]: " " };
    assert.throws(
      () => resolveMcpCardImageActions(partial, services),
      (error: unknown) => error instanceof Error && error.message.includes(name)
        && !error.message.includes("synthetic-secret-access-key") && !error.message.includes("synthetic-access-key-id"),
      name,
    );
  }
  // The inputs are the store's own: an inline secret is not one, so it neither binds upload nor is read.
  const { MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: _secretFile, ...withoutSecretFile } = RUSTFS_STORAGE;
  assert.throws(
    () => resolveMcpCardImageActions({ ...standalone, ...withoutSecretFile, MEDIA_ASSETS_S3_SECRET_ACCESS_KEY: "synthetic-secret-access-key" }, services),
    (error: unknown) => error instanceof Error && error.message.includes("MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE")
      && !error.message.includes("synthetic-secret-access-key"),
  );
  assert.equal(resolveMcpCardImageActions({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" }, services), null);
  assert.throws(
    () => resolveMcpCardImageActions({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", ...RUSTFS_STORAGE }, services),
    /MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE is read only when NIBOMO_DEPLOYMENT=standalone/u,
  );
});

test("the startup summary names what mcp lists, without any setting value", () => {
  const standalone = { NIBOMO_DEPLOYMENT: "standalone", NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" };
  assert.deepEqual(describeMcpCardImageStartup({}), { cardImages: "disabled", cardImageUpload: "disabled" });
  assert.deepEqual(describeMcpCardImageStartup(standalone), { cardImages: "refused:AI_PROVIDER_NOT_CONFIGURED", cardImageUpload: "no_storage" });
  assert.deepEqual(
    describeMcpCardImageStartup({ ...standalone, ...RUSTFS_STORAGE, NIBOMO_AI_PROVIDER: "openai", OPENAI_API_KEY: "synthetic" }),
    { cardImages: "generating", cardImageUpload: "rustfs" },
  );
});

test("the schema probe is one read-only statement and refuses a database without the card image schema", async () => {
  assert.match(MCP_CARD_IMAGE_SCHEMA_PROBE_SQL, /^\s*SELECT\b/u);
  assert.doesNotMatch(MCP_CARD_IMAGE_SCHEMA_PROBE_SQL, /;|\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|CALL|DO)\b/iu);
  for (const object of ["ai.card_image_jobs", "ai.card_image_job_items", "ai.cancel_card_image_job(uuid)", "ai.retry_failed_card_image_job_items(uuid,boolean)"]) {
    assert.ok(MCP_CARD_IMAGE_SCHEMA_PROBE_SQL.includes(object), object);
  }

  const seen: Array<string> = [];
  await assertMcpCardImageSchemaReady(async (sql) => {
    seen.push(sql);
    return { rows: [{ ready: true }] };
  });
  assert.deepEqual(seen, [MCP_CARD_IMAGE_SCHEMA_PROBE_SQL]);

  await assert.rejects(
    assertMcpCardImageSchemaReady(async () => ({ rows: [{ ready: false }] })),
    /card image schema is missing: apply db\/migrations\/0271_card_image_jobs\.sql/u,
  );
  await assert.rejects(assertMcpCardImageSchemaReady(async () => ({ rows: [] })), /schema is missing/u);
  await assert.rejects(
    assertMcpCardImageSchemaReady(async () => {
      throw new Error("connect ECONNREFUSED");
    }),
    /card image schema probe failed: connect ECONNREFUSED/u,
  );
});

async function listToolNames(server: ReturnType<typeof createMcpServer>): Promise<ReadonlyArray<string>> {
  const client = new Client({ name: "card-image-adapter-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

const telemetry = { caller: "card-image-adapter-test/1.0.0", recordInvokedTool: () => {}, recordToolOutcome: () => {} };

test("the production server follows the process configuration", async () => {
  const names = ["NIBOMO_DEPLOYMENT", "NIBOMO_MCP_CARD_IMAGES_ENABLED", "NIBOMO_AI_PROVIDER", "OPENAI_API_KEY"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    assert.equal((await listToolNames(createMcpServer(connection, "https://example.invalid", "https://example.invalid/i.svg", telemetry))).includes(CARD_IMAGES_TOOL_NAME), false);
    process.env.NIBOMO_DEPLOYMENT = "standalone";
    process.env.NIBOMO_MCP_CARD_IMAGES_ENABLED = "true";
    assert.equal((await listToolNames(createMcpServer(connection, "https://example.invalid", "https://example.invalid/i.svg", telemetry))).includes(CARD_IMAGES_TOOL_NAME), true);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test("an upload over MCP reaches the real decoder and the ingestion with the connection's replica", async () => {
  const calls: Array<ServiceCall> = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected non-card-image dependency call");
  };
  const dependencies: McpServerDependencies = {
    nextReviewCard: unexpected,
    revealAnswer: unexpected,
    submitAgentReview: unexpected,
    runSqlQuery: unexpected,
    runSqlExecute: unexpected,
    listUserWorkspacesWithStatsForSelectedWorkspace: unexpected,
    loadAiUsageStatus: unexpected,
    resolveAccessibleAgentWorkspaceId: async (requestContext, explicitWorkspaceId) => explicitWorkspaceId ?? requestContext.selectedWorkspaceId ?? WORKSPACE_ID,
    cardImages: createMcpCardImageActions(createServices(calls), { generation: false, upload: true }),
  };
  const server = createMcpServerWithDependencies(connection, "https://example.invalid", "https://example.invalid/i.svg", telemetry, dependencies);
  const client = new Client({ name: "card-image-adapter-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const ok = await client.callTool({ name: CARD_IMAGES_TOOL_NAME, arguments: { action: "upload", imageBase64: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` } });
    assert.notEqual(ok.isError, true, JSON.stringify(ok.content));
    assert.equal((ok.structuredContent as { data: { mediaAssetId: string } }).data.mediaAssetId, ASSET_ID);

    const remote = await client.callTool({ name: CARD_IMAGES_TOOL_NAME, arguments: { action: "upload", imageBase64: "https://example.invalid/a.png" } });
    assert.equal(remote.isError, true);
    const envelope = JSON.parse((remote.content as ReadonlyArray<{ text: string }>)[0]?.text ?? "null") as { error: { code: string } };
    assert.equal(envelope.error.code, "CARD_IMAGE_REMOTE_FETCH_UNSUPPORTED");
  } finally {
    await client.close();
  }
  assert.equal(calls.filter((entry) => entry.service === "ingestImageMediaAsset").length, 1);
  assert.equal(calls.filter((entry) => entry.service === "ensureAgentSyncReplica").length, 2);
});
