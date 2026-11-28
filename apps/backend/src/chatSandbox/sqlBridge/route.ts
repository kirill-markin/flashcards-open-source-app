import type { Context } from "hono";
import { z } from "zod";
import { executeChatSandboxSqlCall } from "../../chat/openai/tools/tools";
import { getActiveChatRunClientDeviceWithExecutor } from "../../chat/runs";
import {
  ChatRunClaimBusyError,
  InactiveChatRunClaimError,
  lockActiveChatRunClaimWithoutWaitingForSessionWithExecutor,
} from "../../chat/runs/claimFence";
import { transactionWithWorkspaceScope } from "../../database";
import { writeCloudWatchRecord } from "../../observability/cloudWatch";
import { createBackendObservationScope } from "../../observability/sentry";
import type { AiChatRunClientDevice } from "../../productAnalytics/serverFacts/reviewAnswers";
import type { AppEnv } from "../../server/app";
import { parseJsonBody } from "../../server/requestParsing";
import { cutHeadAtCodePoint } from "../../shared/codePointCuts";
import { HttpError } from "../../shared/errors";
import { chatSqlBatchKeySchema } from "./batchKey";
import {
  chatSandboxSqlRoutePath,
  verifyChatSandboxSqlAuthorization,
  type ChatSandboxSqlCapability,
} from "./capability";

const sqlRequestFields = {
  sql: z.string(),
  workspaceId: z.string().nullable(),
};

const requestBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("query"), ...sqlRequestFields }),
  z.strictObject({ kind: z.literal("execute"), ...sqlRequestFields, batchKey: chatSqlBatchKeySchema.optional() }),
  z.strictObject({ kind: z.literal("batchStatus"), ...sqlRequestFields, batchKey: chatSqlBatchKeySchema }),
]);

/** Keeps one record far below CloudWatch's event size limit; `sqlChars` still counts the whole statement. */
const maximumLoggedSqlChars = 64_000;

function createInactiveSandboxRunError(): HttpError {
  return new HttpError(
    403,
    "The chat run this command belongs to is no longer running, so its code may not reach the user's flashcards.",
    "CHAT_SANDBOX_SQL_RUN_INACTIVE",
  );
}

/**
 * A signed capability is not enough on its own: the run it names must still be its session's running
 * run under the claim the worker minted it with, so a stopped, finished or reclaimed run refuses the
 * calls its sandbox still makes. Returns that run's stored device, which the writes the call makes carry.
 */
export async function readActiveChatRunClientDevice(capability: ChatSandboxSqlCapability): Promise<AiChatRunClientDevice> {
  const scope = { userId: capability.userId, workspaceId: capability.workspaceId };
  const device = await transactionWithWorkspaceScope(scope, async (executor) => getActiveChatRunClientDeviceWithExecutor(
    executor,
    { ...scope, runId: capability.runId, sessionId: capability.sessionId, claimToken: capability.claimToken },
  ));
  if (device === null) {
    throw createInactiveSandboxRunError();
  }
  return device;
}

/**
 * One agent SQL call from the code of a `bash` command in the chat sandbox. The `ChatSandbox`
 * capability is the only authentication, so the route reads no session cookie or CSRF token. A failed
 * statement still answers 200 with the tool's `{ ok: false }` envelope, as the chat tool answers it;
 * any other status means the statement did not run or its answer was lost.
 *
 * One record per call, with the statement but never the rows it read or returned.
 */
export async function handleChatSandboxSqlRequest(context: Context<AppEnv>): Promise<Response> {
  const capability = await verifyChatSandboxSqlAuthorization(context.req.header("authorization"));
  const parsedBody = requestBodySchema.safeParse(await parseJsonBody(context.req.raw));
  if (!parsedBody.success) {
    throw new HttpError(
      400,
      "Send { kind: \"query\" | \"execute\" | \"batchStatus\", sql: string, workspaceId: string | null }. A batchStatus call requires a batchKey. An execute call may include a batchKey of up to 128 characters using letters, digits, periods, underscores, hyphens or colons, starting with a letter or digit.",
      "CHAT_SANDBOX_SQL_REQUEST_INVALID",
    );
  }

  const body = parsedBody.data;
  const call = await (async () => {
    if (body.kind === "batchStatus") {
      return executeChatSandboxSqlCall(body, capability, null);
    }
    const runClientDevice = body.kind !== "execute" || body.batchKey === undefined
      ? await readActiveChatRunClientDevice(capability)
      : await transactionWithWorkspaceScope(capability, (executor) =>
        lockActiveChatRunClaimWithoutWaitingForSessionWithExecutor(executor, capability));
    return executeChatSandboxSqlCall(body, capability, runClientDevice);
  })().catch((error: unknown) => {
    if (error instanceof InactiveChatRunClaimError) {
      throw createInactiveSandboxRunError();
    }
    if (error instanceof ChatRunClaimBusyError) {
      throw new HttpError(
        409,
        "The chat session is busy. When it settles, retry this operation with the same key and SQL in the active run.",
        "CHAT_SANDBOX_SQL_CLAIM_BUSY",
      );
    }
    throw error;
  });
  writeCloudWatchRecord({
    action: "chat_sandbox_sql",
    scope: createBackendObservationScope(
      "backend-api",
      context.get("requestId"),
      chatSandboxSqlRoutePath,
      "POST",
      capability.userId,
      capability.workspaceId,
      null,
      capability.runId,
      capability.sessionId,
      null,
      null,
    ),
    details: {
      kind: body.kind,
      explicitWorkspaceId: body.workspaceId,
      sql: cutHeadAtCodePoint(body.sql, maximumLoggedSqlChars),
      sqlChars: body.sql.length,
      ...call.sqlTelemetry,
    },
  }, "breadcrumb");
  return context.body(call.output, 200, { "content-type": "application/json; charset=utf-8" });
}
