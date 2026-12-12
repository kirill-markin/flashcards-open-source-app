import {
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeDeadline,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../database";
import { loadWorkspaceChatInstructionsWithExecutor } from "../../workspaces/chatInstructions";
import { ChatRunRowNotFoundError } from "../errors";
import { isEligibleChatGuestInExecutor } from "../customInstructions";
import type { StoredOpenAIReplayItem } from "../openai/replayItems";
import type { ChatSessionRow } from "../store/repository";
import type { ChatSessionRunState } from "../store";
import { getChatRuntimeConfigForCostPolicyMode } from "../costPolicy";
import type { ChatComposerSuggestion } from "../composerSuggestions";
import {
  buildLocalChatMessages,
  buildUserStoppedAssistantContent,
  clearActiveChatComposerSuggestionGenerationWithExecutor,
  createFollowUpChatComposerSuggestionGenerationWithExecutor,
  insertChatItemWithExecutor,
  listChatMessagesWithExecutor,
  STOPPED_BY_USER_TOOL_OUTPUT,
  updateChatItemWithExecutor,
  updateChatSessionRunStateForActiveRunWithExecutor,
  updateChatSessionRunStateWithExecutor,
  INTERRUPTED_TOOL_CALL_OUTPUT,
} from "../store";
import { finalizePendingToolCallContent } from "../history";
import { FAILED_TOOL_CALL_OUTPUT } from "../store";
import type { ContentPart } from "../types";
import {
  CHAT_RUN_INTERRUPTED_ERROR,
  type ChatTerminalError,
  type ChatTerminalErrorCode,
} from "../terminalErrors";
import type { AiChatRunClientDevice } from "../../productAnalytics/serverFacts/reviewAnswers";
import { CHAT_RUN_HEARTBEAT_INTERVAL_MS, isChatRunHeartbeatStale } from "../worker/lease";
import { getChatRunClaimStateWithExecutor } from "./claimFence";
import { transactionWithChatWorkerOwnerScope } from "./ownerScope";
import {
  assertStandaloneChatRunDispatchLeaseWithExecutor,
  readStandaloneChatRunFundingWithExecutor,
  type StandaloneChatRunDispatchLease,
} from "./standaloneDispatch";
import { isStandaloneDeployment } from "../../deployment/standalone";
import {
  createDiagnostics,
  finalizeCancelledRunWithExecutor,
  finalizeInterruptedRunWithExecutor,
  getStaleChatSessionRunId,
} from "./finalization";
import {
  claimChatRunWithExecutor as claimChatRunRowWithExecutor,
  createChatRunStatusUpdateFromRow,
  readChatRunClientDevice,
  requireRunRow,
  findSessionForUpdateWithExecutor,
  selectChatRunForUpdateWithExecutor,
  selectChatRunWithExecutor,
  selectSessionForUpdateWithExecutor,
  touchClaimedChatRunHeartbeatWithExecutor,
  updateClaimedChatRunStatusWithExecutor,
  updateChatRunStatusWithExecutor,
  type ChatRunRow,
} from "./repository";
import type {
  ChatRunClaimToken,
  ChatRunHeartbeatState,
  ChatRunStatus,
  ChatRunStopState,
  ClaimedChatRun,
} from "./types";

export { prepareChatRun } from "./prepareService";

export type ChatRunClaimMode =
  | "queued_or_stale"
  | "standalone_user_key"
  | Readonly<{
    mode: "standalone_dispatch_lease";
    lease: StandaloneChatRunDispatchLease;
  }>;

function requireLeaseForRun(
  lease: StandaloneChatRunDispatchLease,
  userId: string,
  workspaceId: string,
  runId: string,
): void {
  if (lease.runId !== runId || lease.userId !== userId || lease.workspaceId !== workspaceId) {
    throw new Error("Standalone dispatch lease does not match the run it was presented for");
  }
}

/**
 * Claims a queued (or, in `queued_or_stale` mode, stale running) chat run for worker execution and
 * rebuilds the local replay context.
 */
export async function claimChatRun(
  userId: string,
  workspaceId: string,
  runId: string,
  claimMode: ChatRunClaimMode = "queued_or_stale",
): Promise<ClaimedChatRun | null> {
  const lease = typeof claimMode === "object" ? claimMode.lease : null;
  const standalone = claimMode !== "queued_or_stale";
  if (standalone !== isStandaloneDeployment()) {
    throw new Error("Chat worker claim mode does not match the deployment");
  }
  if (lease !== null) requireLeaseForRun(lease, userId, workspaceId, runId);
  return transactionWithChatWorkerOwnerScope(userId, workspaceId, async (executor, scope) => {
    // Account and credential locks precede domain row locks, as in guest conversion.
    const queuedRun = await selectChatRunWithExecutor(executor, scope, runId);
    if (queuedRun === null) return null;
    const guestSessionId = queuedRun.initiating_guest_session_id;
    const guestCanReadInstructions = guestSessionId !== null
      && await isEligibleChatGuestInExecutor(executor, scope.userId, { sessionId: guestSessionId });

    const session = await findSessionForUpdateWithExecutor(executor, scope, queuedRun.session_id);
    if (session?.active_run_id !== runId) return null;

    const run = await selectChatRunForUpdateWithExecutor(executor, scope, runId);
    if (run === null) return null;
    if (lease !== null && !await assertStandaloneChatRunDispatchLeaseWithExecutor(executor, lease)) {
      return null;
    }

    if (run.cancel_requested_at !== null && run.status === "queued") {
      await finalizeCancelledRunWithExecutor(executor, scope, run);
      return null;
    }

    if (run.status === "running") {
      if (standalone) {
        return null;
      }
      const heartbeatAt = run.worker_heartbeat_at === null
        ? null
        : new Date(run.worker_heartbeat_at).getTime();
      if (!isChatRunHeartbeatStale(heartbeatAt, Date.now())) {
        return null;
      }
    } else if (run.status !== "queued") {
      return null;
    }

    if (standalone) {
      const expectedFunding = lease === null ? "user-key" : "operator";
      if (run.started_at !== null
        || await readStandaloneChatRunFundingWithExecutor(executor, run.run_id) !== expectedFunding) {
        return null;
      }
      if (expectedFunding === "user-key" && getStaleChatSessionRunId(session, Date.now()) === run.run_id) {
        await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
        return null;
      }
    }

    const claimedRun = requireRunRow(
      await claimChatRunRowWithExecutor(executor, scope, run.run_id) ?? undefined,
      "claim",
    );
    if (claimedRun.worker_claimed_at === null) {
      throw new Error(`Claimed chat run is missing worker_claimed_at: ${claimedRun.run_id}`);
    }
    const claimToken = claimedRun.worker_claimed_at;
    const claimedAt = new Date(claimToken);

    await updateChatSessionRunStateWithExecutor(
      executor,
      scope,
      session.session_id,
      "running",
      claimedRun.run_id,
      claimedAt,
    );

    const messages = await buildLocalMessagesForClaimedRun(executor, scope, claimedRun.session_id, claimedRun.assistant_item_id);
    const authorizedGuestInstructionsSessionId = guestCanReadInstructions
      && claimedRun.initiating_guest_session_id === guestSessionId ? guestSessionId : null;
    const customInstructions = claimedRun.initiating_auth_is_signed_in || authorizedGuestInstructionsSessionId !== null
      ? await loadWorkspaceChatInstructionsWithExecutor(executor, scope.workspaceId)
      : null;
    // The policy mode is the stable producer/worker contract across rolling
    // deployments. Resolve provider settings at claim time so the current
    // worker can execute runs prepared by the previous API version without
    // admitting retired provider model IDs into the runtime configuration.
    const runtimeConfig = getChatRuntimeConfigForCostPolicyMode(claimedRun.ai_cost_mode);

    return {
      runId: claimedRun.run_id,
      claimToken,
      sessionId: claimedRun.session_id,
      requestId: claimedRun.request_id,
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      timezone: claimedRun.timezone,
      uiLocale: claimedRun.ui_locale,
      modelId: runtimeConfig.modelId,
      reasoningEffort: runtimeConfig.reasoningEffort,
      assistantItemId: claimedRun.assistant_item_id,
      localMessages: messages,
      turnInput: claimedRun.turn_input,
      initiatingAuthIsSignedIn: claimedRun.initiating_auth_is_signed_in,
      browserGuestAiTrial: claimedRun.browser_guest_ai_trial === true,
      aiConsentId: claimedRun.ai_consent_event_id ?? null,
      initiatingGuestSessionId: claimedRun.initiating_guest_session_id,
      authorizedGuestInstructionsSessionId,
      clientPlatform: claimedRun.client_platform,
      clientOsName: claimedRun.client_os_name,
      clientDeviceType: claimedRun.client_device_type,
      customInstructions,
      diagnostics: createDiagnostics(scope, claimedRun, messages, {
        model: runtimeConfig.modelId,
        aiCostMode: claimedRun.ai_cost_mode,
        chatTurnsLast7d: claimedRun.chat_turns_last_7d,
        goodReviewDaysLast7d: claimedRun.good_review_days_last_7d,
      }),
    };
  });
}

async function buildLocalMessagesForClaimedRun(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  assistantItemId: string,
): Promise<ClaimedChatRun["localMessages"]> {
  const messages = await listChatMessagesWithExecutor(executor, scope, sessionId);

  return buildLocalChatMessages(
    messages.filter((message) => message.itemId !== assistantItemId),
  );
}

export function assertClaimedRunStillActive(
  run: ChatRunRow,
  session: ChatSessionRow,
  claimToken: ChatRunClaimToken,
  operation: string,
): void {
  if (
    run.status !== "running"
    || run.worker_claimed_at !== claimToken
    || session.status !== "running"
    || session.session_id !== run.session_id
    || session.active_run_id !== run.run_id
  ) {
    throw new ChatRunRowNotFoundError(operation);
  }
}

// A heartbeat stuck on a lock wait or a dead pooled connection fails at this bound, early enough for a
// later tick's heartbeat to land before the last landed one goes stale.
const CHAT_RUN_HEARTBEAT_DATABASE_TIMEOUT_MS = 2 * CHAT_RUN_HEARTBEAT_INTERVAL_MS;

/**
 * Refreshes worker ownership for a claimed run and reports whether cancellation
 * or ownership loss occurred.
 * The worker that loses ownership must stop mutating state immediately and must
 * not persist a terminal state, because another worker may already own the run.
 */
export async function touchClaimedChatRunHeartbeat(
  userId: string,
  workspaceId: string,
  runId: string,
  claimToken: ChatRunClaimToken,
  heartbeatAt: Date,
): Promise<ChatRunHeartbeatState> {
  const touchedRun = await transactionWithWorkspaceScopeDeadline(
    { userId, workspaceId },
    heartbeatAt.getTime() + CHAT_RUN_HEARTBEAT_DATABASE_TIMEOUT_MS,
    async (executor) => touchClaimedChatRunHeartbeatWithExecutor(
      executor,
      { userId, workspaceId },
      runId,
      claimToken,
      heartbeatAt,
    ),
  );
  if (touchedRun === null) {
    return {
      cancellationRequested: false,
      ownershipLost: true,
    };
  }

  return {
    cancellationRequested: touchedRun.cancel_requested_at !== null,
    ownershipLost: false,
  };
}

export async function reconcileInactiveClaimedChatRun(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    claimToken: ChatRunClaimToken;
    databaseDeadlineAtMs: number;
  }>,
): Promise<"user_cancelled" | "ownership_lost"> {
  const state = await transactionWithWorkspaceScopeDeadline(
    { userId, workspaceId },
    params.databaseDeadlineAtMs,
    async (executor) => getChatRunClaimStateWithExecutor(
      executor,
      { userId, workspaceId, ...params },
    ),
  );
  return state === "cancellation_requested" ? "user_cancelled" : "ownership_lost";
}

