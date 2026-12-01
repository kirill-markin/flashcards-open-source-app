import assert from "node:assert/strict";
import test from "node:test";
import {
  chatAttachmentUnsupportedTypeCode,
  chatAttachmentUnsupportedTypeMessage,
} from "../../attachmentPolicy";
import {
  runPersistedChatSessionWithDeps,
} from "../../runtime";
import {
  startOpenAILoopWithDeps,
  type OpenAILoopCompletion,
  type OpenAILoopEventSink,
  type StartOpenAILoopParams,
} from "../../openai/loop";
import {
  createAssistantMessageItem,
  createDependencies as createLoopDependencies,
  createFunctionCallAddedEvent,
  createIndexedFunctionCallItem,
  createPartialThenIncompleteStream,
  createResponse,
  createResponseIncompleteEvent,
  createResponseStream,
  createTerminalEventStream,
} from "../../openai/loop/loop.testSupport";
import {
  HttpError,
} from "../../../shared/errors";
import {
  type PersistAssistantTerminalErrorParams,
  createCompletedLoopCompletion,
  createDependencies,
  createParams,
  createProviderApiError,
  createProviderInvalidFileError,
  findLog,
  requireTerminalPersistParams,
  withCapturedLogs,
} from "./testSupport";

test("runPersistedChatSessionWithDeps persists a failed run for real provider errors", async () => {
  let terminalPersistCount = 0;
  let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;
  const rawProviderMessage = "provider leaked raw prompt: user asked about private study notes";

  const logs = await withCapturedLogs(async () => {
    const result = await runPersistedChatSessionWithDeps(
      createParams(),
      createDependencies({
        startOpenAILoop: async (
          _params: StartOpenAILoopParams,
          onEvent: OpenAILoopEventSink,
        ): Promise<OpenAILoopCompletion> => {
          await onEvent({
            type: "delta",
            text: "partial",
            itemId: "assistant-item-1",
            outputIndex: 0,
            contentIndex: 0,
            sequenceNumber: 1,
          });
          throw createProviderApiError(rawProviderMessage);
        },
        persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
          terminalPersistCount += 1;
          terminalPersistParams = params;
        },
      }),
    );

    assert.deepEqual(result, {
      outcome: "failed",
      abortReason: null,
      runStatus: "failed",
      sessionState: "idle",
    });
  });

  assert.equal(terminalPersistCount, 1);
  assert.equal(
    requireTerminalPersistParams(terminalPersistParams).errorMessage,
    "The AI service is rate limited right now. Please try again in a few minutes.",
  );
  assert.equal(findLog(logs, "chat_worker_provider_call_aborted"), undefined);
  const terminalLog = findLog(logs, "chat_worker_terminal_state_persisted");
  assert.equal(terminalLog?.consoleMethod, "warn");
  assert.equal(terminalLog?.runStatus, "failed");
  assert.equal(terminalLog?.providerErrorClass, "RateLimitError");
  assert.equal(terminalLog?.providerErrorMessage, null);
  assert.equal(terminalLog?.providerErrorStatus, 429);
  assert.equal(terminalLog?.providerErrorCode, "rate_limit_exceeded");
  assert.equal(terminalLog?.providerErrorType, "rate_limit_error");
  assert.equal(terminalLog?.providerErrorParam, "requests_per_minute");
  assert.equal(terminalLog?.providerErrorCategory, "provider_rate_limited");
  assert.equal(terminalLog?.providerRequestId, "req_provider_123");
  assert.equal(terminalLog?.lambdaRequestId, "lambda-request-1");
  assert.equal(terminalLog?.errorClass, undefined);
  assert.equal(terminalLog?.errorMessage, undefined);
  assert.equal(JSON.stringify(terminalLog).includes(rawProviderMessage), false);
});

