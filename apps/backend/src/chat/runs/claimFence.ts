import type {
  DatabaseExecutor,
  WorkspaceDatabaseScope,
} from "../../database";
import { getDatabaseErrorFields } from "../../database/transient";
import type { AiChatRunClientDevice } from "../../productAnalytics/serverFacts/reviewAnswers";
import {
  selectChatRunClaimForUpdateWithExecutor,
  selectSessionForUpdateNowaitWithExecutor,
  selectSessionForUpdateWithExecutor,
  type ChatRunClaimRow,
} from "./repository";
import type { ChatRunClaimToken } from "./types";

export type ChatRunClaimFenceParams = WorkspaceDatabaseScope & Readonly<{
  runId: string;
  sessionId: string;
  claimToken: ChatRunClaimToken;
}>;

export type ChatRunClaimState = "active" | "cancellation_requested" | "ownership_lost";

export class InactiveChatRunClaimError extends Error {
  public constructor(runId: string) {
    super(`Chat run claim is no longer active: ${runId}`);
    this.name = "InactiveChatRunClaimError";
  }
}

export class ChatRunClaimBusyError extends Error {
  public constructor(runId: string) {
    super(`Chat session is busy while locking run ${runId}`);
    this.name = "ChatRunClaimBusyError";
  }
}

type ChatRunClaimCheck =
  | Readonly<{ state: "ownership_lost" }>
  | Readonly<{ state: "active" | "cancellation_requested"; run: ChatRunClaimRow }>;

/**
 * Locks and verifies a worker claim inside the caller's existing transaction.
 */
async function checkChatRunClaimWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
  lockSession: typeof selectSessionForUpdateWithExecutor,
): Promise<ChatRunClaimCheck> {
  const scope = {
    userId: params.userId,
    workspaceId: params.workspaceId,
  };
  const run = await selectChatRunClaimForUpdateWithExecutor(
    executor,
    scope,
    params.runId,
  );
  if (run === null) {
    return { state: "ownership_lost" };
  }

  const session = await lockSession(executor, scope, run.session_id);
  if (
    run.session_id !== params.sessionId
    || run.status !== "running"
    || run.worker_claimed_at !== params.claimToken
    || session.status !== "running"
    || session.active_run_id !== run.run_id
  ) {
    return { state: "ownership_lost" };
  }
  return { state: run.cancel_requested_at === null ? "active" : "cancellation_requested", run };
}

export async function getChatRunClaimStateWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<ChatRunClaimState> {
  return (await checkChatRunClaimWithExecutor(executor, params, selectSessionForUpdateWithExecutor)).state;
}

/** The stored device of a claimed run, or null when its claim is no longer active. */
export async function getActiveChatRunClientDeviceWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<AiChatRunClientDevice | null> {
  const check = await checkChatRunClaimWithExecutor(executor, params, selectSessionForUpdateWithExecutor);
  return check.state === "active" ? readChatRunClientDevice(check.run) : null;
}

function readChatRunClientDevice(run: ChatRunClaimRow): AiChatRunClientDevice {
  return {
    platform: run.client_platform,
    osName: run.client_os_name,
    deviceType: run.client_device_type,
  };
}

export async function lockActiveChatRunClaimWithoutWaitingForSessionWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<AiChatRunClientDevice> {
  const check = await checkChatRunClaimWithExecutor(executor, params, async (sessionExecutor, scope, sessionId) => {
    // Stop and stale recovery can already hold the session while waiting for this run.
    try {
      return await selectSessionForUpdateNowaitWithExecutor(sessionExecutor, scope, sessionId);
    } catch (error) {
      if (getDatabaseErrorFields(error).sqlState === "55P03") {
        throw new ChatRunClaimBusyError(params.runId);
      }
      throw error;
    }
  });
  if (check.state !== "active") {
    throw new InactiveChatRunClaimError(params.runId);
  }
  return readChatRunClientDevice(check.run);
}

export async function assertActiveChatRunClaimWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<void> {
  if (await getChatRunClaimStateWithExecutor(executor, params) !== "active") {
    throw new InactiveChatRunClaimError(params.runId);
  }
}
