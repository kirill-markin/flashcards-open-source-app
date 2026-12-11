import assert from "node:assert/strict";
import test from "node:test";
import type OpenAI from "openai";
import { startOpenAILoopWithDeps } from "./loop";
import { buildOpenAISafetyIdentifier } from "../safetyIdentifier";
import { CHAT_MAX_OUTPUT_TOKENS } from "../../config";
import { BULK_AUTHORING_GUIDE, CHAT_BULK_AUTHORING_GUIDE } from "../../../aiTools/toolContract/sqlToolContract";
import { runOneToolCall } from "../tools/toolExecutor";
import {
  buildChatCompletionInput,
  buildChatCompletionInputWithBudget,
} from "./input";
import {
  collectEvents,
  createAssistantMessageItem,
  createContextLengthExceededStream,
  createFunctionCallAddedEvent,
  createFunctionCallItem,
  createDependencies,
  createParams,
  createResponse,
  createResponseStream,
} from "./loop.testSupport";

function getSystemInstructions(
  request: OpenAI.Responses.ResponseCreateParams,
): string {
  if (Array.isArray(request.input) === false) {
    throw new Error("Expected the OpenAI request input to be an item array.");
  }
  const systemMessage = request.input[request.input[0]?.type === "compaction" ? 1 : 0];
  if (
    systemMessage?.type !== "message"
    || systemMessage.role !== "system"
    || typeof systemMessage.content !== "string"
  ) {
    throw new Error("Expected the current OpenAI system message.");
  }
  return systemMessage.content;
}

test("startOpenAILoopWithDeps sends a hashed safety identifier on the initial model request", async () => {
  const requests: Array<OpenAI.Responses.ResponseCreateParams> = [];
  const messageItem = createAssistantMessageItem("done");

  await startOpenAILoopWithDeps(
    createParams({ generatedImageEligible: true }),
    async (): Promise<void> => undefined,
    {
      ...createDependencies(
        (request) => {
          requests.push(request);
          return createResponseStream([], createResponse([messageItem], "done"));
        },
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
      buildChatCompletionInput,
      buildChatCompletionInputWithBudget,
    },
  );

  assert.equal(requests.length, 1);
  assert.equal(requests[0].safety_identifier, buildOpenAISafetyIdentifier("user-1"));
  assert.equal(requests[0].prompt_cache_key, "session-1");
  assert.equal(requests[0].max_output_tokens, CHAT_MAX_OUTPUT_TOKENS);
  assert.deepEqual((requests[0]?.tools ?? []).flatMap(
    (tool) => tool.type === "function" ? [tool.name] : [],
  ), [
    "sql_query", "sql_execute", "list_workspaces", "get_guide",
    "next_review_card", "reveal_answer", "submit_review", "get_usage_limits", "upload_media",
    "bash", "view_file", "search_web", "find_web_images", "add_generated_image_to_card",
  ]);
  assert.equal(requests[0].parallel_tool_calls, false);
  assert.equal(Object.hasOwn(requests[0], "user"), false);
  assert.match(getSystemInstructions(requests[0]), /Generated-image policy:/u);
});

test("startOpenAILoopWithDeps uses the persisted runtime model and reasoning effort", async () => {
  const requests: Array<OpenAI.Responses.ResponseCreateParams> = [];
  const messageItem = createAssistantMessageItem("done");

  await startOpenAILoopWithDeps(
    createParams({
      modelId: "gpt-6-luna",
      reasoningEffort: "high",
    }),
    async (): Promise<void> => undefined,
    {
      ...createDependencies(
        (request) => {
          requests.push(request);
          return createResponseStream([], createResponse([messageItem], "done"));
        },
        async () => {
          throw new Error("runOneToolCall should not be called");
        },
      ),
      buildChatCompletionInput,
      buildChatCompletionInputWithBudget,
    },
  );

  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, "gpt-6-luna");
  assert.equal(requests[0].reasoning?.effort, "high");
  assert.deepEqual((requests[0]?.tools ?? []).flatMap(
    (tool) => tool.type === "function" ? [tool.name] : [],
  ), [
    "sql_query", "sql_execute", "list_workspaces", "get_guide",
    "next_review_card", "reveal_answer", "submit_review", "get_usage_limits", "upload_media",
    "bash", "view_file", "search_web", "find_web_images",
  ]);
  assert.equal(Object.hasOwn(requests[0], "parallel_tool_calls"), false);
  assert.doesNotMatch(getSystemInstructions(requests[0]), /Generated-image policy:/u);
  assert.match(
    getSystemInstructions(requests[0]),
    /You are the AI chat inside the Nibomo app; "here" means this chat\./u,
  );
});

