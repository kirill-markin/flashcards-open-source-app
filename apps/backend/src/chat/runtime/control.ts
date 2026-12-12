import type {
  ChatStreamEvent,
} from "../types";
import type { ChatTerminalError } from "../terminalErrors";
import {
  CHAT_RUN_HEARTBEAT_INTERVAL_MS,
} from "../worker/lease";
import type {
  ChatRuntimeDependencies,
} from "./dependencies";
import {
  logAbortRequested,
} from "./lifecycleLogs";
import type {
  ChatWorkerAbortReason,
  ChatWorkerExecutionPhase,
  StartPersistedChatRunParams,
} from "./types";
import {
  logChatWorkerHeartbeatFailed,
  logChatWorkerHeartbeatSkipped,
  logChatWorkerHeartbeatTimerLagged,
  type ChatWorkerLogContext,
} from "../worker/logging";

export const CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS = 180_000;
// Below the stale-heartbeat threshold, so a blocked event loop shows up even when it was too short to
// cost the run.
const CHAT_WORKER_HEARTBEAT_TIMER_LAG_WARNING_MS = 10_000;
export const CHAT_WORKER_INACTIVE_RECONCILIATION_MAXIMUM_MS = 10_000;
export const CHAT_WORKER_TERMINAL_PERSISTENCE_RESERVE_MS = 10_000;
export const CHAT_WORKER_POST_TERMINAL_PERSISTENCE_RESERVE_MS = 5_000;
export const DEADLINE_REACHED_ERROR: ChatTerminalError = {
  code: "CHAT_RUN_DEADLINE_REACHED",
  message: "This took too long, so I stopped. Everything already saved is kept. Write \"continue\" to finish the rest.",
};

type InitialHeartbeatResult =
  | Readonly<{ outcome: "active" }>
  | Readonly<{ outcome: "ownership_lost" }>
  | Readonly<{ outcome: "initial_cancelled" }>;

export type ChatRuntimeControl = Readonly<{
  abortController: AbortController;
  startHeartbeat: () => void;
  touchInitialHeartbeat: () => Promise<InitialHeartbeatResult>;
  /** Returns the soft deadline as an epoch-millisecond instant, already past when it stopped the run at once. */
  scheduleSoftDeadlineTimer: () => number;
  requestSoftDeadlineStop: () => void;
  clearTimers: () => void;
  setExecutionPhase: (phase: ChatWorkerExecutionPhase, toolName: string | null) => void;
  shouldStopBeforeNextStep: () => boolean;
  shouldIgnoreStreamEvent: (event: ChatStreamEvent) => boolean;
  getAbortReason: () => ChatWorkerAbortReason | null;
  getStopRequestedByUser: () => boolean;
  getOwnershipLost: () => boolean;
}>;

