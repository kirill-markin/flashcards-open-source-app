import { transactionWithWorkspaceScopeDeadline } from "../database";
import { ensureSystemWorkspaceReplica, ensureSystemWorkspaceReplicaInExecutor } from "../sync/identity/replica";

/**
 * External AI-agent writes must still emit sync-aware metadata so first-party
 * clients observe them through the normal pull flow. The backend owns the
 * replica id and derives one deterministic workspace actor per connection.
 */
function buildAgentReplicaParams(
  workspaceId: string,
  userId: string,
  connectionId: string,
  signal: AbortSignal | null,
) {
  return {
    workspaceId,
    userId,
    actorKind: "agent_connection",
    actorKey: connectionId,
    platform: "web",
    appVersion: `agent:${connectionId}`,
    signal,
  } as const;
}

export function ensureAgentSyncReplica(workspaceId: string, userId: string, connectionId: string): Promise<string> {
  return ensureSystemWorkspaceReplica(buildAgentReplicaParams(workspaceId, userId, connectionId, null));
}

export function ensureAgentSyncReplicaWithDeadline(
  workspaceId: string,
  userId: string,
  connectionId: string,
  deadlineAtMs: number,
  signal: AbortSignal,
): Promise<string> {
  const params = buildAgentReplicaParams(workspaceId, userId, connectionId, signal);
  signal.throwIfAborted();
  return transactionWithWorkspaceScopeDeadline(params, deadlineAtMs, (executor) =>
    ensureSystemWorkspaceReplicaInExecutor(executor, params));
}
