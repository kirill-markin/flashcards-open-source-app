import { assertSubjectIsNotDeletedInExecutor } from "../../auth/deletedSubjects";
import { loadCognitoIdentityMappingInExecutor, resolveCanonicalAccountIdInExecutor } from "../../auth/userIdentities";
import { applyUserDatabaseScopeInExecutor, applyWorkspaceDatabaseScopeInExecutor, type DatabaseExecutor } from "../../database";
import { unsafeTransactionWithDeadline } from "../../database/unsafe";
import { HttpError, type HttpErrorDetails } from "../../shared/errors";
import { loadSelectedWorkspaceIdInExecutor } from "../../workspaces/queries";
import { loadGuestSessionRecordInExecutor } from "../store/session";
import type { GuestUpgradeCompleteCapabilities, GuestUpgradeSelection } from "../types";
import {
  assertGuestOwnerIsNotRetiredInExecutor,
  assertGuestUpgradeSupportedSession,
  assertGuestUserIsNotAnAccountInExecutor,
  createBrowserUpgradeIdentityMismatchError,
  createGuestUpgradeAccountRequiredError,
  createGuestWorkspaceNotDrainedError,
  loadGuestUpgradeDestinationInExecutor,
  type GuestUpgradeAdmission,
} from "../upgrade";

export type TransferRequest = Readonly<{
  sessionSecretHash: string;
  subject: string;
  selection: GuestUpgradeSelection;
  capabilities: GuestUpgradeCompleteCapabilities;
  admission: GuestUpgradeAdmission;
}>;

export type TransferFailure = Readonly<{
  status: number;
  code: string;
  message: string;
  details?: Pick<HttpErrorDetails, "guestUpgradeDestinationUnavailable" | "syncConflict">;
}>;

export type TransferJob = Readonly<{
  job_id: string;
  guest_user_id: string;
  guest_session_id: string;
  guest_secret_hash: string;
  guest_workspace_id: string;
  target_user_id: string;
  target_subject: string;
  admission: GuestUpgradeAdmission;
  existing_workspace_id: string | null;
  new_workspace_name: string | null;
  supports_dropped_entities: boolean;
  attempt: number;
  failure: TransferFailure | null;
}>;

type PollResult =
  | Readonly<{ kind: "inline" | "pending" | "replay" }>
  | Readonly<{ kind: "dispatch"; jobId: string }>
  | Readonly<{ kind: "failed"; error: HttpError }>;

export const maxAttempts = 3;
const dispatchWindowSeconds = 30;

export function interruptedTransferError(): HttpError {
  return new HttpError(503, "Guest transfer was interrupted. Retry the saved destination.", "GUEST_UPGRADE_TRANSFER_INTERRUPTED");
}

function assertMatchingRequest(
  job: TransferJob,
  request: TransferRequest,
  sessionId: string,
): void {
  if (job.guest_session_id !== sessionId || job.guest_secret_hash !== request.sessionSecretHash
      || job.admission !== request.admission) {
    throw new HttpError(401, "Resume the original guest session.", "GUEST_AUTH_INVALID");
  }
  if (job.target_subject !== request.subject) {
    throw createBrowserUpgradeIdentityMismatchError();
  }
  const { selection } = request;
  if (job.existing_workspace_id !== (selection.type === "existing" ? selection.workspaceId : null)
      || job.new_workspace_name !== (selection.type === "create_new" ? selection.name ?? null : null)
      || (selection.type === "existing" && selection.discardDemoOnly === true)
      || job.supports_dropped_entities !== request.capabilities.supportsDroppedEntities) {
    throw new HttpError(409, "Retry the original guest transfer destination and capabilities.", "GUEST_UPGRADE_SELECTION_MISMATCH");
  }
}

async function pollJob(executor: DatabaseExecutor, job: TransferJob): Promise<PollResult> {
  // A worker deletes this row inside the merge transaction. Its uncommitted delete
  // keeps polling nonblocking and makes an interrupted merge eligible again on rollback.
  const result = await executor.query<TransferJob & { expired: boolean }>(
    `SELECT *, expires_at <= now() AS expired FROM auth.guest_transfer_jobs
     WHERE job_id = $1 AND (failure IS NOT NULL OR dispatch_after <= now() OR expires_at <= now())
     FOR UPDATE SKIP LOCKED`,
    [job.job_id],
  );
  const current = result.rows[0];
  if (current === undefined) return { kind: "pending" };
  const { failure } = current;
  if (failure !== null || current.expired || current.attempt >= maxAttempts) {
    await executor.query("DELETE FROM auth.guest_transfer_jobs WHERE job_id = $1", [job.job_id]);
    // Commit the fence before reporting failure. A later explicit retry gets a fresh id.
    return {
      kind: "failed",
      error: failure === null
        ? interruptedTransferError()
        : new HttpError(failure.status, failure.message, failure.code, failure.details),
    };
  }
  const retry = await executor.query<{ job_id: string }>(
    `UPDATE auth.guest_transfer_jobs SET job_id = gen_random_uuid(), attempt = attempt + 1,
       claimed = false, dispatch_after = now() + make_interval(secs => $2)
     WHERE job_id = $1 RETURNING job_id`,
    [job.job_id, dispatchWindowSeconds],
  );
  return { kind: "dispatch", jobId: retry.rows[0].job_id };
}

