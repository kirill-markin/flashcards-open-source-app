import type { DatabaseExecutor } from "../../database";
import { getDatabaseErrorFields } from "../../database/transient";
import { unsafeRunDatabaseOperationsWithIndependentDeadline, unsafeTransaction, unsafeTransactionWithDeadline } from "../../database/unsafe";
import { HttpError } from "../../shared/errors";
import { runGuestUpgradeCompletion } from "../index";
import type { GuestUpgradeSelection } from "../types";
import { completeGuestUpgradeWithAdmissionInExecutor } from "../upgrade";
import { interruptedTransferError, maxAttempts, type TransferFailure, type TransferJob } from "./jobs";

const attemptFinished = new Error("Guest transfer attempt is no longer active.");

async function claim(jobId: string): Promise<TransferJob | undefined> {
  return unsafeTransactionWithDeadline(Date.now() + 5_000, async (executor) => {
    const result = await executor.query<TransferJob>(
      `UPDATE auth.guest_transfer_jobs SET claimed = true
       WHERE job_id = $1 AND NOT claimed AND failure IS NULL AND expires_at > clock_timestamp() AND dispatch_after > clock_timestamp()
       RETURNING *`,
      [jobId],
    );
    return result.rows[0];
  });
}

function isRefusal(cause: unknown): cause is HttpError {
  return cause instanceof HttpError && cause.statusCode >= 400 && cause.statusCode < 500;
}

async function recordFailure(executor: DatabaseExecutor, job: TransferJob, cause: unknown): Promise<void> {
  // Persist only client-facing refusals, never driver messages, parameters or stack traces.
  const refused = isRefusal(cause);
  const error = refused ? cause : interruptedTransferError();
  const failure: TransferFailure | null = refused || job.attempt >= maxAttempts ? {
    status: error.statusCode,
    code: error.code ?? "GUEST_UPGRADE_TRANSFER_FAILED",
    message: error.message,
    ...(error.details === null ? {} : {
      details: {
        guestUpgradeDestinationUnavailable: error.details.guestUpgradeDestinationUnavailable,
        syncConflict: error.details.syncConflict,
      },
    }),
  } : null;
  const { sqlState, errorClass } = getDatabaseErrorFields(cause);
  console.warn({
    domain: "backend", action: "guest_transfer_attempt_failed", jobId: job.job_id, attempt: job.attempt,
    errorClass, sqlState, code: error.code, retryable: failure === null,
  });
  await executor.query(
    `UPDATE auth.guest_transfer_jobs SET failure = $2::jsonb, dispatch_after = now()
     WHERE job_id = $1 AND claimed AND failure IS NULL`,
    [job.job_id, failure === null ? null : JSON.stringify(failure)],
  );
}

async function takeJob(executor: DatabaseExecutor, jobId: string): Promise<void> {
  const locked = await executor.query(
    `SELECT job_id FROM auth.guest_transfer_jobs
     WHERE job_id = $1 AND claimed AND failure IS NULL AND expires_at > clock_timestamp() AND dispatch_after > clock_timestamp()
     FOR UPDATE`, [jobId],
  );
  if (locked.rows.length === 0) throw attemptFinished;
  // Keep the lock across rollback so a late poll cannot replace a refused attempt.
  await executor.query("SAVEPOINT guest_merge", []);
  await executor.query("DELETE FROM auth.guest_transfer_jobs WHERE job_id = $1", [jobId]);
}

export async function runGuestTransfer(jobId: string): Promise<void> {
  const job = await claim(jobId);
  if (job === undefined) return;
  const selection: GuestUpgradeSelection = job.existing_workspace_id === null
    ? { type: "create_new", ...(job.new_workspace_name === null ? {} : { name: job.new_workspace_name }) }
    : { type: "existing", workspaceId: job.existing_workspace_id };
  let reserved = false;
  const openTransaction = async <Result>(body: (executor: DatabaseExecutor) => Promise<Result>): Promise<Result> => {
    const outcome = await unsafeTransaction(async (executor) => {
      reserved = false;
      await executor.query("SET LOCAL idle_in_transaction_session_timeout = '60s'", []);
      try {
        return { result: await body(executor) };
      } catch (error) {
        if (!reserved || !isRefusal(error)) throw error;
        await executor.query("ROLLBACK TO SAVEPOINT guest_merge", []);
        await recordFailure(executor, job, error);
        return null;
      }
    });
    // The failure committed, but no merge facts may reach the post-commit drains.
    if (outcome === null) throw attemptFinished;
    return outcome.result;
  };
  try {
    await unsafeRunDatabaseOperationsWithIndependentDeadline(Date.now() + 14 * 60_000, () =>
      runGuestUpgradeCompletion(job.target_subject, selection, openTransaction, async (executor) => {
        return completeGuestUpgradeWithAdmissionInExecutor(
          executor, { sessionSecretHash: job.guest_secret_hash }, job.target_subject, selection,
          {
            guestWorkspaceSyncedAndOutboxDrained: true,
            requiresGuestWorkspaceSyncedAndOutboxDrained: true,
            supportsDroppedEntities: job.supports_dropped_entities,
          },
          job.admission,
          {
            guestUserId: job.guest_user_id, guestSessionId: job.guest_session_id,
            guestWorkspaceId: job.guest_workspace_id, targetUserId: job.target_user_id,
            takeJob: async (transaction) => {
              await takeJob(transaction, jobId);
              reserved = true;
            },
          },
        );
      }),
    );
  } catch (error) {
    if (error === attemptFinished) return;
    await unsafeTransactionWithDeadline(Date.now() + 5_000, (executor) => recordFailure(executor, job, error));
  }
}
