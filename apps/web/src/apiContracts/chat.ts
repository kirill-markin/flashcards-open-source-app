import type {
  ChatComposerSuggestion,
  ChatConfig,
  ChatFileUploadResponse,
  ChatFileUploadTarget,
  ChatLiveStream,
  ChatRunResult,
  ChatSessionArchiveResponse,
  ChatSessionHistoryMessage,
  ChatSessionHistorySummary,
  ChatSessionSnapshot,
  ChatSessionsListResponse,
  ChatTranscriptionResponse,
  ContentPart,
  NewChatSessionResponse,
  StartChatRunResponse,
  StopChatRunResponse,
  WorkspaceChatInstructions,
} from "../types";
import { appendLegacyEffortTag } from "../legacyEffort";
import {
  ApiContractError,
  joinPath,
  parseArray,
  parseBoolean,
  parseEnum,
  parseLiteral,
  parseNonNegativeInteger,
  parseNullableNumber,
  parseNullableString,
  parseNumber,
  parseObject,
  parseOptionalField,
  parseRequiredField,
  parseString,
  parseStringArray,
  parseStringRecord,
  type JsonObject,
} from "./core";
import { parseLegacyEffortLevel } from "./studyData";

const chatFileUploadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function getSafeChatFileUploadId(uploadId: string): string | null {
  return chatFileUploadIdPattern.test(uploadId) ? uploadId : null;
}

export class ChatFileUploadTargetContractError extends ApiContractError {
  readonly uploadId: string | null;

  constructor(error: ApiContractError, uploadId: string) {
    // Headers are keyed by the response, so only report the fixed field path.
    const fieldPath = error.fieldPath.startsWith("upload.headers.") ? "upload.headers" : error.fieldPath;
    super(error.endpoint, fieldPath, error.expected);
    this.uploadId = getSafeChatFileUploadId(uploadId);
  }
}

function parseChatConfig(value: unknown, endpoint: string, path: string): ChatConfig {
  const objectValue = parseObject(value, endpoint, path);
  const featuresValue = parseRequiredField(objectValue, "features", endpoint, path, parseObject);

  return {
    features: {
      dictationEnabled: parseRequiredField(featuresValue, "dictationEnabled", endpoint, joinPath(path, "features"), parseBoolean),
      attachmentsEnabled: parseRequiredField(featuresValue, "attachmentsEnabled", endpoint, joinPath(path, "features"), parseBoolean),
    },
  };
}

function parseChatLiveStream(value: unknown, endpoint: string, path: string): ChatLiveStream {
  const objectValue = parseObject(value, endpoint, path);
  return {
    url: parseRequiredField(objectValue, "url", endpoint, path, parseString),
    authorization: parseRequiredField(objectValue, "authorization", endpoint, path, parseString),
    expiresAt: parseRequiredField(objectValue, "expiresAt", endpoint, path, parseNumber),
  };
}

function parseNullableChatLiveStream(
  value: unknown,
  endpoint: string,
  path: string,
): ChatLiveStream | null {
  if (value === null) {
    return null;
  }

  return parseChatLiveStream(value, endpoint, path);
}

function parseChatConversation(value: unknown, endpoint: string, path: string): ChatSessionSnapshot["conversation"] {
  const objectValue = parseObject(value, endpoint, path);

  return {
    messages: parseRequiredField(objectValue, "messages", endpoint, path, parseChatSessionHistoryMessageArray),
    updatedAt: parseRequiredField(objectValue, "updatedAt", endpoint, path, parseNumber),
    mainContentInvalidationVersion: parseRequiredField(
      objectValue,
      "mainContentInvalidationVersion",
      endpoint,
      path,
      parseNumber,
    ),
    hasOlder: parseOptionalField(objectValue, "hasOlder", endpoint, path, parseBoolean),
    oldestCursor: parseOptionalField(objectValue, "oldestCursor", endpoint, path, parseNullableString),
  };
}

function parseChatComposerSuggestion(
  value: unknown,
  endpoint: string,
  path: string,
): ChatComposerSuggestion {
  const objectValue = parseObject(value, endpoint, path);
  const source = parseRequiredField(objectValue, "source", endpoint, path, parseString);
  if (source !== "initial" && source !== "assistant_follow_up") {
    throw new ApiContractError(endpoint, joinPath(path, "source"), "a known composer suggestion source");
  }

  return {
    id: parseRequiredField(objectValue, "id", endpoint, path, parseString),
    text: parseRequiredField(objectValue, "text", endpoint, path, parseString),
    source,
    assistantItemId: parseRequiredField(objectValue, "assistantItemId", endpoint, path, parseNullableString),
  };
}

export function parseChatComposerSuggestionArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ChatComposerSuggestion> {
  return parseArray(value, endpoint, path, parseChatComposerSuggestion);
}

function parseChatActiveRun(value: unknown, endpoint: string, path: string): NonNullable<ChatSessionSnapshot["activeRun"]> {
  const objectValue = parseObject(value, endpoint, path);
  const liveValue = parseRequiredField(objectValue, "live", endpoint, path, parseObject);

  return {
    runId: parseRequiredField(objectValue, "runId", endpoint, path, parseString),
    status: parseLiteral(
      parseRequiredField(objectValue, "status", endpoint, path, parseString),
      endpoint,
      joinPath(path, "status"),
      "running",
    ),
    live: {
      cursor: parseRequiredField(liveValue, "cursor", endpoint, joinPath(path, "live"), parseNullableString),
      stream: parseRequiredField(liveValue, "stream", endpoint, joinPath(path, "live"), parseChatLiveStream),
    },
    lastHeartbeatAt: parseOptionalField(objectValue, "lastHeartbeatAt", endpoint, path, parseNumber),
  };
}

function parseNullableChatActiveRun(
  value: unknown,
  endpoint: string,
  path: string,
): ChatSessionSnapshot["activeRun"] {
  if (value === null) {
    return null;
  }

  return parseChatActiveRun(value, endpoint, path);
}

function parseChatStreamPosition(value: unknown, endpoint: string, path: string): Readonly<{
  itemId: string;
  responseIndex?: number;
  outputIndex: number;
  contentIndex: number | null;
  sequenceNumber: number | null;
}> {
  const objectValue = parseObject(value, endpoint, path);
  const responseIndex = parseOptionalField(objectValue, "responseIndex", endpoint, path, parseNumber);

  return {
    itemId: parseRequiredField(objectValue, "itemId", endpoint, path, parseString),
    responseIndex,
    outputIndex: parseRequiredField(objectValue, "outputIndex", endpoint, path, parseNumber),
    contentIndex: parseRequiredField(objectValue, "contentIndex", endpoint, path, parseNullableNumber),
    sequenceNumber: parseRequiredField(objectValue, "sequenceNumber", endpoint, path, parseNullableNumber),
  };
}

function parseContentPart(value: unknown, endpoint: string, path: string): ContentPart {
  const objectValue = parseObject(value, endpoint, path);
  const type = parseRequiredField(objectValue, "type", endpoint, path, parseContentPartType);

  if (type === "text") {
    return {
      type,
      text: parseRequiredField(objectValue, "text", endpoint, path, parseString),
    };
  }

  if (type === "image") {
    return {
      type,
      mediaType: parseRequiredField(objectValue, "mediaType", endpoint, path, parseString),
      base64Data: parseRequiredField(objectValue, "base64Data", endpoint, path, parseString),
    };
  }

  if (type === "file") {
    return {
      type,
      mediaType: parseRequiredField(objectValue, "mediaType", endpoint, path, parseString),
      base64Data: parseRequiredField(objectValue, "base64Data", endpoint, path, parseString),
      fileName: parseRequiredField(objectValue, "fileName", endpoint, path, parseString),
    };
  }

  if (type === "card") {
    const tags = parseRequiredField(objectValue, "tags", endpoint, path, parseStringArray);
    const legacyEffortLevel = parseOptionalField(objectValue, "effortLevel", endpoint, path, parseLegacyEffortLevel);

    return {
      type,
      cardId: parseRequiredField(objectValue, "cardId", endpoint, path, parseString),
      frontText: parseRequiredField(objectValue, "frontText", endpoint, path, parseString),
      backText: parseRequiredField(objectValue, "backText", endpoint, path, parseString),
      tags: appendLegacyEffortTag(tags, legacyEffortLevel),
    };
  }

  if (type === "tool_call") {
    return {
      type,
      id: parseOptionalField(objectValue, "id", endpoint, path, parseString),
      name: parseRequiredField(objectValue, "name", endpoint, path, parseString),
      status: parseRequiredField(objectValue, "status", endpoint, path, parseToolCallStatus),
      providerStatus: parseOptionalField(objectValue, "providerStatus", endpoint, path, parseNullableString),
      input: parseRequiredField(objectValue, "input", endpoint, path, parseNullableString),
      output: parseRequiredField(objectValue, "output", endpoint, path, parseNullableString),
      streamPosition: parseOptionalField(objectValue, "streamPosition", endpoint, path, parseChatStreamPosition),
    };
  }

  return {
    type,
    summary: parseRequiredField(objectValue, "summary", endpoint, path, parseString),
    streamPosition: parseOptionalField(objectValue, "streamPosition", endpoint, path, parseChatStreamPosition),
  };
}

