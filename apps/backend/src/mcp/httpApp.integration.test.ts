import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import { request as httpRequest } from "undici";
import { z } from "zod";
import { serve } from "@hono/node-server";
import { handle, type ApiGatewayRequestContext } from "hono/aws-lambda";
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY, ProtocolError } from "@modelcontextprotocol/server";
import { sentryModule } from "../observability/sentry/testHelpers";
import { HttpError } from "../shared/errors";
import { createMcpAppWithAuthenticator } from "./httpApp";
import type { ModernMcpAdapter } from "./modernTransport";
import { MAX_MCP_REQUEST_BODY_BYTES } from "./requestLimits";

const host = "mcp.example.com";
const endpoint = "/mcp";
const modernRevision = "2026-07-28";
const extensions = { "io.modelcontextprotocol/files": { upload: {} } };

function createApp(t: TestContext, adapter: ModernMcpAdapter | undefined) {
  t.mock.property(process, "env", {
    ...process.env,
    MCP_BASE_DOMAIN: "example.com",
    MCP_ALTERNATE_HOST: "mcp.alternate.example",
    PUBLIC_SITE_BASE_URL: "https://example.com",
  });
  return createMcpAppWithAuthenticator(async (token, resource) => {
    if (token !== "test-access" && token !== "test-pilot") throw new HttpError(401, "Invalid access token");
    if (resource !== `https://${host}/mcp`) throw new HttpError(401, "Invalid audience");
    return { userId: "test-user", connectionId: token, selectedWorkspaceId: "test-workspace" };
  }, adapter);
}

function legacyMessage(method: string, params: Record<string, unknown>) {
  return { jsonrpc: "2.0", id: 1, method, params };
}

function modernMessage(method: string, params: Record<string, unknown>, version: string) {
  return legacyMessage(method, {
    ...params,
    _meta: {
      [PROTOCOL_VERSION_META_KEY]: version,
      [CLIENT_INFO_META_KEY]: { name: "fixture", version: "1" },
      [CLIENT_CAPABILITIES_META_KEY]: { extensions },
    },
  });
}

function post(body: unknown, headers: Record<string, string | undefined>) {
  const requestHeaders = new Headers({
    Host: host,
    Authorization: "Bearer test-access",
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) requestHeaders.delete(name);
    else requestHeaders.set(name, value);
  }
  return { method: "POST" as const, headers: Object.fromEntries(requestHeaders), body: JSON.stringify(body) };
}

function modernHeaders(method: string): Record<string, string> {
  return { "Mcp-Method": method, "MCP-Protocol-Version": modernRevision };
}

async function sendHttp(url: string, init: { method?: "POST"; headers: Record<string, string>; body?: string }): Promise<Response> {
  const { statusCode, headers, body } = await httpRequest(url, init);
  const responseHeaders = new Headers();
  for (const [name, values] of Object.entries(headers)) {
    if (values !== undefined) responseHeaders.set(name, Array.isArray(values) ? values.join(", ") : values);
  }
  return new Response(await body.text(), { status: statusCode, headers: responseHeaders });
}

const toolList = z.looseObject({
  tools: z.array(z.looseObject({ name: z.string(), _meta: z.record(z.string(), z.unknown()).optional() })),
});
const serverInfo = z.object({ "io.modelcontextprotocol/serverInfo": z.object({ name: z.string() }) });
const discoverResult = z.object({
  resultType: z.literal("complete"),
  supportedVersions: z.array(z.string()),
  capabilities: z.object({ extensions: z.unknown().optional() }),
  _meta: serverInfo,
});
const completeResult = z.looseObject({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  isError: z.boolean().optional(),
});

async function readJson<Schema extends z.ZodType>(
  response: Response,
  status: number,
  schema: Schema,
): Promise<z.output<Schema>> {
  assert.equal(response.status, status);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/u);
  assert.ok(response.headers.has("x-request-id"));
  assert.equal(response.headers.get("mcp-session-id"), null);
  return schema.parse(await response.json());
}

const protocolError = z.object({ error: z.object({ code: z.number() }) });
function rpcResult<Schema extends z.ZodType>(schema: Schema) {
  return z.object({ result: schema });
}

