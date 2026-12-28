import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { ensureCognitoUserProfile } from "../../auth/ensureUser";
import { unsafeTransaction } from "../../database/unsafe";
import { prepareGuestUpgradeInExecutor } from "../upgrade";
import { completeGuestUpgrade, createGuestSession, prepareGuestUpgrade } from "../index";
import { createBrowserGuestSession } from "../browser/session";
import { hashGuestToken } from "../shared";
import { completeGuestUpgradeInBackground } from "./index";
import { startOrPollGuestTransfer, type TransferRequest } from "./jobs";
import { reapExpiredGuestTransfers } from "./expiry";
import { runGuestTransfer } from "./worker";

const capabilities = {
  guestWorkspaceSyncedAndOutboxDrained: true,
  requiresGuestWorkspaceSyncedAndOutboxDrained: true,
  supportsDroppedEntities: true,
};
const pending = { status: "pending", retryAfterMs: 2000 };

async function stage(request: TransferRequest): Promise<string> {
  const result = await startOrPollGuestTransfer(request);
  assert.equal(result.kind, "dispatch");
  return result.jobId;
}

async function waitForBlockedBackend(owner: pg.Pool, blocker: pg.PoolClient): Promise<number> {
  const blockerId = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const waiting = await owner.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND usename = 'backend_app'", [blockerId],
    );
    if (waiting.rows.length > 0) return waiting.rows[0].pid;
    await sleep(10);
  }
  throw new Error("Completion did not reach the locked account.");
}