/**
 * Finalizes a claimed run as completed and clears the session's active-run pointer.
 */
export async function completeClaimedChatRun(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    assistantItemId: string;
    assistantContent: ReadonlyArray<ContentPart>;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
    composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
  }>,
  claimToken: ChatRunClaimToken,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const session = await selectSessionForUpdateWithExecutor(executor, scope, params.sessionId);
    const run = requireRunRow(
      await selectChatRunForUpdateWithExecutor(executor, scope, params.runId) ?? undefined,
      "complete",
    );
    assertClaimedRunStillActive(run, session, claimToken, "complete");

    await updateChatItemWithExecutor(executor, scope, {
      itemId: params.assistantItemId,
      content: params.assistantContent,
      state: "completed",
      assistantOpenAIItems: params.assistantOpenAIItems,
    });

    requireRunRow(
      await updateClaimedChatRunStatusWithExecutor(
        executor,
        scope,
        claimToken,
        createChatRunStatusUpdateFromRow(run, {
          status: "completed",
          finishedAt: new Date(),
          lastErrorMessage: null,
        }),
      ) ?? undefined,
      "complete",
    );

    await updateChatSessionRunStateWithExecutor(executor, scope, params.sessionId, "idle", null, null);
    await createFollowUpChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      params.sessionId,
      params.assistantItemId,
      params.composerSuggestions,
    );
  });
}

