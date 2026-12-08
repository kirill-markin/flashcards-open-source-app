import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import OpenAI from "openai";
import { HttpError } from "../../../shared/errors";
import type { ChatLiveEvent } from "../../contract";
import { runLiveStreamWithDependencies } from "../../live";
import { InactiveChatRunClaimError } from "../../runs";
import { runPersistedChatSessionWithDeps } from "../../runtime";
import type { PersistedChatMessageItem } from "../../store";
import {
  createDependencies as createRuntimeDependencies,
  createParams as createRuntimeParams,
  withCapturedLogs,
  type DependencyOverrides,
} from "../../tests/runtime/testSupport";
import type { ContentPart } from "../../types";
import { CHAT_RUN_HEARTBEAT_INTERVAL_MS } from "../../worker/lease";
import { startOpenAILoopWithDeps } from "./loop";
import {
  createAssistantMessageItem,
  createDependencies as createLoopDependencies,
  createFunctionCallAddedEvent,
  createIndexedFunctionCallItem,
  createResponse,
  createResponseErrorEvent,
} from "./loop.testSupport";

type ProviderEvent = OpenAI.Responses.ResponseStreamEvent;
type ProviderReply = 401 | 503 | "connection_error" | Readonly<{
  events: ReadonlyArray<ProviderEvent>;
  disconnectWhenPublished?: string;
}>;
type ProviderRequest = OpenAI.Responses.ResponseCreateParamsStreaming;

const EARLIER_TEXT = "Earlier progress. ";
const ANSWER_TEXT = "Recovered successfully.";
const PARTIAL_TEXT = "The answer began";
const REPLACEMENT_REASONING_ID = "replacement-reasoning";
const REPLACEMENT_REASONING_FIRST_DELTA = "Rechecking";
const REPLACEMENT_REASONING_SUMMARY = "Rechecking the next step.";
const CONNECTION_ERROR_MESSAGE = "A synthetic private fetch error";

function textDelta(
  itemId: string,
  delta: string,
  sequenceNumber: number,
): OpenAI.Responses.ResponseTextDeltaEvent {
  return {
    type: "response.output_text.delta",
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    sequence_number: sequenceNumber,
    delta,
    logprobs: [],
  };
}

function completedTool(index: number, preamble: string | null): ProviderReply {
  const tool = createIndexedFunctionCallItem(index, "completed");
  const textItem = { ...createAssistantMessageItem(preamble ?? ""), id: `preamble-${index}` };
  const toolStarted = createFunctionCallAddedEvent({ ...tool, status: "in_progress" });
  return {
    events: [
      ...(preamble === null ? [toolStarted] : [
        textDelta(textItem.id, preamble, 1),
        { ...toolStarted, output_index: 1, sequence_number: 2 },
      ]),
      {
        type: "response.completed",
        sequence_number: 3,
        response: createResponse(preamble === null ? [tool] : [textItem, tool], preamble ?? ""),
      },
    ],
  };
}

function reasoningDelta(
  itemId: string,
  delta: string,
  sequenceNumber: number,
): OpenAI.Responses.ResponseReasoningSummaryTextDeltaEvent {
  return {
    type: "response.reasoning_summary_text.delta",
    item_id: itemId,
    output_index: 0,
    summary_index: 0,
    sequence_number: sequenceNumber,
    delta,
  };
}

function reasoningCompleted(
  itemId: string,
  summary: string,
  sequenceNumber: number,
): OpenAI.Responses.ResponseOutputItemDoneEvent {
  return {
    type: "response.output_item.done",
    item: {
      type: "reasoning",
      id: itemId,
      status: "completed",
      summary: [{ type: "summary_text", text: summary }],
      encrypted_content: "test-encrypted-reasoning",
    },
    output_index: 0,
    sequence_number: sequenceNumber,
  };
}

