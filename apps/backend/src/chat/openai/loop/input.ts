/**
 * Builds OpenAI Responses input from backend-owned chat history and the current turn input.
 * The server reconstructs provider input from persisted messages instead of trusting client-owned transcripts.
 */
import type OpenAI from "openai";
import { z } from "zod";
import type { ContentPart, FileContentPart, ImageContentPart } from "../../types";
import {
  buildChatGuide,
  CHAT_GUIDE_OVERRIDE_TOPICS,
  buildCurrentDatetimeLine,
  buildSystemInstructions,
  CUSTOM_INSTRUCTIONS_MESSAGE_LABEL,
  type ChatClientApp,
} from "../../shared";
import { CHAT_HISTORY_REPLAY_TOKEN_BUDGET } from "../../config";
import { buildCardContextXml } from "../../cardContext";
import { isTextLikeChatFileMediaType } from "../../attachmentPolicy";
import {
  buildChatFileS3Key,
  getChatFileObjectBytes,
  type ChatFileDerivativeIndex,
  type ChatFileDerivatives,
} from "../../../chatFiles";
import { chatSandboxUnavailableReason, isChatSandboxAvailable } from "../../../chatSandbox/availability";
import { findChatFileDerivativeKind } from "../../../chatSandbox/contract";
import {
  normalizeStoredOpenAIReplayItems,
  sliceReplayItemsFromLatestCompaction,
  stripViewedContentFromReplayItems,
  toOpenAIResponseInputItem,
  type ServerChatMessage,
  type StoredOpenAIReplayItem,
} from "../replayItems";
import { createToolSuccessResult } from "../tools/toolResults";

type OpenAIInputItem = OpenAI.Responses.ResponseInputItem;
type OpenAIInputContent = OpenAI.Responses.ResponseInputMessageContentList[number];

const replayedChatGuideSchema = z.object({
  ok: z.literal(true),
  tool: z.literal("get_guide"),
  data: z.object({ topic: z.enum(CHAT_GUIDE_OVERRIDE_TOPICS), guide: z.string() }),
});

function refreshChatGuide(item: OpenAIInputItem, keyedSandboxSql: boolean): OpenAIInputItem {
  if (item.type !== "function_call_output" || typeof item.output !== "string"
    || !item.output.startsWith('{"ok":true,"tool":"get_guide",')
  ) {
    return item;
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(item.output);
  } catch {
    return item;
  }

  const result = replayedChatGuideSchema.safeParse(envelope);
  if (!result.success) {
    return item;
  }

  const { topic } = result.data.data;
  return {
    ...item,
    output: createToolSuccessResult(result.data.tool, {
      topic,
      guide: buildChatGuide(topic, keyedSandboxSql),
    }),
  };
}

/** A ZIP can yield hundreds of files; the attachment line names the first few. */
const maximumManifestDerivedPaths = 10;