test("runPersistedChatSessionWithDeps maps provider invalid_file failures to attachment guidance", async () => {
  let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;
  const rawProviderMessage = "provider invalid_file response included attachment details";

  const logs = await withCapturedLogs(async () => {
    const result = await runPersistedChatSessionWithDeps(
      createParams(),
      createDependencies({
        startOpenAILoop: async (): Promise<OpenAILoopCompletion> => {
          throw createProviderInvalidFileError(rawProviderMessage);
        },
        persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
          terminalPersistParams = params;
        },
      }),
    );

    assert.deepEqual(result, {
      outcome: "failed",
      abortReason: null,
      runStatus: "failed",
      sessionState: "idle",
    });
  });

  assert.equal(
    requireTerminalPersistParams(terminalPersistParams).errorMessage,
    chatAttachmentUnsupportedTypeMessage,
  );
  const terminalLog = findLog(logs, "chat_worker_terminal_state_persisted");
  assert.equal(terminalLog?.consoleMethod, "log");
  assert.equal(terminalLog?.providerErrorClass, "BadRequestError");
  assert.equal(terminalLog?.providerErrorMessage, null);
  assert.equal(terminalLog?.providerErrorStatus, 400);
  assert.equal(terminalLog?.providerErrorCode, "invalid_file");
  assert.equal(terminalLog?.providerErrorType, "invalid_request_error");
  assert.equal(terminalLog?.providerErrorParam, "input[].content[]");
  assert.equal(terminalLog?.providerErrorCategory, "provider_error");
  assert.equal(terminalLog?.providerRequestId, "req_invalid_file_123");
  assert.equal(terminalLog?.errorClass, undefined);
  assert.equal(terminalLog?.errorMessage, undefined);
  assert.equal(JSON.stringify(terminalLog).includes(rawProviderMessage), false);
});

test("runPersistedChatSessionWithDeps stores hosted incomplete responses with reason-specific guidance", async (t) => {
  const cases = [
    { reason: "content_filter", partial: true, code: "CHAT_PROVIDER_CONTENT_FILTERED", guidance: /content filter.*Revise your request/ },
    { reason: "max_output_tokens", partial: true, code: "CHAT_PROVIDER_OUTPUT_LIMIT_REACHED", guidance: /length limit.*smaller steps/ },
    { reason: "max_output_tokens", partial: false, code: "CHAT_PROVIDER_OUTPUT_LIMIT_REACHED", guidance: /length limit.*smaller steps/ },
    { reason: "max_messages", partial: true, code: "CHAT_PROVIDER_RESPONSE_INCOMPLETE", guidance: /stopped before finishing.*remaining work/ },
    { reason: "steered", partial: true, code: "CHAT_PROVIDER_RESPONSE_INCOMPLETE", guidance: /stopped before finishing.*remaining work/ },
    { reason: "future_reason", partial: true, code: "CHAT_PROVIDER_RESPONSE_INCOMPLETE", guidance: /stopped before finishing.*remaining work/ },
    { reason: undefined, partial: true, code: "CHAT_PROVIDER_RESPONSE_INCOMPLETE", guidance: /stopped before finishing.*remaining work/ },
  ] as const;

  for (const { reason, partial, code, guidance } of cases) {
    await t.test(`${reason ?? "missing reason"} ${partial ? "with" : "without"} partial text`, async () => {
      let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;
      let recordedFailureCategory: string | null = null;
      const incompleteEvent = createResponseIncompleteEvent(reason);
      const loopDependencies = createLoopDependencies(
        () => partial
          ? createPartialThenIncompleteStream("partial", {
            ...incompleteEvent,
            response: {
              ...incompleteEvent.response,
              output: [{ ...createAssistantMessageItem("partial"), status: "incomplete" }],
            },
          })
          : createTerminalEventStream(incompleteEvent),
        async () => assert.fail("Incomplete responses cannot execute tools"),
      );

      const logs = await withCapturedLogs(async () => {
        const result = await runPersistedChatSessionWithDeps(createParams(), createDependencies({
          startOpenAILoop: (params, onEvent) => startOpenAILoopWithDeps(params, onEvent, loopDependencies),
          completeChatRun: async () => assert.fail("Incomplete responses cannot complete successfully"),
          persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
            assert.equal(terminalPersistParams, null);
            terminalPersistParams = params;
          },
          recordAiRunFailedAnalytics: async (_userId, _workspaceId, _runId, category) => {
            recordedFailureCategory = category;
          },
        }));

        assert.deepEqual(result, {
          outcome: "failed",
          abortReason: null,
          runStatus: "failed",
          sessionState: "idle",
        });
      });

      const stored = requireTerminalPersistParams(terminalPersistParams);
      assert.equal(stored.errorCode, code);
      assert.match(stored.errorMessage, guidance);
      assert.match(stored.errorMessage, /check what changed first/);
      assert.deepEqual(stored.assistantContent.flatMap((part) => part.type === "text" ? [part.text] : []), partial ? ["partial"] : []);
      assert.equal(stored.assistantOpenAIItems?.length, partial && reason === "max_output_tokens" ? 1 : 0);
      assert.equal(recordedFailureCategory, "provider_error");
      assert.equal(findLog(logs, "chat_worker_terminal_state_persisted")?.providerErrorCode, reason === "future_reason" ? null : reason ?? null);
    });
  }
});

