import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { getRequestListener } from "@hono/node-server";
import pg from "pg";
import { ensureCognitoUserProfile } from "../../auth/ensureUser";
import {
  claimChatRun,
  interruptPreparedChatRun,
  prepareChatRun,
  requestChatRunCancellation,
  requestChatRunCancellationWithExecutor,
} from "../../chat/runs/lifecycleService";
import { createRoutesWithHttpErrorJson } from "../../chat/tests/routes/testSupport";
import { runDatabaseOperationsWithPerCallCap, transactionWithWorkspaceScope, type WorkspaceDatabaseScope } from "../../database";
import { createChatRoutes } from "../../routes/chat";
import { createWorkspaceForUser } from "../../workspaces";
import { createChatSandboxBridges } from "./capability";
import { ChatSandboxSqlBridgeClient } from "./sandboxClient";

type KeyedExecute = Readonly<{ sql: string; batchKey: string; workspaceId?: string }>;
type CardRow = Readonly<{ card_id: string; back_text: string; last_operation_id: string }>;

async function claimRun(scope: WorkspaceDatabaseScope, sessionId: string | undefined) {
  const prepared = await prepareChatRun(
    scope.userId,
    scope.workspaceId,
    sessionId,
    [{ type: "text", text: "Continue the import." }],
    randomUUID(),
    "UTC",
    null,
    true,
    "web",
    null,
    null,
    async () => undefined,
  );
  const claim = await claimChatRun(scope.userId, scope.workspaceId, prepared.runId);
  assert.ok(claim);
  return claim;
}

async function createSandboxClient(claim: Awaited<ReturnType<typeof claimRun>>): Promise<ChatSandboxSqlBridgeClient> {
  const { sqlBridge } = await createChatSandboxBridges(claim);
  return new ChatSandboxSqlBridgeClient(sqlBridge, claim.sessionId);
}

async function execute(client: ChatSandboxSqlBridgeClient, args: KeyedExecute): Promise<unknown> {
  const output = await client.invokeTool("sql.execute", JSON.stringify(args), AbortSignal.timeout(5_000));
  return JSON.parse(output).data;
}

async function batchStatus(client: ChatSandboxSqlBridgeClient, args: KeyedExecute): Promise<unknown> {
  const output = await client.invokeTool("sql.batchStatus", JSON.stringify(args), AbortSignal.timeout(5_000));
  return JSON.parse(output).data;
}

async function waitForBatchLockWaiter(owner: pg.Pool, blockerPid: number): Promise<void> {
  const signal = AbortSignal.timeout(5_000);
  for (;;) {
    const { rowCount } = await owner.query(
      `SELECT 1 FROM pg_catalog.pg_stat_activity
       WHERE usename = 'backend_app' AND wait_event = 'advisory'
         AND $1 = ANY(pg_catalog.pg_blocking_pids(pid))`,
      [blockerPid],
    );
    if (rowCount === 1) return;
    await delay(20, undefined, { signal });
  }
}

