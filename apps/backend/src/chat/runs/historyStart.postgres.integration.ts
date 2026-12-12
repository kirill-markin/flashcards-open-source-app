import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import type pg from "pg";
import { createChatRoutes } from "../../routes/chat";
import { resolveAccessibleChatWorkspaceId } from "../../server/requestContext";
import { withPostgresIntegrationFixture } from "../../testSupport/postgresIntegration";
import type { ChatAcceptedConversationEnvelope, ChatConversationEnvelope } from "../contract";
import { createFreshChatSession } from "../store";
import { createRequestContext, createRoutesWithHttpErrorJson } from "../tests/routes/testSupport";

async function waitForBlockedSend(ownerPool: pg.Pool, blockerPid: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  do {
    const result = await ownerPool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%FROM ai.chat_sessions%FOR UPDATE%'`,
      [blockerPid],
    );
    if (result.rows.length > 0) return;
    await setTimeout(20);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for the opted-in chat send to reach the archive lock");
}

test("chat can send to the exact owned history session and share the archive lock", { timeout: 20_000 }, async () => {
  await withPostgresIntegrationFixture(async ({ userId, workspaceId, ownerPool }) => {
    await withPostgresIntegrationFixture(async (other) => {
      await ownerPool.query(
        `INSERT INTO org.workspace_memberships (workspace_id, user_id, role)
         VALUES ($1, $2, 'owner'), ($3, $4, 'owner')`,
        [workspaceId, other.userId, other.workspaceId, userId],
      );
      const historicalId = await createFreshChatSession(userId, workspaceId, randomUUID(), null);
      const currentId = await createFreshChatSession(userId, workspaceId, randomUUID(), null);
      const foreignId = await createFreshChatSession(other.userId, workspaceId, randomUUID(), null);
      let monthlyMessages: number | null = null;
      const app = createRoutesWithHttpErrorJson();
      app.route("/v1", createChatRoutes({
        allowedOrigins: [],
        loadRequestContextFromRequestFn: async () => ({
          requestAuthInputs: {} as never,
          requestContext: { ...createRequestContext(), userId, subjectUserId: userId, selectedWorkspaceId: workspaceId },
        }),
        resolveAccessibleChatWorkspaceIdFn: resolveAccessibleChatWorkspaceId,
        resolveAiUsageAllowanceForEnforcementFn: async () => ({ tier: "free", accountKind: "account", monthlyMessages }),
        recordAiMessageSentAnalyticsFn: async () => {},
        recordAiLimitReachedAnalyticsFn: async () => {},
        reportHeavyAiUsageWeightedTokensFn: async () => {},
        invokeChatWorkerFn: async () => {},
        createChatLiveStreamEnvelopeFn: async (_userId, _workspaceId, sessionId, runId) => ({
          url: "http://localhost/chat-live",
          authorization: `Live ${sessionId}/${runId}`,
          expiresAt: Date.now() + 60_000,
        }),
      }));
      const send = (payload: Readonly<{
        sessionId?: string;
        clientRequestId?: string;
        workspaceId?: string;
        allowNonCurrentSession?: boolean | string;
      }>) => app.request("/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId, clientRequestId: randomUUID(), content: [{ type: "text", text: "hello" }], timezone: "UTC", ...payload,
        }),
      });
      const requireError = async (result: Response | Promise<Response>, status: number, code: string | null): Promise<void> => {
        const response = await result;
        const body = await response.json() as { code: string | null };
        assert.equal(response.status, status, JSON.stringify(body));
        assert.equal(body.code, code);
      };

      await requireError(send({ allowNonCurrentSession: true }), 400, null);
      await requireError(send({ sessionId: historicalId, allowNonCurrentSession: "true" }), 400, null);
      await requireError(send({ sessionId: historicalId }), 409, "CHAT_SESSION_NOT_CURRENT");
      const missingId = randomUUID();
      for (const payload of [
        { sessionId: missingId }, { sessionId: foreignId }, { sessionId: historicalId, workspaceId: other.workspaceId },
      ]) {
        await requireError(send({ ...payload, allowNonCurrentSession: true }), 404, null);
      }
      assert.equal((await ownerPool.query("SELECT 1 FROM ai.chat_sessions WHERE session_id = $1", [missingId])).rowCount, 0);

      const historyRequestId = randomUUID();
      const historyTurn = { sessionId: historicalId, allowNonCurrentSession: true, clientRequestId: historyRequestId };
      const [current, historical] = await Promise.all([send({ sessionId: currentId }), send(historyTurn)]);
      assert.equal(current.status, 200);
      assert.equal(historical.status, 200);
      const currentBody = await current.json() as ChatAcceptedConversationEnvelope;
      const historyBody = await historical.json() as ChatAcceptedConversationEnvelope;
      assert.equal(historyBody.accepted, true);
      assert.equal(historyBody.sessionId, historicalId);
      assert.ok(historyBody.activeRun);
      assert.ok(currentBody.activeRun);
      assert.notEqual(currentBody.activeRun.runId, historyBody.activeRun.runId);
      await requireError(send({ sessionId: historicalId, allowNonCurrentSession: true }), 409, "CHAT_ACTIVE_RUN_IN_PROGRESS");

      const archiveId = randomUUID();
      const created = await app.request("/v1/chat/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: archiveId, workspaceId }),
      });
      assert.equal(created.status, 200);
      const resumed = await app.request(`/v1/chat?workspaceId=${workspaceId}&sessionId=${historicalId}`);
      assert.equal(resumed.status, 200);
      const resumedBody = await resumed.json() as ChatConversationEnvelope;
      assert.equal(resumedBody.sessionId, historicalId);
      assert.equal(resumedBody.activeRun?.runId, historyBody.activeRun.runId);
      assert.equal(resumedBody.activeRun?.live.stream.authorization, historyBody.activeRun.live.stream.authorization);

      monthlyMessages = 0;
      await requireError(send({ sessionId: archiveId, allowNonCurrentSession: true }), 429, "AI_LIMIT_REACHED");
      const retry = await send(historyTurn);
      assert.equal(retry.status, 200);
      const retryBody = await retry.json() as ChatAcceptedConversationEnvelope;
      assert.equal(retryBody.deduplicated, true);
      assert.equal(retryBody.activeRun?.runId, historyBody.activeRun.runId);
      monthlyMessages = null;

      const archive = await ownerPool.connect();
      try {
        await archive.query("BEGIN");
        const { rows: [{ pid }] } = await archive.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await archive.query("UPDATE ai.chat_sessions SET archived_at = now() WHERE session_id = $1", [archiveId]);
        const pending = send({ sessionId: archiveId, allowNonCurrentSession: true });
        await waitForBlockedSend(ownerPool, pid);
        await archive.query("COMMIT");
        await requireError(pending, 404, null);
      } finally {
        await archive.query("ROLLBACK");
        archive.release();
      }
    });
  });
});