/**
 * Persists the terminal assistant state for a failed or interrupted run and finalizes the run status.
 */
export async function persistClaimedChatRunTerminalError(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    assistantItemId: string;
    assistantContent: ReadonlyArray<ContentPart>;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
    errorMessage: string;
    errorCode: ChatTerminalErrorCode | null;
    sessionState: ChatSessionRunState;
  }>,
  claimToken: ChatRunClaimToken,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const session = await selectSessionForUpdateWithExecutor(executor, scope, params.sessionId);
    const run = requireRunRow(
      await selectChatRunForUpdateWithExecutor(executor, scope, params.runId) ?? undefined,
      "fail",
    );
    assertClaimedRunStillActive(run, session, claimToken, "fail");
    const finalizedAssistantContent = finalizePendingToolCallContent(
      params.assistantContent,
      "incomplete",
      params.sessionState === "interrupted"
        ? INTERRUPTED_TOOL_CALL_OUTPUT
        : FAILED_TOOL_CALL_OUTPUT,
    );

    if (finalizedAssistantContent.length === 0) {
      await updateChatItemWithExecutor(executor, scope, {
        itemId: params.assistantItemId,
        content: [{ type: "text", text: params.errorMessage }],
        state: "error",
        assistantOpenAIItems: params.assistantOpenAIItems,
        errorCode: params.errorCode,
      });
    } else {
      await updateChatItemWithExecutor(executor, scope, {
        itemId: params.assistantItemId,
        content: finalizedAssistantContent,
        state: "completed",
        assistantOpenAIItems: params.assistantOpenAIItems,
      });
      await insertChatItemWithExecutor(executor, scope, {
        sessionId: params.sessionId,
        role: "assistant",
        state: "error",
        content: [{ type: "text", text: params.errorMessage }],
        errorCode: params.errorCode,
      });
    }

    requireRunRow(
      await updateClaimedChatRunStatusWithExecutor(
        executor,
        scope,
        claimToken,
        createChatRunStatusUpdateFromRow(run, {
          status: params.sessionState === "interrupted" ? "interrupted" : "failed",
          finishedAt: new Date(),
          lastErrorMessage: params.errorMessage,
        }),
      ) ?? undefined,
      "fail",
    );

    await updateChatSessionRunStateWithExecutor(
      executor,
      scope,
      params.sessionId,
      params.sessionState,
      null,
      null,
    );
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      params.sessionId,
      params.sessionState === "interrupted" ? "run_interrupted" : "run_failed",
    );
  });
}