test("hosted incomplete finalization reports a verified workspace write from earlier in the run", async (t) => {
  const sql = "DELETE FROM cards WHERE card_id = '44444444-4444-4444-8444-444444444444'";
  const partial = "I saved the requested changes.";
  const incompleteEvent = createResponseIncompleteEvent("max_output_tokens");

  for (const saved of [true, false]) {
    await t.test(saved ? "verified earlier write" : "no verified write", async () => {
      let modelCallCount = 0;
      let toolCallCount = 0;
      let invalidations = 0;
      let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;
      const loopDependencies = createLoopDependencies(
        () => {
          modelCallCount += 1;
          if (modelCallCount > 2) {
            return createPartialThenIncompleteStream(partial, incompleteEvent);
          }
          const item = {
            ...createIndexedFunctionCallItem(modelCallCount, "completed"),
            name: "sql_execute",
            arguments: JSON.stringify({ sql }),
          };
          return createResponseStream(
            [createFunctionCallAddedEvent({ ...item, status: "in_progress" })],
            createResponse([item], ""),
          );
        },
        async () => {
          toolCallCount += 1;
          return {
            output: "{}",
            isMutating: true,
            succeeded: true,
            ...(saved && toolCallCount === 1 ? { verifiedWorkspaceWrite: true } : {}),
          };
        },
      );

      await withCapturedLogs(async () => {
        const result = await runPersistedChatSessionWithDeps(createParams(), createDependencies({
          startOpenAILoop: (params, onEvent) => startOpenAILoopWithDeps(params, onEvent, loopDependencies),
          updateAssistantMessageItemAndInvalidateMainContent: async () => ++invalidations,
          persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
            terminalPersistParams = params;
          },
        }));
        assert.equal(result.outcome, "failed");
      });

      const stored = requireTerminalPersistParams(terminalPersistParams);
      assert.equal(stored.errorCode, "CHAT_PROVIDER_OUTPUT_LIMIT_REACHED");
      assert.equal(stored.errorMessage, saved
        ? "The AI reached its response length limit. Some changes from this request were saved. Check what changed first. Ask for the remaining work in smaller steps."
        : "The AI reached its response length limit. If your request could change the workspace, check what changed first. Ask for the remaining work in smaller steps.");
      assert.deepEqual(
        stored.assistantContent.flatMap((item) => item.type === "text" ? [item.text] : []),
        [partial],
      );
      assert.deepEqual(stored.assistantOpenAIItems?.map((item) => item.type),
        ["function_call", "function_call_output", "function_call", "function_call_output"]);
      assert.equal(toolCallCount, 2);
      assert.equal(invalidations, 2);
    });
  }
});

