import { createBrowserGuestChatOperation, startBrowserGuestTrialProvider } from "../../aiUsage/browserGuestTrial/admission";
import {
  isDatabaseDeadlineExpiry,
  runDatabaseOperationsWithDeadline,
} from "../../database";
import {
  unsafeRunDatabaseOperationsWithIndependentDeadline,
} from "../../database/unsafe";
import {
  isChatStorageEntityNotFoundError,
} from "../errors";
import type {
  OpenAILoopCompletion,
} from "../openai/loop";
import type {
  StoredOpenAIReplayItem,
} from "../openai/replayItems";
import type {
  ChatStreamEvent,
  ContentPart,
} from "../types";
import type { ChatTerminalError } from "../terminalErrors";
import {
  InactiveChatRunClaimError,
} from "../runs";
import {
  startBackendSpan,
} from "../../observability/sentry";
import {
  applyAssistantDelta,
  persistToolCallProgress,
  reconcileInterruptedModelCall,
  updateAssistantInProgress,
  upsertAssistantReasoningSummaryContent,
  upsertAssistantToolCallContent,
} from "./assistantContent";
import {
  CHAT_WORKER_INACTIVE_RECONCILIATION_MAXIMUM_MS,
  CHAT_WORKER_POST_TERMINAL_PERSISTENCE_RESERVE_MS,
  CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS,
  CHAT_WORKER_TERMINAL_PERSISTENCE_RESERVE_MS,
  createChatRuntimeControl,
  DEADLINE_REACHED_ERROR,
} from "./control";
import {
  DEFAULT_CHAT_RUNTIME_DEPENDENCIES,
  type ChatRuntimeDependencies,
} from "./dependencies";
import {
  createWorkerLogContext,
  logProviderCallAborted,
  logProviderCallStarted,
} from "./lifecycleLogs";
import {
  createProviderTerminalEventError,
  isUserAbortError,
} from "./providerErrors";
import {
  persistCancelledChatRun,
  persistCompletedChatRun,
  persistFailedChatRun,
  persistInterruptedChatRun,
} from "./terminalFinalization";
import {
  ChatRunOwnershipLostError,
  type ChatWorkerAbortReason,
  type ChatWorkerRunResult,
  type StartPersistedChatRunParams,
} from "./types";

// Postgres cancels a statement a database deadline armed slightly before that deadline (the rollback
// reserve in ../../database/deadline.ts), so from this close to the turn's database deadline the run
// counts as past the soft deadline, and an expiry belongs to the turn rather than to the per-call cap.
const TURN_DATABASE_DEADLINE_EXPIRY_LEAD_MS = 1_000;

type RuntimeFinalizationResult = Readonly<{
  assistantContent: ReadonlyArray<ContentPart>;
  result: ChatWorkerRunResult;
}>;

class TerminalPersistenceError extends Error {
  public readonly originalError: unknown;

  public constructor(originalError: unknown) {
    super("Terminal chat persistence failed");
    this.name = "TerminalPersistenceError";
    this.originalError = originalError;
  }
}

function rethrowTerminalPersistenceError(error: unknown): never {
  if (error instanceof TerminalPersistenceError) {
    throw error.originalError;
  }
  throw error;
}

function calculateInactiveRunReconciliationDeadlineAtMs(
  remainingRuntimeMs: number,
): number {
  const availableReconciliationMs = Math.max(
    0,
    remainingRuntimeMs - CHAT_WORKER_TERMINAL_PERSISTENCE_RESERVE_MS,
  );
  return Date.now() + Math.min(
    availableReconciliationMs,
    CHAT_WORKER_INACTIVE_RECONCILIATION_MAXIMUM_MS,
  );
}

function calculateTerminalPersistenceDeadlineAtMs(
  remainingRuntimeMs: number,
): number {
  return Date.now() + remainingRuntimeMs - CHAT_WORKER_POST_TERMINAL_PERSISTENCE_RESERVE_MS;
}

function hasReachedTurnDatabaseDeadlineLead(
  turnDatabaseDeadlineAtMs: number,
): boolean {
  return Date.now() >= turnDatabaseDeadlineAtMs - TURN_DATABASE_DEADLINE_EXPIRY_LEAD_MS;
}

