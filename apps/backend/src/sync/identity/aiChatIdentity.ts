import { transactionWithWorkspaceScopeDeadline, type DatabaseExecutor } from "../../database";
import {
  ensureSystemWorkspaceReplica,
  ensureSystemWorkspaceReplicaInExecutor,
  type SyncClientPlatform,
} from "./replica";

/**
 * Backend-executed AI chat writes must show up through the normal sync flow,
 * but they must not impersonate a client installation or external agent
 * connection. The backend derives one deterministic workspace replica per
 * workspace plus platform AI actor.
 */
export async function ensureAIChatSyncReplica(
  workspaceId: string,
  userId: string,
  devicePlatform: SyncClientPlatform,
  signal: AbortSignal | null,
): Promise<string> {
  return ensureSystemWorkspaceReplica(buildAIChatReplicaParams(workspaceId, userId, devicePlatform, signal));
}

function buildAIChatReplicaParams(
  workspaceId: string,
  userId: string,
  devicePlatform: SyncClientPlatform,
  signal: AbortSignal | null,
) {
  return {
    workspaceId,
    userId,
    actorKind: "ai_chat",
    actorKey: `${devicePlatform}:chat`,
    platform: devicePlatform,
    appVersion: `ai-chat:${devicePlatform}:chat`,
    signal,
  } as const;
}

export async function ensureAIChatSyncReplicaInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  userId: string,
  devicePlatform: SyncClientPlatform,
  signal: AbortSignal | null,
): Promise<string> {
  return ensureSystemWorkspaceReplicaInExecutor(
    executor,
    buildAIChatReplicaParams(workspaceId, userId, devicePlatform, signal),
  );
}

export async function ensureAIChatSyncReplicaWithDeadline(
  workspaceId: string,
  userId: string,
  devicePlatform: SyncClientPlatform,
  signal: AbortSignal,
  databaseDeadlineAtMs: number,
): Promise<string> {
  signal.throwIfAborted();
  const replicaId = await transactionWithWorkspaceScopeDeadline(
    { userId, workspaceId },
    databaseDeadlineAtMs,
    (executor) => ensureAIChatSyncReplicaInExecutor(executor, workspaceId, userId, devicePlatform, signal),
  );
  signal.throwIfAborted();
  return replicaId;
}