function replacementTool(): ProviderReply {
  const reasoningDone = reasoningCompleted(REPLACEMENT_REASONING_ID, REPLACEMENT_REASONING_SUMMARY, 3);
  const tool = createIndexedFunctionCallItem(7, "completed");
  const toolStarted = createFunctionCallAddedEvent({ ...tool, status: "in_progress" });
  return {
    events: [
      reasoningDelta(REPLACEMENT_REASONING_ID, REPLACEMENT_REASONING_FIRST_DELTA, 1),
      reasoningDelta(REPLACEMENT_REASONING_ID, " the next step.", 2),
      reasoningDone,
      { ...toolStarted, output_index: 1, sequence_number: 4 },
      {
        type: "response.completed",
        sequence_number: 5,
        response: createResponse([reasoningDone.item, tool], ""),
      },
    ],
  };
}

function disconnectedTool(index: number): ProviderReply {
  const tool = createIndexedFunctionCallItem(index, "in_progress");
  const completedSummary = "Checked the current state.";
  return {
    events: [
      reasoningDelta(`completed-reasoning-${index}`, completedSummary, 2),
      reasoningCompleted(`completed-reasoning-${index}`, completedSummary, 3),
      { ...createFunctionCallAddedEvent(tool), output_index: 1, sequence_number: 4 },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: `reasoning-${index}`,
        output_index: 2,
        summary_index: 0,
        sequence_number: 5,
        delta: "Checking the next step.",
      },
    ],
    disconnectWhenPublished: `reasoning-${index}`,
  };
}

function completedAnswer(): ProviderReply {
  const message = createAssistantMessageItem(ANSWER_TEXT);
  return {
    events: [
      textDelta(message.id, "Recovered ", 1),
      textDelta(message.id, "successfully.", 2),
      { type: "response.completed", sequence_number: 3, response: createResponse([message], ANSWER_TEXT) },
    ],
  };
}

