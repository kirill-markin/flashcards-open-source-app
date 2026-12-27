import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { getRequestListener } from "@hono/node-server";
import pg from "pg";
import { resetAuthConfigForTests } from "../../auth/config";
import { ensureCognitoUserProfile, ensureUserProfile } from "../../auth/ensureUser";
import { enqueueGeneratedMediaPromotionJob } from "../../chat/cardImages/promotion/jobs";
import { executeToolCalls } from "../../chat/openai/loop/modelCall";
import { runOneToolCall } from "../../chat/openai/tools/toolExecutor";
import { assertActiveChatRunClaimWithExecutor, InactiveChatRunClaimError } from "../../chat/runs/claimFence";
import {
  claimChatRun,
  interruptPreparedChatRun,
  prepareChatRun,
  requestChatRunCancellation,
  requestChatRunCancellationWithExecutor,
} from "../../chat/runs/lifecycleService";
import {
  getChatRunSnapshot,
  getRecoveredChatSession,
  getRecoveredChatSessionSnapshot,
} from "../../chat/runs/readService";
import type { ChatSessionSnapshot } from "../../chat/store";
import { createRoutesWithHttpErrorJson } from "../../chat/tests/routes/testSupport";
import {
  finishChatAttachmentDerivativesWithExecutor,
  insertChatAttachmentFileWithExecutor,
  insertChatDerivedFileWithExecutor,
} from "../../chatFiles/repository";
import { buildChatFileS3Key } from "../../chatFiles/storage";
import { runDatabaseOperationsWithPerCallCap, transactionWithWorkspaceScope, type WorkspaceDatabaseScope } from "../../database";
import { authenticateGuestSession, createGuestSession } from "../../guestAuth";
import { buildMediaBlobStorageKey, buildMediaUploadStagingStorageKey } from "../../mediaAssets/storageKeys";
import { createChatRoutes } from "../../routes/chat";
import { updateAccountPreferences } from "../../routes/system/account/accountPreferences";
import { parseAccountPreferencesInput } from "../../routes/system/support";
import { ensureAIChatSyncReplica } from "../../sync/identity/aiChatIdentity";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import { createWorkspaceForUser } from "../../workspaces";
import { lockWorkspaceAccessLifecycleInExecutor } from "../../workspaces/accessLocks";
import type { AnkiImportRequest, AnkiWriteRequest } from "../ankiImport/contract";
import { chatFileApkgMediaType } from "../contract";
import { createChatSandboxBridges } from "./capability";
import { ChatSandboxSqlBridgeClient } from "./sandboxClient";

type SqlExecute = Readonly<{ sql: string; batchKey?: string; workspaceId?: string }>;
type KeyedExecute = SqlExecute & Readonly<{ batchKey: string }>;
type CardRow = Readonly<{ card_id: string; back_text: string; last_operation_id: string }>;

async function claimRun(
  scope: WorkspaceDatabaseScope & Readonly<{ guestToken?: string }>,
  sessionId: string | undefined,
) {
  const guest = scope.guestToken === undefined ? undefined : await authenticateGuestSession(scope.guestToken);
  const prepared = await prepareChatRun(
    scope.userId,
    scope.workspaceId,
    sessionId,
    [{ type: "text", text: "Continue the import." }],
    randomUUID(),
    "UTC",
    null,
    guest === undefined,
    guest === undefined ? "web" : guest.platform,
    null,
    null,
    async () => undefined,
    null,
    undefined,
    guest,
  );
  const claim = await claimChatRun(scope.userId, scope.workspaceId, prepared.runId);
  assert.ok(claim);
  return claim;
}

async function createSandboxClient(claim: Awaited<ReturnType<typeof claimRun>>): Promise<ChatSandboxSqlBridgeClient> {
  const { sqlBridge } = await createChatSandboxBridges(claim, null);
  return new ChatSandboxSqlBridgeClient(sqlBridge, claim.sessionId);
}

