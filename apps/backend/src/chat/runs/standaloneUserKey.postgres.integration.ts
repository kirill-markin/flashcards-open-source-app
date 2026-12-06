import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import type pg from "pg";
import { loadAiUsageStatus } from "../../aiUsage";
import { withPostgresIntegrationFixture } from "../../testSupport/postgresIntegration";
import type { StandaloneChatFunding } from "../deployment";
import { setOpenAIBaseUrlForTests } from "../openai/client";
import { createAssistantMessageItem, createResponse } from "../openai/loop/loop.testSupport";
import { UserOpenAIApiKey } from "../userOpenAIApiKey";
import { handleChatWorkerEvent } from "../worker";
import { invokeChatWorker } from "../worker/invoke";
import { createStandaloneChatWorker, DEFAULT_STANDALONE_CHAT_WORKER_DEPENDENCIES } from "../worker/standalone";
import { claimChatRun, prepareChatRun, requestChatRunCancellation } from "./lifecycleService";
import { getRecoveredChatSessionSnapshot } from "./readService";
import { leaseStandaloneChatRunDispatches } from "./standaloneDispatch";

async function waitForBlockedQuery(pool: pg.Pool, blockerPid: number, queryPrefix: string): Promise<number> {
  const deadline = Date.now() + 3_000;
  do {
    const { rows } = await pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE $2`,
      [blockerPid, queryPrefix],
    );
    if (rows[0] !== undefined) return rows[0].pid;
    await setTimeout(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out observing the blocked chat query: ${queryPrefix}`);
}

