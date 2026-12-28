import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { getSessionCsrfToken } from "../../auth/requestSecurity";
import { createApp } from "../../server/app";
import { browserGuestCookieName } from "../browser/cookie";
import { createBrowserGuestSession } from "../browser/session";
import { createGuestSession } from "../index";
import { origin, signIn, waitForRow } from "./routeTestSupport";

const pending = { status: "pending", retryAfterMs: 2000 };
const capabilities = { guestWorkspaceSyncedAndOutboxDrained: true, supportsDroppedEntities: true };

test("native and browser guest completion poll through the merge lock and replay after cleanup", { timeout: 30_000 }, async (t) => {
  assert.ok(process.env.TEST_DATABASE_ADMIN_URL);
  assert.equal(process.env.NIBOMO_DEPLOYMENT, "standalone");
  assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
  const owner = new pg.Pool({ connectionString: process.env.TEST_DATABASE_ADMIN_URL });
  const subject = randomUUID();
  const users: string[] = [];
  const workspaces: string[] = [];
  t.after(async () => {
    try {
      await owner.query("DELETE FROM auth.local_identities WHERE subject = $1", [subject]);
      await owner.query("DELETE FROM auth.guest_upgrade_history WHERE source_guest_user_id = ANY($1)", [users]);
      await owner.query("DELETE FROM org.workspaces WHERE workspace_id = ANY($1)", [workspaces]);
      await owner.query("DELETE FROM org.user_settings WHERE user_id = ANY($1)", [users]);
    } finally { await owner.end(); }
  });
  const token = await signIn(t, owner, subject);
  const app = createApp("/v1");
  const target = await createGuestSession(null, null);
  const { workspaceId } = target;
  users.push(target.userId);
  workspaces.push(workspaceId);
  const selection = { type: "existing", workspaceId };
  const bound = (action: string, data: object) => app.request(`/v1/guest-auth/upgrade/${action}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ guestToken: target.guestToken, ...data }),
  });
  assert.deepEqual(await (await bound("prepare", {})).json(), { mode: "bound" });
  const legacyBound = await bound("complete", { selection });
  assert.equal(legacyBound.status, 200);
  const optedInBound = await bound("complete", { selection, ...capabilities, supportsBackgroundTransfer: true });
  assert.equal(optedInBound.status, 200);
  assert.deepEqual(await optedInBound.json(), await legacyBound.json());
  for (const admission of ["native", "browser"] as const) {
    const browser = admission === "browser";
    const issueGuest = () => browser
      ? createBrowserGuestSession(randomBytes(32).toString("hex"), null)
      : createGuestSession("android", null);
    const guest = await issueGuest();
    users.push(guest.userId);
    workspaces.push(guest.workspaceId);
    const guestCookie = `${browserGuestCookieName}=${guest.guestToken}`;
    const cookie = `session=${token}; ${guestCookie}`;
    const reuse = (csrfToken: string) => app.request("/v1/guest-auth/browser/session", {
      method: "POST", headers: { origin, cookie: guestCookie, "x-csrf-token": csrfToken },
    });
    const reload = () => createApp("/v1").request("/v1/guest-auth/browser/session", { headers: { origin, cookie } });
    const probe = async () => {
      const response = await reload();
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get("cache-control"), "no-store");
      return await response.json() as {
        registeredSession: { csrfToken: string };
        guestSession: { csrfToken: string; status: string; userId: string; sessionId: string; workspaceId: string | null; replayOnly?: boolean };
      };
    };
    const before = browser ? await probe() : null;
    if (before !== null) {
      assert.equal(before.guestSession.status, "active");
      const resumed = await reuse(before.guestSession.csrfToken);
      assert.equal(resumed.status, 200, await resumed.clone().text());
      assert.ok(resumed.headers.get("set-cookie")?.startsWith(`${guestCookie};`));
    }
    const headers: Record<string, string> = before === null
      ? { authorization: `Bearer ${token}` }
      : { origin, cookie, "x-csrf-token": before.registeredSession.csrfToken };
    const path = browser ? "/v1/guest-auth/browser/upgrade" : "/v1/guest-auth/upgrade";
    const proof = browser ? {} : { guestToken: guest.guestToken };
    const body = { ...proof, selection, ...capabilities, supportsBackgroundTransfer: true };
    const post = (action: string, data: object, auth: Record<string, string>) => app.request(`${path}/${action}`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(data),
    });
    const complete = () => post("complete", body, headers);
    const expectPending = async () => {
      const started = performance.now();
      const response = await complete();
      assert.equal(response.status, 202, await response.clone().text());
      assert.deepEqual(await response.json(), pending);
      t.diagnostic(`${admission} pending in ${Math.round(performance.now() - started)} ms`);
    };
    for (const invalid of [null, 1, "true"]) {
      assert.equal((await post("complete", { ...body, supportsBackgroundTransfer: invalid }, headers)).status, 400);
    }
    for (const name of ["  ", "a\0b"]) {
      const refused = await post("complete", { ...body, selection: { type: "create_new", name } }, headers);
      assert.equal(refused.status, 400);
    }
    assert.equal((await post("complete", body, browser ? { origin, cookie } : {})).status, browser ? 403 : 401);
    if (browser) {
      assert.equal((await post("complete", body, { ...headers, origin: "https://other.example.test" })).status, 403);
      assert.equal((await post("complete", { ...body, guestToken: guest.guestToken }, headers)).status, 400);
    }
    const prepared = await post("prepare", { ...proof, guestWorkspaceSyncedAndOutboxDrained: true }, headers);
    assert.equal(prepared.status, 200, await prepared.clone().text());
    assert.deepEqual(await prepared.json(), { mode: "merge_required" });

    const blocker = await owner.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
      await blocker.query("SELECT auth.lock_account_lifecycle($1)", [target.userId]);
      await expectPending();
      assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [guest.userId])).rowCount, 0);
      await blocker.query("ROLLBACK");
      await blocker.query("BEGIN");
      await blocker.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
      // The worker reaches this lock after acquiring both account fences and the guest settings row.
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 1::bigint))", [guest.workspaceId]);
      const pid = (await blocker.query("SELECT pg_backend_pid()::text AS pid")).rows[0].pid;
      await expectPending();
      await waitForRow(owner, "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND usename = 'backend_app'", pid);
      await expectPending();
      if (before !== null) {
        const started = performance.now();
        assert.equal(before.guestSession.workspaceId, guest.workspaceId);
        assert.deepEqual(await probe(), before);
        t.diagnostic(`browser reload under lock in ${Math.round(performance.now() - started)} ms`);
        const refused = await reuse(before.guestSession.csrfToken);
        assert.equal(refused.status, 409);
        assert.equal((await refused.json() as { code: string }).code, "ACCOUNT_SCOPE_CHANGED");
        assert.equal(refused.headers.get("set-cookie"), null);
      } else {
        const session = { origin, cookie: `session=${token}` };
        assert.equal((await post("complete", body, session)).status, 403);
        const invalid = await post("complete", body, { ...session, "x-csrf-token": "invalid" });
        assert.equal(invalid.status, 403);
        assert.equal((await invalid.json() as { code: string }).code, "SESSION_CSRF_TOKEN_INVALID");
        const valid = { ...session, "x-csrf-token": await getSessionCsrfToken(token) };
        assert.equal((await post("complete", body, { ...valid, origin: "https://other.example.test" })).status, 403);
        const accepted = await post("complete", body, valid);
        assert.equal(accepted.status, 202);
        assert.deepEqual(await accepted.json(), pending);
      }
      const hash = createHash("sha256").update(subject).digest("hex");
      await owner.query("INSERT INTO auth.principal_session_fences VALUES ($1, $2)", [hash, Math.floor(Date.now() / 1000) + 60]);
      try {
        const refused = await complete();
        assert.equal(refused.status, 401);
        assert.equal((await refused.json() as { code: string }).code, "SESSION_REVOKED");
        if (browser) assert.equal((await reload()).status, 401);
      } finally {
        await owner.query("DELETE FROM auth.principal_session_fences WHERE subject_sha256 = $1", [hash]);
      }
      await expectPending();
      await blocker.query("DELETE FROM org.workspace_memberships WHERE workspace_id = $1 AND user_id = $2", [workspaceId, target.userId]);
      await blocker.query("COMMIT");
    } finally { blocker.release(true); }

    await waitForRow(owner, "SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1 AND failure IS NOT NULL", guest.userId);
    const failure = await complete();
    assert.equal(failure.status, 404, await failure.clone().text());
    const error = await failure.json() as { code: string; details?: { guestUpgradeDestinationUnavailable: boolean } };
    assert.equal(error.code, "WORKSPACE_NOT_FOUND");
    assert.equal(error.details?.guestUpgradeDestinationUnavailable, browser ? undefined : true);
    assert.equal((await owner.query("SELECT 1 FROM auth.guest_transfer_jobs WHERE guest_user_id = $1", [guest.userId])).rowCount, 0);
    await owner.query("INSERT INTO org.workspace_memberships(workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [workspaceId, target.userId]);
    await expectPending();
    await waitForRow(owner, "SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", guest.userId);
    if (before !== null) {
      const { guestSession } = await probe();
      assert.equal(guestSession.status, "pending_upgrade");
      assert.equal(guestSession.sessionId, before.guestSession.sessionId);
      assert.equal(guestSession.userId, guest.userId);
      assert.equal(guestSession.workspaceId, null);
      assert.equal(guestSession.replayOnly, true);
    }
    const conflict = await post("complete", { ...body, selection: { type: "create_new" } }, headers);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json() as { code: string }).code, "GUEST_UPGRADE_SELECTION_MISMATCH");
    const completed = await complete();
    assert.equal(completed.status, 200, await completed.clone().text());
    const result = await completed.json() as { workspace: { workspaceId: string } };
    assert.deepEqual(Object.keys(result), ["workspace"]);
    assert.equal(result.workspace.workspaceId, workspaceId);
    assert.deepEqual(await (await complete()).json(), result);
    const newSource = async () => {
      const source = await issueGuest();
      users.push(source.userId);
      workspaces.push(source.workspaceId);
      const auth = browser
        ? { ...headers, cookie: `session=${token}; ${browserGuestCookieName}=${source.guestToken}` }
        : headers;
      const send = (data: object) => post("complete", {
        ...data, ...(browser ? {} : { guestToken: source.guestToken }),
      }, auth);
      return { userId: source.userId, send };
    };
    for (const flag of [undefined, false]) {
      const { send } = await newSource();
      const response = await send({
        selection, supportsBackgroundTransfer: flag,
        ...(browser || flag === false ? capabilities : {}),
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), result);
    }
    for (const supportsBackgroundTransfer of [false, true]) {
      const { userId, send } = await newSource();
      const name = "学".repeat(342);
      const request = { ...capabilities, selection: { type: "create_new", name }, supportsBackgroundTransfer: true };
      const first = await send({ ...request, supportsBackgroundTransfer });
      if (supportsBackgroundTransfer) {
        assert.equal(first.status, 202, await first.clone().text());
        await waitForRow(owner, "SELECT 1 FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1", userId);
      }
      const completed = supportsBackgroundTransfer ? await send(request) : first;
      assert.equal(completed.status, 200, await completed.clone().text());
      const created = await completed.json() as { workspace: { workspaceId: string; name: string } };
      workspaces.push(created.workspace.workspaceId);
      assert.equal(created.workspace.name, name);
      const replay = await send(request);
      assert.equal(replay.status, 200, await replay.clone().text());
      assert.deepEqual(await replay.json(), created);
      const receipts = await owner.query(
        `SELECT w.workspace_id, w.name FROM auth.guest_upgrade_history h
         JOIN org.workspaces w ON w.workspace_id = h.target_workspace_id
         WHERE h.source_guest_user_id = $1`, [userId],
      );
      assert.deepEqual(receipts.rows, [{ workspace_id: created.workspace.workspaceId, name }]);
    }
  }
});