function formatChatFileSize(sizeBytes: number): string {
  if (sizeBytes < 1024) {
    return `${sizeBytes} B`;
  }

  if (sizeBytes < 1024 * 1024) {
    return `${(sizeBytes / 1024).toFixed(1)} KB`;
  }

  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The files derived from an attachment, or why there are none, as one clause of its attachment line. */
function describeFileDerivatives(part: FileContentPart, derivatives: ChatFileDerivatives | undefined): string {
  if (derivatives === undefined) {
    return findChatFileDerivativeKind(part.mediaType) === null && !isTextLikeChatFileMediaType(part.mediaType)
      ? "; no text is derived from this type"
      : "";
  }

  if (derivatives.error !== null) {
    return `; no derived files: ${derivatives.error.replace(/\.+$/u, "")}`;
  }

  const { derivedPaths } = derivatives;
  if (derivedPaths.length === 0) {
    return "; derived files: none";
  }

  if (derivedPaths.length === 1 && derivedPaths[0].endsWith(".txt")) {
    return `; text: ${derivedPaths[0]}`;
  }

  const hiddenCount = derivedPaths.length - maximumManifestDerivedPaths;
  return `; derived files: ${derivedPaths.slice(0, maximumManifestDerivedPaths).join(", ")}`
    + (hiddenCount > 0 ? `, and ${hiddenCount} more under ${part.path}.d/` : "");
}

/** `derivatives` is undefined for an attachment nothing was derived from yet. */
function buildFileManifestText(part: FileContentPart, derivatives: ChatFileDerivatives | undefined): string {
  const fileHeader = `Attached file: ${part.path} (${part.mediaType}, ${formatChatFileSize(part.sizeBytes)})`;
  if (!isChatSandboxAvailable()) {
    return `${fileHeader}; it cannot be read, because ${chatSandboxUnavailableReason}. `
      + "Ask the user to paste the text you need from it.";
  }

  return fileHeader
    + `${describeFileDerivatives(part, derivatives)}. `
    + "It is in the chat workspace; read it with the workspace tools instead of asking the user to paste it.";
}

function buildImageManifestText(part: ImageContentPart): string {
  return `Attached image: ${part.path}`;
}

async function buildImageDataUrl(sessionId: string, part: ImageContentPart): Promise<string> {
  const bytes = await getChatFileObjectBytes(buildChatFileS3Key(sessionId, part.fileId));
  return `data:${part.mediaType};base64,${bytes.toString("base64")}`;
}

/** A file is replayed as its one-line manifest; an image also stays visible to the model on every turn. */
async function mapAttachmentPart(
  sessionId: string,
  fileDerivatives: ChatFileDerivativeIndex,
  part: ImageContentPart | FileContentPart,
): Promise<ReadonlyArray<OpenAIInputContent>> {
  if (part.type === "image") {
    return [
      { type: "input_text", text: buildImageManifestText(part) },
      {
        type: "input_image",
        detail: "auto",
        image_url: await buildImageDataUrl(sessionId, part),
      },
    ];
  }

  return [{ type: "input_text", text: buildFileManifestText(part, fileDerivatives.get(part.fileId)) }];
}

function buildToolCallHistoryText(
  part: Extract<ContentPart, { type: "tool_call" }>,
): string {
  return [
    `Tool call: ${part.name}`,
    `Status: ${part.status}`,
    part.providerStatus === undefined || part.providerStatus === null
      ? null
      : `Provider status: ${part.providerStatus}`,
    part.input === null ? null : `Input:\n${part.input}`,
    part.output === null ? null : `Output:\n${part.output}`,
  ].filter((value): value is string => value !== null).join("\n");
}

function buildReasoningHistoryText(
  part: Extract<ContentPart, { type: "reasoning_summary" }>,
): string {
  return `Reasoning summary:\n${part.summary}`;
}

async function mapMessagePart(
  sessionId: string,
  fileDerivatives: ChatFileDerivativeIndex,
  part: ContentPart,
): Promise<ReadonlyArray<OpenAIInputContent>> {
  if (part.type === "text") {
    return [{ type: "input_text", text: part.text }];
  }

  if (part.type === "image" || part.type === "file") {
    return mapAttachmentPart(sessionId, fileDerivatives, part);
  }

  if (part.type === "card") {
    return [{ type: "input_text", text: buildCardContextXml(part) }];
  }

  if (part.type === "tool_call") {
    return [{ type: "input_text", text: buildToolCallHistoryText(part) }];
  }

  return [{ type: "input_text", text: buildReasoningHistoryText(part) }];
}

function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Removes the last user message from persisted history when it matches the current turn input exactly.
 * This prevents replaying the same turn twice when a run is prepared after the user item is already stored.
 */
function normalizeHistoryMessages(
  localMessages: ReadonlyArray<ServerChatMessage>,
  turnInput: ReadonlyArray<ContentPart>,
): ReadonlyArray<ServerChatMessage> {
  const lastMessage = localMessages.at(-1);
  if (lastMessage === undefined || lastMessage.role !== "user") {
    return localMessages;
  }

  if (stringifyJson(lastMessage.content) !== stringifyJson(turnInput)) {
    return localMessages;
  }

  return localMessages.slice(0, -1);
}

/**
 * Starts replayed history at the latest compaction item, in the newest assistant message carrying one, and drops
 * every earlier message.
 */
function sliceHistoryFromLatestCompaction(
  history: ReadonlyArray<ServerChatMessage>,
): ReadonlyArray<ServerChatMessage> {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message.openaiItems === undefined) {
      continue;
    }

    const openaiItems = sliceReplayItemsFromLatestCompaction(message.openaiItems);
    if (openaiItems !== null) {
      return [{ ...message, openaiItems }, ...history.slice(index + 1)];
    }
  }

  return history;
}

/**
 * Puts the current system prompt first, or right after the compaction item that replayed items start at: OpenAI
 * ignores every input item before the latest compaction item, and a system message right after it overrides the
 * system prompt that compaction carries from the call that made it. The workspace's custom instructions follow it
 * as a labeled user message, so the system prompt stays a stable prompt-cache prefix.
 */
