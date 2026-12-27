import {
  applyWorkspaceDatabaseScopeInExecutor,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../database";
import { getDatabaseErrorFields } from "../../database/transient";
import type { AiChatRunClientDevice } from "../../productAnalytics/serverFacts/reviewAnswers";
import {
  selectChatRunClaimForUpdateWithExecutor,
  findSessionForUpdateWithExecutor,
  readChatRunClientDevice,
  type ChatRunClaimRow,
  type ChatRunClientDeviceRow,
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
): Promise<ChatRunClaimCheck> {
  const scope = {
    userId: params.userId,
    workspaceId: params.workspaceId,
  };
  const session = await findSessionForUpdateWithExecutor(executor, scope, params.sessionId);
  const run = await selectChatRunClaimForUpdateWithExecutor(
    executor,
    scope,
    params.runId,
  );
  if (
    run === null
    || session?.status !== "running"
    || session.active_run_id !== params.runId
    || run.session_id !== params.sessionId
    || run.status !== "running"
    || run.worker_claimed_at !== params.claimToken
  ) {
    return { state: "ownership_lost" };
  }
  return { state: run.cancel_requested_at === null ? "active" : "cancellation_requested", run };
}

export async function getChatRunClaimStateWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<ChatRunClaimState> {
  return (await checkChatRunClaimWithExecutor(executor, params)).state;
}

type ClaimClientRow = ChatRunClientDeviceRow & Pick<ChatRunClaimRow, "initiating_auth_is_signed_in" | "initiating_guest_session_id">;

export type ChatRunClaimClient = AiChatRunClientDevice & Readonly<{
  initiatingAuthIsSignedIn: boolean;
  initiatingGuestSessionId: string | null;
}>;

function readClaimClient(row: ClaimClientRow): ChatRunClaimClient {
  return {
    ...readChatRunClientDevice(row),
    initiatingAuthIsSignedIn: row.initiating_auth_is_signed_in,
    initiatingGuestSessionId: row.initiating_guest_session_id,
  };
}

export async function getActiveChatRunClientDeviceWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<ChatRunClaimClient | null> {
  const check = await checkChatRunClaimWithExecutor(executor, params);
  return check.state === "active" ? readClaimClient(check.run) : null;
}

async function readActiveChatRunClaimWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
  lock: "" | "FOR UPDATE OF session, run NOWAIT",
  writeScope: WorkspaceDatabaseScope | undefined,
): Promise<ChatRunClaimClient> {
  const switchesWorkspace = writeScope !== undefined && writeScope.workspaceId !== params.workspaceId;
  if (switchesWorkspace) {
    await applyWorkspaceDatabaseScopeInExecutor(executor, params);
  }
  const { rows } = await executor.query<ClaimClientRow>(
    `SELECT run.client_platform, run.client_os_name, run.client_device_type,
            run.initiating_auth_is_signed_in, run.initiating_guest_session_id
     FROM ai.chat_runs AS run
     JOIN ai.chat_sessions AS session ON session.session_id = run.session_id
     WHERE run.run_id = $1 AND session.session_id = $2 AND run.worker_claimed_at::text = $3
       AND session.user_id = $4 AND session.workspace_id = $5
       AND run.status = 'running' AND run.cancel_requested_at IS NULL
       AND session.status = 'running' AND session.active_run_id = run.run_id
     ${lock}`,
    [params.runId, params.sessionId, params.claimToken, params.userId, params.workspaceId],
  );
  if (switchesWorkspace) {
    await applyWorkspaceDatabaseScopeInExecutor(executor, writeScope);
  }
  if (rows[0] === undefined) {
    throw new InactiveChatRunClaimError(params.runId);
  }
  return readClaimClient(rows[0]);
}

export function readActiveChatRunClaimWithoutRowLocksWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
  writeScope?: WorkspaceDatabaseScope,
): Promise<ChatRunClaimClient> {
  return readActiveChatRunClaimWithExecutor(executor, params, "", writeScope);
}

export async function lockActiveChatRunClaimNowaitWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
  writeScope?: WorkspaceDatabaseScope,
): Promise<ChatRunClaimClient> {
  // Image generation and Stop can hold either chat row while this write owns the workspace sync lock.
  try {
    return await readActiveChatRunClaimWithExecutor(executor, params, "FOR UPDATE OF session, run NOWAIT", writeScope);
  } catch (error) {
    if (getDatabaseErrorFields(error).sqlState === "55P03") {
      throw new ChatRunClaimBusyError(params.runId);
    }
    throw error;
  }
}

export async function assertActiveChatRunClaimWithExecutor(
  executor: DatabaseExecutor,
  params: ChatRunClaimFenceParams,
): Promise<void> {
  if (await getChatRunClaimStateWithExecutor(executor, params) !== "active") {
    throw new InactiveChatRunClaimError(params.runId);
  }
}