async function execute(client: ChatSandboxSqlBridgeClient, args: SqlExecute): Promise<unknown> {
  const output = await client.invokeTool("sql.execute", JSON.stringify(args), AbortSignal.timeout(5_000));
  return JSON.parse(output).data;
}

async function batchStatus(client: ChatSandboxSqlBridgeClient, args: KeyedExecute): Promise<unknown> {
  const output = await client.invokeTool("sql.batchStatus", JSON.stringify(args), AbortSignal.timeout(5_000));
  return JSON.parse(output).data;
}

async function prepareAnkiInspection(
  active: Awaited<ReturnType<typeof claimRun>>,
  attachmentPath: string,
): Promise<Extract<AnkiImportRequest, { operation: "inspect" }>> {
  const attachmentId = randomUUID();
  const collectionId = randomUUID();
  const collectionPath = attachmentPath + ".d/collection.sqlite";
  const collectionSha256 = createHash("sha256").update(collectionId).digest("hex");
  await transactionWithWorkspaceScope(active, async (executor) => {
    await insertChatAttachmentFileWithExecutor(executor, active, {
      fileId: attachmentId,
      sessionId: active.sessionId,
      path: attachmentPath,
      mediaType: chatFileApkgMediaType,
      sizeBytes: 2_048,
      sha256: createHash("sha256").update(attachmentId).digest("hex"),
      s3Key: buildChatFileS3Key(active.sessionId, attachmentId),
    });
    await insertChatDerivedFileWithExecutor(executor, active, {
      fileId: collectionId,
      sessionId: active.sessionId,
      sourceFileId: attachmentId,
      path: collectionPath,
      mediaType: "application/octet-stream",
      sizeBytes: 4_096,
      sha256: collectionSha256,
      s3Key: buildChatFileS3Key(active.sessionId, collectionId),
    });
    await finishChatAttachmentDerivativesWithExecutor(executor, active, attachmentId, null);
  });
  return { collectionPath, collectionSha256, operation: "inspect", hasStudyProgress: false };
}

async function prepareAnkiWrite(
  active: Awaited<ReturnType<typeof claimRun>>,
  client: ChatSandboxSqlBridgeClient,
  frontText: string,
): Promise<AnkiWriteRequest> {
  const inspection = await prepareAnkiInspection(active, "/files/Cities.apkg");
  const inspected = await client.callAnkiImport(inspection, AbortSignal.timeout(5_000));
  assert.deepEqual(JSON.parse(inspected), { ok: true, hasStudyProgress: false, authorizedMode: "fresh", replies: [] });
  return {
    collectionPath: inspection.collectionPath, collectionSha256: inspection.collectionSha256,
    operation: "write", mode: "fresh",
    cards: [{ sourceCardId: 1, frontText, backText: "Madrid", tags: [], suspended: false, schedule: null }],
  };
}