export function createChatRuntimeControl(
  params: StartPersistedChatRunParams,
  dependencies: ChatRuntimeDependencies,
  logContext: ChatWorkerLogContext,
): ChatRuntimeControl {
  const abortController = new AbortController();
  let stopRequestedByUser = false;
  let ownershipLost = false;
  let abortReason: ChatWorkerAbortReason | null = null;
  let executionPhase: ChatWorkerExecutionPhase = "idle";
  let executionToolName: string | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatInFlightSinceMs: number | null = null;
  let nextHeartbeatDueAtMs = 0;
  let softDeadlineTimer: ReturnType<typeof setTimeout> | null = null;

  const recordAbortRequest = (
    reason: ChatWorkerAbortReason,
    heartbeatAt: Date | null,
    cancellationRequested: boolean,
    ownershipLostState: boolean,
    abortSignal: boolean,
  ): void => {
    if (
      abortReason !== null
      && abortReason !== "deadline_reached"
      && (reason !== "ownership_lost" || abortReason === "ownership_lost")
    ) {
      return;
    }

    abortReason = reason;
    if (abortSignal && !abortController.signal.aborted) {
      abortController.abort();
    }
    logAbortRequested(
      logContext,
      reason,
      heartbeatAt,
      cancellationRequested,
      ownershipLostState,
      abortController.signal.aborted,
      executionPhase,
      executionToolName,
    );
  };

  const requestHardAbort = (
    reason: Exclude<ChatWorkerAbortReason, "deadline_reached">,
    heartbeatAt: Date | null,
    cancellationRequested: boolean,
    ownershipLostState: boolean,
  ): void => {
    recordAbortRequest(
      reason,
      heartbeatAt,
      cancellationRequested,
      ownershipLostState,
      true,
    );
  };

  const requestSoftDeadlineStop = (): void => {
    if (abortReason !== null) {
      return;
    }

    recordAbortRequest(
      "deadline_reached",
      null,
      false,
      false,
      executionPhase === "model",
    );
  };

  const handleHeartbeatState = (
    heartbeatAt: Date,
    state: Awaited<ReturnType<ChatRuntimeDependencies["touchChatRunHeartbeat"]>>,
  ): void => {
    if (state.ownershipLost) {
      ownershipLost = true;
      requestHardAbort(
        "ownership_lost",
        heartbeatAt,
        state.cancellationRequested,
        true,
      );
      return;
    }

    if (state.cancellationRequested) {
      stopRequestedByUser = true;
      requestHardAbort(
        "user_cancelled",
        heartbeatAt,
        true,
        ownershipLost,
      );
    }
  };

  const touchHeartbeat = async (timerLagMs: number): Promise<void> => {
    const heartbeatAt = new Date();
    try {
      const state = await dependencies.touchChatRunHeartbeat(
        params.userId,
        params.workspaceId,
        params.runId,
        params.claimToken,
        heartbeatAt,
      );
      handleHeartbeatState(heartbeatAt, state);
    } catch (error) {
      logChatWorkerHeartbeatFailed(logContext, error, Date.now() - heartbeatAt.getTime(), timerLagMs);
    } finally {
      heartbeatInFlightSinceMs = null;
    }
  };

  return {
    abortController,
    startHeartbeat: (): void => {
      nextHeartbeatDueAtMs = Date.now() + CHAT_RUN_HEARTBEAT_INTERVAL_MS;
      heartbeatTimer = setInterval(() => {
        // Node schedules the next tick one interval after this one fires.
        const firedAtMs = Date.now();
        const timerLagMs = firedAtMs - nextHeartbeatDueAtMs;
        nextHeartbeatDueAtMs = firedAtMs + CHAT_RUN_HEARTBEAT_INTERVAL_MS;
        if (timerLagMs > CHAT_WORKER_HEARTBEAT_TIMER_LAG_WARNING_MS) {
          logChatWorkerHeartbeatTimerLagged(logContext, timerLagMs, executionPhase, executionToolName);
        }
        if (heartbeatInFlightSinceMs !== null) {
          logChatWorkerHeartbeatSkipped(logContext, firedAtMs - heartbeatInFlightSinceMs);
          return;
        }

        heartbeatInFlightSinceMs = firedAtMs;
        void touchHeartbeat(timerLagMs);
      }, CHAT_RUN_HEARTBEAT_INTERVAL_MS);
    },
    touchInitialHeartbeat: async (): Promise<InitialHeartbeatResult> => {
      const initialHeartbeatAt = new Date();
      const initialHeartbeatState = await dependencies.touchChatRunHeartbeat(
        params.userId,
        params.workspaceId,
        params.runId,
        params.claimToken,
        initialHeartbeatAt,
      );
      if (initialHeartbeatState.ownershipLost) {
        ownershipLost = true;
        requestHardAbort(
          "ownership_lost",
          initialHeartbeatAt,
          initialHeartbeatState.cancellationRequested,
          true,
        );
        return { outcome: "ownership_lost" };
      }

      stopRequestedByUser = initialHeartbeatState.cancellationRequested;
      if (stopRequestedByUser) {
        requestHardAbort("initial_cancel_state", initialHeartbeatAt, true, false);
        return { outcome: "initial_cancelled" };
      }

      return { outcome: "active" };
    },
    scheduleSoftDeadlineTimer: (): number => {
      const remainingTimeMs = params.getRemainingTimeInMillis();
      const softDeadlineDelayMs = remainingTimeMs - CHAT_WORKER_PRE_TIMEOUT_BUFFER_MS;
      const softDeadlineAtMs = Date.now() + softDeadlineDelayMs;
      if (softDeadlineDelayMs <= 0) {
        requestSoftDeadlineStop();
        return softDeadlineAtMs;
      }

      softDeadlineTimer = setTimeout(() => {
        requestSoftDeadlineStop();
      }, softDeadlineDelayMs);
      return softDeadlineAtMs;
    },
    requestSoftDeadlineStop,
    clearTimers: (): void => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
      }
      if (softDeadlineTimer !== null) {
        clearTimeout(softDeadlineTimer);
      }
    },
    setExecutionPhase: (phase: ChatWorkerExecutionPhase, toolName: string | null): void => {
      executionPhase = phase;
      executionToolName = phase === "tool" ? toolName : null;
    },
    shouldStopBeforeNextStep: (): boolean => abortReason === "deadline_reached",
    shouldIgnoreStreamEvent: (event: ChatStreamEvent): boolean =>
      stopRequestedByUser
      || ownershipLost
      || (
        abortReason === "deadline_reached"
        && !(executionPhase === "tool" && event.type === "tool_call" && event.status === "completed")
      ),
    getAbortReason: (): ChatWorkerAbortReason | null => abortReason,
    getStopRequestedByUser: (): boolean => stopRequestedByUser,
    getOwnershipLost: (): boolean => ownershipLost,
  };
}