/**
 * Persists the stopped assistant state for a user-cancelled run and finalizes the run status.
 */
export async function persistClaimedChatRunCancelled(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    assistantItemId: string;
    assistantContent: ReadonlyArray<ContentPart>;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
  }>,
  claimToken: ChatRunClaimToken,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const session = await selectSessionForUpdateWithExecutor(executor, scope, params.sessionId);
    const run = requireRunRow(
      await selectChatRunForUpdateWithExecutor(executor, scope, params.runId) ?? undefined,
      "cancel",
    );
    assertClaimedRunStillActive(run, session, claimToken, "cancel");

    await updateChatItemWithExecutor(executor, scope, {
      itemId: params.assistantItemId,
      content: buildUserStoppedAssistantContent(params.assistantContent),
      state: "cancelled",
      assistantOpenAIItems: params.assistantOpenAIItems,
    });

    requireRunRow(
      await updateClaimedChatRunStatusWithExecutor(
        executor,
        scope,
        claimToken,
        createChatRunStatusUpdateFromRow(run, {
          status: "cancelled",
          cancelRequestedAt: run.cancel_requested_at === null ? new Date() : undefined,
          finishedAt: new Date(),
          lastErrorMessage: STOPPED_BY_USER_TOOL_OUTPUT,
        }),
      ) ?? undefined,
      "cancel",
    );

    await updateChatSessionRunStateWithExecutor(executor, scope, params.sessionId, "idle", null, null);
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      params.sessionId,
      "run_cancelled",
    );
  });
}