function createProvider(replies: ReadonlyArray<ProviderReply>) {
  const requests: Array<ProviderRequest> = [];
  let gateCount = 0;
  let pendingDisconnect: Readonly<{ content: string; disconnect: () => void }> | null = null;
  const client = new OpenAI({
    apiKey: "synthetic-retry-key",
    baseURL: "https://provider.test/v1",
    logLevel: "off",
    fetch: async (_url, init): Promise<Response> => {
      assert.equal(gateCount, requests.length + 1, "each provider send must pass the guest gate");
      assert.equal(typeof init?.body, "string");
      const reply = replies[requests.length];
      assert(reply !== undefined, "unexpected provider resend");
      requests.push(JSON.parse(init?.body as string) as ProviderRequest);
      if (typeof reply === "number") {
        return Response.json({ error: { code: reply === 401 ? "invalid_api_key" : "server_unavailable" } }, {
          status: reply,
          headers: { "retry-after-ms": "0" },
        });
      }
      if (reply === "connection_error") {
        throw new TypeError(CONNECTION_ERROR_MESSAGE, {
          cause: Object.assign(new Error("A synthetic private socket error"), { code: "ECONNRESET" }),
        });
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const events = reply.events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          controller.enqueue(new TextEncoder().encode(events.join("")));
          if (reply.disconnectWhenPublished === undefined) {
            controller.close();
            return;
          }
          pendingDisconnect = {
            content: reply.disconnectWhenPublished,
            disconnect: () => controller.error(new TypeError("terminated", {
              cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
            })),
          };
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    client,
    requests,
    authorizeSend: async (): Promise<void> => { gateCount += 1; },
    observePersistedContent: (content: ReadonlyArray<ContentPart>): void => {
      const pending = pendingDisconnect;
      if (pending !== null && content.some((part) =>
        (part.type === "tool_call" && part.id === pending.content)
        || (part.type === "text" && part.text === pending.content)
        || (part.type === "reasoning_summary" && part.streamPosition.itemId === pending.content),
      )) {
        pendingDisconnect = null;
        pending.disconnect();
      }
    },
  };
}

function makeChat(
  replies: ReadonlyArray<ProviderReply>,
  overrides: DependencyOverrides,
  authorizeSend?: (ordinal: number) => Promise<void>,
) {
  const provider = createProvider(replies);
  const params = {
    ...createRuntimeParams(),
    customInstructions: "Test instruction requiring the guest provider gate.",
    beforeSendingGuestInstructions: async () => {
      await provider.authorizeSend();
      await authorizeSend?.(provider.requests.length + 1);
    },
  };
  const updates: Array<PersistedChatMessageItem> = [];
  const executedTools: Array<string> = [];
  const completions: Array<Parameters<NonNullable<DependencyOverrides["completeChatRun"]>>[2]> = [];
  const failures: Array<Parameters<NonNullable<DependencyOverrides["persistAssistantTerminalError"]>>[2]> = [];
  const cancellations: Array<Parameters<NonNullable<DependencyOverrides["persistAssistantCancelled"]>>[2]> = [];
  const loopDependencies = createLoopDependencies(
    () => { throw new Error("Expected the real SDK stream"); },
    async ({ item, runId, claimToken }) => {
      assert.equal(runId, params.runId);
      assert.equal(claimToken, params.claimToken);
      executedTools.push(item.call_id);
      return { output: "saved", isMutating: true, succeeded: true, verifiedWorkspaceWrite: true };
    },
  );
  const persistContent = (
    content: ReadonlyArray<ContentPart>,
    state: PersistedChatMessageItem["state"],
  ): PersistedChatMessageItem => {
    const snapshot: PersistedChatMessageItem = {
      itemId: params.assistantItemId,
      sessionId: params.sessionId,
      itemOrder: 2,
      role: "assistant",
      content,
      state,
      isError: state === "error",
      errorCode: null,
      isStopped: state === "cancelled",
      timestamp: 1,
      updatedAt: 1,
    };
    updates.push(snapshot);
    provider.observePersistedContent(content);
    return snapshot;
  };
  const dependencies = createRuntimeDependencies({
    ...overrides,
    startOpenAILoop: (loopParams, onEvent) => startOpenAILoopWithDeps(loopParams, onEvent, {
      ...loopDependencies,
      getOpenAIClient: () => provider.client,
    }),
    updateAssistantMessageItem: async (_userId, _workspaceId, update) =>
      persistContent(update.content, update.state),
    updateAssistantMessageItemAndInvalidateMainContent: async (_userId, _workspaceId, update) => {
      persistContent(update.content, update.state);
      return executedTools.length;
    },
    reconcileChatModelRetry: async (retry) => {
      assert.equal(retry.runId, params.runId);
      assert.equal(retry.claimToken, params.claimToken);
      await overrides.reconcileChatModelRetry?.(retry);
      if (retry.content !== null) persistContent(retry.content, "in_progress");
    },
    completeChatRun: async (_userId, _workspaceId, completion) => {
      completions.push(completion);
      persistContent(completion.assistantContent, "completed");
    },
    persistAssistantTerminalError: async (_userId, _workspaceId, failure) => {
      failures.push(failure);
      persistContent(failure.assistantContent, "error");
    },
    persistAssistantCancelled: async (_userId, _workspaceId, cancellation) => {
      cancellations.push(cancellation);
      persistContent(cancellation.assistantContent, "cancelled");
    },
  });
  return {
    run: () => runPersistedChatSessionWithDeps(params, dependencies),
    requests: provider.requests,
    updates,
    executedTools,
    completions,
    failures,
    cancellations,
  };
}

async function replayLivePolls(
  messages: ReadonlyArray<PersistedChatMessageItem>,
): Promise<ReadonlyArray<ChatLiveEvent>> {
  const params = createRuntimeParams();
  const stream = new PassThrough();
  let pollIndex = 0;
  let output = "";
  stream.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  await runLiveStreamWithDependencies(stream, {
    afterCursor: undefined,
    userId: params.userId,
    workspaceId: params.workspaceId,
    sessionId: params.sessionId,
    runId: params.runId,
  }, {
    claimChatLiveAttachOwnership: async () => 1,
    getChatRunSnapshot: async () => ({
      runId: params.runId,
      sessionId: params.sessionId,
      assistantItemId: params.assistantItemId,
      status: messages[pollIndex]?.state === "completed" ? "completed" : "running",
      startedAt: 1,
      finishedAt: null,
      lastErrorMessage: null,
      liveAttachClientId: null,
      liveAttachSeq: 0,
    }),
    getRecoveredChatSessionSnapshot: async () => ({
      sessionId: params.sessionId,
      runState: "running",
      activeRunId: params.runId,
      updatedAt: 1,
      activeRunHeartbeatAt: 1,
      composerSuggestions: [],
      mainContentInvalidationVersion: 0,
      messages: [],
      customInstructions: null,
    }),
    listChatMessagesAfterCursor: async (_userId, _workspaceId, _sessionId, afterCursor) => {
      const message = messages[pollIndex];
      assert(message);
      return message.itemOrder > afterCursor ? [message] : [];
    },
    listChatMessagesLatest: async () => {
      const message = messages[pollIndex];
      assert(message);
      return { messages: [message], hasOlder: false, oldestCursor: "2", newestCursor: "2" };
    },
    waitForNextPollInterval: async () => {
      pollIndex += 1;
      return true;
    },
  });
  return output.split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice("data: ".length)) as ChatLiveEvent);
}

test("the sixth SDK model call recovers from ECONNRESET with the same input and clean live output", { timeout: 8000 }, async () => {
  const chat = makeChat([
    completedTool(1, EARLIER_TEXT),
    ...[2, 3, 4, 5].map((index) => completedTool(index, null)),
    disconnectedTool(6),
    replacementTool(),
    completedAnswer(),
  ], {});

  const logs = await withCapturedLogs(async () => {
    assert.equal((await chat.run()).outcome, "completed");
  });
  const retryLog = logs.find((record) => record.action === "chat_worker_provider_call_retried");
  assert.equal(retryLog?.providerErrorCode, "ECONNRESET");
  assert.equal(retryLog?.providerErrorClass, "ChatProviderStreamTransportError");
  assert.equal(retryLog?.failureStage, "stream_read");
  assert.equal(retryLog?.callIndex, 6);
  assert.equal(retryLog?.attempt, 2);
  assert.equal(retryLog?.streamedTextLength, 0);
  assert.equal(chat.requests.length, 8);
  assert.deepEqual(chat.requests[5], chat.requests[6]);
  assert.deepEqual(chat.executedTools, ["call-1", "call-2", "call-3", "call-4", "call-5", "call-7"]);
  const interruptedInput = chat.requests[5]?.input;
  assert(interruptedInput !== undefined && typeof interruptedInput !== "string");
  assert.deepEqual(interruptedInput.filter((item) => item.type === "function_call_output")
    .map((item) => item.call_id), ["call-1", "call-2", "call-3", "call-4", "call-5"]);
  assert.equal(chat.completions.length, 1);
  assert.equal(chat.failures.length, 0);
  assert(!chat.completions[0]?.assistantOpenAIItems?.some((part) =>
    part.type === "function_call" && part.call_id === "call-6",
  ));
  const provisional = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "reasoning_summary" && part.streamPosition.itemId === "reasoning-6"),
  );
  const cleanup = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "reasoning_summary" && part.streamStatus === "interrupted"),
  );
  const replacementReasoningStarted = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "reasoning_summary"
      && part.streamPosition.itemId === REPLACEMENT_REASONING_ID && part.summary === REPLACEMENT_REASONING_FIRST_DELTA),
  );
  const replacementReasoningUpdated = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "reasoning_summary" && part.streamStatus === undefined
      && part.streamPosition.itemId === REPLACEMENT_REASONING_ID && part.summary === REPLACEMENT_REASONING_SUMMARY),
  );
  const replacementReasoningCompleted = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "reasoning_summary" && part.streamStatus === "completed"
      && part.streamPosition.itemId === REPLACEMENT_REASONING_ID),
  );
  const replacement = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "tool_call" && part.id === "call-7" && part.status === "started"),
  );
  const replacementCompleted = chat.updates.find((snapshot) =>
    snapshot.content.some((part) => part.type === "tool_call" && part.id === "call-7" && part.status === "completed"),
  );
  const terminal = chat.updates.at(-1);
  assert(provisional && cleanup && replacementReasoningStarted && replacementReasoningUpdated
    && replacementReasoningCompleted && replacement && replacementCompleted && terminal);
  assert.equal(terminal.state, "completed");
  assert.deepEqual(terminal.content.filter((part) => part.type === "text").map((part) => part.text), [
    EARLIER_TEXT,
    ANSWER_TEXT,
  ]);
  assert.deepEqual(terminal.content.filter((part) => part.type === "tool_call").map((part) => part.id), [
    "call-1", "call-2", "call-3", "call-4", "call-5", "call-7",
  ]);

  for (const snapshots of [
    [
      provisional, cleanup, replacementReasoningStarted, replacementReasoningUpdated,
      replacementReasoningCompleted, replacement, replacementCompleted, terminal,
    ],
    [
      provisional, replacementReasoningStarted, replacementReasoningUpdated,
      replacementReasoningCompleted, replacement, replacementCompleted, terminal,
    ],
    [provisional, terminal],
  ]) {
    const events = await replayLivePolls(snapshots);
    const liveTool = events.filter((event): event is Extract<ChatLiveEvent, { type: "assistant_tool_call" }> =>
      event.type === "assistant_tool_call" && event.toolCallId === "call-6",
    );
    assert.equal(liveTool[0]?.status, "started");
    if (snapshots.includes(replacement)) {
      assert.equal(liveTool[1]?.status, "completed");
      assert.equal(liveTool[1]?.providerStatus, "incomplete");
    }
    assert.equal(events.filter((event) => event.type === "assistant_delta").map((event) => event.text).join(""),
      EARLIER_TEXT + ANSWER_TEXT);
    const reasoningEvents = (reasoningId: string) => events.filter((event) =>
      "reasoningId" in event && event.reasoningId === reasoningId,
    );
    const oldReasoning = reasoningEvents("reasoning-6");
    const replacementReasoning = reasoningEvents(REPLACEMENT_REASONING_ID);
    const reasoningTypes = ["assistant_reasoning_started", "assistant_reasoning_summary", "assistant_reasoning_done"];
    assert.deepEqual(oldReasoning.map((event) => event.type), reasoningTypes);
    assert.deepEqual(reasoningEvents("completed-reasoning-6").map((event) => event.type), reasoningTypes);
    assert.deepEqual(replacementReasoning.map((event) => event.type), snapshots.includes(replacementReasoningUpdated)
      ? ["assistant_reasoning_started", "assistant_reasoning_summary", "assistant_reasoning_summary", "assistant_reasoning_done"]
      : reasoningTypes);
    const reasoningDoneIndex = events.indexOf(oldReasoning[2]!);
    if (snapshots.includes(replacementReasoningStarted)) {
      assert(reasoningDoneIndex < events.indexOf(replacementReasoning[0]!), "abandoned reasoning must close before replacement reasoning starts");
    }
    const done = events.find((event) => event.type === "assistant_message_done");
    assert(done && reasoningDoneIndex < events.indexOf(done));
    assert.deepEqual(done?.content, terminal.content.map((part) => {
      if (part.type !== "reasoning_summary") return part;
      return { type: part.type, summary: part.summary, streamPosition: part.streamPosition };
    }));
    const terminalEvent = events.at(-1);
    assert(terminalEvent?.type === "run_terminal");
    assert.equal(terminalEvent.outcome, "completed");
  }
  assert.deepEqual(terminal.content.filter((part) => part.type === "reasoning_summary")
    .map((part) => [part.streamPosition.itemId, part.streamStatus]), [
    ["completed-reasoning-6", "completed"],
    [REPLACEMENT_REASONING_ID, "completed"],
  ]);
});