function isTurnDatabaseDeadlineExpiry(
  error: unknown,
  turnDatabaseDeadlineAtMs: number,
): boolean {
  return hasReachedTurnDatabaseDeadlineLead(turnDatabaseDeadlineAtMs)
    && isDatabaseDeadlineExpiry(error);
}

/**
 * User cancellation is terminal and persists exactly once.
 * Ownership loss is non-terminal for the losing worker because another worker
 * may already own the run and is the only worker allowed to finalize it.
 */
export async function runPersistedChatSessionWithDeps(
  params: StartPersistedChatRunParams,
  dependencies: ChatRuntimeDependencies,
): Promise<ChatWorkerRunResult> {
  const logContext = createWorkerLogContext(params);
  let assistantContent: ReadonlyArray<ContentPart> = [];
  const retiredModelOutput = new Set<ContentPart>();
  let failedModelCallReplay: ReadonlyArray<StoredOpenAIReplayItem> | undefined;
  let isFinalized = false;
  let runtimeResult: ChatWorkerRunResult | null = null;
  const seenInvalidationVersions = new Map<string, number>();
  const startedAt = new Date();
  const control = createChatRuntimeControl(params, dependencies, logContext);
  let turnDatabaseDeadlineAtMs: number | null = null;

  // Terminal persistence, run reconciliation, and the stream events still persisted past the soft
  // deadline record how the run ended, often because the turn's database deadline stopped it, so
  // they replace that deadline with one bounded by the Lambda.
  const runOutsideTurnDatabaseDeadline = async <Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> => unsafeRunDatabaseOperationsWithIndependentDeadline(
    calculateTerminalPersistenceDeadlineAtMs(params.getRemainingTimeInMillis()),
    operation,
  );

  const createFinalizationBaseParams = (): Readonly<{
    params: StartPersistedChatRunParams;
    dependencies: ChatRuntimeDependencies;
    logContext: typeof logContext;
    startedAt: Date;
    assistantContent: ReadonlyArray<ContentPart>;
    readLifecycleState: () => Readonly<{
      abortReason: ChatWorkerAbortReason | null;
      signalAborted: boolean;
      stopRequestedByUser: boolean;
      ownershipLost: boolean;
    }>;
  }> => ({
    params,
    dependencies,
    logContext,
    startedAt,
    assistantContent: assistantContent.filter((part) => !retiredModelOutput.has(part)),
    readLifecycleState: () => ({
      abortReason: control.getAbortReason(),
      signalAborted: control.abortController.signal.aborted,
      stopRequestedByUser: control.getStopRequestedByUser(),
      ownershipLost: control.getOwnershipLost(),
    }),
  });

  const applyFinalizationResult = (
    finalizationResult: RuntimeFinalizationResult,
  ): ChatWorkerRunResult => {
    assistantContent = finalizationResult.assistantContent;
    isFinalized = true;
    return finalizationResult.result;
  };

  const persistTerminalResult = async (
    persist: () => Promise<RuntimeFinalizationResult>,
  ): Promise<ChatWorkerRunResult> => {
    try {
      return applyFinalizationResult(await runOutsideTurnDatabaseDeadline(persist));
    } catch (error) {
      if (isChatStorageEntityNotFoundError(error)) {
        return {
          outcome: "ownership_lost",
          abortReason: "ownership_lost",
          runStatus: null,
          sessionState: null,
        };
      }
      throw new TerminalPersistenceError(error);
    }
  };

  const persistCancelled = async (
    reason: ChatWorkerAbortReason,
  ): Promise<ChatWorkerRunResult> => persistTerminalResult(
    () => persistCancelledChatRun({
      ...createFinalizationBaseParams(),
      reason,
    }),
  );

  const persistFailed = async (
    error: unknown,
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>,
    hasVerifiedWorkspaceWrite?: boolean,
  ): Promise<ChatWorkerRunResult> => persistTerminalResult(
    () => persistFailedChatRun({
      ...createFinalizationBaseParams(),
      error,
      assistantOpenAIItems,
      hasVerifiedWorkspaceWrite,
    }),
  );

  const persistInterrupted = async (
    terminalError: ChatTerminalError,
    assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem> | undefined,
  ): Promise<ChatWorkerRunResult> => persistTerminalResult(
    () => persistInterruptedChatRun({
      ...createFinalizationBaseParams(),
      terminalError,
      assistantOpenAIItems,
    }),
  );

  const reconcileInactiveRun = async (): Promise<
    Awaited<ReturnType<ChatRuntimeDependencies["reconcileInactiveChatRun"]>>
  > => runOutsideTurnDatabaseDeadline(async () => dependencies.reconcileInactiveChatRun(
    params.userId,
    params.workspaceId,
    {
      runId: params.runId,
      sessionId: params.sessionId,
      claimToken: params.claimToken,
      databaseDeadlineAtMs: calculateInactiveRunReconciliationDeadlineAtMs(
        params.getRemainingTimeInMillis(),
      ),
    },
  ));

  const persistCompleted = async (
    assistantOpenAIItems: ReadonlyArray<StoredOpenAIReplayItem>,
  ): Promise<ChatWorkerRunResult> => persistTerminalResult(
    () => persistCompletedChatRun({
      ...createFinalizationBaseParams(),
      assistantOpenAIItems,
    }),
  );

  const beforeResendingModelCall = async (
    interruptedResponseIndex: number | null,
    guestInstructionsSessionId: string | null,
  ): Promise<void> => {
    const progress = interruptedResponseIndex === null
      ? null : reconcileInterruptedModelCall(assistantContent, interruptedResponseIndex);
    await dependencies.reconcileChatModelRetry({
      userId: params.userId,
      workspaceId: params.workspaceId,
      runId: params.runId,
      sessionId: params.sessionId,
      claimToken: params.claimToken,
      aiConsentId: params.aiConsentId ?? null,
      guestInstructionsSessionId,
      assistantItemId: params.assistantItemId,
      content: progress?.content ?? null,
    });
    if (progress !== null) {
      // Keep interrupted parts in the live snapshot so a poll can close them in place.
      assistantContent = progress.content;
      for (const part of progress.retiredParts) {
        retiredModelOutput.add(part);
      }
    }
  };

  const persistStreamEvent = async (event: ChatStreamEvent): Promise<void> => {
    if (event.type === "delta") {
      assistantContent = applyAssistantDelta(assistantContent, event);
      await updateAssistantInProgress(
        dependencies,
        params.userId,
        params.workspaceId,
        params.assistantItemId,
        assistantContent,
      );
    } else if (event.type === "tool_call") {
      assistantContent = upsertAssistantToolCallContent(assistantContent, event);
      await persistToolCallProgress(
        dependencies,
        params.userId,
        params.workspaceId,
        params.assistantItemId,
        assistantContent,
        event,
        seenInvalidationVersions,
      );
    } else if (event.type === "reasoning_summary") {
      assistantContent = upsertAssistantReasoningSummaryContent(assistantContent, event);
      await updateAssistantInProgress(
        dependencies,
        params.userId,
        params.workspaceId,
        params.assistantItemId,
        assistantContent,
      );
    } else if (event.type === "error") {
      runtimeResult = await persistFailed(createProviderTerminalEventError());
    }
  };

  // A database call cut at the turn's database deadline can fail just before the soft deadline timer
  // runs, so the loop's stop check counts that lead as the soft deadline already reached.
  const shouldStopBeforeNextStep = (): boolean => {
    if (
      turnDatabaseDeadlineAtMs !== null
      && hasReachedTurnDatabaseDeadlineLead(turnDatabaseDeadlineAtMs)
    ) {
      control.requestSoftDeadlineStop();
    }
    return control.shouldStopBeforeNextStep();
  };

  const persistInterruptedIfDeadlineReached = async (): Promise<ChatWorkerRunResult | null> => {
    return control.getAbortReason() === "deadline_reached"
      ? persistInterrupted(DEADLINE_REACHED_ERROR, undefined)
      : null;
  };

  control.startHeartbeat();

  try {
    await dependencies.beginTaskProtection();
    const initialHeartbeat = await control.touchInitialHeartbeat();
    if (initialHeartbeat.outcome === "ownership_lost") {
      return {
        outcome: "ownership_lost",
        abortReason: "ownership_lost",
        runStatus: null,
        sessionState: null,
      };
    }
    if (initialHeartbeat.outcome === "initial_cancelled") {
      return persistCancelled("initial_cancel_state").catch(rethrowTerminalPersistenceError);
    }

    turnDatabaseDeadlineAtMs = control.scheduleSoftDeadlineTimer();
    const afterInitialHeartbeatDeadlineResult = await persistInterruptedIfDeadlineReached();
    if (afterInitialHeartbeatDeadlineResult !== null) {
      return afterInitialHeartbeatDeadlineResult;
    }

    const workerDeadlineAtMs = turnDatabaseDeadlineAtMs + CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS;
    const generatedImageOperationDeadlineMs = Date.now()
      + Math.max(0, params.getRemainingTimeInMillis() - CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS);

    // The turn's database work ends with the soft deadline, so a call hanging past it fails instead
    // of holding the run until the Lambda is killed. The heartbeat, started above, stays outside.
    await runDatabaseOperationsWithDeadline(turnDatabaseDeadlineAtMs, async (): Promise<void> => {
      runtimeResult = await persistInterruptedIfDeadlineReached();
      if (runtimeResult !== null) {
        return;
      }

      if (params.browserGuestTrial !== undefined) {
        await startBrowserGuestTrialProvider(params.browserGuestTrial, createBrowserGuestChatOperation(params.sessionId, params.requestId));
      }
      logProviderCallStarted(logContext, new Date(), control.abortController.signal.aborted);
      const completion: OpenAILoopCompletion = await startBackendSpan(
        "chat.worker.openai_loop",
        "ai.openai",
        async () => dependencies.startOpenAILoop({
          aiConsentId: params.aiConsentId ?? null,
          requestId: params.requestId,
          runId: params.runId,
          claimToken: params.claimToken,
          userId: params.userId,
          workspaceId: params.workspaceId,
          sessionId: params.sessionId,
          browserGuestTrial: params.browserGuestTrial,
          generatedImageEligible: params.generatedImageEligible,
          keyedSandboxSql: params.keyedSandboxSql,
          customInstructions: params.customInstructions,
          guestInstructionsAuthorization: params.guestInstructionsAuthorization,
          beforeResendingModelCall,
          workerDeadlineAtMs,
          generatedImageOperationDeadlineMs,
          clientPlatform: params.clientPlatform,
          clientOsName: params.clientOsName,
          clientDeviceType: params.clientDeviceType,
          tierAtCall: params.tierAtCall,
          initiatingAuthIsSignedIn: params.initiatingAuthIsSignedIn,
          initiatingGuestSessionId: params.initiatingGuestSessionId,
          userOpenAIApiKey: params.userOpenAIApiKey,
          modelId: params.modelId,
          reasoningEffort: params.reasoningEffort,
          timezone: params.timezone,
          localMessages: params.localMessages,
          turnInput: params.turnInput,
          signal: control.abortController.signal,
          onExecutionPhaseChanged: control.setExecutionPhase,
          shouldStopBeforeNextStep,
        }, async (event): Promise<void> => {
          if (control.shouldIgnoreStreamEvent(event)) {
            return;
          }

          if (control.getAbortReason() === "deadline_reached") {
            await runOutsideTurnDatabaseDeadline(async () => persistStreamEvent(event));
            return;
          }
          await persistStreamEvent(event);
        }),
      );

      if (runtimeResult !== null) {
        return;
      }

      if (control.getOwnershipLost()) {
        throw new ChatRunOwnershipLostError(params.runId);
      }

      if (completion.terminationReason === "run_inactive") {
        const inactiveOutcome = await reconcileInactiveRun();
        if (inactiveOutcome === "user_cancelled" && !control.getOwnershipLost()) {
          runtimeResult = await persistCancelled("user_cancelled");
          return;
        }
        throw new ChatRunOwnershipLostError(params.runId);
      }

      if (control.getStopRequestedByUser()) {
        runtimeResult = await persistCancelled(control.getAbortReason() ?? "user_cancelled");
        return;
      }

      if (
        completion.terminationReason === "model_call_failed"
        && (
          completion.error instanceof InactiveChatRunClaimError
          || control.getAbortReason() !== "deadline_reached"
        )
      ) {
        failedModelCallReplay = completion.openaiItems;
        throw completion.error;
      }

      if (
        completion.terminationReason === "stopped_before_next_step"
        || control.getAbortReason() === "deadline_reached"
      ) {
        runtimeResult = await persistInterrupted(
          DEADLINE_REACHED_ERROR,
          completion.openaiItems,
        );
        return;
      }

      if (completion.terminationReason === "provider_incomplete") {
        runtimeResult = await persistFailed(
          completion.error,
          completion.openaiItems,
          completion.hasVerifiedWorkspaceWrite,
        );
        return;
      }

      if (!isFinalized) {
        runtimeResult = await persistCompleted(completion.openaiItems);
        return;
      }
    });
    if (runtimeResult !== null) {
      return runtimeResult;
    }
    if (isFinalized) {
      const abortReason = control.getAbortReason();
      if (abortReason === "initial_cancel_state" || abortReason === "user_cancelled") {
        return {
          outcome: "cancelled",
          abortReason,
          runStatus: "cancelled",
          sessionState: "idle",
        };
      }

      return {
        outcome: "completed",
        abortReason: null,
        runStatus: "completed",
        sessionState: "idle",
      };
    }

    if (control.getOwnershipLost()) {
      return {
        outcome: "ownership_lost",
        abortReason: control.getAbortReason() ?? "ownership_lost",
        runStatus: null,
        sessionState: null,
      };
    }

    return {
      outcome: "completed",
      abortReason: null,
      runStatus: "completed",
      sessionState: "idle",
    };
  } catch (error) {
    if (error instanceof TerminalPersistenceError) {
      throw error.originalError;
    }

    if (error instanceof InactiveChatRunClaimError && !control.getOwnershipLost()) {
      let inactiveOutcome: Awaited<
        ReturnType<ChatRuntimeDependencies["reconcileInactiveChatRun"]>
      >;
      try {
        inactiveOutcome = await reconcileInactiveRun();
      } catch (reconciliationError) {
        if (control.getOwnershipLost()) {
          return {
            outcome: "ownership_lost",
            abortReason: "ownership_lost",
            runStatus: null,
            sessionState: null,
          };
        }
        return persistFailed(reconciliationError, failedModelCallReplay).catch(rethrowTerminalPersistenceError);
      }
      if (inactiveOutcome === "user_cancelled" && !control.getOwnershipLost()) {
        return persistCancelled("user_cancelled").catch(rethrowTerminalPersistenceError);
      }
      return {
        outcome: "ownership_lost",
        abortReason: "ownership_lost",
        runStatus: null,
        sessionState: null,
      };
    }

    const abortReason = control.getAbortReason();
    if (abortReason !== null && isUserAbortError(error)) {
      logProviderCallAborted(
        logContext,
        error,
        abortReason,
        control.getStopRequestedByUser(),
        control.getOwnershipLost(),
        control.abortController.signal.aborted,
      );

      if (abortReason === "ownership_lost") {
        return {
          outcome: "ownership_lost",
          abortReason,
          runStatus: null,
          sessionState: null,
        };
      }

      if (abortReason === "deadline_reached") {
        return persistInterrupted(
          DEADLINE_REACHED_ERROR,
          failedModelCallReplay,
        ).catch(rethrowTerminalPersistenceError);
      }

      return persistCancelled(abortReason).catch(rethrowTerminalPersistenceError);
    }

    if (
      control.getOwnershipLost()
      || error instanceof ChatRunOwnershipLostError
      || isChatStorageEntityNotFoundError(error)
    ) {
      return {
        outcome: "ownership_lost",
        abortReason: "ownership_lost",
        runStatus: null,
        sessionState: null,
      };
    }

    if (control.getStopRequestedByUser()) {
      return persistCancelled(abortReason ?? "user_cancelled").catch(rethrowTerminalPersistenceError);
    }

    if (
      turnDatabaseDeadlineAtMs !== null
      && isTurnDatabaseDeadlineExpiry(error, turnDatabaseDeadlineAtMs)
    ) {
      // The database deadline can expire just before the soft deadline timer runs.
      control.requestSoftDeadlineStop();
      if (control.getAbortReason() === "deadline_reached") {
        return persistInterrupted(
          DEADLINE_REACHED_ERROR,
          failedModelCallReplay,
        ).catch(rethrowTerminalPersistenceError);
      }
    }

    return persistFailed(error, failedModelCallReplay).catch(rethrowTerminalPersistenceError);
  } finally {
    control.clearTimers();
    await dependencies.endTaskProtection();
  }
}

export async function runPersistedChatSession(
  params: StartPersistedChatRunParams,
): Promise<ChatWorkerRunResult> {
  return runPersistedChatSessionWithDeps(params, DEFAULT_CHAT_RUNTIME_DEPENDENCIES);
}
