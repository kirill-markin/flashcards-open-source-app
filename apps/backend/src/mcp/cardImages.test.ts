import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CARD_IMAGES_TOOL_NAME, type CardImageActor } from "../aiTools/toolRegistry/cardImageTools";
import type { AuthenticatedMcpAccessToken } from "../auth/mcpTokens";
import {
  assertMcpCardImageSchemaReady,
  createMcpCardImageActions,
  describeMcpCardImageStartup,
  MCP_CARD_IMAGE_SCHEMA_PROBE_SQL,
  resolveMcpCardImageActions,
  type McpCardImageServices,
} from "./cardImages";
import {
  createMcpServer,
} from "./server";

/**
 * The MCP binding of `card_images` to the real asset and job services: who the services are called as,
 * which replica writes carry. The services' own database work is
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

function createServices(calls: Array<ServiceCall>): McpCardImageServices {
  const record = (service: string) => async (...args: ReadonlyArray<unknown>): Promise<never> => {
    calls.push({ service, args });
    return { service } as never;
  };
  return {
    ensureAgentSyncReplica: async (workspaceId, userId, connectionId) => {
      calls.push({ service: "ensureAgentSyncReplica", args: [workspaceId, userId, connectionId] });
      return REPLICA_ID;
    },
    listCardImages: record("listCardImages"),
    attachCardImage: record("attachCardImage"),
    removeCardImage: record("removeCardImage"),
    admitCardImageJob: record("admitCardImageJob"),
    getCardImageJobStatus: record("getCardImageJobStatus"),
    cancelCardImageJob: record("cancelCardImageJob"),
    retryFailedCardImageJobItems: record("retryFailedCardImageJobItems"),
  };
}

test("reads run without a replica; writes carry the connection's server-owned replica", async () => {
  const calls: Array<ServiceCall> = [];
  const actions = createMcpCardImageActions(createServices(calls), { generation: true });

  await actions.listImages(actor, { cardId: CARD_ID });
  await actions.attachImage(actor, { cardId: CARD_ID, mediaAssetId: ASSET_ID, altText: "Cell" });
  await actions.removeImage(actor, { cardId: CARD_ID, position: 1, expectedMediaAssetId: ASSET_ID });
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
    { service: "getCardImageJobStatus", args: [actor, { jobId: JOB_ID, cursor: null, limit: 10, statuses: null }] },
    { service: "cancelCardImageJob", args: [actor, JOB_ID] },
    { service: "retryFailedCardImageJobItems", args: [actor, { jobId: JOB_ID, includeOutcomeUnknown: false }] },
  ]);
});

test("without generation the adapter binds no admission or retry at all", () => {
  const actions = createMcpCardImageActions(createServices([]), { generation: false });
  assert.equal(actions.generation, null);
});

test("an actor from another surface or a guest is refused before any service runs", async () => {
  const calls: Array<ServiceCall> = [];
  const actions = createMcpCardImageActions(createServices(calls), { generation: true });
  for (const wrong of [{ ...actor, surface: "chat" }, { ...actor, accountKind: "guest" as const }]) {
    await assert.rejects(actions.listImages(wrong, { cardId: CARD_ID }));
  }
  assert.deepEqual(calls, []);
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

test("the startup summary describes the generation mode", () => {
  const standalone = { NIBOMO_DEPLOYMENT: "standalone", NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" };
  assert.equal(describeMcpCardImageStartup({}), "disabled");
  assert.equal(describeMcpCardImageStartup(standalone), "refused:AI_PROVIDER_NOT_CONFIGURED");
  assert.equal(
    describeMcpCardImageStartup({ ...standalone, NIBOMO_AI_PROVIDER: "openai", OPENAI_API_KEY: "synthetic" }),
    "generating",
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
    /card image schema is missing: apply db\/migrations\/0277_card_image_jobs\.sql/u,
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
