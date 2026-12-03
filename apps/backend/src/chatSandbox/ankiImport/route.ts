import { createHash } from "node:crypto";
import type { Context } from "hono";
import { insertImportedCardInExecutor } from "../../cards/snapshotWrites";
import { getActiveChatRunClientDeviceWithExecutor } from "../../chat/runs";
import { transactionWithWorkspaceScope, type DatabaseExecutor } from "../../database";
import { setCardAdditionChatPlatformInExecutor } from "../../productAnalytics/serverFacts/cardAdditions";
import {
  declareContentWriteAiChatClient,
  transactionWithWorkspaceScopeReportingContentWrites,
} from "../../productAnalytics/serverFacts/contentWrites";
import { buildAnkiCardSchedule } from "../../scheduling/ankiImport";
import { getWorkspaceSchedulerConfig } from "../../scheduling/workspaceSettings";
import type { AppEnv } from "../../server/app";
import { parseJsonBodyWithByteLimit } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import { ensureAIChatSyncReplicaInExecutor } from "../../sync/identity/aiChatIdentity";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import { verifyChatSandboxSqlAuthorization, type ChatSandboxSqlCapability } from "../sqlBridge/capability";
import { authorizeAnkiImportInExecutor } from "./authorization";
import { ankiImportRequestSchema, maximumAnkiImportBodyBytes, type AnkiWriteRequest } from "./contract";

function importedCardId(
  workspaceId: string,
  sessionId: string,
  collectionSha256: string,
  sourceCardId: number,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(["anki-import-v1", workspaceId, sessionId, collectionSha256, sourceCardId]))
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type AnkiImportedCard = Readonly<{ sourceCardId: number; cardId: string; created: boolean }>;

async function requireActiveRun(executor: DatabaseExecutor, capability: ChatSandboxSqlCapability) {
  const device = await getActiveChatRunClientDeviceWithExecutor(executor, capability);
  if (device === null) {
    throw new HttpError(403, "The chat run is no longer active", "CHAT_SANDBOX_ANKI_IMPORT_RUN_INACTIVE");
  }
  return device;
}

function writeAnkiImportBatch(
  capability: ChatSandboxSqlCapability,
  input: AnkiWriteRequest,
): Promise<ReadonlyArray<AnkiImportedCard>> {
  const { userId, workspaceId, sessionId } = capability;
  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    const replicaId = await ensureAIChatSyncReplicaInExecutor(executor, workspaceId, userId, "web", null);
    const device = await requireActiveRun(executor, capability);
    await authorizeAnkiImportInExecutor(executor, capability, input);
    declareContentWriteAiChatClient(executor, device);
    await setCardAdditionChatPlatformInExecutor(executor, device.platform);
    const lock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
    const settings = await getWorkspaceSchedulerConfig(executor, workspaceId);
    const nowMilliseconds = Date.now();
    const now = new Date(nowMilliseconds).toISOString();
    const result: Array<AnkiImportedCard> = [];
    for (const { sourceCardId, frontText, backText, tags, suspended, schedule: source } of input.cards) {
      const cardId = importedCardId(workspaceId, sessionId, input.collectionSha256, sourceCardId);
      const schedule = buildAnkiCardSchedule(cardId, settings, source);
      if (schedule.fsrsLastReviewedAt !== null && schedule.fsrsLastReviewedAt.getTime() > nowMilliseconds) {
        throw new HttpError(
          400,
          `Anki card ${sourceCardId} has a review timestamp in the future. Check the source clock before keeping its progress.`,
          "CHAT_SANDBOX_ANKI_IMPORT_INVALID",
        );
      }
      const created = await insertImportedCardInExecutor(executor, lock, {
        ...schedule,
        cardId,
        frontText,
        backText,
        tags,
        status: suspended ? "suspended" : "active",
        createdAt: now,
        dueAt: schedule.dueAt?.toISOString() ?? null,
        fsrsLastReviewedAt: schedule.fsrsLastReviewedAt?.toISOString() ?? null,
        deletedAt: null,
      }, {
        clientUpdatedAt: now,
        lastModifiedByReplicaId: replicaId,
        lastOperationId: `anki-import:${cardId}`,
      });
      result.push({ sourceCardId, cardId, created });
    }
    return result;
  });
}

export async function handleAnkiImportRequest(context: Context<AppEnv>): Promise<Response> {
  const capability = await verifyChatSandboxSqlAuthorization(context.req.header("authorization"));
  const payload = await parseJsonBodyWithByteLimit(
    context.req.raw, maximumAnkiImportBodyBytes, "The Anki batch is too large; send fewer cards", "CHAT_SANDBOX_ANKI_IMPORT_TOO_LARGE",
  );
  const parsed = ankiImportRequestSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new HttpError(400, `Invalid Anki batch at ${issue.path.join(".") || "root"}: ${issue.message}`, "CHAT_SANDBOX_ANKI_IMPORT_INVALID");
  }
  const input = parsed.data;
  if (input.operation !== "write") {
    const inspection = await transactionWithWorkspaceScope(capability, async (executor) => {
      await requireActiveRun(executor, capability);
      return authorizeAnkiImportInExecutor(executor, capability, input);
    });
    return context.json({ ok: true, ...inspection });
  }
  const cards = await writeAnkiImportBatch(capability, input);
  return context.json({ ok: true, cards });
}
