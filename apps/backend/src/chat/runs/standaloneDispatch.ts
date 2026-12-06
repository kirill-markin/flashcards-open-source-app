import type { DatabaseExecutor, WorkspaceDatabaseScope } from "../../database";
import { unsafeQuery } from "../../database/unsafe";
import type { StandaloneChatFunding } from "../deployment";

/**
 * Standalone dispatch rows (`ai.chat_run_dispatches`, db/migrations/0267_chat_run_standalone_dispatch.sql).
 * The runtime role may only insert its own queued run; leasing, completion and recovery go through the
 * migration's SECURITY DEFINER functions, so no request scope can read or alter another tenant's queue.
 */

export type LeasedChatRunDispatch = Readonly<{
  runId: string;
  sessionId: string;
  userId: string;
  workspaceId: string;
  chatRequestId: string;
  leaseToken: string;
  attemptCount: number;
}>;

export type RecoveredChatRunDispatchOutcome = "requeued" | "exhausted" | "ambiguous" | "settled";

export type RecoveredChatRunDispatch = Readonly<{
  runId: string;
  sessionId: string;
  userId: string;
  workspaceId: string;
  chatRequestId: string;
  outcome: RecoveredChatRunDispatchOutcome;
  /** Set for `exhausted` and `ambiguous`: the recoverer now holds the row until it completes it. */
  leaseToken: string | null;
  attemptCount: number;
}>;

/**
 * The exact lease a standalone holder acts under. The claim and the recovery interruption assert it in
 * their own transaction (`ai.assert_chat_run_dispatch_lease`, 0269) before changing the run.
 */
export type StandaloneChatRunDispatchLease = Readonly<{
  runId: string;
  sessionId: string;
  userId: string;
  workspaceId: string;
  leaseToken: string;
  leaseOwner: string;
}>;

type DispatchRow = Readonly<{
  run_id: string;
  session_id: string;
  user_id: string;
  workspace_id: string;
  chat_request_id: string;
  lease_token: string | null;
  attempt_count: number;
}>;

type RecoveredDispatchRow = DispatchRow & Readonly<{ outcome: string }>;

export async function setStandaloneChatRunFundingWithExecutor(
  executor: DatabaseExecutor,
  runId: string,
  funding: StandaloneChatFunding,
): Promise<void> {
  const result = await executor.query(
    "UPDATE ai.chat_runs SET standalone_funding = $2 WHERE run_id = $1 AND standalone_funding IS NULL",
    [runId, funding],
  );
  if (result.rowCount !== 1) throw new Error(`Could not set standalone chat funding for run ${runId}`);
}

export async function readStandaloneChatRunFundingWithExecutor(
  executor: DatabaseExecutor,
  runId: string,
): Promise<StandaloneChatFunding | null> {
  const result = await executor.query<Readonly<{ standalone_funding: StandaloneChatFunding | null }>>(
    "SELECT standalone_funding FROM ai.chat_runs WHERE run_id = $1",
    [runId],
  );
  return result.rows[0]?.standalone_funding ?? null;
}

export async function enqueueStandaloneChatRunDispatchWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  params: Readonly<{ runId: string; sessionId: string; chatRequestId: string }>,
): Promise<void> {
  await executor.query(
    `INSERT INTO ai.chat_run_dispatches (run_id, session_id, user_id, workspace_id, chat_request_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [params.runId, params.sessionId, scope.userId, scope.workspaceId, params.chatRequestId],
  );
}

/**
 * Locks the dispatch row after its session and run locks, so the lease is checked after any wait
 * for those locks. Dispatch-only sweeps read the run without locking it.
 */
export async function assertStandaloneChatRunDispatchLeaseWithExecutor(
  executor: DatabaseExecutor,
  lease: StandaloneChatRunDispatchLease,
): Promise<boolean> {
  const result = await executor.query<Readonly<{ held: boolean }>>(
    "SELECT ai.assert_chat_run_dispatch_lease($1, $2, $3, $4, $5, $6) AS held",
    [lease.runId, lease.sessionId, lease.userId, lease.workspaceId, lease.leaseToken, lease.leaseOwner],
  );
  return result.rows[0]?.held === true;
}

export async function leaseStandaloneChatRunDispatches(
  leaseOwner: string,
  leaseDurationMs: number,
  limit: number,
): Promise<ReadonlyArray<LeasedChatRunDispatch>> {
  const result = await unsafeQuery<DispatchRow>(
    `SELECT run_id, session_id, user_id, workspace_id, chat_request_id, lease_token, attempt_count
     FROM ai.lease_chat_run_dispatches($1, $2, $3)`,
    [leaseOwner, leaseDurationMs, limit],
  );
  return result.rows.map((row) => {
    if (row.lease_token === null) {
      throw new Error(`Leased chat run dispatch has no lease token: ${row.run_id}`);
    }
    return {
      runId: row.run_id,
      sessionId: row.session_id,
      userId: row.user_id,
      workspaceId: row.workspace_id,
      chatRequestId: row.chat_request_id,
      leaseToken: row.lease_token,
      attemptCount: row.attempt_count,
    };
  });
}

/** Removes a terminal run’s dispatch only for the matching lease token. */
export async function completeStandaloneChatRunDispatch(runId: string, leaseToken: string): Promise<boolean> {
  const result = await unsafeQuery<Readonly<{ completed: boolean }>>(
    "SELECT ai.complete_chat_run_dispatch($1, $2) AS completed",
    [runId, leaseToken],
  );
  return result.rows[0]?.completed === true;
}

function readRecoveredOutcome(value: string): RecoveredChatRunDispatchOutcome {
  if (value === "requeued" || value === "exhausted" || value === "ambiguous" || value === "settled") {
    return value;
  }
  throw new Error(`Unknown chat run dispatch recovery outcome: ${value}`);
}

export async function recoverStandaloneChatRunDispatches(
  params: Readonly<{
    leaseOwner: string;
    maxAttempts: number;
    staleHeartbeatMs: number;
    leaseDurationMs: number;
    limit: number;
  }>,
): Promise<ReadonlyArray<RecoveredChatRunDispatch>> {
  const result = await unsafeQuery<RecoveredDispatchRow>(
    `SELECT run_id, session_id, user_id, workspace_id, chat_request_id, outcome, lease_token, attempt_count
     FROM ai.recover_chat_run_dispatches($1, $2, $3, $4, $5)`,
    [params.leaseOwner, params.maxAttempts, params.staleHeartbeatMs, params.leaseDurationMs, params.limit],
  );
  return result.rows.map((row) => ({
    runId: row.run_id,
    sessionId: row.session_id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    chatRequestId: row.chat_request_id,
    outcome: readRecoveredOutcome(row.outcome),
    leaseToken: row.lease_token,
    attemptCount: row.attempt_count,
  }));
}