async function waitForDatabaseLockWaiter(owner: pg.Pool, blockerPid: number): Promise<number> {
  const signal = AbortSignal.timeout(5_000);
  for (;;) {
    const { rows } = await owner.query<{ pid: number }>(
      `SELECT pid FROM pg_catalog.pg_stat_activity
       WHERE usename = 'backend_app' AND wait_event_type = 'Lock'
         AND $1 = ANY(pg_catalog.pg_blocking_pids(pid))`,
      [blockerPid],
    );
    if (rows.length === 1) return rows[0].pid;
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
    assert.equal((await ensureUserProfile(userId, null)).preferences.firstCardAdditionOnboardingCompleted, true);
    await updateAccountPreferences(userId, parseAccountPreferencesInput({ firstCardAdditionOnboardingCompleted: false }));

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
      assert.equal((await ensureUserProfile(userId, null)).preferences.firstCardAdditionOnboardingCompleted, false);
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
    await t.test("unkeyed card inserts can target another workspace and still return rows", async () => {
      const sql = "INSERT INTO cards (front_text, back_text) VALUES ('Other workspace?', 'Yes') RETURNING front_text";
      const returnedRows = [{ front_text: "Other workspace?" }];
      assert.partialDeepStrictEqual(await execute(statusClient, { sql, workspaceId: outOfScopeWorkspaceId }), {
        workspaceId: outOfScopeWorkspaceId, statementType: "insert", rows: returnedRows, affectedCount: 1,
      });
      const batch = await execute(statusClient, { sql: sql + "; " + sql, workspaceId: outOfScopeWorkspaceId });
      assert.partialDeepStrictEqual(batch, {
        workspaceId: outOfScopeWorkspaceId,
        statementType: "batch",
        affectedCountTotal: 2,
        statements: [{ rows: returnedRows }, { rows: returnedRows }],
      });
      assert.equal((await ownerPool.query(
        "SELECT 1 FROM content.cards WHERE workspace_id = $1 AND front_text = 'Other workspace?'",
        [outOfScopeWorkspaceId],
      )).rowCount, 3);
    });

    const countReceipts = (receiptScope: WorkspaceDatabaseScope, sessionId: string) => transactionWithWorkspaceScope(
      receiptScope,
      async (executor) => (await executor.query(
        "SELECT 1 FROM ai.chat_sql_batch_receipts WHERE session_id = $1",
        [sessionId],
      )).rowCount,
    );
    const countReceiptsForSession = (sessionId: string) => countReceipts(scope, sessionId);
    assert.equal(await countReceiptsForSession(first.sessionId), 7);
    assert.equal(await countReceipts({ ...scope, workspaceId: outOfScopeWorkspaceId }, first.sessionId), 0);
    assert.equal(await countReceipts({ ...scope, userId: randomUUID() }, first.sessionId), 0);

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
      await waitForDatabaseLockWaiter(ownerPool, rows[0].pid);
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
    assert.equal(await countReceiptsForSession(first.sessionId), 7);

    for (const wait of ["receipt key", "workspace lifecycle", "workspace sync"] as const) {
      await t.test("Stop rejects a batch queued on the " + wait + " before further writes", async () => {
        const active = await claimRun(scope, randomUUID());
        const client = await createSandboxClient(active);
        const stopped = {
          sql: `UPDATE cards SET back_text = 'Stopped waiter' WHERE card_id = '${inserted[0].card_id}'`,
          batchKey: "stopped-waiter",
        };
        const blocker = await ownerPool.connect();
        const writeBlocker = await ownerPool.connect();
        let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
        try {
          await blocker.query("BEGIN");
          const { rows } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          if (wait === "receipt key") {
            await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
              `ai.chat_sql_batch_receipts:${active.sessionId}:${stopped.batchKey}`,
            ]);
          } else if (wait === "workspace lifecycle") {
            await lockWorkspaceAccessLifecycleInExecutor(blocker, userId, workspaceId);
          } else {
            await lockWorkspaceSyncMetadataForHotChangesInExecutor(blocker, workspaceId);
          }

          await writeBlocker.query("BEGIN");
          if (wait === "receipt key") {
            await lockWorkspaceAccessLifecycleInExecutor(writeBlocker, userId, workspaceId);
          } else if (wait === "workspace lifecycle") {
            const replica = await writeBlocker.query(
              "SELECT 1 FROM sync.workspace_replicas WHERE workspace_id = $1 AND actor_key = 'web:chat' FOR UPDATE",
              [workspaceId],
            );
            assert.equal(replica.rowCount, 1);
          } else {
            const card = await writeBlocker.query("SELECT 1 FROM content.cards WHERE card_id = $1 FOR UPDATE",
              [inserted[0].card_id]);
            assert.equal(card.rowCount, 1);
          }
          pending = Promise.allSettled([execute(client, stopped)]);
          await waitForDatabaseLockWaiter(ownerPool, rows[0].pid);
          const stop = await runDatabaseOperationsWithPerCallCap(1_500, () =>
            requestChatRunCancellation(userId, workspaceId, active.sessionId, active.runId));
          assert.equal(stop.stopped, true);
          await blocker.query("ROLLBACK");
          const [result] = await pending;
          assert.equal(result.status, "rejected");
          assert.match(String(result.reason), /HTTP 403.*CHAT_SANDBOX_SQL_RUN_INACTIVE/);
        } finally {
          await blocker.query("ROLLBACK");
          blocker.release();
          await writeBlocker.query("ROLLBACK");
          writeBlocker.release();
          await pending;
        }
        assert.deepEqual(await cards("Identical question?"), edited);
        assert.equal(await countReceiptsForSession(active.sessionId), 0);
      });
    }

    await t.test("the Stop endpoint cancels writes waiting on a receipt, the card guide, or sync", async (stopTests) => {
      const guest = await createGuestSession("ios", null);
      const oldAuthMode = process.env.AUTH_MODE;
      process.env.AUTH_MODE = "cognito";
      resetAuthConfigForTests();
      try {
        for (const [wait, completed, path] of [
          ["receipt", false, "keyed"], ["receipt", true, "keyed"],
          ["card guide", false, "keyed"], ["card guide", true, "keyed"],
          ["card guide", false, "unkeyed single"], ["card guide", true, "unkeyed batch"],
          ["card guide", false, "chat tool single"], ["card guide", false, "chat tool batch"],
          ["card guide", false, "Anki import"], ["sync", false, "Anki replay"],
        ] as const) {
          await stopTests.test(`${path} waiting on ${wait}, guide completed=${completed}`, async () => {
            await updateAccountPreferences(guest.userId, parseAccountPreferencesInput({
              firstCardAdditionOnboardingCompleted: completed,
            }));
            const active = await claimRun(guest, randomUUID());
            const client = await createSandboxClient(active);
            const prompt = "Stop should prevent creation " + randomUUID();
            const countMatchingCards = async (): Promise<number | null> => (await ownerPool.query(
              "SELECT 1 FROM content.cards WHERE workspace_id = $1 AND front_text = $2",
              [guest.workspaceId, prompt],
            )).rowCount;
            const insert = `INSERT INTO cards (front_text, back_text) VALUES ('${prompt}', 'Must roll back')`;
            const queued = {
              sql: path.endsWith("batch") ? insert + "; " + insert : insert,
              batchKey: path === "keyed" ? "stop-queued-card" : undefined,
            };
            const guideState = async () => (await ownerPool.query<{ completed: boolean; last_added_at: Date | null }>(
              "SELECT completed, last_added_at FROM org.card_addition_onboarding WHERE user_id = $1", [guest.userId],
            )).rows[0];
            const anki = path === "Anki import" || path === "Anki replay" ? await prepareAnkiWrite(active, client, prompt) : null;
            const otherInspection = path === "Anki import" ? await prepareAnkiInspection(active, "/files/Countries.apkg") : null;
            if (path === "Anki replay" && anki !== null) {
              const [firstCard] = anki.cards;
              const secondCard = { ...firstCard, sourceCardId: 2, tags: ["cities", "capital"] };
              const invalidCards: Array<[string, AnkiWriteRequest["cards"][number]]> = [
                ["frontText", { ...secondCard, frontText: `${prompt}\u0000?` }],
                ["backText", { ...secondCard, backText: "Mad\u0000rid" }],
                ["tags.1", { ...secondCard, tags: ["cities", "cap\u0000ital"] }],
              ];
              for (const [field, invalidCard] of invalidCards) {
                await assert.rejects(
                  client.callAnkiImport({ ...anki, cards: [firstCard, invalidCard] }, AbortSignal.timeout(5_000)),
                  (error: Error) => {
                    assert.match(error.message, /HTTP 400.*Remove NUL characters.*retry the batch.*CHAT_SANDBOX_ANKI_IMPORT_INVALID/);
                    assert.ok(error.message.includes(`Invalid Anki batch at cards.1.${field}:`), error.message);
                    return true;
                  },
                );
                assert.equal(await countMatchingCards(), 0);
              }
              const corrected = { ...anki, cards: [firstCard, secondCard] };
              const created = JSON.parse(await client.callAnkiImport(corrected, AbortSignal.timeout(5_000))) as {
                ok: boolean;
                cards: Array<{ sourceCardId: number; cardId: string; created: boolean }>;
              };
              assert.partialDeepStrictEqual(created, {
                ok: true, cards: [{ sourceCardId: 1, created: true }, { sourceCardId: 2, created: true }],
              });
              await updateAccountPreferences(guest.userId, parseAccountPreferencesInput({
                firstCardAdditionOnboardingCompleted: false,
              }));
              const replayed = JSON.parse(await client.callAnkiImport(corrected, AbortSignal.timeout(5_000)));
              assert.deepEqual(replayed, { ok: true, cards: created.cards.map((card) => ({ ...card, created: false })) });
            }
            const previousGuide = await guideState();
            assert.equal(previousGuide.completed, completed);

            const blocker = await ownerPool.connect();
            let pending: Promise<PromiseSettledResult<void>[]> | undefined;
            let pendingInspection: Promise<PromiseSettledResult<string>[]> | undefined;
            try {
              await blocker.query("BEGIN");
              const { rows } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
              if (wait === "receipt") {
                await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
                  `ai.chat_sql_batch_receipts:${active.sessionId}:${queued.batchKey}`,
                ]);
              } else if (wait === "sync") {
                await lockWorkspaceSyncMetadataForHotChangesInExecutor(blocker, guest.workspaceId);
              } else {
                assert.equal((await blocker.query(
                  "SELECT 1 FROM org.card_addition_onboarding WHERE user_id = $1 FOR NO KEY UPDATE",
                  [guest.userId],
                )).rowCount, 1);
              }

              const verifyCancellation = async (): Promise<void> => {
                if (anki !== null) {
                  await assert.rejects(client.callAnkiImport(anki, AbortSignal.timeout(5_000)),
                    /HTTP 403.*CHAT_SANDBOX_ANKI_IMPORT_RUN_INACTIVE/);
                } else if (path.startsWith("chat tool")) {
                  const callId = randomUUID();
                  await assert.rejects(executeToolCalls({
                    ...active,
                    functionCalls: [
                      { type: "function_call", call_id: callId, name: "sql_execute", arguments: JSON.stringify({ sql: queued.sql }) },
                      { type: "function_call", call_id: randomUUID(), name: "sql_execute", arguments: JSON.stringify({ sql: insert }) },
                    ],
                    toolStates: new Map(),
                    generatedImageOperationCount: 0,
                    generatedImageEligible: false,
                    keyedSandboxSql: false,
                    signal: undefined,
                    workerDeadlineAtMs: Date.now() + 185_000,
                    generatedImageOperationDeadlineMs: Date.now() + 5_000,
                    userOpenAIApiKey: null,
                    onExecutionPhaseChanged: undefined,
                    shouldStopBeforeNextStep: undefined,
                    onEvent: () => {},
                    runOneToolCall: async (params) => {
                      assert.equal(params.item.call_id, callId, "the next queued tool must not start");
                      return runOneToolCall(params);
                    },
                  }), InactiveChatRunClaimError);
                } else {
                  await assert.rejects(execute(client, queued), /HTTP 403.*CHAT_SANDBOX_SQL_RUN_INACTIVE/);
                }
              };
              pending = Promise.allSettled([verifyCancellation()]);
              const writerPid = await waitForDatabaseLockWaiter(ownerPool, rows[0].pid);
              if (otherInspection !== null) {
                const otherClient = await createSandboxClient(active);
                pendingInspection = Promise.allSettled([otherClient.callAnkiImport(otherInspection, AbortSignal.timeout(5_000))]);
                await waitForDatabaseLockWaiter(ownerPool, writerPid);
              }

              const stop = await runDatabaseOperationsWithPerCallCap(1_500, async () => app.request("http://localhost/chat/stop", {
                method: "POST",
                headers: { Authorization: `Guest ${guest.guestToken}`, "Content-Type": "application/json" },
                body: JSON.stringify({ workspaceId: guest.workspaceId, sessionId: active.sessionId, runId: active.runId }),
              }));
              assert.equal(stop.status, 200);
              assert.equal((await stop.json() as { stopped: boolean }).stopped, true);

              await blocker.query("ROLLBACK");
              const [result] = await pending;
              if (result.status === "rejected") throw result.reason;
              if (pendingInspection !== undefined) {
                const [inspection] = await pendingInspection;
                assert.equal(inspection.status, "rejected");
                assert.match(String(inspection.reason), /HTTP 403.*CHAT_SANDBOX_ANKI_IMPORT_RUN_INACTIVE/);
              }
              assert.equal(await countReceiptsForSession(active.sessionId), 0);
              assert.equal(await countMatchingCards(), path === "Anki replay" ? 2 : 0);
              assert.deepEqual(await guideState(), previousGuide);
              if (path === "Anki import") {
                assert.equal((await ownerPool.query(
                  `SELECT 1 FROM ai.chat_items AS item
                   CROSS JOIN LATERAL jsonb_each(item.payload->'ankiImports') AS receipt
                   WHERE item.session_id = $1 AND item.role = 'user' AND receipt.value->>'mode' IS NOT NULL`,
                  [active.sessionId],
                )).rowCount, 0);
              }
            } finally {
              await blocker.query("ROLLBACK");
              blocker.release();
              await pending;
              await pendingInspection;
            }
          });
        }
      } finally {
        if (oldAuthMode === undefined) delete process.env.AUTH_MODE;
        else process.env.AUTH_MODE = oldAuthMode;
        resetAuthConfigForTests();
        await ownerPool.query("DELETE FROM org.workspaces WHERE workspace_id = $1", [guest.workspaceId]);
        await ownerPool.query("DELETE FROM org.user_settings WHERE user_id = $1", [guest.userId]);
      }
    });

    await t.test("the batch releases sync when another transaction holds the claim", async () => {
      const active = await claimRun(scope, randomUUID());
      const client = await createSandboxClient(active);
      const batch = {
        sql: `UPDATE cards SET back_text = 'Image contention' WHERE card_id = '${inserted[0].card_id}'`,
        batchKey: "image-lock-cycle",
      };
      const cardLocker = await ownerPool.connect();
      let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      let image: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        await cardLocker.query("BEGIN");
        const { rows } = await cardLocker.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid FROM content.cards WHERE card_id = $1 FOR UPDATE",
          [inserted[0].card_id],
        );
        pending = Promise.allSettled([execute(client, batch)]);
        const batchPid = await waitForDatabaseLockWaiter(ownerPool, rows[0].pid);
        image = Promise.allSettled([runDatabaseOperationsWithPerCallCap(4_000, () =>
          transactionWithWorkspaceScope(scope, async (executor) => {
            await assertActiveChatRunClaimWithExecutor(executor, active);
            await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
          }))]);
        await waitForDatabaseLockWaiter(ownerPool, batchPid);
        await cardLocker.query("ROLLBACK");
        const [result] = await pending;
        assert.equal(result.status, "rejected");
        assert.match(String(result.reason), /HTTP 409.*CHAT_SANDBOX_SQL_CLAIM_BUSY/);
        assert.equal((await image)[0].status, "fulfilled");
      } finally {
        await cardLocker.query("ROLLBACK");
        cardLocker.release();
        await pending;
        await image;
      }
      assert.deepEqual(await cards("Identical question?"), edited);
      assert.equal(await countReceiptsForSession(active.sessionId), 0);
    });

    await t.test("image enqueue waits for sync without blocking Stop", async () => {
      const active = await claimRun(scope, randomUUID());
      const client = await createSandboxClient(active);
      const cardId = inserted[0].card_id;
      const batch = {
        sql: `UPDATE cards SET back_text = 'Enqueue contention' WHERE card_id = '${cardId}'`,
        batchKey: "enqueue-lock-order",
      };
      const jobId = randomUUID();
      const operationId = randomUUID();
      const mediaAssetId = randomUUID();
      const sha256 = "e4514fb8fbc32fb38d301d03c556edbf81e27aebbe7039b9eb40e3352ac2147f";
      const replicaId = await ensureAIChatSyncReplica(workspaceId, userId, "web", null);
      const cardLocker = await ownerPool.connect();
      let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      let image: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        await cardLocker.query("BEGIN");
        const { rows } = await cardLocker.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid FROM content.cards WHERE card_id = $1 FOR UPDATE",
          [cardId],
        );
        pending = Promise.allSettled([execute(client, batch)]);
        const batchPid = await waitForDatabaseLockWaiter(ownerPool, rows[0].pid);
        image = Promise.allSettled([enqueueGeneratedMediaPromotionJob({
          ...active,
          jobId,
          operationId,
          cardId,
          targetSide: "front",
          altText: "Generated integration image",
          mediaAssetId,
          replicaId,
          stagingStorageKey: buildMediaUploadStagingStorageKey(workspaceId, mediaAssetId, operationId),
          blobStorageKey: buildMediaBlobStorageKey(sha256),
          sha256,
          mimeType: "image/jpeg",
          sizeBytes: 4096,
          userSuppliedKey: false,
          deadlineAtMs: Date.now() + 5_000,
        })]);
        await waitForDatabaseLockWaiter(ownerPool, batchPid);
        const stop = await runDatabaseOperationsWithPerCallCap(1_500, () =>
          requestChatRunCancellation(userId, workspaceId, active.sessionId, active.runId));
        assert.equal(stop.stopped, true);
      } finally {
        await cardLocker.query("ROLLBACK");
        cardLocker.release();
        await pending;
        await image;
      }
      const [batchResult] = await pending;
      assert.equal(batchResult.status, "rejected");
      assert.match(String(batchResult.reason), /HTTP 403.*CHAT_SANDBOX_SQL_RUN_INACTIVE/);
      const [imageResult] = await image;
      assert.equal(imageResult.status, "rejected");
      assert.ok(imageResult.reason instanceof InactiveChatRunClaimError);
      assert.deepEqual(await cards("Identical question?"), edited);
      assert.equal(await countReceiptsForSession(active.sessionId), 0);
      const job = await ownerPool.query(
        "SELECT 1 FROM content.generated_media_promotion_jobs WHERE job_id = $1",
        [jobId],
      );
      assert.equal(job.rowCount, 0);
    });

    await t.test("healthy session polling returns while the session row is locked", async () => {
      const active = await claimRun(scope, randomUUID());
      const locker = await ownerPool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("SELECT 1 FROM ai.chat_sessions WHERE session_id = $1 FOR UPDATE", [active.sessionId]);
        const [snapshot, session] = await runDatabaseOperationsWithPerCallCap(1_500, () => Promise.all([
          getRecoveredChatSessionSnapshot(userId, workspaceId, active.sessionId),
          getRecoveredChatSession(userId, workspaceId, active.sessionId),
        ]));
        assert.equal(snapshot.runState, "running");
        assert.equal(snapshot.activeRunId, active.runId);
        assert.equal(session.snapshot.activeRunId, active.runId);
        assert.equal(session.latestMessagesPage?.messages.at(-1)?.state, "in_progress");
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
    });

    await t.test("Stop wins while the second mutation waits and the first mutation rolls back", async () => {
      const active = await claimRun(scope, randomUUID());
      const client = await createSandboxClient(active);
      const batch = {
        sql: "INSERT INTO cards (front_text, back_text) VALUES ('Stop during the batch?', 'Must roll back'); "
          + `UPDATE cards SET back_text = 'Must stay unchanged' WHERE card_id = '${inserted[0].card_id}'`,
        batchKey: "stop-during-mutations",
      };
      const readWriteCounts = async () => (await ownerPool.query<{
        sync_changes: number; analytics_facts: number; failed_calls: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM sync.hot_changes WHERE workspace_id = $1) AS sync_changes,
           count(*)::int AS analytics_facts,
           count(*) FILTER (WHERE event_name = 'agent_tool_called'
             AND event_properties->>'tool' = 'sandbox_sql_execute'
             AND event_properties->>'outcome' = 'error'
             AND event_properties->>'error_code' = 'CHAT_SANDBOX_SQL_RUN_INACTIVE')::int AS failed_calls
         FROM analytics.product_events WHERE workspace_id = $1`,
        [workspaceId],
      )).rows[0];
      const before = await readWriteCounts();
      const locker = await ownerPool.connect();
      let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        await locker.query("BEGIN");
        const lock = await locker.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid FROM content.cards WHERE card_id = $1 FOR UPDATE",
          [inserted[0].card_id],
        );
        assert.equal(lock.rowCount, 1);
        pending = Promise.allSettled([execute(client, batch)]);
        await waitForDatabaseLockWaiter(ownerPool, lock.rows[0].pid);
        const stop = await runDatabaseOperationsWithPerCallCap(1_500, () =>
          requestChatRunCancellation(userId, workspaceId, active.sessionId, active.runId));
        assert.equal(stop.stopped, true);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
        await pending;
      }
      assert.ok(pending);
      const [result] = await pending;
      assert.equal(result.status, "rejected");
      assert.match(String(result.reason), /HTTP 403.*CHAT_SANDBOX_SQL_RUN_INACTIVE/);
      assert.deepEqual(await cards("Stop during the batch?"), []);
      assert.deepEqual(await cards("Identical question?"), edited);
      assert.deepEqual(await readWriteCounts(), {
        sync_changes: before.sync_changes,
        analytics_facts: before.analytics_facts + 1,
        failed_calls: before.failed_calls + 1,
      });
      assert.equal((await ownerPool.query(
        "SELECT 1 FROM ai.chat_sql_batch_receipts WHERE session_id = $1 AND batch_key = $2",
        [active.sessionId, batch.batchKey],
      )).rowCount, 0);
    });

    await t.test("stale polling locks and rechecks the heartbeat before recovering", async () => {
      const active = await claimRun(scope, randomUUID());
      const expireHeartbeat = () => ownerPool.query(
        "UPDATE ai.chat_sessions SET active_run_heartbeat_at = NULL WHERE session_id = $1",
        [active.sessionId],
      );
      await expireHeartbeat();
      const locker = await ownerPool.connect();
      let pending: Promise<PromiseSettledResult<ChatSessionSnapshot>[]> | undefined;
      try {
        await locker.query("BEGIN");
        const { rows } = await locker.query<{ pid: number }>(
          "UPDATE ai.chat_sessions SET active_run_heartbeat_at = now() WHERE session_id = $1 RETURNING pg_backend_pid() AS pid",
          [active.sessionId],
        );
        pending = Promise.allSettled([getRecoveredChatSessionSnapshot(userId, workspaceId, active.sessionId)]);
        await waitForDatabaseLockWaiter(ownerPool, rows[0].pid);
        await locker.query("COMMIT");
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
        await pending;
      }
      assert.ok(pending);
      const [refreshed] = await pending;
      assert.equal(refreshed.status, "fulfilled");
      assert.equal(refreshed.value.runState, "running");
      assert.equal(refreshed.value.activeRunId, active.runId);

      await expireHeartbeat();
      const recovered = await getRecoveredChatSessionSnapshot(userId, workspaceId, active.sessionId);
      assert.equal(recovered.runState, "interrupted");
      assert.equal(recovered.activeRunId, null);
      assert.equal((await getChatRunSnapshot(userId, workspaceId, active.runId))?.status, "interrupted");
    });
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