test("request creation errors and transport disconnects share one send budget", { timeout: 8000 }, async () => {
  for (const creationFailures of [[], ["connection_error"]] as const) {
    const chat = makeChat([
      completedTool(1, null),
      ...creationFailures,
      disconnectedTool(2),
      disconnectedTool(3),
    ], {});
    const logs = await withCapturedLogs(async () => {
      assert.equal((await chat.run()).outcome, "failed");
    });
    if (creationFailures.length > 0) {
      const retryLog = logs.find((record) => record.action === "chat_worker_provider_call_retried");
      assert.equal(retryLog?.failureStage, "request_creation");
      assert.equal(retryLog?.providerErrorClass, "APIConnectionError");
      assert.equal(retryLog?.providerErrorCode, "ECONNRESET");
      assert.equal(retryLog?.callIndex, 2);
      assert.equal(retryLog?.attempt, 2);
      assert.doesNotMatch(JSON.stringify(retryLog), /synthetic private|cause/);
    }
    const requestsAfterTool = chat.requests.slice(1);
    assert.equal(requestsAfterTool.length, 2 + creationFailures.length);
    for (const request of requestsAfterTool) {
      assert.deepEqual(request, requestsAfterTool[0]);
    }
    assert.deepEqual(chat.executedTools, ["call-1"]);
    assert.equal(chat.completions.length, 0);
    assert.equal(chat.failures.length, 1);
    assert.equal(chat.failures[0]?.errorCode, "CHAT_PROVIDER_UNAVAILABLE");
    assert.deepEqual(chat.failures[0]?.assistantOpenAIItems?.map((item) => item.type), [
      "function_call", "function_call_output",
    ]);
  }
});