export function readChatRunResult(value: JsonObject): ChatRunResult | undefined {
  const { runId, workspaceId, createdCardCount } = value;
  if (typeof runId !== "string" || runId === "" || typeof workspaceId !== "string" || workspaceId === ""
    || typeof createdCardCount !== "number" || !Number.isSafeInteger(createdCardCount) || createdCardCount < 0) return undefined;
  return { runId, workspaceId, createdCardCount };
}

function parseChatSessionHistoryMessage(
  value: unknown,
  endpoint: string,
  path: string,
): ChatSessionHistoryMessage {
  const objectValue = parseObject(value, endpoint, path);
  return {
    runResult: readChatRunResult(objectValue),
    role: parseRequiredField(objectValue, "role", endpoint, path, parseChatRole),
    content: parseRequiredField(objectValue, "content", endpoint, path, parseContentPartArray),
    timestamp: parseRequiredField(objectValue, "timestamp", endpoint, path, parseNumber),
    isError: parseRequiredField(objectValue, "isError", endpoint, path, parseBoolean),
    errorCode: parseOptionalField(objectValue, "errorCode", endpoint, path, parseNullableString) ?? null,
    isStopped: parseRequiredField(objectValue, "isStopped", endpoint, path, parseBoolean),
    cursor: parseOptionalField(objectValue, "cursor", endpoint, path, parseNullableString) ?? null,
    itemId: parseOptionalField(objectValue, "itemId", endpoint, path, parseNullableString) ?? null,
    completedAt: parseOptionalField(objectValue, "completedAt", endpoint, path, parseNullableNumber) ?? null,
  };
}

export function parseContentPartArray(value: unknown, endpoint: string, path: string): ReadonlyArray<ContentPart> {
  return parseArray(value, endpoint, path, parseContentPart);
}

function parseChatRole(value: unknown, endpoint: string, path: string): "user" | "assistant" {
  return parseEnum(value, endpoint, path, ["user", "assistant"]);
}

function parseContentPartType(
  value: unknown,
  endpoint: string,
  path: string,
): "text" | "image" | "file" | "card" | "tool_call" | "reasoning_summary" {
  return parseEnum(value, endpoint, path, ["text", "image", "file", "card", "tool_call", "reasoning_summary"]);
}

function parseToolCallStatus(value: unknown, endpoint: string, path: string): "started" | "completed" {
  return parseEnum(value, endpoint, path, ["started", "completed"]);
}

function parseOptionalCustomInstructions(objectValue: JsonObject, endpoint: string): string | null {
  return parseOptionalField(objectValue, "customInstructions", endpoint, "", parseNullableString) ?? null;
}

export function parseChatSessionSnapshotResponse(value: unknown, endpoint: string): ChatSessionSnapshot {
  const objectValue = parseObject(value, endpoint, "");
  return {
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, "", parseString),
    conversationScopeId: parseRequiredField(objectValue, "conversationScopeId", endpoint, "", parseString),
    conversation: parseRequiredField(objectValue, "conversation", endpoint, "", parseChatConversation),
    composerSuggestions: parseRequiredField(objectValue, "composerSuggestions", endpoint, "", parseChatComposerSuggestionArray),
    chatConfig: parseRequiredField(objectValue, "chatConfig", endpoint, "", parseChatConfig),
    activeRun: parseRequiredField(objectValue, "activeRun", endpoint, "", parseNullableChatActiveRun),
    customInstructions: parseOptionalCustomInstructions(objectValue, endpoint),
  };
}

function parseChatSessionHistoryMessageArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ChatSessionHistoryMessage> {
  return parseArray(value, endpoint, path, parseChatSessionHistoryMessage);
}

export function parseStartChatRunResponse(value: unknown, endpoint: string): StartChatRunResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    accepted: parseLiteral(parseRequiredField(objectValue, "accepted", endpoint, "", parseBoolean), endpoint, "accepted", true),
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, "", parseString),
    conversationScopeId: parseRequiredField(objectValue, "conversationScopeId", endpoint, "", parseString),
    conversation: parseRequiredField(objectValue, "conversation", endpoint, "", parseChatConversation),
    composerSuggestions: parseRequiredField(objectValue, "composerSuggestions", endpoint, "", parseChatComposerSuggestionArray),
    chatConfig: parseRequiredField(objectValue, "chatConfig", endpoint, "", parseChatConfig),
    activeRun: parseRequiredField(objectValue, "activeRun", endpoint, "", parseNullableChatActiveRun),
    customInstructions: parseOptionalCustomInstructions(objectValue, endpoint),
    acceptedRunId: typeof objectValue.acceptedRunId === "string" ? objectValue.acceptedRunId : undefined,
    deduplicated: parseOptionalField(objectValue, "deduplicated", endpoint, "", parseBoolean),
  };
}

