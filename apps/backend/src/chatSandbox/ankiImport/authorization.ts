import { posix } from "node:path";
import { z } from "zod";
import type { DatabaseExecutor } from "../../database";
import { HttpError } from "../../shared/errors";
import { chatFileApkgMediaType } from "../contract";
import type { ChatSandboxSqlCapability } from "../sqlBridge/capability";
import { ankiImportModeSchema, type AnkiImportMode, type AnkiImportRequest } from "./contract";

const receiptSchema = z.object({
  runId: z.string().uuid(),
  userId: z.string(),
  attachmentFileId: z.string().uuid(),
  attachmentSha256: z.string(),
  collectionSha256: z.string(),
  hasStudyProgress: z.boolean(),
  offeredModes: z.array(ankiImportModeSchema),
  mode: ankiImportModeSchema.nullable(),
});
type AnkiImportReceipt = z.infer<typeof receiptSchema>;
type AnkiImportSource = Pick<AnkiImportReceipt, "userId" | "attachmentFileId" | "attachmentSha256" | "collectionSha256">;

type VerifiedCollection = Readonly<{
  collection_file_id: string;
  attachment_file_id: string;
  attachment_path: string;
  attachment_sha256: string;
}>;

type ChatTurnItem = Readonly<{
  item_id: string;
  role: string;
  state: string;
  receipt: AnkiImportReceipt | null;
  reply: string | null;
  completed_run_id: string | null;
}>;

const selectVerifiedCollectionSql = `
  SELECT collection.file_id AS collection_file_id, attachment.file_id AS attachment_file_id,
         attachment.path AS attachment_path, attachment.sha256 AS attachment_sha256
  FROM ai.chat_files AS collection
  JOIN ai.chat_files AS attachment ON attachment.file_id = collection.source_file_id
    AND attachment.session_id = collection.session_id
    AND attachment.workspace_id = collection.workspace_id
    AND attachment.user_id = collection.user_id
  WHERE collection.session_id = $1 AND collection.workspace_id = $2 AND collection.user_id = $3
    AND collection.path = $4 AND collection.sha256 = $5 AND collection.origin = 'derived'
    AND attachment.origin = 'attachment' AND attachment.media_type = $6
    AND attachment.derivatives_prepared_at IS NOT NULL AND attachment.derivatives_error IS NULL
    AND collection.path = attachment.path || '.d/collection.sqlite'
  FOR SHARE OF collection, attachment
`;

const selectCurrentAndPreviousTurnSql = `
  SELECT item.item_id, item.role, item.state,
         item.payload #> ARRAY['ankiImports', $3] AS receipt,
         CASE WHEN item.role = 'user' AND item.payload->'content' = current_run.turn_input
                    AND jsonb_array_length(current_run.turn_input) = 1
                    AND current_run.turn_input #>> '{0,type}' = 'text'
              THEN current_run.turn_input #>> '{0,text}' END AS reply,
         (
           SELECT prior.run_id FROM ai.chat_runs AS prior
           WHERE prior.session_id = $2 AND prior.assistant_item_id = item.item_id AND prior.status = 'completed'
           LIMIT 1
         ) AS completed_run_id
  FROM ai.chat_runs AS current_run
  JOIN ai.chat_items AS current_assistant ON current_assistant.item_id = current_run.assistant_item_id
    AND current_assistant.session_id = current_run.session_id
  JOIN LATERAL (
    SELECT item_id, role, state, payload, item_order
    FROM ai.chat_items
    WHERE session_id = current_run.session_id AND item_kind = 'message'
      AND item_order < current_assistant.item_order
    ORDER BY item_order DESC
    LIMIT 3
  ) AS item ON true
  WHERE current_run.run_id = $1 AND current_run.session_id = $2
  ORDER BY item.item_order DESC
`;

// Receipts live on the user item, whose content is stable while the assistant streams and finalizes.
const saveReceiptSql = `
  UPDATE ai.chat_items
  SET payload = jsonb_set(payload, '{ankiImports}',
    COALESCE(payload->'ankiImports', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb))
  WHERE item_id = $1 AND role = 'user'
`;

const selectCommittedModeSql = `
  SELECT receipt.value->>'mode' AS mode
  FROM ai.chat_items AS item
  CROSS JOIN LATERAL jsonb_each(item.payload->'ankiImports') AS receipt
  WHERE item.session_id = $1 AND item.role = 'user' AND receipt.value->>'collectionSha256' = $2
    AND receipt.value->>'mode' IS NOT NULL
  LIMIT 1
`;

function matchesSource(receipt: AnkiImportReceipt, source: AnkiImportSource): boolean {
  return receipt.userId === source.userId
    && receipt.attachmentFileId === source.attachmentFileId
    && receipt.attachmentSha256 === source.attachmentSha256
    && receipt.collectionSha256 === source.collectionSha256;
}

async function saveReceipt(
  executor: DatabaseExecutor,
  itemId: string,
  collectionFileId: string,
  receipt: AnkiImportReceipt,
): Promise<void> {
  const result = await executor.query(saveReceiptSql, [itemId, collectionFileId, JSON.stringify(receipt)]);
  if (result.rowCount !== 1) {
    throw new Error(`Anki import could not record its source and choice for user item ${itemId}`);
  }
}