test("HTTP errors on resend keep completed tool replay and the final provider classification", { timeout: 8000 }, async () => {
  for (const [failures, expectedCode] of [
    [[401], "CHAT_PROVIDER_AUTH_FAILED"],
    [[503, 503], "CHAT_PROVIDER_UNAVAILABLE"],
  ] as const) {
    const chat = makeChat([completedTool(1, null), disconnectedTool(2), ...failures], {});
    const logs = await withCapturedLogs(async () => {
      assert.equal((await chat.run()).outcome, "failed");
    });
    assert.equal(chat.requests.length, 2 + failures.length);
    assert.deepEqual(chat.executedTools, ["call-1"]);
    assert.equal(chat.failures.length, 1);
    const failure = chat.failures[0];
    assert.equal(failure?.errorCode, expectedCode);
    assert.deepEqual(failure.assistantOpenAIItems?.map((item) =>
      item.type === "function_call" || item.type === "function_call_output" ? [item.type, item.call_id] : [item.type],
    ), [["function_call", "call-1"], ["function_call_output", "call-1"]]);
    assert.equal(logs.find((record) => record.action === "chat_worker_terminal_state_persisted")?.providerErrorStatus,
      failures.at(-1));
  }
});

test("the existing retry still handles an SDK overload before output", { timeout: 5000 }, async () => {
  const chat = makeChat([
    { events: [createResponseErrorEvent("server_is_overloaded", "The model is overloaded.")] },
    completedAnswer(),
  ], {});
  assert.equal((await chat.run()).outcome, "completed");
  assert.equal(chat.requests.length, 2);
  assert.deepEqual(chat.requests[0], chat.requests[1]);
  assert.equal(chat.completions.length, 1);
  assert.equal(chat.failures.length, 0);
});