function parseChatFileUploadTarget(value: unknown, endpoint: string, path: string): ChatFileUploadTarget {
  const objectValue = parseObject(value, endpoint, path);
  return {
    method: parseLiteral(
      parseRequiredField(objectValue, "method", endpoint, path, parseString),
      endpoint,
      joinPath(path, "method"),
      "PUT",
    ),
    url: parseRequiredField(objectValue, "url", endpoint, path, parseString),
    headers: parseRequiredField(objectValue, "headers", endpoint, path, parseStringRecord),
    expiresAt: parseRequiredField(objectValue, "expiresAt", endpoint, path, parseString),
  };
}

export function parseChatFileUploadResponse(value: unknown, endpoint: string): ChatFileUploadResponse {
  const objectValue = parseObject(value, endpoint, "");
  const uploadId = parseRequiredField(objectValue, "uploadId", endpoint, "", parseString);
  try {
    return {
      uploadId,
      upload: parseRequiredField(objectValue, "upload", endpoint, "", parseChatFileUploadTarget),
    };
  } catch (error) {
    if (error instanceof ApiContractError) {
      throw new ChatFileUploadTargetContractError(error, uploadId);
    }
    throw error;
  }
}

export function parseNewChatSessionResponse(value: unknown, endpoint: string): NewChatSessionResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ok: parseLiteral(parseRequiredField(objectValue, "ok", endpoint, "", parseBoolean), endpoint, "ok", true),
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, "", parseString),
    composerSuggestions: parseRequiredField(objectValue, "composerSuggestions", endpoint, "", parseChatComposerSuggestionArray),
    chatConfig: parseRequiredField(objectValue, "chatConfig", endpoint, "", parseChatConfig),
    customInstructions: parseOptionalCustomInstructions(objectValue, endpoint),
  };
}

export function parseWorkspaceChatInstructionsResponse(value: unknown, endpoint: string): WorkspaceChatInstructions {
  const objectValue = parseObject(value, endpoint, "");
  return {
    customInstructions: parseRequiredField(objectValue, "customInstructions", endpoint, "", parseNullableString),
    maxLength: parseRequiredField(objectValue, "maxLength", endpoint, "", parseNumber),
    canEdit: parseRequiredField(objectValue, "canEdit", endpoint, "", parseBoolean),
  };
}

export function parseStopChatRunResponse(value: unknown, endpoint: string): StopChatRunResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, "", parseString),
    stopped: parseRequiredField(objectValue, "stopped", endpoint, "", parseBoolean),
    stillRunning: parseRequiredField(objectValue, "stillRunning", endpoint, "", parseBoolean),
  };
}

function parseChatSessionHistorySummary(
  value: unknown,
  endpoint: string,
  path: string,
): ChatSessionHistorySummary {
  const objectValue = parseObject(value, endpoint, path);
  return {
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, path, parseString),
    title: parseRequiredField(objectValue, "title", endpoint, path, parseNullableString),
    hasCustomTitle: parseRequiredField(objectValue, "hasCustomTitle", endpoint, path, parseBoolean),
    preview: parseRequiredField(objectValue, "preview", endpoint, path, parseNullableString),
    messageCount: parseRequiredField(objectValue, "messageCount", endpoint, path, parseNonNegativeInteger),
    createdAt: parseRequiredField(objectValue, "createdAt", endpoint, path, parseNumber),
    lastActivityAt: parseRequiredField(objectValue, "lastActivityAt", endpoint, path, parseNumber),
  };
}

function parseChatSessionHistorySummaryArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ChatSessionHistorySummary> {
  return parseArray(value, endpoint, path, parseChatSessionHistorySummary);
}

export function parseChatSessionsListResponse(value: unknown, endpoint: string): ChatSessionsListResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    sessions: parseRequiredField(objectValue, "sessions", endpoint, "", parseChatSessionHistorySummaryArray),
    nextCursor: parseRequiredField(objectValue, "nextCursor", endpoint, "", parseNullableString),
  };
}

export function parseChatSessionRenameResponse(value: unknown, endpoint: string): ChatSessionHistorySummary {
  return parseChatSessionHistorySummary(value, endpoint, "");
}

export function parseChatSessionArchiveResponse(value: unknown, endpoint: string): ChatSessionArchiveResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, "", parseString),
    archivedAt: parseRequiredField(objectValue, "archivedAt", endpoint, "", parseNumber),
  };
}

export function parseChatTranscriptionResponse(value: unknown, endpoint: string): ChatTranscriptionResponse {
  const objectValue = parseObject(value, endpoint, "");
  return {
    text: parseRequiredField(objectValue, "text", endpoint, "", parseString),
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, "", parseString),
  };
}