async function startHttpApp(t: TestContext, adapter: ModernMcpAdapter | undefined): Promise<string> {
  const app = createApp(t, adapter);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}${endpoint}`;
}

test("one HTTP endpoint serves legacy JSON and modern discovery, tools and restrictions", { timeout: 10_000 }, async (t) => {
  const logs = t.mock.method(console, "log", () => {});
  const url = await startHttpApp(t, undefined);
  const send = async (method: string, params: Record<string, unknown>, headers: Record<string, string | undefined>) =>
    sendHttp(url, post(modernMessage(method, params, modernRevision), { ...modernHeaders(method), ...headers }));

  const initialize = legacyMessage("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "legacy", version: "1" },
  });
  const legacyInit = await sendHttp(url, post(initialize, {}));
  const initialized = await readJson(legacyInit, 200, rpcResult(z.object({ protocolVersion: z.string() })));
  assert.equal(initialized.result.protocolVersion, "2025-11-25");

  const modernBatch = await sendHttp(url, post([initialize], modernHeaders("initialize")));
  assert.deepEqual(await readJson(modernBatch, 400, z.unknown()), {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Bad Request: JSON-RPC batches are not supported by this endpoint" },
  });

  const batchWithClaim = await sendHttp(url, post([modernMessage("server/discover", {}, modernRevision)], {}));
  assert.equal((await readJson(batchWithClaim, 400, protocolError)).error.code, -32600);

  for (const [body, message] of [
    ["{", "Parse error: Invalid JSON"],
    ['[{"jsonrpc":"2.0","id":1}]', "Parse error: Invalid JSON-RPC message"],
  ]) {
    const malformed = await sendHttp(url, { ...post({}, {}), body });
    assert.deepEqual(await readJson(malformed, 400, z.unknown()), {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message },
    });
  }

  const discover = await readJson(await send("server/discover", {}, {}), 200, rpcResult(discoverResult));
  assert.deepEqual(discover.result.supportedVersions, [modernRevision]);
  assert.equal(discover.result.capabilities.extensions, undefined);
  assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "flashcards-open-source-app");

  const list = await readJson(await send("tools/list", {}, {}), 200, rpcResult(toolList.extend({
    resultType: z.literal("complete"),
    cacheScope: z.literal("private"),
    ttlMs: z.literal(0),
  })));
  const legacyList = await readJson(await sendHttp(url, post(legacyMessage("tools/list", {}), {
    "MCP-Protocol-Version": "2025-11-25",
  })), 200, rpcResult(toolList));
  assert.deepEqual(
    list.result.tools,
    legacyList.result.tools.map(({ execution, ...descriptor }) => descriptor),
  );
  assert.deepEqual(
    list.result.tools.find((tool) => tool.name === "upload_media")?._meta?.["openai/fileParams"],
    ["file"],
  );

  const params = { name: "get_guide", arguments: { topic: "study" } };
  const legacyCall = await readJson(await sendHttp(url, post(legacyMessage("tools/call", params), {
    "Mcp-Method": "tools/list",
    "Mcp-Name": "unrelated",
  })), 200, rpcResult(completeResult));
  const legacyBatchResponse = await sendHttp(url, post([
    legacyMessage("server/discover", {}),
    { ...legacyMessage("tools/call", params), id: 2 },
  ], {}));
  const legacyBatch = await readJson(legacyBatchResponse, 200, z.array(z.object({
    id: z.number(),
    error: z.object({ code: z.number() }).optional(),
    result: completeResult.optional(),
  })));
  assert.equal(legacyBatch.length, 2);
  assert.equal(legacyBatch.find(({ id }) => id === 1)?.error?.code, -32601);
  assert.deepEqual(legacyBatch.find(({ id }) => id === 2)?.result, legacyCall.result);
  const batchRecords = logs.mock.calls.map(({ arguments: [record] }) => record).filter((record) =>
    record?.action === "mcp_request" && record.requestId === legacyBatchResponse.headers.get("x-request-id"));
  assert.equal(batchRecords.length, 1);
  assert.equal(batchRecords[0].toolName, params.name);
  assert.equal(batchRecords[0].toolExecuted, true);

  const callResponse = await send("tools/call", params, { "Mcp-Name": params.name });
  const modernCall = await readJson(callResponse, 200, rpcResult(completeResult.extend({
    resultType: z.literal("complete"),
    _meta: serverInfo,
  })));
  const { resultType, _meta, ...result } = modernCall.result;
  assert.equal(resultType, "complete");
  assert.equal(_meta["io.modelcontextprotocol/serverInfo"].name, "flashcards-open-source-app");
  assert.deepEqual(result, legacyCall.result);
  assert.equal(JSON.parse(result.content[0].text).ok, true);
  const invalidCall = await readJson(await send("tools/call", {
    ...params, arguments: { topic: "invalid" },
  }, { "Mcp-Name": params.name }), 200, rpcResult(completeResult.extend({ resultType: z.string() })));
  assert.equal(invalidCall.result.resultType, "complete");
  assert.equal(invalidCall.result.isError, true);

  const mismatch = await readJson(await send("tools/call", params, { "Mcp-Method": "tools/list", "Mcp-Name": params.name }), 400, protocolError);
  assert.equal(mismatch.error.code, -32020);
  const missingVersion = await readJson(await send("tools/call", params, {
    "MCP-Protocol-Version": undefined, "Mcp-Name": params.name,
  }), 400, protocolError);
  assert.equal(missingVersion.error.code, -32020);
  const missingName = await readJson(await send("tools/call", params, {}), 400, protocolError);
  assert.equal(missingName.error.code, -32020);
  const unsupported = await sendHttp(url, post(modernMessage("tools/list", {}, "2027-01-01"), {
    "Mcp-Method": "tools/list", "MCP-Protocol-Version": "2027-01-01",
  }));
  assert.equal((await readJson(unsupported, 400, protocolError)).error.code, -32022);

  const unauthenticated = await send("server/discover", {}, { Authorization: undefined });
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/mcp/u);
  assert.equal((await send("tools/list", {}, { Host: "mcp.alternate.example" })).status, 401);
  assert.equal((await send("tools/list", {}, { Host: "unexpected.example.com" })).status, 403);
  assert.equal((await send("tools/list", {}, { Origin: "https://unexpected.example.com" })).status, 403);
  assert.equal((await send("tools/list", {}, { Origin: `https://${host}` })).status, 200);
  assert.equal((await send("tools/list", {}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await send("tools/call", { ...params, arguments: { topic: "я".repeat(MAX_MCP_REQUEST_BODY_BYTES / 2) } }, {
    "Mcp-Name": params.name,
  })).status, 413);
  const get = await sendHttp(url, { headers: { Host: host, Authorization: "Bearer test-access" } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  const callRecords = logs.mock.calls.map(({ arguments: [record] }) => record).filter((record) =>
    record?.action === "mcp_request" && record.requestId === callResponse.headers.get("x-request-id"));
  assert.equal(callRecords.length, 1);
  assert.equal(callRecords[0].toolName, params.name);
  assert.equal(callRecords[0].toolIsError, false);
});

test("modern SDK failures are reported once and return sanitized JSON-RPC errors", { timeout: 10_000 }, async (t) => {
  const secret = "sk-fixturecredential1234";
  const privateData = { requestState: "fixture-private-state" };
  const url = await startHttpApp(t, {
    extensions,
    uploadMediaForConnection: (connection) => {
      if (connection.connectionId === "test-access") {
        throw Object.assign(new Error(`Upload adapter factory failed with ${secret}`), { data: privateData });
      }
      return {
        describe: () => {
          throw Object.assign(new Error(`Upload descriptor failed with ${secret}`), { code: -32123, data: privateData });
        },
        call: async () => ({ data: { mediaAssetId: "fixture", mimeType: "image/png", sizeBytes: 123 } }),
      };
    },
  });
  const logs = t.mock.method(console, "log", () => {});
  const errorLogs = t.mock.method(console, "error", () => {});
  const capture = t.mock.method(sentryModule, "captureException", () => "fixture-event");

  const rejected = await sendHttp(url, post(modernMessage("tools/list", {}, modernRevision), modernHeaders("tools/call")));
  assert.equal((await readJson(rejected, 400, protocolError)).error.code, -32020);
  assert.equal(capture.mock.callCount(), 0);

  const request = modernMessage("tools/list", {}, modernRevision);
  const factoryFailure = await sendHttp(url, post(request, modernHeaders("tools/list")));
  assert.deepEqual(await readJson(factoryFailure, 500, z.unknown()), {
    jsonrpc: "2.0",
    id: request.id,
    error: { code: -32603, message: "Internal server error" },
  });

  const descriptorFailure = await sendHttp(url, post(request, {
    ...modernHeaders("tools/list"), Authorization: "Bearer test-pilot",
  }));
  assert.deepEqual(await readJson(descriptorFailure, 200, z.unknown()), {
    jsonrpc: "2.0",
    id: request.id,
    error: { code: -32603, message: "Internal error" },
  });

  assert.equal(capture.mock.callCount(), 2);
  const failureRecords = errorLogs.mock.calls.map(({ arguments: [record] }) => record);
  assert.deepEqual(failureRecords.map((record) => record.action), ["request_failed", "request_failed"]);
  assert.deepEqual(failureRecords.map((record) => record.requestId), [
    factoryFailure.headers.get("x-request-id"),
    descriptorFailure.headers.get("x-request-id"),
  ]);
  assert.deepEqual(failureRecords.map((record) => record.errorMessage), [
    "Upload adapter factory failed with <masked-api-key>",
    "Upload descriptor failed with <masked-api-key>",
  ]);
  assert.ok(!JSON.stringify(failureRecords).includes(secret));
  assert.ok(!JSON.stringify(failureRecords).includes(privateData.requestState));

  const requestRecords = logs.mock.calls.map(({ arguments: [record] }) => record).filter((record) =>
    record?.action === "mcp_request");
  assert.deepEqual(requestRecords.map((record) => [record.requestId, record.statusCode]), [
    [rejected.headers.get("x-request-id"), 400],
    [factoryFailure.headers.get("x-request-id"), 500],
    [descriptorFailure.headers.get("x-request-id"), 200],
  ]);
});

test("API Gateway v1 envelopes preserve modern routing, private upload descriptors and requestState", { timeout: 10_000 }, async (t) => {
  const adapter: ModernMcpAdapter = {
    extensions,
    uploadMediaForConnection: (connection) => connection.connectionId !== "test-pilot" ? null : {
      describe: (tool) => ({
        ...tool,
        inputSchema: { type: "object", properties: { file: { type: "object", "x-mcp-file": { accept: ["image/png"] } } } },
      }),
      call: async ({ arguments: args, clientCapabilities, context, requestState }) => {
        assert.equal(context.selectedWorkspaceId, "test-workspace");
        assert.deepEqual(clientCapabilities?.extensions, extensions);
        assert.deepEqual(args, { file: { id: "fixture" } });
        if (requestState === undefined) {
          return {
            resultType: "upload_required",
            content: [],
            uploads: [{ fileId: "fixture", url: "https://example.com/fixture", headers: {}, credentials: "omit" }],
            requestState: "fixture-state",
          };
        }
        if (requestState !== "fixture-state") throw new ProtocolError(-32602, "Invalid requestState");
        return { data: { mediaAssetId: "fixture", mimeType: "image/jpeg", sizeBytes: 123 } };
      },
    },
  };
  const handler = handle(createApp(t, adapter));
  const logs = t.mock.method(console, "log", () => {});

  async function invoke(method: string, params: Record<string, unknown>, token: string) {
    const headers = {
      host: [host],
      authorization: [`Bearer ${token}`],
      accept: ["application/json", "text/event-stream"],
      "content-type": ["application/json"],
      "Mcp-Method": [method],
      "MCP-Protocol-Version": [modernRevision],
      ...(method === "tools/call" ? { "Mcp-Name": ["upload_media"] } : {}),
    };
    const response = await handler({
      version: "1.0",
      httpMethod: "POST",
      path: endpoint,
      resource: endpoint,
      requestContext: { domainName: host, requestTimeEpoch: Date.now() } as ApiGatewayRequestContext,
      headers: {},
      multiValueHeaders: headers,
      body: JSON.stringify(modernMessage(method, params, modernRevision)),
      isBase64Encoded: false,
    });
    assert.ok(response.multiValueHeaders["x-request-id"]?.[0]);
    assert.match(response.multiValueHeaders["content-type"]?.[0] ?? "", /^application\/json/u);
    assert.equal(response.isBase64Encoded, false);
    return { httpStatus: response.statusCode, rpc: JSON.parse(response.body) };
  }

  const discovery = await invoke("server/discover", {}, "test-access");
  assert.deepEqual(discovery.rpc.result.capabilities.extensions, extensions);
  const pilot = await invoke("tools/list", {}, "test-pilot");
  const ordinary = await invoke("tools/list", {}, "test-access");
  const findUpload = (response: typeof pilot) =>
    response.rpc.result.tools.find((tool: { name: string }) => tool.name === "upload_media");
  assert.equal(pilot.rpc.result.cacheScope, "private");
  assert.equal(findUpload(pilot).inputSchema.properties.file["x-mcp-file"].accept[0], "image/png");
  assert.deepEqual(findUpload(ordinary)._meta["openai/fileParams"], ["file"]);

  const params = { name: "upload_media", arguments: { file: { id: "fixture" } } };
  const begin = await invoke("tools/call", params, "test-pilot");
  assert.equal(begin.httpStatus, 200);
  assert.equal(begin.rpc.result.resultType, "upload_required");
  assert.equal(begin.rpc.result.requestState, "fixture-state");
  const wrong = await invoke("tools/call", { ...params, requestState: "wrong-state" }, "test-pilot");
  assert.equal(wrong.rpc.error.code, -32602);
  const complete = await invoke("tools/call", { ...params, requestState: begin.rpc.result.requestState }, "test-pilot");
  assert.equal(complete.rpc.result.resultType, "complete");
  assert.equal(complete.rpc.result.structuredContent.data.mediaAssetId, "fixture");

  const records = logs.mock.calls.map(({ arguments: [record] }) => record).filter((record) =>
    record?.action === "mcp_request" && record.toolName === "upload_media");
  assert.equal(records.length, 3);
  assert.deepEqual(records.map((record) => record.toolCallArguments), [null, null, null]);
  assert.deepEqual(records.map((record) => record.toolErrorCode), [null, "-32602", null]);
});
