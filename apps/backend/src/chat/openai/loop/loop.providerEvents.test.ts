import assert from "node:assert/strict";
import test from "node:test";
import OpenAI from "openai";
import { startOpenAILoopWithDeps } from "./loop";
import { applyAssistantDelta, upsertAssistantToolCallContent } from "../../runtime/assistantContent";
import { createPublicTerminalError } from "../../runtime/providerErrors";
import type { ContentPart } from "../../types";
import { UserOpenAIApiKey } from "../../userOpenAIApiKey";
import {
  collectEvents,
  createAbortedResponseStream,
  createAbortedResponseStreamWithFinalResponse,
  createAssistantMessageItem,
  createContextLengthExceededStream,
  createDependencies,
  createFunctionCallAddedEvent,
  createFunctionCallItem,
  createIndexedFunctionCallItem,
  createParams,
  createPartialThenIncompleteStream,
  createResponse,
  createResponseErrorEvent,
  createResponseFailedEvent,
  createResponseIncompleteEvent,
  createResponseStream,
  createSdkAbortedResponseStream,
  createStreamWithoutCompletedResponse,
  createTerminalEventStream,
  type OpenAILoopDependencies,
} from "./loop.testSupport";

test("startOpenAILoopWithDeps rejects with AbortError when an aborted stream ends without a final response", async () => {
  const abortController = new AbortController();

  await assert.rejects(
    startOpenAILoopWithDeps(
      createParams({
        signal: abortController.signal,
      }),
      async (): Promise<void> => undefined,
      createDependencies(
        () => createAbortedResponseStream(abortController),
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
    ),
    (error: unknown): boolean => {
      assert(error instanceof Error);
      assert.equal(error.name, "AbortError");
      assert.equal(error.message, "OpenAI response stream was aborted before a final response");
      return true;
    },
  );
});

test("startOpenAILoopWithDeps rejects with SDK abort errors when no stop is requested", async () => {
  const abortController = new AbortController();

  await assert.rejects(
    startOpenAILoopWithDeps(
      createParams({
        signal: abortController.signal,
      }),
      async (): Promise<void> => undefined,
      createDependencies(
        () => createSdkAbortedResponseStream(abortController),
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
    ),
    (error: unknown): boolean => {
      assert(error instanceof OpenAI.APIUserAbortError);
      return true;
    },
  );
});

test("startOpenAILoopWithDeps uses finalResponse fallback before treating a late-aborted stream as aborted", async () => {
  const abortController = new AbortController();
  const messageItem = createAssistantMessageItem("partial");
  const { sink, events } = collectEvents();

  const result = await startOpenAILoopWithDeps(
    createParams({
      signal: abortController.signal,
    }),
    sink,
    createDependencies(
      () => createAbortedResponseStreamWithFinalResponse(
        abortController,
        createResponse([messageItem], "partial"),
      ),
      async () => {
        throw new Error("runOneToolCall should not be called");
      },
    ),
  );

  assert.equal(result.terminationReason, "completed");
  assert.deepEqual(events, [
    {
      type: "delta",
      text: "partial",
      itemId: "message-1",
      responseIndex: 0,
      outputIndex: 0,
      contentIndex: 0,
      sequenceNumber: 1,
    },
    { type: "done" },
  ]);
});

test("startOpenAILoopWithDeps fails with a classified terminal error on response.failed", async () => {
  await assert.rejects(
    startOpenAILoopWithDeps(
      createParams({}),
      async (): Promise<void> => undefined,
      createDependencies(
        () => createTerminalEventStream(
          createResponseFailedEvent("server_error", "upstream model failure"),
        ),
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
    ),
    (error: unknown): boolean => {
      assert(error instanceof Error);
      assert.equal(error.name, "ChatProviderTerminalEventError");
      assert.equal((error as { code?: string }).code, "server_error");
      return true;
    },
  );
});

test("startOpenAILoopWithDeps preserves the successful partial answer on an own-key output cap", async () => {
  const { sink, events } = collectEvents();
  const dependencies = createDependencies(
    () => createPartialThenIncompleteStream("partial answer", createResponseIncompleteEvent("max_output_tokens")),
    async () => {
      throw new Error("runOneToolCall should not be called");
    },
  );

  const result = await startOpenAILoopWithDeps(
    createParams({ userOpenAIApiKey: new UserOpenAIApiKey("own-key-for-test") }),
    sink,
    { ...dependencies, createUserOpenAIClient: dependencies.getOpenAIClient },
  );

  assert.equal(result.terminationReason, "completed");
  assert.deepEqual(events, [
    {
      type: "delta",
      text: "partial answer",
      itemId: "message-1",
      responseIndex: 0,
      outputIndex: 0,
      contentIndex: 0,
      sequenceNumber: 1,
    },
    { type: "done" },
  ]);
});

test("startOpenAILoopWithDeps returns hosted output-cap replay and skips functions from the incomplete response", async () => {
  let modelCallCount = 0;
  let toolCallCount = 0;
  const { sink, events } = collectEvents();
  const incompleteEvent = createResponseIncompleteEvent("max_output_tokens");
  const dependencies = createDependencies(
    () => {
      modelCallCount += 1;
      if (modelCallCount === 1) {
        return createResponseStream(
          [createFunctionCallAddedEvent(createFunctionCallItem("in_progress"))],
          createResponse([createFunctionCallItem("completed")], ""),
        );
      }
      return createPartialThenIncompleteStream("partial answer", {
        ...incompleteEvent,
        response: {
          ...incompleteEvent.response,
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 5 },
            total_tokens: 30,
          },
          output: [
            { ...createAssistantMessageItem("partial answer"), status: "incomplete" },
            createIndexedFunctionCallItem(2, "completed"),
            { ...createIndexedFunctionCallItem(3, "in_progress"), arguments: "{" },
          ],
        },
      });
    },
    async () => {
      toolCallCount += 1;
      return {
        output: "{\"ok\":true}",
        isMutating: false,
        succeeded: true,
      };
    },
  );
  const usageOutputTokens: Array<number | null> = [];

  const result = await startOpenAILoopWithDeps(createParams({}), sink, {
    ...dependencies,
    appendAiUsageEvent: async ({ counters }) => { usageOutputTokens.push(counters?.outputTokens ?? null); },
  });

  assert.equal(modelCallCount, 2);
  assert.equal(toolCallCount, 1);
  assert.deepEqual(usageOutputTokens, [null, 20]);
  assert.equal(result.terminationReason, "provider_incomplete");
  assert.equal(result.error.code, "max_output_tokens");
  assert.equal(result.error.streamDiagnostics.streamSawIncompleteEvent, true);
  assert.deepEqual(events.at(-1), {
    type: "delta",
    text: "partial answer",
    itemId: "message-1",
    responseIndex: 1,
    outputIndex: 0,
    contentIndex: 0,
    sequenceNumber: 1,
  });
  assert.deepEqual(result.openaiItems, [
    {
      type: "function_call",
      call_id: "call-1",
      name: "sql",
      arguments: "{\"sql\":\"select 1\"}",
      status: "completed",
    },
    { type: "function_call_output", call_id: "call-1", output: "{\"ok\":true}" },
    {
      type: "message",
      role: "assistant",
      status: "incomplete",
      content: [{ type: "output_text", text: "partial answer", annotations: [] }],
    },
  ]);
});

test("capped wire events with missing output keep recovery and replay the text already streamed", async () => {
  const incompleteEvent = createResponseIncompleteEvent("max_output_tokens");
  const { output: _output, ...responseWithoutOutput } = incompleteEvent.response;
  const withoutOutput = { ...incompleteEvent, response: responseWithoutOutput } as OpenAI.Responses.ResponseIncompleteEvent;
  const nullOutput = {
    ...incompleteEvent,
    response: { ...responseWithoutOutput, output: null },
  } as unknown as OpenAI.Responses.ResponseIncompleteEvent;

  for (const [stream, partialText] of [
    [createTerminalEventStream(withoutOutput), null],
    [createPartialThenIncompleteStream("partial answer", nullOutput), "partial answer"],
  ] as const) {
    const { sink, events } = collectEvents();
    const result = await startOpenAILoopWithDeps(
      createParams({}),
      sink,
      createDependencies(() => stream, async () => {
        throw new Error("runOneToolCall should not be called");
      }),
    );

    assert.equal(result.terminationReason, "provider_incomplete");
    assert.equal(createPublicTerminalError(result.error, false).code, "CHAT_PROVIDER_OUTPUT_LIMIT_REACHED");
    assert.deepEqual(events, partialText === null ? [] : [{
      type: "delta",
      text: partialText,
      itemId: "message-1",
      responseIndex: 0,
      outputIndex: 0,
      contentIndex: 0,
      sequenceNumber: 1,
    }]);
    assert.deepEqual(result.openaiItems, partialText === null ? [] : [{
      type: "message",
      role: "assistant",
      status: "incomplete",
      content: [{ type: "output_text", text: partialText, annotations: [] }],
    }]);
  }
});

test("startOpenAILoopWithDeps recognizes an incomplete SDK final response without executing its function calls", async () => {
  const { sink, events } = collectEvents();
  const { response } = createResponseIncompleteEvent("content_filter");
  const dependencies = createDependencies(
    () => createResponseStream([], {
      ...response,
      output: [createFunctionCallItem("completed")],
    }),
    async () => {
      throw new Error("runOneToolCall should not be called");
    },
  );

  const result = await startOpenAILoopWithDeps(
    createParams({}),
    sink,
    dependencies,
  );

  assert.equal(result.terminationReason, "provider_incomplete");
  assert.equal(result.error.code, "content_filter");
  assert.equal(result.error.streamDiagnostics.streamSawIncompleteEvent, false);
  assert.deepEqual(result.openaiItems, []);
  assert.deepEqual(events, []);

  await assert.rejects(
    startOpenAILoopWithDeps(
      createParams({ userOpenAIApiKey: new UserOpenAIApiKey("own-key-for-test") }),
      sink,
      { ...dependencies, createUserOpenAIClient: dependencies.getOpenAIClient },
    ),
    { name: "ChatProviderTerminalEventError", code: "content_filter" },
  );
  assert.deepEqual(events, []);
});

test("recovered capped text is stored on either side of the streamed tool call in provider order", async () => {
  const { response } = createResponseIncompleteEvent("max_output_tokens");
  const tool = createFunctionCallItem("in_progress");
  const before = createAssistantMessageItem("Before the tool");
  const after = { ...createAssistantMessageItem("After the tool"), id: "message-2" };
  let assistantContent: ReadonlyArray<ContentPart> = [];

  const result = await startOpenAILoopWithDeps(createParams({}), (event) => {
    if (event.type === "delta") {
      assistantContent = applyAssistantDelta(assistantContent, event);
    } else if (event.type === "tool_call") {
      assistantContent = upsertAssistantToolCallContent(assistantContent, event);
    }
  }, createDependencies(
    () => createResponseStream([
      { ...createFunctionCallAddedEvent(tool), output_index: 1, sequence_number: 2 },
      { type: "response.output_item.added", item: after, output_index: 2, sequence_number: 3 },
    ], { ...response, output: [before, tool, after] }),
    async () => {
      throw new Error("runOneToolCall should not be called");
    },
  ));

  assert.equal(result.terminationReason, "provider_incomplete");
  assert.deepEqual(assistantContent.map((part) => part.type), ["text", "tool_call", "text"]);
  assert.deepEqual(
    assistantContent.flatMap((part) => part.type === "text" ? [part.text, part.streamPosition?.sequenceNumber] : []),
    ["Before the tool", 2, "After the tool", 3],
  );
});

test("startOpenAILoopWithDeps fails with a classified terminal error on an error event", async () => {
  await assert.rejects(
    startOpenAILoopWithDeps(
      createParams({}),
      async (): Promise<void> => undefined,
      createDependencies(
        () => createTerminalEventStream(
          createResponseErrorEvent("content_filter", "provider error event"),
        ),
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
    ),
    (error: unknown): boolean => {
      assert(error instanceof Error);
      assert.equal(error.name, "ChatProviderTerminalEventError");
      assert.equal((error as { code?: string }).code, "content_filter");
      assert.equal(createPublicTerminalError(error).code, "CHAT_PROVIDER_ERROR");
      return true;
    },
  );
});

test("startOpenAILoopWithDeps fails with a classified terminal error when the stream ends without a completed response", async () => {
  await assert.rejects(
    startOpenAILoopWithDeps(
      createParams({}),
      async (): Promise<void> => undefined,
      createDependencies(
        () => createStreamWithoutCompletedResponse(),
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
    ),
    (error: unknown): boolean => {
      assert(error instanceof Error);
      assert.equal(error.name, "ChatProviderTerminalEventError");
      assert.equal((error as { code?: string }).code, "stream_closed_without_final_response_accessor");
      assert.deepEqual((error as { streamDiagnostics?: unknown }).streamDiagnostics, {
        streamResponseId: null,
        streamEventCount: 1,
        streamLastEventType: "response.output_text.delta",
        streamSawIncompleteEvent: false,
        streamSawFailedEvent: false,
        streamedTextLength: "partial".length,
      });
      return true;
    },
  );
});

test("startOpenAILoopWithDeps retries a callIndex > 1 overflow once with the reduced history budget then succeeds", async () => {
  let streamCallCount = 0;
  let toolCallCount = 0;
  let reducedBudgetRebuilds = 0;
  const startedFunctionCallItem = createFunctionCallItem("in_progress");
  const completedFunctionCallItem = createFunctionCallItem("completed");
  const messageItem = createAssistantMessageItem("recovered");
  const { sink, events } = collectEvents();

  const dependencies: OpenAILoopDependencies = {
    appendAiUsageEvent: async () => undefined,
    buildChatCompletionInput: async () => [],
    buildChatCompletionInputWithBudget: async () => {
      reducedBudgetRebuilds += 1;
      return [];
    },
    getOpenAIClient: () => ({
      responses: {
        create: async () => {
          streamCallCount += 1;
          if (streamCallCount === 1) {
            return createResponseStream(
              [createFunctionCallAddedEvent(startedFunctionCallItem)],
              createResponse([completedFunctionCallItem], ""),
            );
          }

          if (streamCallCount === 2) {
            return createContextLengthExceededStream();
          }

          return createResponseStream([], createResponse([messageItem], "recovered"));
        },
      },
    } as unknown as OpenAI),
    createUserOpenAIClient: () => {
      throw new Error("This test runs on the platform key and never builds a client from the person's own key.");
    },
    runOneToolCall: async () => {
      toolCallCount += 1;
      return {
        output: "{\"ok\":true}",
        isMutating: false,
        succeeded: true,
        shouldInvalidateMainContent: false,
        stopReason: null,
        sqlTelemetry: null,
        toolErrorClass: null,
        modelContent: null,
      };
    },
    prepareChatFileDerivatives: async () => new Map(),
  };

  const result = await startOpenAILoopWithDeps(createParams({}), sink, dependencies);

  assert.equal(streamCallCount, 3);
  assert.equal(toolCallCount, 1);
  assert.equal(reducedBudgetRebuilds, 1);
  assert.equal(result.terminationReason, "completed");
  assert.deepEqual(events.at(-1), { type: "done" });
  assert.deepEqual(result.openaiItems, [
    {
      type: "function_call",
      call_id: "call-1",
      name: "sql",
      arguments: "{\"sql\":\"select 1\"}",
      status: "completed",
    },
    {
      type: "function_call_output",
      call_id: "call-1",
      output: "{\"ok\":true}",
    },
    {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{
        type: "output_text",
        text: "recovered",
        annotations: [],
      }],
    },
  ]);
});