test("runPersistedChatSessionWithDeps maps local attachment validation failures to attachment guidance", async () => {
  let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;

  const logs = await withCapturedLogs(async () => {
    const result = await runPersistedChatSessionWithDeps(
      createParams(),
      createDependencies({
        startOpenAILoop: async (): Promise<OpenAILoopCompletion> => {
          throw new HttpError(
            400,
            chatAttachmentUnsupportedTypeMessage,
            chatAttachmentUnsupportedTypeCode,
          );
        },
        persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
          terminalPersistParams = params;
        },
      }),
    );

    assert.deepEqual(result, {
      outcome: "failed",
      abortReason: null,
      runStatus: "failed",
      sessionState: "idle",
    });
  });

  assert.equal(
    requireTerminalPersistParams(terminalPersistParams).errorMessage,
    chatAttachmentUnsupportedTypeMessage,
  );
  const terminalLog = findLog(logs, "chat_worker_terminal_state_persisted");
  assert.equal(terminalLog?.consoleMethod, "log");
  assert.equal(terminalLog?.providerErrorMessage, null);
  assert.equal(terminalLog?.providerErrorType, null);
  assert.equal(terminalLog?.providerErrorParam, null);
  assert.equal(terminalLog?.errorClass, undefined);
  assert.equal(terminalLog?.errorMessage, undefined);
});

test("runPersistedChatSessionWithDeps captures unexpected runtime failures as backend exceptions", async () => {
  const runtimeError = new Error("assistant content reducer exploded");
  let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;

  const logs = await withCapturedLogs(async () => {
    const result = await runPersistedChatSessionWithDeps(
      createParams(),
      createDependencies({
        startOpenAILoop: async (): Promise<OpenAILoopCompletion> => {
          throw runtimeError;
        },
        persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
          terminalPersistParams = params;
        },
      }),
    );

    assert.deepEqual(result, {
      outcome: "failed",
      abortReason: null,
      runStatus: "failed",
      sessionState: "idle",
    });
  });

  assert.equal(
    requireTerminalPersistParams(terminalPersistParams).errorMessage,
    "The AI response failed before it could finish. Please try again.",
  );
  const terminalLogs = logs.filter((record) => record.action === "chat_worker_terminal_state_persisted");
  assert.equal(terminalLogs.length, 1);
  const terminalLog = terminalLogs[0];
  assert.equal(terminalLog?.consoleMethod, "error");
  assert.equal(terminalLog?.runStatus, "failed");
  assert.equal(terminalLog?.providerErrorCategory, "runtime_error");
  assert.equal(terminalLog?.errorClass, "Error");
  assert.equal(terminalLog?.errorMessage, "assistant content reducer exploded");
  assert.equal(terminalLog?.lambdaRequestId, "lambda-request-1");
});

test("runPersistedChatSessionWithDeps does not log raw provider terminal event messages", async () => {
  const rawProviderMessage = "provider terminal event included private prompt text";
  let terminalPersistParams: PersistAssistantTerminalErrorParams | null = null;

  const logs = await withCapturedLogs(async () => {
    const result = await runPersistedChatSessionWithDeps(
      createParams(),
      createDependencies({
        startOpenAILoop: async (
          _params: StartOpenAILoopParams,
          onEvent: OpenAILoopEventSink,
        ): Promise<OpenAILoopCompletion> => {
          await onEvent({
            type: "error",
            message: rawProviderMessage,
          });
          return createCompletedLoopCompletion();
        },
        persistAssistantTerminalError: async (_userId, _workspaceId, params) => {
          terminalPersistParams = params;
        },
      }),
    );

    assert.deepEqual(result, {
      outcome: "failed",
      abortReason: null,
      runStatus: "failed",
      sessionState: "idle",
    });
  });

  assert.equal(
    requireTerminalPersistParams(terminalPersistParams).errorMessage,
    "The AI service could not complete the response. Please try again.",
  );
  const terminalLog = findLog(logs, "chat_worker_terminal_state_persisted");
  assert.equal(terminalLog?.consoleMethod, "warn");
  assert.equal(terminalLog?.providerErrorClass, "ChatProviderTerminalEventError");
  assert.equal(terminalLog?.providerErrorMessage, null);
  assert.equal(terminalLog?.providerErrorType, null);
  assert.equal(terminalLog?.providerErrorParam, null);
  assert.equal(terminalLog?.providerErrorCategory, "provider_error");
  assert.equal(terminalLog?.errorClass, undefined);
  assert.equal(terminalLog?.errorMessage, undefined);
  assert.equal(JSON.stringify(terminalLog).includes(rawProviderMessage), false);
});