export function placeSystemPrompt(
  replayedItems: ReadonlyArray<OpenAIInputItem>,
  generatedImageEligible: boolean,
  keyedSandboxSql: boolean,
  clientApp: ChatClientApp | null,
  customInstructions: string | null,
): Array<OpenAIInputItem> {
  const promptItems: Array<OpenAIInputItem> = [{
    role: "system",
    type: "message",
    content: buildSystemInstructions(generatedImageEligible, keyedSandboxSql, clientApp),
  }];
  if (customInstructions !== null) {
    promptItems.push({
      role: "user",
      type: "message",
      content: `${CUSTOM_INSTRUCTIONS_MESSAGE_LABEL}:\n${customInstructions}`,
    });
  }
  const currentReplay = replayedItems.map((item) => refreshChatGuide(item, keyedSandboxSql));
  const [firstItem, ...laterItems] = currentReplay;
  if (firstItem !== undefined && firstItem.type === "compaction") {
    return [firstItem, ...promptItems, ...laterItems];
  }

  return [...promptItems, ...currentReplay];
}

/** Tells the model that a reply ended in an error and why; the error has no OpenAI output to replay. */
function buildFailedReplyNote(message: ServerChatMessage): string | null {
  if (message.isError !== true) {
    return null;
  }

  const errorText = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
  return `[Your previous reply failed: ${errorText}]`;
}

/**
 * Rebuilds provider replay items for assistant messages that were already persisted with OpenAI output, followed by
 * the failed-reply note when the reply ended in an error.
 */
function buildAssistantHistoryItems(
  message: ServerChatMessage,
): ReadonlyArray<OpenAIInputItem> {
  const replayedItems: ReadonlyArray<OpenAIInputItem> = message.openaiItems === undefined
    ? []
    : normalizeStoredOpenAIReplayItems(message.openaiItems).items.map(toOpenAIResponseInputItem);
  const failedReplyNote = buildFailedReplyNote(message);
  return failedReplyNote === null
    ? replayedItems
    : [...replayedItems, { role: "assistant", type: "message", content: failedReplyNote }];
}

async function buildUserInputMessage(
  sessionId: string,
  fileDerivatives: ChatFileDerivativeIndex,
  content: ReadonlyArray<ContentPart>,
): Promise<OpenAIInputItem> {
  return {
    role: "user",
    type: "message",
    content: (await Promise.all(content.map((part) => mapMessagePart(sessionId, fileDerivatives, part)))).flat(),
  };
}

const HISTORY_ASCII_CHARS_PER_TOKEN = 4;
const HISTORY_NON_ASCII_CHARS_PER_TOKEN = 1.6;
const HISTORY_IMAGE_TOKEN_ESTIMATE = 3_000;

/**
 * Estimates provider tokens for a string without a real tokenizer.
 *
 * ASCII text averages ~4 chars/token, but non-Latin scripts (Cyrillic/CJK) and
 * base64 reasoning blobs tokenize far denser in the o200k tokenizer. Counting
 * non-ASCII code points at ~1.6 chars/token keeps the estimate honest (and
 * intentionally conservative) for the multilingual flashcards content.
 */
function estimateTextTokens(text: string): number {
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (const char of text) {
    if (char.codePointAt(0)! <= 0x7f) {
      asciiChars += 1;
      continue;
    }
    nonAsciiChars += 1;
  }

  return Math.ceil(
    asciiChars / HISTORY_ASCII_CHARS_PER_TOKEN
      + nonAsciiChars / HISTORY_NON_ASCII_CHARS_PER_TOKEN,
  );
}

function estimateContentPartTokens(part: ContentPart): number {
  if (part.type === "text") {
    return estimateTextTokens(part.text);
  }

  if (part.type === "image") {
    return HISTORY_IMAGE_TOKEN_ESTIMATE;
  }

  if (part.type === "file") {
    return estimateTextTokens(buildFileManifestText(part, undefined));
  }

  if (part.type === "card") {
    return estimateTextTokens(`${part.frontText}${part.backText}${part.tags.join(" ")}`);
  }

  if (part.type === "tool_call") {
    return estimateTextTokens(`${part.name}${part.input ?? ""}${part.output ?? ""}`);
  }

  return estimateTextTokens(part.summary);
}

/**
 * Estimates the provider token cost of one persisted message, mirroring how
 * the input builder replays it: user messages cost their content, assistant
 * messages cost their stored OpenAI replay items and failed-reply note.
 */
function estimateMessageTokens(message: ServerChatMessage): number {
  if (message.role === "assistant") {
    const failedReplyNote = buildFailedReplyNote(message);
    return (message.openaiItems === undefined ? 0 : estimateTextTokens(stringifyJson(message.openaiItems)))
      + (failedReplyNote === null ? 0 : estimateTextTokens(failedReplyNote));
  }

  return message.content.reduce(
    (total, part) => total + estimateContentPartTokens(part),
    0,
  );
}

function countViewedContentParts(items: ReadonlyArray<StoredOpenAIReplayItem>): number {
  return items.reduce((total, item) => item.type === "function_call_output" && typeof item.output !== "string"
    ? total + item.output.filter((part) => part.type !== "input_text").length
    : total, 0);
}