test("standalone chat keeps retry identity and uses the original funding path", { timeout: 20_000 }, async () => {
  await withPostgresIntegrationFixture(async ({ userId, workspaceId, ownerPool }) => {
    const key = new UserOpenAIApiKey(`sk-personal-postgres-${randomUUID()}`);
    const sessions = Array.from({ length: 9 }, () => randomUUID());
    const requests: string[] = [];
    const baseURL = "http://127.0.0.1:49152/v1";
    const originalFetch = globalThis.fetch;
    const originalFundingMode = process.env.NIBOMO_AI_PROVIDER;
    const operatorKey = process.env.OPENAI_API_KEY;
    setOpenAIBaseUrlForTests(baseURL);
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      assert.equal(url, `${baseURL}/responses`, "only the fake provider is allowed");
      const authorization = new Headers(init?.headers).get("authorization");
      const credentials = authorization === `Bearer ${key.revealRawValue()}` ? "personal" : "operator";
      if (credentials === "operator") {
        assert.equal(authorization, "Bearer sk-synthetic-postgres-integration");
      }
      const body = JSON.parse(String(init?.body)) as { stream?: boolean };
      const answer = body.stream === true ? "Synthetic response." : '{"suggestions":[]}';
      const message = createAssistantMessageItem(answer);
      const response = {
        ...createResponse([message], answer),
        usage: {
          input_tokens: 1, input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2,
        },
      };
      if (body.stream !== true) {
        assert.equal(credentials, "operator", "personal turns never use the shared key for suggestions");
        return Response.json(response);
      }
      requests.push(credentials);
      const deltaPart = { type: "output_text", text: "", annotations: [] };
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
        { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: message.id, part: deltaPart },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: message.id, delta: "Synthetic response.", logprobs: [] },
        { type: "response.output_item.done", output_index: 0, item: message },
        { type: "response.completed", response },
      ];
      return new Response(events.map((event, index) =>
        `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
    };

    const prepare = (sessionId: string, requestId: string, funding: StandaloneChatFunding) => prepareChatRun(
      userId, workspaceId, sessionId, [{ type: "text", text: "Explain diffusion." }], requestId, "UTC", null,
      true, null, null, null, async () => undefined, null, undefined, undefined, funding,
    );
    const runStatus = async (runId: string) => (await ownerPool.query<{ status: string }>(
      "SELECT status FROM ai.chat_runs WHERE run_id = $1", [runId],
    )).rows[0].status;
    const stale = async (runId: string) => {
      await ownerPool.query(
        "UPDATE ai.chat_sessions SET active_run_heartbeat_at = now() - interval '5 minutes' WHERE active_run_id = $1", [runId],
      );
      await ownerPool.query(
        "UPDATE ai.chat_runs SET worker_heartbeat_at = now() - interval '5 minutes' WHERE run_id = $1 AND status = 'running'", [runId],
      );
    };

    try {
      const requestId = randomUUID();
      const pending = await prepare(sessions[0], requestId, "user-key");
      assert.equal(pending.shouldInvokeWorker, true);
      assert.deepEqual(await leaseStandaloneChatRunDispatches("operator-only", 60_000, 10), []);
      assert.equal((await getRecoveredChatSessionSnapshot(userId, workspaceId, pending.sessionId)).activeRunId, pending.runId);
      await assert.rejects(prepare(pending.sessionId, requestId, "operator"), { code: "CHAT_RUN_FUNDING_MISMATCH" });
      const replay = await prepare(pending.sessionId, requestId, "user-key");
      assert.equal(replay.runId, pending.runId);
      assert.equal(replay.deduplicated, true);
      assert.equal(replay.shouldInvokeWorker, true);

      const payload = {
        userId, workspaceId, runId: replay.runId, sessionId: replay.sessionId, chatRequestId: requestId,
        initiatingAuthIsSignedIn: true, userOpenAIApiKey: key,
      };
      await Promise.all([invokeChatWorker(payload), invokeChatWorker(payload)]);
      const deadline = Date.now() + 5_000;
      while (await runStatus(replay.runId) !== "completed" && Date.now() < deadline) {
        await setTimeout(30);
      }
      assert.equal(await runStatus(replay.runId), "completed");
      assert.equal((await prepare(pending.sessionId, requestId, "operator")).shouldInvokeWorker, false);
      assert.deepEqual(requests, ["personal"]);
      assert.equal((await loadAiUsageStatus(userId, "account", new Date())).usage.usedMessages, 0);

      const operatorRequestId = randomUUID();
      const operator = await prepare(sessions[1], operatorRequestId, "operator");
      await assert.rejects(prepare(operator.sessionId, operatorRequestId, "user-key"), { code: "CHAT_RUN_FUNDING_MISMATCH" });
      assert.equal(await claimChatRun(userId, workspaceId, operator.runId, "standalone_user_key"), null);
      const worker = createStandaloneChatWorker({
        workerId: "operator-only", concurrency: 1, pollIntervalMs: 100, leaseDurationMs: 60_000,
        maxAttempts: 2, recoveryIntervalMs: 1_000, runTimeoutMs: 900_000, shutdownGraceMs: 0,
      }, { ...DEFAULT_STANDALONE_CHAT_WORKER_DEPENDENCIES, handleEvent: handleChatWorkerEvent, log: () => undefined });
      await Promise.all(await worker.pollOnce());
      assert.equal(await runStatus(operator.runId), "completed");
      assert.deepEqual(requests, ["personal", "operator"]);
      assert.equal((await loadAiUsageStatus(userId, "account", new Date())).usage.usedMessages, 1);

      const startedRequestId = randomUUID();
      const started = await prepare(sessions[2], startedRequestId, "user-key");
      assert.ok(await claimChatRun(userId, workspaceId, started.runId, "standalone_user_key"));
      await stale(started.runId);
      assert.equal((await prepare(started.sessionId, startedRequestId, "user-key")).shouldInvokeWorker, false);
      assert.equal(await claimChatRun(userId, workspaceId, started.runId, "standalone_user_key"), null);
      assert.equal((await getRecoveredChatSessionSnapshot(userId, workspaceId, started.sessionId)).runState, "interrupted");

      const stopped = await prepare(sessions[3], randomUUID(), "user-key");
      assert.equal((await requestChatRunCancellation(userId, workspaceId, stopped.sessionId, stopped.runId)).stopped, true);
      assert.equal(await runStatus(stopped.runId), "cancelled");
      const expiredOnReconnect = await prepare(sessions[4], randomUUID(), "user-key");
      await stale(expiredOnReconnect.runId);
      assert.equal(
        (await getRecoveredChatSessionSnapshot(userId, workspaceId, expiredOnReconnect.sessionId)).runState,
        "interrupted",
      );

      const expiredOnRetry = await prepare(sessions[5], randomUUID(), "user-key");
      await stale(expiredOnRetry.runId);
      const blocker = await ownerPool.connect();
      const pendingOperations: Array<Promise<unknown>> = [];
      try {
        await blocker.query("BEGIN");
        const { rows: [{ pid: blockerPid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await blocker.query("SELECT run_id FROM ai.chat_runs WHERE run_id = $1 FOR UPDATE", [expiredOnRetry.runId]);
        const retry = prepare(expiredOnRetry.sessionId, expiredOnRetry.clientRequestId, "user-key");
        pendingOperations.push(retry);
        void retry.catch(() => undefined);
        const retryPid = await waitForBlockedQuery(ownerPool, blockerPid, "%FROM ai.chat_runs%FOR UPDATE%");
        const claim = claimChatRun(userId, workspaceId, expiredOnRetry.runId, "standalone_user_key");
        pendingOperations.push(claim);
        void claim.catch(() => undefined);
        await waitForBlockedQuery(ownerPool, retryPid, "%FOR UPDATE OF chat_sessions%");
        await blocker.query("COMMIT");
        const lateRetry = await retry;
        assert.equal(lateRetry.runId, expiredOnRetry.runId);
        assert.equal(lateRetry.runState, "interrupted");
        assert.equal(lateRetry.shouldInvokeWorker, false);
        assert.equal(await claim, null);
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
        await Promise.allSettled(pendingOperations);
      }

      const expiredOnClaim = await prepare(sessions[6], randomUUID(), "user-key");
      await stale(expiredOnClaim.runId);
      assert.equal(await claimChatRun(userId, workspaceId, expiredOnClaim.runId, "standalone_user_key"), null);
      assert.equal(await runStatus(expiredOnClaim.runId), "interrupted");

      const disabled = await prepare(sessions[7], randomUUID(), "operator");
      const personalOnly = await prepare(sessions[8], randomUUID(), "operator");
      await stale(disabled.runId);
      await stale(personalOnly.runId);
      assert.equal((await getRecoveredChatSessionSnapshot(userId, workspaceId, disabled.sessionId)).runState, "running");
      await assert.rejects(prepare(disabled.sessionId, disabled.clientRequestId, "user-key"), { code: "CHAT_RUN_FUNDING_MISMATCH" });

      delete process.env.OPENAI_API_KEY;
      process.env.NIBOMO_AI_PROVIDER = "none";
      assert.equal((await getRecoveredChatSessionSnapshot(userId, workspaceId, disabled.sessionId)).runState, "interrupted");
      process.env.NIBOMO_AI_PROVIDER = "user-key";
      const unavailableOperatorRetry = await prepare(personalOnly.sessionId, personalOnly.clientRequestId, "user-key");
      assert.equal(unavailableOperatorRetry.runId, personalOnly.runId);
      assert.equal(unavailableOperatorRetry.runState, "interrupted");
      assert.equal(unavailableOperatorRetry.shouldInvokeWorker, false);
      assert.deepEqual(requests, ["personal", "operator"]);

      const runRows = await ownerPool.query<{ run: string }>(
        "SELECT to_jsonb(chat_runs)::text AS run FROM ai.chat_runs WHERE session_id = ANY ($1::uuid[])",
        [sessions],
      );
      assert.ok(runRows.rows.every((row) => !row.run.includes(key.revealRawValue())));
      assert.equal((await ownerPool.query<{ relation: string | null }>(
        "SELECT to_regclass('ai.chat_run_dispatch_credentials') AS relation",
      )).rows[0].relation, null);
    } finally {
      if (originalFundingMode === undefined) delete process.env.NIBOMO_AI_PROVIDER;
      else process.env.NIBOMO_AI_PROVIDER = originalFundingMode;
      if (operatorKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = operatorKey;
      globalThis.fetch = originalFetch;
      setOpenAIBaseUrlForTests(null);
      await ownerPool.query("DELETE FROM ai.chat_sessions WHERE session_id = ANY($1::uuid[])", [sessions]);
    }
  });
});