test("the sandbox route resumes exact keyed writes, checks lost rollback receipts, and fences Stop", {
  timeout: 30_000,
}, async (t) => {
  t.mock.method(SecretsManagerClient.prototype, "send", async (command: GetSecretValueCommand) => {
    assert.equal(command.input.SecretId, "test-chat-sandbox-signing");
    return { SecretString: "test-chat-sandbox-signing-key" };
  });
  const app = createRoutesWithHttpErrorJson();
  app.route("/", createChatRoutes({ allowedOrigins: [] }));
  let dropReply: "committed" | "timed_out" | null = null;
  const server = createServer(getRequestListener(async (request, { outgoing }) => {
    const response = dropReply === "timed_out"
      ? await runDatabaseOperationsWithPerCallCap(1_500, async () => app.fetch(request))
      : await app.fetch(request);
    if (dropReply !== null && response.ok) {
      const body = await response.clone().json();
      if (typeof body === "object" && body !== null && (
        (dropReply === "committed" && "ok" in body && body.ok === true)
        || (dropReply === "timed_out" && "code" in body && body.code === "QUERY_TIME_LIMIT_EXCEEDED")
      )) {
        dropReply = null;
        outgoing.destroy();
      }
    }
    return response;
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const oldApiUrl = process.env.PUBLIC_API_BASE_URL;
  const oldSecretArn = process.env.BACKEND_CHAT_LIVE_AUTH_SECRET_ARN;
  process.env.PUBLIC_API_BASE_URL = `http://127.0.0.1:${address.port}`;
  process.env.BACKEND_CHAT_LIVE_AUTH_SECRET_ARN = "test-chat-sandbox-signing";
  t.after(() => {
    if (oldApiUrl === undefined) delete process.env.PUBLIC_API_BASE_URL;
    else process.env.PUBLIC_API_BASE_URL = oldApiUrl;
    if (oldSecretArn === undefined) delete process.env.BACKEND_CHAT_LIVE_AUTH_SECRET_ARN;
    else process.env.BACKEND_CHAT_LIVE_AUTH_SECRET_ARN = oldSecretArn;
  });

  const ownerDatabaseUrl = process.env.TEST_DATABASE_ADMIN_URL;
  assert.ok(ownerDatabaseUrl, "TEST_DATABASE_ADMIN_URL is required");
  const ownerPool = new pg.Pool({ connectionString: ownerDatabaseUrl, statement_timeout: 5_000 });
  const { userId, selectedWorkspaceId: workspaceId } = await ensureCognitoUserProfile(randomUUID(), null);
  try {
    assert.ok(workspaceId);
    const scope = { userId, workspaceId };
    const cards = async (front: string): Promise<ReadonlyArray<CardRow>> => (await ownerPool.query<CardRow>(
      `SELECT card_id, back_text, last_operation_id FROM content.cards
       WHERE workspace_id = $1 AND front_text = $2 AND deleted_at IS NULL ORDER BY card_id`,
      [workspaceId, front],
    )).rows;
    const first = await claimRun(scope, undefined);
    const initial = await createSandboxClient(first);
    const sourceRow = "('Identical question?', 'Identical answer')";
    const imported = {
      sql: `INSERT INTO cards (front_text, back_text) VALUES ${sourceRow}, ${sourceRow}`,
      batchKey: "import-1:rows-10-11",
    };

    dropReply = "committed";
    await assert.rejects(execute(initial, imported), /may have been applied.*\/work.*same batchKey/);
    assert.equal(dropReply, null, "the response was dropped after the route succeeded");
    const inserted = await cards("Identical question?");
    assert.equal(inserted.length, 2);
    assert.ok(inserted.every((row) => row.back_text === "Identical answer"));
    assert.notEqual(inserted[0].card_id, inserted[1].card_id);

    await interruptPreparedChatRun(userId, workspaceId, first.runId);
    const continued = await claimRun(scope, first.sessionId);
    const resumed = await createSandboxClient(continued);
    const replicaLocker = await ownerPool.connect();
    try {
      await replicaLocker.query("BEGIN");
      const rows = await replicaLocker.query(
        "SELECT 1 FROM sync.workspace_replicas WHERE workspace_id = $1 AND actor_key = 'web:chat' FOR UPDATE",
        [workspaceId],
      );
      assert.equal(rows.rowCount, 1, "the fresh mutation used the normal AI chat replica");
      assert.deepEqual(await execute(resumed, imported), {
        workspaceId, batchKey: imported.batchKey, affectedCount: 2, replayed: true,
      });
      assert.deepEqual(await batchStatus(resumed, imported), {
        workspaceId, batchKey: imported.batchKey, status: "committed", affectedCount: 2,
      });
    } finally {
      await replicaLocker.query("ROLLBACK");
      replicaLocker.release();
    }
    await assert.rejects(execute(initial, imported), /CHAT_SANDBOX_SQL_RUN_INACTIVE/);
    await assert.rejects(batchStatus(initial, imported), /CHAT_SANDBOX_SQL_RUN_INACTIVE/);
    await assert.rejects(batchStatus(resumed, { ...imported, sql: imported.sql + " " }), /CHAT_SANDBOX_SQL_BATCH_KEY_CONFLICT/);
    await assert.rejects(execute(resumed, { ...imported, sql: imported.sql + " " }), /CHAT_SANDBOX_SQL_BATCH_KEY_CONFLICT/);
    assert.deepEqual(await cards("Identical question?"), inserted);

    const edit = {
      sql: `UPDATE cards SET back_text = 'Edited answer' WHERE card_id = '${inserted[0].card_id}'`,
      batchKey: `edit-1:${inserted[0].card_id}`,
    };
    dropReply = "committed";
    await assert.rejects(execute(resumed, edit), /\/work.*same batchKey/);
    const edited = await cards("Identical question?");
    assert.equal(edited[0].card_id, inserted[0].card_id);
    assert.equal(edited[0].back_text, "Edited answer");
    assert.deepEqual(edited[1], inserted[1]);
    await interruptPreparedChatRun(userId, workspaceId, continued.runId);
    const editContinuation = await claimRun(scope, first.sessionId);
    const editor = await createSandboxClient(editContinuation);
    assert.deepEqual(await execute(editor, edit), {
      workspaceId, batchKey: edit.batchKey, affectedCount: 1, replayed: true,
    });
    assert.deepEqual(await cards("Identical question?"), edited, "replay preserves edit operation IDs");

    const sql = "INSERT INTO cards (front_text, back_text) VALUES ('Rollback question?', 'Answer')";
    const rolledBack = { sql, batchKey: "rollback" };
    await assert.rejects(execute(editor, { ...rolledBack, sql: sql + " RETURNING card_id" }),
      /CHAT_SANDBOX_SQL_BATCH_RETURNING_UNSUPPORTED/);
    await assert.rejects(execute(editor, {
      ...rolledBack,
      sql: sql + "; INSERT INTO cards (front_text, back_text) VALUES ('', 'Invalid')",
    }), /statement 2/i);
    assert.deepEqual(await cards("Rollback question?"), []);
    assert.deepEqual(await execute(editor, rolledBack), {
      workspaceId, batchKey: rolledBack.batchKey, affectedCount: 1, replayed: false,
    });

    const identicalSql = "INSERT INTO cards (front_text, back_text) VALUES ('Distinct source keys?', 'Answer')";
    for (const batchKey of ["import-2:row-1", "import-2:row-2"]) {
      const source = { sql: identicalSql, batchKey };
      assert.deepEqual(await execute(editor, source), { workspaceId, batchKey, affectedCount: 1, replayed: false });
      assert.deepEqual(await execute(editor, source), { workspaceId, batchKey, affectedCount: 1, replayed: true });
    }
    assert.equal((await cards("Distinct source keys?")).length, 2);

    const timeoutFront = "Lost deadline reply?";
    const original = {
      sql: `INSERT INTO cards (front_text, back_text) VALUES ('${timeoutFront}', 'A'), ('${timeoutFront}', 'B')`,
      batchKey: "import-3:rows-1-2",
    };
    const timeoutLocker = await ownerPool.connect();
    try {
      await timeoutLocker.query("BEGIN");
      await timeoutLocker.query("SELECT 1 FROM sync.workspace_replicas WHERE workspace_id = $1 AND actor_key = 'web:chat' FOR UPDATE", [workspaceId]);
      dropReply = "timed_out";
      await assert.rejects(execute(editor, original), /may have been applied.*batchStatus/);
      assert.equal(dropReply, null, "the route timed out before its reply was dropped");
    } finally {
      await timeoutLocker.query("ROLLBACK");
      timeoutLocker.release();
    }
    await interruptPreparedChatRun(userId, workspaceId, editContinuation.runId);
    const statusContinuation = await claimRun(scope, first.sessionId);
    const statusClient = await createSandboxClient(statusContinuation);
    await assert.rejects(execute(editor, original), /CHAT_SANDBOX_SQL_RUN_INACTIVE/);
    assert.deepEqual(await batchStatus(statusClient, original), {
      workspaceId, batchKey: original.batchKey, status: "no_receipt",
    });
    assert.deepEqual(await cards(timeoutFront), [], "the receipt check did not run the old SQL");
    for (const [index, answer] of ["A", "B"].entries()) {
      const batchKey = `import-3:row-${index + 1}`;
      assert.deepEqual(await execute(statusClient, {
        sql: `INSERT INTO cards (front_text, back_text) VALUES ('${timeoutFront}', '${answer}')`, batchKey,
      }), { workspaceId, batchKey, affectedCount: 1, replayed: false });
    }
    assert.deepEqual((await cards(timeoutFront)).map((card) => card.back_text).sort(), ["A", "B"]);

    const { workspaceId: outOfScopeWorkspaceId } = await createWorkspaceForUser(userId, "Other workspace");
    await assert.rejects(execute(statusClient, { ...imported, workspaceId: outOfScopeWorkspaceId }),
      /CHAT_SANDBOX_SQL_BATCH_WORKSPACE/);
    await assert.rejects(batchStatus(statusClient, { ...imported, workspaceId: outOfScopeWorkspaceId }),
      /CHAT_SANDBOX_SQL_BATCH_WORKSPACE/);
    const countReceipts = (receiptScope: WorkspaceDatabaseScope) => transactionWithWorkspaceScope(
      receiptScope,
      async (executor) => (await executor.query(
        "SELECT 1 FROM ai.chat_sql_batch_receipts WHERE session_id = $1",
        [first.sessionId],
      )).rowCount,
    );
    assert.equal(await countReceipts(scope), 7);
    assert.equal(await countReceipts({ ...scope, workspaceId: outOfScopeWorkspaceId }), 0);
    assert.equal(await countReceipts({ ...scope, userId: randomUUID() }), 0);

    const otherChat = await claimRun(scope, randomUUID());
    assert.notEqual(otherChat.sessionId, first.sessionId);
    const otherClient = await createSandboxClient(otherChat);
    assert.deepEqual(await execute(otherClient, { ...rolledBack, batchKey: imported.batchKey }), {
      workspaceId, batchKey: imported.batchKey, affectedCount: 1, replayed: false,
    });

    const stopRace = {
      sql: "INSERT INTO cards (front_text, back_text) VALUES ('Stop held the session?', 'Must not be saved')",
      batchKey: "stop-holds-session",
    };
    const raceBlocker = await ownerPool.connect();
    try {
      await raceBlocker.query("BEGIN");
      const { rows } = await raceBlocker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`ai.chat_sql_batch_receipts:${first.sessionId}:${stopRace.batchKey}`],
      );
      const pending = Promise.allSettled([execute(statusClient, stopRace)]);
      await waitForBatchLockWaiter(ownerPool, rows[0].pid);
      await transactionWithWorkspaceScope(scope, async (executor) => {
        // Pause Stop after it locks the session and before it locks the run.
        await executor.query("SELECT 1 FROM ai.chat_sessions WHERE session_id = $1 FOR UPDATE", [first.sessionId]);
        await raceBlocker.query("ROLLBACK");
        const [result] = await pending;
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /HTTP 409.*CHAT_SANDBOX_SQL_CLAIM_BUSY/);
        const stop = await requestChatRunCancellationWithExecutor(executor, scope, first.sessionId, statusContinuation.runId);
        assert.equal(stop.stopped, true);
      });
    } finally {
      await raceBlocker.query("ROLLBACK");
      raceBlocker.release();
    }
    assert.deepEqual(await cards("Stop held the session?"), []);
    assert.equal(await countReceipts(scope), 7);

    const stopped = {
      sql: "INSERT INTO cards (front_text, back_text) VALUES ('Stopped waiter?', 'Must not be saved')",
      batchKey: "stopped-waiter",
    };
    const blocker = await ownerPool.connect();
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await blocker.query("BEGIN");
      const { rows } = await blocker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`ai.chat_sql_batch_receipts:${otherChat.sessionId}:${stopped.batchKey}`],
      );
      pending = Promise.allSettled([execute(otherClient, stopped)]);
      await waitForBatchLockWaiter(ownerPool, rows[0].pid);
      const stop = await requestChatRunCancellation(userId, workspaceId, otherChat.sessionId, otherChat.runId);
      assert.equal(stop.stopped, true);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    assert.ok(pending);
    const [stoppedResult] = await pending;
    assert.equal(stoppedResult.status, "rejected");
    assert.match(String(stoppedResult.reason), /CHAT_SANDBOX_SQL_RUN_INACTIVE/);
    assert.deepEqual(await cards("Stopped waiter?"), []);
    assert.equal((await ownerPool.query(
      "SELECT 1 FROM ai.chat_sql_batch_receipts WHERE session_id = $1 AND batch_key = $2",
      [otherChat.sessionId, stopped.batchKey],
    )).rowCount, 0);
  } finally {
    try {
      await ownerPool.query(
        `DELETE FROM org.workspaces WHERE workspace_id IN (
           SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $1 AND role = 'owner'
         )`,
        [userId],
      );
      await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [userId]);
    } finally {
      await ownerPool.end();
    }
  }
});