/**
 * Estimates the provider token cost of a sequence of stored OpenAI replay items,
 * mirroring how assistant history is sized. Exposed for within-run growth caps.
 * An image or a PDF page that view_file put into this run counts like an attached image, not as its base64.
 */
export function estimateStoredReplayItemsTokens(
  items: ReadonlyArray<StoredOpenAIReplayItem>,
): number {
  return estimateTextTokens(stringifyJson(stripViewedContentFromReplayItems(items)))
    + countViewedContentParts(items) * HISTORY_IMAGE_TOKEN_ESTIMATE;
}

/**
 * Caps replayed history to a token budget by dropping the oldest messages.
 *
 * Only the provider input is windowed; full history stays in storage and in the
 * client UI. The kept window always starts at a user-message boundary so an
 * assistant turn's reasoning/tool-call replay items are never sent without the
 * originating user turn. Returns the input unchanged when it already fits.
 */
function windowHistoryToTokenBudget(
  history: ReadonlyArray<ServerChatMessage>,
  budgetTokens: number,
): ReadonlyArray<ServerChatMessage> {
  let runningTokens = 0;
  let keepFrom = history.length;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    runningTokens += estimateMessageTokens(history[index]);
    if (runningTokens > budgetTokens) {
      break;
    }
    keepFrom = index;
  }

  if (keepFrom === 0) {
    return history;
  }

  while (keepFrom < history.length && history[keepFrom].role !== "user") {
    keepFrom += 1;
  }

  return history.slice(keepFrom);
}

/**
 * Builds the complete OpenAI Responses input array for one backend-owned chat run
 * under an explicit replay token budget.
 *
 * The current turn is never truncated: its estimated tokens are reserved up front
 * and the persisted history is windowed against the remaining budget (clamped at
 * zero) so `history + current turn` stays within `budgetTokens`.
 *
 * Nothing before the current-datetime message may depend on the clock: the system prompt and
 * replayed history are the prompt-cache prefix shared with the session's next turn.
 */
export async function buildChatCompletionInputWithBudget(
  localMessages: ReadonlyArray<ServerChatMessage>,
  turnInput: ReadonlyArray<ContentPart>,
  sessionId: string,
  timezone: string,
  generatedImageEligible: boolean,
  keyedSandboxSql: boolean,
  clientApp: ChatClientApp | null,
  customInstructions: string | null,
  fileDerivatives: ChatFileDerivativeIndex,
  budgetTokens: number,
): Promise<ReadonlyArray<OpenAIInputItem>> {
  const turnTokens = turnInput.reduce(
    (total, part) => total + estimateContentPartTokens(part),
    0,
  );
  const historyBudgetTokens = Math.max(budgetTokens - turnTokens, 0);

  const normalizedHistory = normalizeHistoryMessages(localMessages, turnInput);
  const windowedHistory = windowHistoryToTokenBudget(
    sliceHistoryFromLatestCompaction(normalizedHistory),
    historyBudgetTokens,
  );
  const historyItems: Array<OpenAIInputItem> = [];
  for (const message of windowedHistory) {
    if (message.role === "assistant") {
      historyItems.push(...buildAssistantHistoryItems(message));
      continue;
    }

    if (message.content.length === 0) {
      continue;
    }

    historyItems.push(await buildUserInputMessage(sessionId, fileDerivatives, message.content));
  }

  const input = placeSystemPrompt(historyItems, generatedImageEligible, keyedSandboxSql, clientApp, customInstructions);
  input.push({
    role: "system",
    type: "message",
    content: buildCurrentDatetimeLine(timezone),
  });
  input.push(await buildUserInputMessage(sessionId, fileDerivatives, turnInput));
  return input;
}

/**
 * Builds the complete OpenAI Responses input array for one backend-owned chat run
 * using the default replay token budget.
 */
export async function buildChatCompletionInput(
  localMessages: ReadonlyArray<ServerChatMessage>,
  turnInput: ReadonlyArray<ContentPart>,
  sessionId: string,
  timezone: string,
  generatedImageEligible: boolean,
  keyedSandboxSql: boolean,
  clientApp: ChatClientApp | null,
  customInstructions: string | null,
  fileDerivatives: ChatFileDerivativeIndex,
): Promise<ReadonlyArray<OpenAIInputItem>> {
  return buildChatCompletionInputWithBudget(
    localMessages,
    turnInput,
    sessionId,
    timezone,
    generatedImageEligible,
    keyedSandboxSql,
    clientApp,
    customInstructions,
    fileDerivatives,
    CHAT_HISTORY_REPLAY_TOKEN_BUDGET,
  );
}