test("a stopped or reclaimed run never resends its disconnected SDK request", { timeout: 8000 }, async () => {
  for (const state of ["user_cancelled", "ownership_lost"] as const) {
    const chat = makeChat([completedTool(1, null), disconnectedTool(2)], {
      reconcileChatModelRetry: async ({ runId }) => { throw new InactiveChatRunClaimError(runId); },
      reconcileInactiveChatRun: async () => state,
    });
    const result = await chat.run();
    assert.equal(result.outcome, state === "user_cancelled" ? "cancelled" : "ownership_lost");
    assert.deepEqual(chat.executedTools, ["call-1"]);
    assert.equal(chat.requests.length, 2);
    assert.equal(chat.cancellations.length, state === "user_cancelled" ? 1 : 0);
    assert.equal(chat.completions.length, 0);
    assert.equal(chat.failures.length, 0);
  }
});

test("a stop committed during guest authorization prevents an SDK resend before the heartbeat sees it", { timeout: 5000 }, async () => {
  let stopCommitted = false;
  let claimChecks = 0;
  const chat = makeChat([completedTool(1, null), disconnectedTool(2)], {
    reconcileChatModelRetry: async ({ runId }) => {
      claimChecks += 1;
      if (stopCommitted) throw new InactiveChatRunClaimError(runId);
    },
    reconcileInactiveChatRun: async () => "user_cancelled",
  }, async (ordinal) => {
    if (ordinal === 3) {
      await Promise.resolve();
      stopCommitted = true;
    }
  });

  assert.equal((await chat.run()).outcome, "cancelled");
  assert.equal(stopCommitted, true);
  assert.equal(claimChecks, 1);
  assert.equal(chat.requests.length, 2);
  assert.equal(chat.cancellations.length, 1);
  assert.equal(chat.failures.length, 0);
});

