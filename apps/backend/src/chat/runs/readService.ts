import {
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../database";
import { isEligibleChatGuestInExecutor, type ChatGuestCredential } from "../customInstructions";
import { getStaleChatSessionRunId, recoverStaleRunWithExecutor } from "./finalization";
import {
  claimChatLiveAttachOwnershipWithExecutor,
  selectChatRunWithExecutor,
  selectSessionForUpdateWithExecutor,
} from "./repository";
import type {
  ChatRunSnapshot,
  RecoveredChatSession,
  RecoveredPaginatedSession,
} from "./types";
import {
  getChatSessionSnapshotWithExecutor,
  listChatMessagesBeforeWithExecutor,
  listChatMessagesLatestWithExecutor,
  resolveLatestOrCreateChatSessionWithExecutor,
  resolveRequestedOrCreateChatSessionWithExecutor,
  selectRequestedChatSessionWithExecutor,
  type ChatSessionSnapshot,
} from "../store";
import { selectLatestChatSessionWithExecutor } from "../store/sessionService";

function toEpochMillisOrNull(value: string | null): number | null {
  if (value === null) {
    return null;
  }

  return new Date(value).getTime();
}

function toLiveAttachSeq(value: string): number {
  const liveAttachSeq = Number(value);
  if (!Number.isSafeInteger(liveAttachSeq) || liveAttachSeq < 0) {
    throw new RangeError(`Chat run live attach sequence is not a non-negative safe integer: ${value}`);
  }

  return liveAttachSeq;
}

async function readLockedRecoveredChatSessionSnapshotWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  includeCustomInstructions: boolean,
): Promise<ChatSessionSnapshot> {
  const lockedSession = await selectSessionForUpdateWithExecutor(executor, scope, sessionId);
  await recoverStaleRunWithExecutor(executor, scope, lockedSession, "reconnect");
  return getChatSessionSnapshotWithExecutor(executor, scope, sessionId, includeCustomInstructions);
}

async function readRecoveredChatSessionSnapshotWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string | undefined,
  guestCredential: ChatGuestCredential | undefined,
): Promise<ChatSessionSnapshot> {
  const includeCustomInstructions = guestCredential === undefined
    || await isEligibleChatGuestInExecutor(executor, scope.userId, guestCredential);
  const session = sessionId === undefined
    ? await resolveLatestOrCreateChatSessionWithExecutor(executor, scope)
    : await resolveRequestedOrCreateChatSessionWithExecutor(executor, scope, sessionId);
  if (session.status !== "running") {
    const snapshot = await getChatSessionSnapshotWithExecutor(executor, scope, session.session_id, includeCustomInstructions);
    if (snapshot.runState !== "running") {
      return snapshot;
    }
  }

  return readLockedRecoveredChatSessionSnapshotWithExecutor(executor, scope, session.session_id, includeCustomInstructions);
}

async function readChatSessionWithRecovery<Result>(
  scope: WorkspaceDatabaseScope,
  sessionId: string | undefined,
  guestCredential: ChatGuestCredential | undefined,
  read: (executor: DatabaseExecutor, snapshot: ChatSessionSnapshot) => Promise<Result>,
): Promise<Result> {
  // Guest instruction access must hold the credential row through the read.
  if (guestCredential !== undefined) {
    return transactionWithWorkspaceScope(scope, async (executor) =>
      read(executor, await readRecoveredChatSessionSnapshotWithExecutor(executor, scope, sessionId, guestCredential)));
  }

  // A single MVCC snapshot keeps run state and messages consistent while the worker or Stop writes.
  const observed = await transactionWithWorkspaceScopeReadOnly<
    Readonly<{ result: Result }> | Readonly<{ staleSessionId: string | undefined }>
  >(scope, async (executor) => {
    const session = sessionId === undefined
      ? await selectLatestChatSessionWithExecutor(executor, scope)
      : await selectRequestedChatSessionWithExecutor(executor, scope, sessionId);
    if (session === null || getStaleChatSessionRunId(session, Date.now()) !== null) {
      return { staleSessionId: session?.session_id };
    }

    const snapshot = await getChatSessionSnapshotWithExecutor(executor, scope, session.session_id, true);
    return { result: await read(executor, snapshot) };
  });
  if ("result" in observed) {
    return observed.result;
  }

  return transactionWithWorkspaceScope(scope, async (executor) => {
    const snapshot = observed.staleSessionId === undefined
      ? await readRecoveredChatSessionSnapshotWithExecutor(executor, scope, sessionId, undefined)
      : await readLockedRecoveredChatSessionSnapshotWithExecutor(executor, scope, observed.staleSessionId, true);
    return read(executor, snapshot);
  });
}