test("the chat loop keeps the bulk SQL capability through guide calls, overflow and compaction", async () => {
  for (const keyedSandboxSql of [false, true]) {
    const requests: Array<OpenAI.Responses.ResponseCreateParams> = [];
    const guideCall = {
      ...createFunctionCallItem("completed"),
      name: "get_guide",
      arguments: '{"topic":"bulk_authoring"}',
    };
    const compactedCall = { ...guideCall, id: "tool-item-2", call_id: "call-2" };
    const message = createAssistantMessageItem("done");
    const result = await startOpenAILoopWithDeps(
      createParams({ keyedSandboxSql }),
      async () => undefined,
      {
        ...createDependencies((request) => {
          requests.push(request);
          switch (requests.length) {
            case 1:
              return createResponseStream(
                [createFunctionCallAddedEvent({ ...guideCall, status: "in_progress" })],
                createResponse([guideCall], ""),
              );
            case 2:
              return createContextLengthExceededStream();
            case 3:
              return createResponseStream(
                [createFunctionCallAddedEvent({ ...compactedCall, status: "in_progress" })],
                createResponse([
                  { type: "compaction", id: "compaction-1", encrypted_content: "opaque-compaction" },
                  compactedCall,
                ], ""),
              );
            default:
              return createResponseStream([], createResponse([message], "done"));
          }
        }, runOneToolCall),
        buildChatCompletionInput,
        buildChatCompletionInputWithBudget,
      },
    );

    assert.equal(result.terminationReason, "completed");
    assert.equal(requests.length, 4);
    assert.ok(Array.isArray(requests[3].input));
    assert.equal(requests[3].input[0]?.type, "compaction");
    for (const request of requests) {
      const instructions = getSystemInstructions(request);
      assert.equal(instructions.includes("tools.sql.batchStatus"), keyedSandboxSql);
      assert.equal(instructions.includes("pause its writes until keyed SQL is available"), !keyedSandboxSql);
    }

    const guideOutputs = result.openaiItems.filter((item) => item.type === "function_call_output");
    assert.equal(guideOutputs.length, 2);
    for (const item of guideOutputs) {
      assert.ok(typeof item.output === "string");
      const { ok, data } = JSON.parse(item.output) as { ok: boolean; data: { guide: string } };
      assert.equal(ok, true);
      if (keyedSandboxSql) {
        assert.equal(data.guide, CHAT_BULK_AUTHORING_GUIDE);
      } else {
        assert.ok(data.guide.endsWith(BULK_AUTHORING_GUIDE));
        assert.match(data.guide, /pause its writes until keyed SQL is available/u);
      }
    }
  }
});

test("startOpenAILoopWithDeps completes normally when no stop is requested", async () => {
  let streamCallCount = 0;
  const messageItem = createAssistantMessageItem("done");
  const { sink, events } = collectEvents();

  const result = await startOpenAILoopWithDeps(
    createParams({}),
    sink,
    createDependencies(
      () => {
        streamCallCount += 1;
        return createResponseStream([], createResponse([messageItem], "done"));
      },
      async () => {
        throw new Error("runOneToolCall should not be called");
      },
    ),
  );

  assert.equal(streamCallCount, 1);
  assert.equal(result.terminationReason, "completed");
  assert.deepEqual(events, [{ type: "done" }]);
});