test("guest transfer survives duplicate delivery, interrupted dispatch, refusal and response loss", { timeout: 25_000 }, async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL);
  assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const users: string[] = [];
  const workspaces: string[] = [];
  t.after(async () => {
    try {
      await owner.query("DELETE FROM auth.account_retirements WHERE retired_user_id = ANY($1)", [users]);
      await owner.query("DELETE FROM org.workspaces WHERE workspace_id = ANY($1::uuid[])", [workspaces]);
      await owner.query("DELETE FROM org.user_settings WHERE user_id = ANY($1)", [users]);
    } finally {
      await owner.end();
    }
  });
  const subject = randomUUID();
  const account = await ensureCognitoUserProfile(subject, null);
  const workspaceId = account.selectedWorkspaceId;
  assert.ok(workspaceId);
  users.push(account.userId);
  workspaces.push(workspaceId);
  const selection = { type: "existing", workspaceId } as const;
  const guest = await createGuestSession("ios", null);
  users.push(guest.userId);
  workspaces.push(guest.workspaceId);
  const request: TransferRequest = {
    sessionSecretHash: hashGuestToken(guest.guestToken), subject, selection, capabilities, admission: "native",
  };
  const poll = () => completeGuestUpgradeInBackground(guest.guestToken, subject, selection, capabilities, "native");
  await assert.rejects(completeGuestUpgradeInBackground(guest.guestToken, subject, selection, {
    ...capabilities, guestWorkspaceSyncedAndOutboxDrained: false,
  }, "native"), { code: "GUEST_UPGRADE_GUEST_SYNC_NOT_DRAINED" });
  await assert.rejects(completeGuestUpgradeInBackground(guest.guestToken, subject, selection, capabilities, "browser"),
    { code: "GUEST_AUTH_INVALID" });
  await assert.rejects(completeGuestUpgradeInBackground(guest.guestToken, subject,
    { type: "existing", workspaceId: randomUUID() }, capabilities, "native"),
    { code: "WORKSPACE_NOT_FOUND", details: { guestUpgradeDestinationUnavailable: true } });
  assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [guest.userId])).rowCount, 0);

  const bound = await createGuestSession("android", null);
  users.push(bound.userId);
  workspaces.push(bound.workspaceId);
  const boundSubject = randomUUID();
  const boundRequest = { ...request, sessionSecretHash: hashGuestToken(bound.guestToken) };
  await unsafeTransaction(async (executor) => {
    assert.equal((await prepareGuestUpgradeInExecutor(executor, bound.guestToken, boundSubject, null)).mode, "bound");
    assert.deepEqual(await startOrPollGuestTransfer(boundRequest), { kind: "pending" });
  });
  await assert.rejects(startOrPollGuestTransfer(boundRequest), { code: "GUEST_AUTH_INVALID" });
  assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [bound.userId])).rowCount, 0);
  const result = await completeGuestUpgradeInBackground(bound.guestToken, boundSubject,
    { type: "create_new" }, capabilities, "native");
  assert.ok("workspace" in result);
  assert.equal(result.workspace.workspaceId, bound.workspaceId);

  const otherToken = randomUUID();
  await owner.query(
    "INSERT INTO auth.guest_sessions (session_id, session_secret_hash, user_id, platform) VALUES ($1, $2, $3, 'ios')",
    [randomUUID(), hashGuestToken(otherToken), guest.userId],
  );
  const first = await stage(request);
  const freshSubject = randomUUID();
  for (const token of [guest.guestToken, otherToken]) {
    await assert.rejects(prepareGuestUpgrade(token, freshSubject, null), { code: "GUEST_UPGRADE_TRANSFER_BUSY" });
  }
  await owner.query("DELETE FROM auth.guest_sessions WHERE session_secret_hash = $1", [hashGuestToken(otherToken)]);
  assert.equal((await prepareGuestUpgrade(guest.guestToken, subject, null)).mode, "merge_required");
  await assert.rejects(startOrPollGuestTransfer({ ...request, subject: freshSubject }),
    { code: "GUEST_UPGRADE_ACCOUNT_REQUIRED" });
  await assert.rejects(completeGuestUpgrade(guest.guestToken, boundSubject,
    { type: "existing", workspaceId: bound.workspaceId }, capabilities), { code: "GUEST_UPGRADE_TRANSFER_BUSY" });
  await assert.rejects(startOrPollGuestTransfer({ ...request, subject: boundSubject }), { code: "GUEST_UPGRADE_IDENTITY_MISMATCH" });
  await assert.rejects(startOrPollGuestTransfer({ ...request, capabilities: { ...capabilities, supportsDroppedEntities: false } }),
    { code: "GUEST_UPGRADE_SELECTION_MISMATCH" });
  const expire = (id: string) => owner.query("UPDATE auth.guest_transfer_jobs SET dispatch_after = now() WHERE job_id = $1", [id]);
  await expire(first);
  const second = await stage(request);
  await runGuestTransfer(first);
  assert.notEqual(first, second);
  await owner.query("UPDATE auth.guest_transfer_jobs SET claimed = true WHERE job_id = $1", [second]);
  await expire(second);
  const third = await stage(request);
  await expire(third);
  await unsafeTransaction(async (executor) => {
    // Pause the first poll after taking the guest lock, before reading its reservation.
    await executor.query("SELECT auth.lock_account_lifecycle($1)", [guest.userId]);
    assert.deepEqual(await poll(), pending);
    const remaining = await executor.query("SELECT job_id FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [guest.userId]);
    assert.deepEqual(remaining.rows, [{ job_id: third }]);
  });
  await assert.rejects(poll(), { code: "GUEST_UPGRADE_TRANSFER_INTERRUPTED" });
  assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [guest.userId])).rowCount, 0);
  await runGuestTransfer(third);
  assert.equal((await owner.query("SELECT 1 FROM auth.guest_sessions WHERE user_id = $1", [guest.userId])).rowCount, 1);

  const id = await stage(request);
  assert.notEqual(id, third);
  const blocker = await owner.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT user_id FROM org.user_settings WHERE user_id = $1 FOR NO KEY UPDATE", [account.userId]);
    const interrupted = runGuestTransfer(id);
    await owner.query("SELECT pg_cancel_backend($1)", [await waitForBlockedBackend(owner, blocker)]);
    await interrupted;
    const retry = await stage(request);
    await owner.query("UPDATE auth.guest_transfer_jobs SET dispatch_after = now() + interval '1 second' WHERE job_id = $1", [retry]);
    const worker = runGuestTransfer(retry);
    await waitForBlockedBackend(owner, blocker);
    await sleep(1_050);
    await runGuestTransfer(retry);
    assert.deepEqual(await poll(), pending);
    await assert.rejects(startOrPollGuestTransfer({ ...request, selection: { type: "create_new" } }),
      { code: "GUEST_UPGRADE_SELECTION_MISMATCH" });
    await blocker.query("ROLLBACK");
    await worker;
    await blocker.query("BEGIN");
    await blocker.query("SELECT auth.lock_account_lifecycle($1)", [account.userId]);
    const canceledReplay = poll();
    await owner.query("SELECT pg_cancel_backend($1)", [await waitForBlockedBackend(owner, blocker)]);
    assert.deepEqual(await canceledReplay, pending);
    assert.deepEqual(await poll(), pending);
    await blocker.query("ROLLBACK");
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('auth.cognito_identity:' || $1::text, 2::bigint))", [subject]);
    assert.deepEqual(await poll(), pending);
    await blocker.query("ROLLBACK");

    const legacy = await createGuestSession("ios", null);
    users.push(legacy.userId);
    workspaces.push(legacy.workspaceId);
    await blocker.query("BEGIN");
    await blocker.query("SELECT user_id FROM org.user_settings WHERE user_id = $1 FOR NO KEY UPDATE", [account.userId]);
    const sync = completeGuestUpgrade(legacy.guestToken, subject, selection, capabilities);
    await waitForBlockedBackend(owner, blocker);
    assert.deepEqual(await completeGuestUpgradeInBackground(legacy.guestToken, boundSubject,
      { type: "existing", workspaceId: bound.workspaceId }, capabilities, "native"), pending);
    assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [legacy.userId])).rowCount, 0);
    await blocker.query("ROLLBACK");
    await sync;
    await assert.rejects(completeGuestUpgradeInBackground(legacy.guestToken, boundSubject,
      { type: "existing", workspaceId: bound.workspaceId }, capabilities, "native"), { code: "GUEST_UPGRADE_IDENTITY_MISMATCH" });
  } finally {
    blocker.release(true);
  }
  await runGuestTransfer(id);
  const replay = await poll();
  assert.ok("workspace" in replay);
  assert.equal(replay.workspace.workspaceId, workspaceId);
  assert.equal(replay.outcome, "idempotent_replay");
  assert.deepEqual(await poll(), replay);
  await assert.rejects(completeGuestUpgradeInBackground(guest.guestToken, freshSubject, selection, capabilities, "native"),
    { code: "GUEST_UPGRADE_IDENTITY_MISMATCH" });
  assert.equal((await owner.query("SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", [guest.userId])).rowCount, 1);

  const browser = await createBrowserGuestSession(randomBytes(32).toString("hex"), null);
  users.push(browser.userId);
  workspaces.push(browser.workspaceId);
  const browserRequest: TransferRequest = {
    ...request, admission: "browser", sessionSecretHash: hashGuestToken(browser.guestToken),
  };
  const browserJob = await stage(browserRequest);
  const browserPoll = () => completeGuestUpgradeInBackground(browser.guestToken, subject, selection, capabilities, "browser");
  await owner.query("DELETE FROM org.workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [workspaceId, account.userId]);
  const late = await owner.connect();
  try {
    await late.query("BEGIN");
    await late.query("SELECT user_id FROM org.user_settings WHERE user_id = $1 FOR NO KEY UPDATE", [account.userId]);
    await owner.query("UPDATE auth.guest_transfer_jobs SET dispatch_after = now() + interval '1 second' WHERE job_id = $1", [browserJob]);
    const refused = runGuestTransfer(browserJob);
    await waitForBlockedBackend(owner, late);
    await sleep(1_050);
    assert.deepEqual(await browserPoll(), pending);
    await late.query("ROLLBACK");
    const competingPoll = async (): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const response = await startOrPollGuestTransfer(browserRequest);
        if (response.kind === "failed") {
          assert.equal(response.error.code, "WORKSPACE_NOT_FOUND");
          return;
        }
        assert.equal(response.kind, "pending");
      }
      assert.fail("The late refusal was never reported.");
    };
    await Promise.all([refused, competingPoll()]);
  } finally {
    late.release(true);
  }
  await runGuestTransfer(browserJob);
  await owner.query("INSERT INTO org.workspace_memberships(workspace_id,user_id,role) VALUES ($1,$2,'owner')", [workspaceId, account.userId]);
  assert.deepEqual(await browserPoll(), pending);
  const until = Date.now() + 5_000;
  while ((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [browser.userId])).rowCount !== 0) {
    assert.ok(Date.now() < until, "local worker did not finish");
    await sleep(20);
  }
  const recovered = await browserPoll();
  assert.ok("workspace" in recovered);
  assert.equal(recovered.workspace.workspaceId, workspaceId);

  const key = randomBytes(32).toString("hex");
  const original = await createGuestSession("ios", key);
  users.push(original.userId);
  workspaces.push(original.workspaceId);
  const obsolete = await stage({ ...request, sessionSecretHash: hashGuestToken(original.guestToken) });
  const rotated = await createGuestSession("ios", key);
  assert.equal(rotated.userId, original.userId);
  await runGuestTransfer(obsolete);
  await assert.rejects(completeGuestUpgradeInBackground(original.guestToken, subject, selection, capabilities, "native"),
    { code: "GUEST_AUTH_INVALID" });
  await assert.rejects(completeGuestUpgradeInBackground(rotated.guestToken, subject, selection, capabilities, "native"),
    { code: "GUEST_UPGRADE_TRANSFER_INTERRUPTED" });
  const rotatedRequest = { ...request, sessionSecretHash: hashGuestToken(rotated.guestToken) };
  const expired = await stage(rotatedRequest);
  await owner.query("UPDATE auth.guest_transfer_jobs SET expires_at = now() WHERE job_id = $1", [expired]);
  const locked = await owner.connect();
  try {
    await locked.query("BEGIN");
    await locked.query("SELECT job_id FROM auth.guest_transfer_jobs WHERE job_id = $1 FOR UPDATE", [expired]);
    assert.equal(await reapExpiredGuestTransfers(Date.now() + 2_000), 0);
    await locked.query("ROLLBACK");
    assert.equal(await reapExpiredGuestTransfers(Date.now() + 2_000), 1);
  } finally {
    locked.release(true);
  }
  const combined = await stage(rotatedRequest);
  await owner.query("INSERT INTO auth.account_retirements(retired_user_id, canonical_user_id, retirement_id) VALUES ($1,$2,$3)",
    [account.userId, bound.userId, randomUUID()]);
  await runGuestTransfer(combined);
  await assert.rejects(startOrPollGuestTransfer({ ...rotatedRequest, subject: boundSubject }), { code: "GUEST_UPGRADE_IDENTITY_MISMATCH" });
  await assert.rejects(completeGuestUpgradeInBackground(rotated.guestToken, subject, selection, capabilities, "native"),
    { code: "GUEST_UPGRADE_DESTINATION_CHANGED" });
  const finalJob = await stage({ ...rotatedRequest, selection: { type: "existing", workspaceId: bound.workspaceId } });
  await owner.query("DELETE FROM org.user_settings WHERE user_id = $1", [rotated.userId]);
  await runGuestTransfer(finalJob);
  assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE job_id = $1", [finalJob])).rowCount, 0);
});