async function lockSessionThenRunWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  runId: string,
): Promise<ChatRunRow | null> {
  const observedRun = await selectChatRunWithExecutor(executor, scope, runId);
  if (observedRun === null) return null;
  const session = await findSessionForUpdateWithExecutor(executor, scope, observedRun.session_id);
  return session === null ? null : selectChatRunForUpdateWithExecutor(executor, scope, runId);
}

/**
 * Marks a queued run as interrupted when worker dispatch fails before any worker can claim it. The
 * dispatch error stays in the caller's exception capture, never in the chat or on the run row.
 */
export async function markQueuedChatRunDispatchFailed(
  userId: string,
  workspaceId: string,
  runId: string,
): Promise<void> {
  return transactionWithChatWorkerOwnerScope(userId, workspaceId, async (executor, scope) => {
    const run = await lockSessionThenRunWithExecutor(executor, scope, runId);
    if (run === null || run.status !== "queued") {
      return;
    }

    await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
  });
}

/**
 * Interrupts a standalone run whose dispatch recovery found abandoned: still `queued` after its bounded
 * delivery attempts, or `running` with a stale heartbeat. The second case may have reached the provider
 * or a tool, so it ends as `interrupted` (the user can retry) and is never executed again. A run whose
 * heartbeat is fresh again, or that already ended, is left alone.
 */
export async function interruptAbandonedStandaloneChatRun(
  lease: StandaloneChatRunDispatchLease,
): Promise<Readonly<{ leaseHeld: boolean; foundStatus: ChatRunStatus | null; interrupted: boolean }>> {
  return transactionWithChatWorkerOwnerScope(lease.userId, lease.workspaceId, async (executor, scope) => {
    const run = await lockSessionThenRunWithExecutor(executor, scope, lease.runId);
    if (run === null || !await assertStandaloneChatRunDispatchLeaseWithExecutor(executor, lease)) {
      return { leaseHeld: false, foundStatus: null, interrupted: false };
    }
    if (run.status === "running") {
      const heartbeatAt = run.worker_heartbeat_at === null ? null : new Date(run.worker_heartbeat_at).getTime();
      if (!isChatRunHeartbeatStale(heartbeatAt, Date.now())) {
        return { leaseHeld: true, foundStatus: run.status, interrupted: false };
      }
    } else if (run.status !== "queued") {
      return { leaseHeld: true, foundStatus: run.status, interrupted: false };
    }

    await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
    return { leaseHeld: true, foundStatus: run.status, interrupted: true };
  });
}

/**
 * Fails a queued run the worker could not prepare for its claim, so the turn ends with `terminalError`
 * instead of staying queued until stale-run recovery interrupts it. Returns the failed run's stored
 * device, or null when it failed nothing; a run that is no longer queued belongs to whoever moved it on
 * and is left as it is.
 */