async function startOrPoll(executor: DatabaseExecutor, request: TransferRequest): Promise<PollResult> {
  const { subject, selection, admission, capabilities } = request;
  await assertSubjectIsNotDeletedInExecutor(executor, subject);
  const session = await loadGuestSessionRecordInExecutor(executor, request, false);
  if (session === null || session.revokedAt !== null) {
    // A bad proof must not wait behind someone else's subject lock.
    const receipt = await executor.query(
      session === null
        ? "SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_session_secret_hash = $1"
        : "SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_session_id = $1",
      [session?.sessionId ?? request.sessionSecretHash],
    );
    if (receipt.rows.length === 0) throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
    return { kind: "replay" };
  }
  assertGuestUpgradeSupportedSession(session, admission);
  const target = await loadCognitoIdentityMappingInExecutor(executor, subject);
  if (target === null) throw createGuestUpgradeAccountRequiredError();
  if (target.userId === session.userId) return { kind: "inline" };
  // Preparation, admission and polling share the guest lifecycle lock. A contender
  // must not consume a failure before the lock owner reads the reservation.
  const lifecycle = await executor.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended('auth.account:' || $1::text, 2::bigint)) AS locked",
    [session.userId],
  );
  await assertGuestOwnerIsNotRetiredInExecutor(executor, session.userId);
  await assertGuestUserIsNotAnAccountInExecutor(executor, session.userId, admission);
  if (!capabilities.guestWorkspaceSyncedAndOutboxDrained) throw createGuestWorkspaceNotDrainedError();

  const existing = await executor.query<TransferJob & { expired: boolean }>(
    "SELECT *, expires_at <= now() AS expired FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [session.userId],
  );
  const job = existing.rows[0];
  if (job === undefined && selection.type === "existing" && selection.discardDemoOnly === true) return { kind: "inline" };
  const rotated = job?.guest_session_id === session.sessionId && job.guest_secret_hash !== request.sessionSecretHash;
  if (!lifecycle.rows[0].locked) {
    if (job !== undefined && !rotated) assertMatchingRequest(job, request, session.sessionId);
    return { kind: "pending" };
  }
  if (job !== undefined) {
    if (job.expired || rotated) {
      // A rotated proof cannot recover or authorize work admitted under the old credential.
      const retired = await executor.query(
        `DELETE FROM auth.guest_transfer_jobs WHERE job_id = (
           SELECT job_id FROM auth.guest_transfer_jobs WHERE job_id = $1
             AND (expires_at <= now() OR EXISTS (
               SELECT 1 FROM auth.guest_sessions WHERE session_id = $2 AND session_secret_hash = $3 AND revoked_at IS NULL
             )) FOR UPDATE SKIP LOCKED
         ) RETURNING job_id`, [job.job_id, session.sessionId, request.sessionSecretHash],
      );
      if (retired.rows.length !== 0) return { kind: "failed", error: interruptedTransferError() };
    }
    assertMatchingRequest(job, request, session.sessionId);
    if (job.target_user_id !== target.userId) {
      const locked = await executor.query(
        "SELECT job_id FROM auth.guest_transfer_jobs WHERE job_id = $1 FOR UPDATE SKIP LOCKED", [job.job_id],
      );
      if (locked.rows.length === 0) return { kind: "pending" };
      if (await resolveCanonicalAccountIdInExecutor(executor, job.target_user_id) !== target.userId) {
        throw createBrowserUpgradeIdentityMismatchError();
      }
      await executor.query("DELETE FROM auth.guest_transfer_jobs WHERE job_id = $1", [job.job_id]);
      return { kind: "failed", error: new HttpError(409,
        "The destination account changed. Prepare the guest transfer again.", "GUEST_UPGRADE_DESTINATION_CHANGED") };
    }
    return pollJob(executor, job);
  }

  // A synchronous merge takes these writer fences exclusively before checking the
  // reservation. Polls of an existing job never need to join that lock queue.
  const fences = await executor.query<{ locked: boolean }>(
    `SELECT pg_try_advisory_xact_lock_shared(hashtextextended('auth.account_writer:' || id, 2::bigint)) AS locked
     FROM unnest($1::text[]) AS ids(id)`, [[session.userId, target.userId].sort()],
  );
  if (fences.rows.some((row) => !row.locked)) return { kind: "pending" };
  const current = await loadGuestSessionRecordInExecutor(executor, request, false);
  if (current === null || current.revokedAt !== null) return { kind: "replay" };
  await applyUserDatabaseScopeInExecutor(executor, { userId: session.userId });
  const workspaceId = await loadSelectedWorkspaceIdInExecutor(executor, session.userId);
  if (workspaceId === null) {
    throw new HttpError(409, "Select a guest workspace and sync before transferring.", "GUEST_UPGRADE_SOURCE_CHANGED");
  }
  if (selection.type === "existing") {
    if (selection.workspaceId === workspaceId) {
      throw new HttpError(409, "Choose a destination other than the guest workspace.", "GUEST_UPGRADE_TARGET_SAME_AS_SOURCE");
    }
    await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: target.userId, workspaceId: selection.workspaceId });
    await loadGuestUpgradeDestinationInExecutor(executor, target.userId, selection.workspaceId, admission);
  }

  const inserted = await executor.query<{ job_id: string }>(
    `INSERT INTO auth.guest_transfer_jobs (
       guest_user_id, guest_session_id, guest_secret_hash, guest_workspace_id,
       target_subject, target_user_id, admission, existing_workspace_id, new_workspace_name,
       supports_dropped_entities, dispatch_after
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + make_interval(secs => $11))
     RETURNING job_id`,
    [session.userId, session.sessionId, request.sessionSecretHash, workspaceId,
      subject, target.userId, admission, selection.type === "existing" ? selection.workspaceId : null,
      selection.type === "create_new" ? selection.name ?? null : null,
      capabilities.supportsDroppedEntities, dispatchWindowSeconds],
  );
  return { kind: "dispatch", jobId: inserted.rows[0].job_id };
}

export function startOrPollGuestTransfer(request: TransferRequest): Promise<PollResult> {
  return unsafeTransactionWithDeadline(Date.now() + 5_000, (executor) => startOrPoll(executor, request));
}