async function readRecoveredChatSessionWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  snapshot: ChatSessionSnapshot,
): Promise<RecoveredChatSession> {
  return {
    snapshot,
    latestMessagesPage: snapshot.runState === "running"
      ? await listChatMessagesLatestWithExecutor(executor, scope, snapshot.sessionId, 2)
      : null,
  };
}

/**
 * Returns a session snapshot and recovers any stale active run before the snapshot is returned to a client.
 */
export async function getRecoveredChatSessionSnapshot(
  userId: string,
  workspaceId: string,
  sessionId?: string,
  guestCredential?: ChatGuestCredential,
): Promise<ChatSessionSnapshot> {
  return readChatSessionWithRecovery({ userId, workspaceId }, sessionId, guestCredential, async (_executor, snapshot) => snapshot);
}

export async function getRecoveredChatSession(
  userId: string,
  workspaceId: string,
  sessionId: string | undefined,
  guestCredential?: ChatGuestCredential,
): Promise<RecoveredChatSession> {
  const scope = { userId, workspaceId };
  return readChatSessionWithRecovery(scope, sessionId, guestCredential, (executor, snapshot) =>
    readRecoveredChatSessionWithExecutor(executor, scope, snapshot));
}

/**
 * Resolves a session with stale-run recovery, then returns a paginated message window.
 */
export async function getRecoveredPaginatedSession(
  userId: string,
  workspaceId: string,
  sessionId: string | undefined,
  limit: number,
  beforeCursor: number | undefined,
  guestCredential?: ChatGuestCredential,
): Promise<RecoveredPaginatedSession> {
  const scope = { userId, workspaceId };
  return readChatSessionWithRecovery(scope, sessionId, guestCredential, async (executor, snapshot) => {
    const recoveredSession = await readRecoveredChatSessionWithExecutor(executor, scope, snapshot);
    const page = beforeCursor === undefined
      ? await listChatMessagesLatestWithExecutor(executor, scope, snapshot.sessionId, limit)
      : await listChatMessagesBeforeWithExecutor(executor, scope, snapshot.sessionId, beforeCursor, limit);

    return {
      ...recoveredSession,
      page,
    };
  });
}

export async function getChatRunSnapshot(
  userId: string,
  workspaceId: string,
  runId: string,
): Promise<ChatRunSnapshot | null> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const run = await selectChatRunWithExecutor(executor, scope, runId);
    if (run === null) {
      return null;
    }

    return {
      runId: run.run_id,
      sessionId: run.session_id,
      assistantItemId: run.assistant_item_id,
      status: run.status,
      startedAt: toEpochMillisOrNull(run.started_at),
      finishedAt: toEpochMillisOrNull(run.finished_at),
      lastErrorMessage: run.last_error_message,
      liveAttachClientId: run.live_attach_client_id,
      liveAttachSeq: toLiveAttachSeq(run.live_attach_seq),
    };
  });
}

/**
 * Makes this attach the owning live SSE connection for the run and returns the sequence it owns.
 * A later attach from the same client instance supersedes it by taking a greater sequence.
 */
export async function claimChatLiveAttachOwnership(
  userId: string,
  workspaceId: string,
  runId: string,
  liveAttachClientId: string,
): Promise<number> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) =>
    toLiveAttachSeq(await claimChatLiveAttachOwnershipWithExecutor(
      executor,
      { userId, workspaceId },
      runId,
      liveAttachClientId,
    )));
}