export async function failQueuedChatRun(
  userId: string,
  workspaceId: string,
  runId: string,
  terminalError: ChatTerminalError,
  dispatchLease?: StandaloneChatRunDispatchLease,
): Promise<AiChatRunClientDevice | null> {
  return transactionWithChatWorkerOwnerScope(userId, workspaceId, async (executor, scope) => {
    if (dispatchLease !== undefined && dispatchLease.runId !== runId) return null;
    const run = await lockSessionThenRunWithExecutor(executor, scope, runId);
    if (run === null || run.status !== "queued") return null;
    if (dispatchLease !== undefined && !await assertStandaloneChatRunDispatchLeaseWithExecutor(executor, dispatchLease)) {
      return null;
    }

    await updateChatItemWithExecutor(executor, scope, {
      itemId: run.assistant_item_id,
      content: [{ type: "text", text: terminalError.message }],
      state: "error",
      errorCode: terminalError.code,
    });
    await updateChatRunStatusWithExecutor(
      executor,
      scope,
      createChatRunStatusUpdateFromRow(run, {
        status: "failed",
        finishedAt: new Date(),
        lastErrorMessage: terminalError.message,
      }),
    );
    const sessionUpdated = await updateChatSessionRunStateForActiveRunWithExecutor(
      executor,
      scope,
      run.session_id,
      "idle",
      null,
      null,
      run.run_id,
    );
    if (sessionUpdated) {
      await clearActiveChatComposerSuggestionGenerationWithExecutor(
        executor,
        scope,
        run.session_id,
        "run_failed",
      );
    }
    return readChatRunClientDevice(run);
  });
}

/**
 * Interrupts a queued or running chat run when the API cannot provide an attachable live stream. The
 * reason stays in the caller's log, never in the chat or on the run row.
 */
export async function interruptPreparedChatRun(
  userId: string,
  workspaceId: string,
  runId: string,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const run = await lockSessionThenRunWithExecutor(executor, scope, runId);
    if (run === null) {
      return;
    }

    if (run.status !== "queued" && run.status !== "running") {
      return;
    }

    await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
  });
}

/**
 * Requests cancellation for the active run of a session and returns whether the run stopped immediately.
 */
function createInactiveChatRunStopState(sessionId: string): ChatRunStopState {
  return {
    sessionId,
    stopped: false,
    stillRunning: false,
    runId: null,
  };
}

function createExpectedRunMismatchStopState(session: ChatSessionRow): ChatRunStopState {
  if (session.active_run_id !== null && session.status === "running") {
    return {
      sessionId: session.session_id,
      stopped: false,
      stillRunning: true,
      runId: session.active_run_id,
    };
  }

  return createInactiveChatRunStopState(session.session_id);
}

export async function requestChatRunCancellationWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  expectedRunId: string | null,
): Promise<ChatRunStopState> {
  const session = await selectSessionForUpdateWithExecutor(executor, scope, sessionId);
  if (session.active_run_id === null || session.status !== "running") {
    return createInactiveChatRunStopState(sessionId);
  }

  if (expectedRunId !== null && session.active_run_id !== expectedRunId) {
    return createExpectedRunMismatchStopState(session);
  }

  const run = await selectChatRunForUpdateWithExecutor(executor, scope, session.active_run_id);
  if (run === null) {
    await updateChatSessionRunStateWithExecutor(executor, scope, sessionId, "interrupted", null, null);
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      sessionId,
      "run_interrupted",
    );
    return {
      sessionId,
      stopped: true,
      stillRunning: false,
      runId: session.active_run_id,
    };
  }

  if (run.status === "queued") {
    await finalizeCancelledRunWithExecutor(executor, scope, run);
    return {
      sessionId,
      stopped: true,
      stillRunning: false,
      runId: run.run_id,
    };
  }

  if (run.status !== "running") {
    return {
      sessionId,
      stopped: false,
      stillRunning: false,
      runId: run.run_id,
    };
  }

  await updateChatRunStatusWithExecutor(
    executor,
    scope,
    createChatRunStatusUpdateFromRow(run, {
      status: "running",
      cancelRequestedAt: new Date(),
      finishedAt: null,
      lastErrorMessage: null,
    }),
  );

  return {
    sessionId,
    stopped: true,
    stillRunning: true,
    runId: run.run_id,
  };
}

export async function requestChatRunCancellation(
  userId: string,
  workspaceId: string,
  sessionId: string,
  expectedRunId: string | null,
): Promise<ChatRunStopState> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) =>
    requestChatRunCancellationWithExecutor(
      executor,
      { userId, workspaceId },
      sessionId,
      expectedRunId,
    ));
}
