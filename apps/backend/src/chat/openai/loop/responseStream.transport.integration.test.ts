import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import OpenAI from "openai";
import { ChatProviderStreamTransportError, redactPersonalOpenAIError } from "../../providerFailure";
import {
  classifyChatRunFailureCategory,
  createOwnOpenAIKeyPublicTerminalError,
  createPublicTerminalError,
  createSafeProviderErrorDetails,
} from "../../runtime/providerErrors";
import { UserOpenAIApiKey } from "../../userOpenAIApiKey";
import { createAssistantMessageItem, createResponse } from "./loop.testSupport";
import { collectResponseStream, type ResponseStreamWithOptionalFinalResponse } from "./responseStream";

const delta: OpenAI.Responses.ResponseTextDeltaEvent = {
  type: "response.output_text.delta",
  delta: "partial",
  item_id: "message-1",
  output_index: 0,
  content_index: 0,
  sequence_number: 1,
  logprobs: [],
};
const finalResponse = createResponse([createAssistantMessageItem(delta.delta)], delta.delta);
const created: OpenAI.Responses.ResponseCreatedEvent = {
  type: "response.created",
  response: { ...finalResponse, status: "in_progress", output: [] },
  sequence_number: 0,
};

async function openLoopbackStream(
  t: TestContext,
  events: ReadonlyArray<OpenAI.Responses.ResponseStreamEvent>,
): Promise<Readonly<{ stream: ResponseStreamWithOptionalFinalResponse; disconnect: () => void }>> {
  let connection: ServerResponse | null = null;
  const server = createServer((request, response) => {
    request.resume();
    connection = response;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = new OpenAI({
    apiKey: "synthetic-loopback-key",
    baseURL: `http://127.0.0.1:${String(address.port)}/v1`,
    logLevel: "off",
    maxRetries: 0,
  });
  const stream = await client.responses.create({ model: "synthetic", input: "test", stream: true });
  return {
    stream,
    disconnect: () => {
      assert(connection);
      connection.destroy();
    },
  };
}

test("the SDK stream classifies an early socket close with the emitted response diagnostics", { timeout: 5000 }, async (t) => {
  const { stream, disconnect } = await openLoopbackStream(t, [created, delta]);
  await assert.rejects(collectResponseStream({
    stream,
    signal: undefined,
    onEvent: disconnect,
    callIndex: 2,
    responseIndex: 1,
    userSuppliedKey: false,
  }), (error: unknown) => {
    assert(error instanceof ChatProviderStreamTransportError);
    assert(error.cause instanceof TypeError);
    assert.equal((error.cause.cause as { code: string }).code, "UND_ERR_SOCKET");
    const details = createSafeProviderErrorDetails(error);
    assert.equal(details.providerErrorCode, "UND_ERR_SOCKET");
    assert.equal(details.streamCallIndex, 2);
    assert.equal(details.streamResponseId, created.response.id);
    assert.equal(details.streamEventCount, 2);
    assert.equal(details.streamLastEventType, delta.type);
    assert.equal(details.streamedTextLength, delta.delta.length);
    assert.equal(details.streamSawIncompleteEvent, false);
    assert.equal(details.streamSawFailedEvent, false);
    assert.doesNotMatch(JSON.stringify(details), /127\.0\.0\.1|localAddress|remoteAddress/);
    assert.equal(classifyChatRunFailureCategory(error), "provider_unavailable");
    const terminalError = createPublicTerminalError(error);
    assert.equal(terminalError.code, "CHAT_PROVIDER_UNAVAILABLE");
    const redactedError = redactPersonalOpenAIError(error, new UserOpenAIApiKey(created.response.id));
    assert(redactedError instanceof ChatProviderStreamTransportError);
    assert.equal(redactedError.cause, error.cause);
    const redactedDetails = createSafeProviderErrorDetails(redactedError);
    assert.equal(redactedDetails.streamResponseId, null);
    assert.equal(redactedDetails.streamCallIndex, 2);
    assert.deepEqual(createOwnOpenAIKeyPublicTerminalError(redactedError), terminalError);
    return true;
  });
});

test("the SDK stream preserves a confirmed completion when the socket closes afterward", { timeout: 5000 }, async (t) => {
  const { stream, disconnect } = await openLoopbackStream(t, [
    created,
    delta,
    { type: "response.completed", response: finalResponse, sequence_number: 2 },
  ]);
  const result = await collectResponseStream({
    stream: {
      async *[Symbol.asyncIterator]() {
        for await (const event of stream) {
          yield event;
          if (event.type === "response.completed") disconnect();
        }
      },
    },
    signal: undefined,
    onEvent: () => undefined,
    callIndex: 1,
    responseIndex: 0,
    userSuppliedKey: false,
  });
  assert.deepEqual(result.finalResponse, finalResponse);
  assert.equal(result.streamedText, delta.delta);
});

test("a transport-shaped callback error stays on the application error path", { timeout: 5000 }, async (t) => {
  const { stream } = await openLoopbackStream(t, [created, delta]);
  const callbackError = new TypeError("callback failed", { cause: { code: "ECONNRESET" } });
  await assert.rejects(collectResponseStream({
    stream,
    signal: undefined,
    onEvent: () => { throw callbackError; },
    callIndex: 1,
    responseIndex: 0,
    userSuppliedKey: false,
  }), (error: unknown) => {
    assert.equal(error, callbackError);
    assert.equal(classifyChatRunFailureCategory(error), "runtime_error");
    return true;
  });
});
