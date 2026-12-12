/**
 * Module-boundary test of the configurable OpenAI-compatible endpoint: the real chat loop and the real OpenAI
 * SDK stream a Responses API turn with one tool call from a synthetic loopback proxy. Nothing leaves 127.0.0.1:
 * a fetch guard refuses every other URL, and the key is synthetic.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import OpenAI from "openai";
import { startOpenAILoopWithDeps } from "./loop/loop";
import { buildChatCompletionInput, buildChatCompletionInputWithBudget } from "./loop/input";
import {
  collectEvents,
  createAssistantMessageItem,
  createDependencies,
  createParams,
  createResponse,
} from "./loop/loop.testSupport";
import { createUserOpenAIClient, getOpenAIClient, resolveChatModel, setOpenAIBaseUrlForTests, validateOpenAIProviderSettings } from "./client";
import { createOwnOpenAIKeyPublicTerminalError } from "../runtime/providerErrors";
import { UserOpenAIApiKey } from "../userOpenAIApiKey";

const SYNTHETIC_KEY = "sk-synthetic-proxy-client-key-0123456789";
const PROXY_MODEL = "synthetic-proxy-model";

type CapturedRequest = Readonly<{ path: string; authorization: string | null; body: Record<string, unknown> }>;

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Array<Buffer> = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sse(events: ReadonlyArray<Record<string, unknown>>): string {
  return events.map((event, index) =>
    `event: ${String(event.type)}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`).join("");
}

const toolCallItem = {
  type: "function_call",
  id: "fc-1",
  call_id: "call-proxy-1",
  name: "list_workspaces",
  arguments: "{}",
  status: "completed",
} as const;

function toolCallTurn(): string {
  const added = { ...toolCallItem, arguments: "", status: "in_progress" };
  const final = createResponse([toolCallItem as OpenAI.Responses.ResponseFunctionToolCall], undefined);
  return sse([
    { type: "response.created", response: { ...final, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: added },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc-1", delta: "{}" },
    { type: "response.function_call_arguments.done", output_index: 0, item_id: "fc-1", arguments: "{}" },
    { type: "response.output_item.done", output_index: 0, item: toolCallItem },
    { type: "response.completed", response: final },
  ]);
}

function textTurn(): string {
  const message = createAssistantMessageItem("Proxy answer.");
  const final = createResponse([message], "Proxy answer.");
  return sse([
    { type: "response.created", response: { ...final, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: message.id, content_index: 0,
      part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: message.id, content_index: 0, delta: "Proxy ", logprobs: [] },
    { type: "response.output_text.delta", output_index: 0, item_id: message.id, content_index: 0, delta: "answer.", logprobs: [] },
    { type: "response.output_text.done", output_index: 0, item_id: message.id, content_index: 0, text: "Proxy answer.", logprobs: [] },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: final },
  ]);
}

async function startSyntheticProxy(requests: Array<CapturedRequest>): Promise<Readonly<{ server: Server; baseURL: string }>> {
  const server = createServer((request, response) => {
    void (async () => {
      const body = await readJson(request);
      requests.push({ path: request.url ?? "", authorization: request.headers.authorization ?? null, body });
      if (request.url !== "/proxy-prefix/v1/responses" || request.headers.authorization !== `Bearer ${SYNTHETIC_KEY}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "synthetic proxy: unexpected path or key", type: "invalid_request_error" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(requests.length === 1 ? toolCallTurn() : textTurn());
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseURL: `http://127.0.0.1:${String(port)}/proxy-prefix/v1/` };
}

test("a chat turn with a tool call streams through the configured proxy with the configured model only", async () => {
  const requests: Array<CapturedRequest> = [];
  const { server, baseURL } = await startSyntheticProxy(requests);
  const fetchedURLs: Array<string> = [];
  const originalFetch = globalThis.fetch;
  const output: Array<string> = [];
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const capture = (chunk: unknown): boolean => {
    output.push(String(chunk));
    return true;
  };
  process.env.NIBOMO_DEPLOYMENT = "standalone";
  process.env.OPENAI_API_KEY = SYNTHETIC_KEY;
  process.env.NIBOMO_AI_PROXY_BASE_URL = baseURL;
  process.env.OPENAI_MODEL = PROXY_MODEL;
  setOpenAIBaseUrlForTests(null);
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    fetchedURLs.push(url);
    if (!url.startsWith(baseURL.replace(/\/$/u, ""))) throw new Error(`egress refused by test guard: ${url}`);
    return originalFetch(input, init);
  }) as typeof fetch;
  process.stdout.write = capture as typeof process.stdout.write;
  process.stderr.write = capture as typeof process.stderr.write;

  const toolCalls: Array<string> = [];
  const usageModels: Array<string> = [];
  const { sink, events } = collectEvents();
  let completion: Awaited<ReturnType<typeof startOpenAILoopWithDeps>>;
  try {
    assert.throws(
      () => createUserOpenAIClient(new UserOpenAIApiKey("sk-synthetic-personal")),
      { code: "OPENAI_API_KEY_NOT_SUPPORTED_STANDALONE" },
    );
    assert.equal(fetchedURLs.slice().length, 0);
    completion = await startOpenAILoopWithDeps(createParams({}), sink, {
      ...createDependencies(() => {
        throw new Error("the stub client must not be used");
      }, async (params) => {
        toolCalls.push(`${params.item.name}:${params.item.call_id}:${params.item.arguments}`);
        return { output: "{\"workspaces\":[]}", isMutating: false, succeeded: true };
      }),
      appendAiUsageEvent: async (event) => {
        usageModels.push(event.modelId);
      },
      getOpenAIClient,
      buildChatCompletionInput,
      buildChatCompletionInputWithBudget,
    });
  } finally {
    delete process.env.NIBOMO_AI_PROXY_BASE_URL;
    setOpenAIBaseUrlForTests(null);
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.equal(completion.terminationReason, "completed");
  assert.deepEqual(toolCalls, ["list_workspaces:call-proxy-1:{}"]);
  assert.equal(requests.length, 2);
  // Usage rows carry the id actually called, never the built-in id it replaced (ai.usage_events.model_id).
  assert.deepEqual(usageModels, [PROXY_MODEL, PROXY_MODEL]);
  for (const request of requests) {
    assert.equal(request.path, "/proxy-prefix/v1/responses");
    assert.equal(request.authorization, `Bearer ${SYNTHETIC_KEY}`);
    assert.equal(request.body.model, PROXY_MODEL);
    assert.equal(request.body.stream, true);
  }
  const secondInput = requests[1]?.body.input as ReadonlyArray<Record<string, unknown>>;
  assert.ok(secondInput.some((item) => item.type === "function_call" && item.call_id === "call-proxy-1"));
  assert.ok(secondInput.some((item) => item.type === "function_call_output" && item.call_id === "call-proxy-1"));
  const deltas = events.flatMap((event) => {
    const record = event as Record<string, unknown>;
    return record.type === "delta" && typeof record.text === "string" ? [record.text] : [];
  });
  assert.equal(deltas.join(""), "Proxy answer.");
  assert.ok(fetchedURLs.length === 2 && fetchedURLs.every((url) => url.startsWith(baseURL.replace(/\/$/u, ""))));
  assert.equal(output.join("").includes(SYNTHETIC_KEY), false, "the proxy key must never be logged");
});

test("invalid endpoint settings are refused without echoing the value", () => {
  // The standalone switch is already set (and cached) by the turn above; each case re-reads the settings.
  const readSettings = (baseUrl: string | undefined, model: string | undefined): void => {
    if (baseUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = baseUrl;
    if (model === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = model;
    setOpenAIBaseUrlForTests(null);
    validateOpenAIProviderSettings();
  };
  try {
    for (const [value, message] of [
      ["http://user:sk-secret-in-url@proxy:8317/v1", /must not carry credentials/u],
      ["ftp://proxy/v1", /must use https/u],
      ["http://proxy:8317/v1?key=sk-secret-in-url", /must not carry credentials, a query or a fragment/u],
      ["http://proxy:8317/v1#sk-secret-in-url", /must not carry credentials, a query or a fragment/u],
      ["http://llm.example.com/v1", /must use https, or http only for/u],
      ["not a url sk-secret-in-url", /must be an absolute URL/u],
    ] as const) {
      assert.throws(() => readSettings(value, undefined), (error: Error) => {
        assert.match(error.message, message);
        assert.equal(error.message.includes("sk-secret-in-url"), false);
        return true;
      });
    }
    assert.throws(() => readSettings(undefined, "bad model"), /OPENAI_MODEL must be one model name/u);
    // Nothing set keeps the SDK default endpoint and the built-in models.
    readSettings(undefined, undefined);
    assert.equal(resolveChatModel("built-in-model"), "built-in-model");
    // A compose service name over plain http is the self-hosted proxy case.
    readSettings("http://cliproxyapi:8317/v1/", PROXY_MODEL);
    assert.equal(resolveChatModel("built-in-model"), PROXY_MODEL);
    assert.equal(createUserOpenAIClient(new UserOpenAIApiKey("sk-synthetic-personal")).baseURL, "http://cliproxyapi:8317/v1/");
  } finally {
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_MODEL;
    setOpenAIBaseUrlForTests(null);
  }
});


function createSyntheticPersonalProviderDependencies(fetch: typeof globalThis.fetch): ReturnType<typeof createDependencies> {
  const client = new OpenAI({
    apiKey: SYNTHETIC_KEY,
    baseURL: "http://127.0.0.1:49154/v1",
    logLevel: "off",
    maxRetries: 0,
    fetch,
  });
  return {
    ...createDependencies(() => {
      throw new Error("Expected the real SDK client.");
    }, async () => {
      throw new Error("Expected the provider to fail before a tool call.");
    }),
    createUserOpenAIClient: () => client,
  };
}

test("a personal chat keeps the provider error reason with serialized credentials removed", async () => {
  const dummyCredential = 'fixture"marker\\end';
  const dependencies = createSyntheticPersonalProviderDependencies(async () => Response.json({
    error: {
      code: "unsupported_model",
      detail: {
        reason: "This account cannot use the requested model.",
        credential: dummyCredential,
        original: JSON.stringify({ credential: dummyCredential }),
      },
    },
  }, { status: 400 }));
  const { sink } = collectEvents();
  await assert.rejects(
    startOpenAILoopWithDeps(createParams({ userOpenAIApiKey: new UserOpenAIApiKey(dummyCredential) }), sink, dependencies),
    (error: unknown) => {
      const terminal = createOwnOpenAIKeyPublicTerminalError(error);
      assert.equal(terminal.code, null);
      assert.match(terminal.message, /unsupported_model: 400 /u);
      assert.match(terminal.message, /This account cannot use the requested model/u);
      assert.doesNotMatch(terminal.message, /fixture/u);
      const details: unknown = JSON.parse(terminal.message.slice(terminal.message.indexOf("{")));
      assert.deepEqual(details, {
        code: "unsupported_model",
        detail: {
          reason: "This account cannot use the requested model.",
          credential: "[redacted]",
          original: '{"credential":"[redacted]"}',
        },
      });
      return true;
    },
  );
});

test("personal chat retries from the original SDK directive and stops at the receipt retry limit", async () => {
  const dummyCredential = "true";
  let calls = 0;
  let authorizations = 0;
  const dependencies = createSyntheticPersonalProviderDependencies(async () => {
    calls += 1;
    return Response.json({ error: { code: "fixture_error", message: "Synthetic refusal." } }, {
      status: 400,
      headers: { "x-should-retry": "true", "retry-after-ms": "0", "x-request-id": "fixture-true" },
    });
  });
  const { sink } = collectEvents();
  await assert.rejects(startOpenAILoopWithDeps(createParams({
    userOpenAIApiKey: new UserOpenAIApiKey(dummyCredential),
    customInstructions: "Fixture instructions.",
    guestInstructionsAuthorization: {
      sessionId: "fixture-guest-session",
      beforeSend: async () => { authorizations += 1; },
    },
  }), sink, dependencies), { message: "400 Synthetic refusal." });
  assert.equal(calls, 3);
  assert.equal(authorizations, 3);
});

test("personal chat compacts context even when the provider code needs redaction", async () => {
  const dummyCredential = "context";
  let calls = 0;
  let rebuilds = 0;
  const dependencies = createSyntheticPersonalProviderDependencies(async () => {
    calls += 1;
    return Response.json({ error: { code: "context_length_exceeded", message: "The context is too long." } }, { status: 400 });
  });
  const { sink } = collectEvents();
  await assert.rejects(startOpenAILoopWithDeps(createParams({
    userOpenAIApiKey: new UserOpenAIApiKey(dummyCredential),
  }), sink, {
    ...dependencies,
    buildChatCompletionInputWithBudget: async () => {
      rebuilds += 1;
      return [];
    },
  }), (error: unknown) => {
    assert.equal(createOwnOpenAIKeyPublicTerminalError(error).code, "CHAT_CONTEXT_LENGTH_EXCEEDED");
    return true;
  });
  assert.equal(calls, 2);
  assert.equal(rebuilds, 1);
});