test("rejected retry authorization checks the claim without updating assistant progress", { timeout: 8000 }, async () => {
  for (const shouldStop of [true, false]) {
    let stopCommitted = false;
    let claimChecks = 0;
    const chat = makeChat([completedTool(1, null), disconnectedTool(2)], {
      reconcileChatModelRetry: async ({ runId, content }) => {
        claimChecks += 1;
        assert.equal(content, null);
        if (stopCommitted) throw new InactiveChatRunClaimError(runId);
      },
      reconcileInactiveChatRun: async () => {
        assert(stopCommitted);
        return "user_cancelled";
      },
    }, async (ordinal) => {
      if (ordinal === 3) {
        stopCommitted = shouldStop;
        throw new HttpError(403, "AI consent was withdrawn", "AI_CONSENT_REQUIRED");
      }
    });

    assert.equal((await chat.run()).outcome, shouldStop ? "cancelled" : "failed");
    assert.equal(claimChecks, 1);
    assert.equal(chat.requests.length, 2);
    assert.deepEqual(chat.executedTools, ["call-1"]);
    assert.equal(chat.cancellations.length, shouldStop ? 1 : 0);
    assert.equal(chat.failures.length, shouldStop ? 0 : 1);
    if (!shouldStop) {
      const failure = chat.failures[0];
      assert.equal(failure?.errorCode, "AI_CONSENT_REQUIRED");
      assert.deepEqual(failure.assistantOpenAIItems?.map((item) => item.type), [
        "function_call", "function_call_output",
      ]);
    }
  }
});

test("a user stop aborts the SDK retry backoff before the claim check or resend", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let stopRequested = false;
  t.mock.method(console, "warn", (record: Readonly<{ action?: string }>) => {
    if (record.action === "chat_worker_provider_call_retried") {
      stopRequested = true;
      t.mock.timers.tick(CHAT_RUN_HEARTBEAT_INTERVAL_MS);
    }
  });
  const chat = makeChat([completedTool(1, null), disconnectedTool(2)], {
    touchChatRunHeartbeat: async () => ({ cancellationRequested: stopRequested, ownershipLost: false }),
    reconcileChatModelRetry: async () => { assert.fail("Cancelled backoff reached the retry claim check"); },
  });
  assert.equal((await chat.run()).outcome, "cancelled");
  assert.equal(chat.requests.length, 2);
  assert.equal(chat.cancellations.length, 1);
  assert.equal(chat.failures.length, 0);
});

test("an SDK disconnect after published answer text preserves the partial answer and ends the run", { timeout: 8000 }, async () => {
  const chat = makeChat([completedTool(1, null), {
    events: [textDelta("partial-answer", PARTIAL_TEXT, 1)],
    disconnectWhenPublished: PARTIAL_TEXT,
  }], {});
  assert.equal((await chat.run()).outcome, "failed");
  assert.equal(chat.requests.length, 2);
  assert.equal(chat.failures.length, 1);
  assert.equal(chat.failures[0]?.errorCode, "CHAT_PROVIDER_UNAVAILABLE");
  assert.deepEqual(chat.failures[0]?.assistantContent.filter((part) => part.type === "text")
    .map((part) => part.text), [PARTIAL_TEXT]);
});