type AnkiImportInspection = Readonly<{
  hasStudyProgress: boolean;
  authorizedMode: AnkiImportMode | null;
  replies: ReadonlyArray<string>;
}>;

/** The caller holds the run claim and session locks through the write, serializing receipts and batches. */
export async function authorizeAnkiImportInExecutor(
  executor: DatabaseExecutor,
  capability: ChatSandboxSqlCapability,
  request: AnkiImportRequest,
): Promise<AnkiImportInspection> {
  const { runId, sessionId, workspaceId, userId } = capability;
  const { collectionPath, collectionSha256 } = request;
  const { rows: [collection] } = await executor.query<VerifiedCollection>(selectVerifiedCollectionSql, [
    sessionId, workspaceId, userId, collectionPath, collectionSha256, chatFileApkgMediaType,
  ]);
  if (collection === undefined) {
    throw new HttpError(403, "Use the verified collection derived from an Anki attachment in this chat.", "CHAT_SANDBOX_ANKI_IMPORT_SOURCE");
  }

  const { collection_file_id: collectionFileId, attachment_path: attachmentPath } = collection;
  const { rows: [current, previousAssistant, previousUser] } = await executor.query<ChatTurnItem>(
    selectCurrentAndPreviousTurnSql, [runId, sessionId, collectionFileId],
  );
  if (current?.role !== "user" || current.state !== "completed") {
    throw new HttpError(403, "The current chat run has no user turn for this import.", "CHAT_SANDBOX_ANKI_IMPORT_TURN");
  }

  const source = {
    userId,
    attachmentFileId: collection.attachment_file_id,
    attachmentSha256: collection.attachment_sha256,
    collectionSha256,
  };
  const currentReceipt = current.receipt === null ? null : receiptSchema.parse(current.receipt);
  if (currentReceipt !== null && (currentReceipt.runId !== runId || !matchesSource(currentReceipt, source))) {
    throw new HttpError(403, "The attachment or chat owner changed. Inspect the attachment again in a new turn.", "CHAT_SANDBOX_ANKI_IMPORT_SOURCE");
  }
  const hasStudyProgress = currentReceipt?.hasStudyProgress
    ?? (request.operation === "inspect" ? request.hasStudyProgress : null);
  if (hasStudyProgress === null) {
    throw new HttpError(403, "Inspect this Anki attachment in the current turn before importing.", "CHAT_SANDBOX_ANKI_IMPORT_INSPECTION");
  }
  const receipt = currentReceipt ?? { ...source, runId, hasStudyProgress, offeredModes: [], mode: null };

  let committedMode = receipt.mode;
  if (committedMode === null && hasStudyProgress) {
    const { rows: [committed] } = await executor.query<{ mode: AnkiImportMode }>(
      selectCommittedModeSql, [sessionId, collectionSha256],
    );
    committedMode = committed === undefined ? null : ankiImportModeSchema.parse(committed.mode);
  }

  const filename = posix.basename(attachmentPath).trimEnd();
  const attachmentLabel = `${filename} [${source.attachmentFileId}]`;
  const replyByMode = {
    keep: `Keep Anki progress for ${attachmentLabel}`,
    fresh: `Start fresh for ${attachmentLabel}`,
  };
  const choices = committedMode === null ? ankiImportModeSchema.options : [committedMode];
  const previousReceipt = previousUser?.receipt == null ? null : receiptSchema.parse(previousUser.receipt);
  const isReplyToInspection = previousAssistant?.role === "assistant" && previousAssistant.state === "completed"
    && previousUser?.role === "user" && previousUser.state === "completed"
    && previousReceipt?.hasStudyProgress === true && previousReceipt.runId === previousAssistant.completed_run_id
    && matchesSource(previousReceipt, source);
  const reply = current.reply?.trim();
  const chosenMode = isReplyToInspection ? choices.find((mode) => replyByMode[mode] === reply
    && (previousReceipt.mode === mode || previousReceipt.offeredModes.includes(mode))) : undefined;
  const authorizedMode = hasStudyProgress ? chosenMode ?? null : "fresh";

  if (request.operation !== "write") {
    if (request.operation === "offer" && authorizedMode === null) {
      await saveReceipt(executor, current.item_id, collectionFileId, { ...receipt, offeredModes: choices });
      return { hasStudyProgress, authorizedMode, replies: choices.map((mode) => replyByMode[mode]) };
    } else if (currentReceipt === null) {
      await saveReceipt(executor, current.item_id, collectionFileId, receipt);
    }
    return { hasStudyProgress, authorizedMode, replies: [] };
  }

  if (committedMode !== null && request.mode !== committedMode) {
    throw new HttpError(409, `This Anki collection already uses ${committedMode} mode in this chat.`, "CHAT_SANDBOX_ANKI_IMPORT_MODE");
  }
  if (request.mode !== authorizedMode) {
    throw new HttpError(403, hasStudyProgress
      ? "Wait for the user's exact reply to this attachment's study progress choice. Run inspect, then offer the available replies."
      : "Use fresh mode for this Anki attachment without study progress.", "CHAT_SANDBOX_ANKI_IMPORT_CHOICE");
  }
  if (receipt.mode === null) {
    await saveReceipt(executor, current.item_id, collectionFileId, { ...receipt, mode: authorizedMode });
  }
  return { hasStudyProgress, authorizedMode, replies: [] };
}
