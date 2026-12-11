import { getChatConfig, type ChatConfig } from "./config";
import type { ChatLiveStreamEnvelope } from "./live/auth";
import {
  getAssistantMessageCompletedAt,
  type ArchivedChatSession,
  type ChatSessionHistorySummary,
  type PaginatedChatMessages,
  type PersistedChatMessageItem,
  type ChatSessionSnapshot,
} from "./store";
import type { ChatComposerSuggestion } from "./composerSuggestions";
import type { ContentPart, FileContentPart, ImageContentPart, ReasoningSummaryContentPart } from "./types";

type ChatConversationMessage = Readonly<{
  role: "user" | "assistant";
  content: ReadonlyArray<ChatWireContentPart>;
  timestamp: number;
  isError: boolean;
  /** Clients translate a known code and show the text content otherwise. */
  errorCode: string | null;
  isStopped: boolean;
  cursor: string | null;
  itemId: string | null;
  /** Server epoch ms when a terminal assistant message finished; null otherwise. */
  completedAt: number | null;
}>;

export type ChatConversation = Readonly<{
  messages: ReadonlyArray<ChatConversationMessage>;
  updatedAt: number;
  mainContentInvalidationVersion: number;
  hasOlder?: boolean;
  oldestCursor?: string | null;
}>;

export type ChatActiveRun = Readonly<{
  runId: string;
  status: "running";
  live: Readonly<{
    cursor: string | null;
    stream: ChatLiveStreamEnvelope;
  }>;
  lastHeartbeatAt?: number;
}>;

export type ChatConversationEnvelope = Readonly<{
  sessionId: string;
  conversationScopeId: string;
  conversation: ChatConversation;
  composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
  chatConfig: ChatConfig;
  activeRun: ChatActiveRun | null;
  customInstructions: string | null;
}>;

export type ChatAcceptedConversationEnvelope = ChatConversationEnvelope & Readonly<{
  accepted: true;
  acceptedRunId: string;
  deduplicated?: boolean;
}>;

export type ChatStopResponse = Readonly<{
  sessionId: string;
  conversationScopeId: string;
  runId: string | null;
  stopped: boolean;
  stillRunning: boolean;
}>;

export type ChatSessionsListResponse = Readonly<{
  sessions: ReadonlyArray<ChatSessionHistorySummary>;
  nextCursor: string | null;
}>;

export type ChatSessionRenameResponse = ChatSessionHistorySummary;

export type ChatSessionArchiveResponse = ArchivedChatSession;

type ChatLiveEventMetadata = Readonly<{
  sessionId: string;
  conversationScopeId: string;
  runId: string;
  cursor: string | null;
  sequenceNumber: number;
  streamEpoch: string;
}>;

export type ChatRunTerminalOutcome =
  | "completed"
  | "stopped"
  | "error"
  | "reset_required";

export type ChatLiveEvent =
  | (ChatLiveEventMetadata & Readonly<{
    type: "assistant_delta";
    text: string;
    itemId: string;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "assistant_tool_call";
    toolCallId: string;
    name: string;
    status: "started" | "completed";
    input: string | null;
    output: string | null;
    providerStatus?: string | null;
    itemId: string;
    outputIndex: number;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "assistant_reasoning_started";
    reasoningId: string;
    itemId: string;
    outputIndex: number;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "assistant_reasoning_summary";
    reasoningId: string;
    summary: string;
    itemId: string;
    outputIndex: number;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "assistant_reasoning_done";
    reasoningId: string;
    itemId: string;
    outputIndex: number;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "assistant_message_done";
    itemId: string;
    content: ReadonlyArray<ChatWireContentPart>;
    isError: boolean;
    errorCode: string | null;
    isStopped: boolean;
    completedAt: number | null;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "composer_suggestions_updated";
    suggestions: ReadonlyArray<ChatComposerSuggestion>;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "repair_status";
    message: string;
    attempt: number;
    maxAttempts: number;
    toolName: string | null;
  }>)
  | (ChatLiveEventMetadata & Readonly<{
    type: "run_terminal";
    outcome: ChatRunTerminalOutcome;
    message?: string;
    assistantItemId?: string;
    isError?: boolean;
    isStopped?: boolean;
  }>);

export type ChatLiveEventPayload =
  | Readonly<{
    type: "assistant_delta";
    cursor: string;
    text: string;
    itemId: string;
  }>
  | Readonly<{
    type: "assistant_tool_call";
    cursor: string;
    toolCallId: string;
    name: string;
    status: "started" | "completed";
    input: string | null;
    output: string | null;
    providerStatus?: string | null;
    itemId: string;
    outputIndex: number;
  }>
  | Readonly<{
    type: "assistant_reasoning_started";
    cursor: string;
    reasoningId: string;
    itemId: string;
    outputIndex: number;
  }>
  | Readonly<{
    type: "assistant_reasoning_summary";
    cursor: string;
    reasoningId: string;
    summary: string;
    itemId: string;
    outputIndex: number;
  }>
  | Readonly<{
    type: "assistant_reasoning_done";
    cursor: string;
    reasoningId: string;
    itemId: string;
    outputIndex: number;
  }>
  | Readonly<{
    type: "assistant_message_done";
    cursor: string;
    itemId: string;
    content: ReadonlyArray<ContentPart>;
    isError: boolean;
    errorCode: string | null;
    isStopped: boolean;
    completedAt: number | null;
  }>
  | Readonly<{
    type: "composer_suggestions_updated";
    cursor: string | null;
    suggestions: ReadonlyArray<ChatComposerSuggestion>;
  }>
  | Readonly<{
    type: "repair_status";
    cursor: string | null;
    message: string;
    attempt: number;
    maxAttempts: number;
    toolName: string | null;
  }>
  | Readonly<{
    type: "run_terminal";
    cursor: string | null;
    outcome: ChatRunTerminalOutcome;
    message?: string;
    assistantItemId?: string;
    isError?: boolean;
    isStopped?: boolean;
  }>;

/** Released clients decode attachments in this shape and never receive their bytes or file references. */
type ChatWireAttachmentContentPart =
  | Readonly<{ type: "image"; mediaType: string; base64Data: "" }>
  | Readonly<{ type: "file"; mediaType: string; base64Data: ""; fileName: string }>;

export type ChatWireContentPart =
  | Exclude<ContentPart, ImageContentPart | FileContentPart | ReasoningSummaryContentPart>
  | Omit<ReasoningSummaryContentPart, "streamStatus">
  | ChatWireAttachmentContentPart
  | (Extract<ContentPart, Readonly<{ type: "card" }>> & Readonly<{ effortLevel: "fast" }>);

export function buildConversationScopeId(sessionId: string): string {
  return sessionId;
}

function toLegacyChatWireContentPart(part: ContentPart): ChatWireContentPart {
  if (part.type === "card") {
    return {
      type: "card",
      cardId: part.cardId,
      frontText: part.frontText,
      backText: part.backText,
      tags: part.tags,
      // TODO(final-wire-drop): Remove effortLevel after old mobile chat wire decoders are unsupported.
      effortLevel: "fast",
    };
  }

  if (part.type === "image") {
    return {
      type: "image",
      mediaType: part.mediaType,
      base64Data: "",
    };
  }

  if (part.type === "file") {
    return {
      type: "file",
      mediaType: part.mediaType,
      base64Data: "",
      fileName: part.fileName,
    };
  }

  if (part.type === "reasoning_summary") {
    const { streamStatus: _streamStatus, ...wirePart } = part;
    return wirePart;
  }

  return part;
}

export function toLegacyChatWireContentParts(
  content: ReadonlyArray<ContentPart>,
): ReadonlyArray<ChatWireContentPart> {
  return content.map(toLegacyChatWireContentPart);
}

export function toConversationMessage(
  message: Readonly<{
    role: "user" | "assistant";
    content: ReadonlyArray<ContentPart>;
    timestamp: number;
    isError: boolean;
    errorCode: string | null;
    isStopped: boolean;
    cursor: string | null;
    itemId: string | null;
    completedAt: number | null;
  }>,
): ChatConversationMessage {
  return {
    role: message.role,
    content: toLegacyChatWireContentParts(message.content),
    timestamp: message.timestamp,
    isError: message.isError,
    errorCode: message.errorCode,
    isStopped: message.isStopped,
    cursor: message.cursor,
    itemId: message.itemId,
    completedAt: message.completedAt,
  };
}

export function toConversationMessageFromPersisted(
  message: PersistedChatMessageItem,
): ChatConversationMessage {
  return toConversationMessage({
    role: message.role,
    content: message.content,
    timestamp: message.timestamp,
    isError: message.isError,
    errorCode: message.errorCode,
    isStopped: message.isStopped,
    cursor: String(message.itemOrder),
    itemId: message.role === "assistant" ? message.itemId : null,
    completedAt: getAssistantMessageCompletedAt(message),
  });
}

export function buildConversationEnvelope(
  params: Readonly<{
    sessionId: string;
    updatedAt: number;
    mainContentInvalidationVersion: number;
    messages: ReadonlyArray<ChatConversationMessage>;
    composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
    activeRun: ChatActiveRun | null;
    hasOlder?: boolean;
    oldestCursor?: string | null;
    chatConfig?: ChatConfig;
    customInstructions: string | null;
  }>,
): ChatConversationEnvelope {
  return {
    sessionId: params.sessionId,
    conversationScopeId: buildConversationScopeId(params.sessionId),
    conversation: {
      messages: params.messages,
      updatedAt: params.updatedAt,
      mainContentInvalidationVersion: params.mainContentInvalidationVersion,
      ...(params.hasOlder === undefined ? {} : { hasOlder: params.hasOlder }),
      ...(params.oldestCursor === undefined ? {} : { oldestCursor: params.oldestCursor }),
    },
    composerSuggestions: params.composerSuggestions,
    chatConfig: params.chatConfig ?? getChatConfig(),
    activeRun: params.activeRun,
    customInstructions: params.customInstructions,
  };
}

export function buildConversationEnvelopeFromSnapshot(
  snapshot: ChatSessionSnapshot,
  activeRun: ChatActiveRun | null,
): ChatConversationEnvelope {
  return buildConversationEnvelope({
    sessionId: snapshot.sessionId,
    updatedAt: snapshot.updatedAt,
    mainContentInvalidationVersion: snapshot.mainContentInvalidationVersion,
    messages: snapshot.messages.map((message) => toConversationMessage(message)),
    composerSuggestions: snapshot.composerSuggestions,
    activeRun,
    customInstructions: snapshot.customInstructions,
  });
}

export function buildConversationEnvelopeFromPaginatedSession(
  snapshot: ChatSessionSnapshot,
  page: PaginatedChatMessages,
  activeRun: ChatActiveRun | null,
): ChatConversationEnvelope {
  return buildConversationEnvelope({
    sessionId: snapshot.sessionId,
    updatedAt: snapshot.updatedAt,
    mainContentInvalidationVersion: snapshot.mainContentInvalidationVersion,
    messages: page.messages.map((message) => toConversationMessageFromPersisted(message)),
    composerSuggestions: snapshot.composerSuggestions,
    activeRun,
    customInstructions: snapshot.customInstructions,
    hasOlder: page.hasOlder,
    oldestCursor: page.oldestCursor,
  });
}

export function buildActiveRun(
  snapshot: ChatSessionSnapshot,
  cursor: string | null,
  stream: ChatLiveStreamEnvelope,
): ChatActiveRun {
  if (snapshot.activeRunId === null) {
    throw new Error(`Chat session ${snapshot.sessionId} is missing activeRunId while running`);
  }

  return {
    runId: snapshot.activeRunId,
    status: "running",
    live: {
      cursor,
      stream,
    },
    ...(snapshot.activeRunHeartbeatAt === null
      ? {}
      : { lastHeartbeatAt: snapshot.activeRunHeartbeatAt }),
  };
}

export function createChatLiveEventSerializer(
  params: Readonly<{
    sessionId: string;
    conversationScopeId: string;
    runId: string;
    streamEpoch: string;
  }>,
): (event: ChatLiveEventPayload) => ChatLiveEvent {
  let sequenceNumber = 0;

  return (event: ChatLiveEventPayload): ChatLiveEvent => {
    sequenceNumber += 1;

    const metadata = {
      sessionId: params.sessionId,
      conversationScopeId: params.conversationScopeId,
      runId: params.runId,
      cursor: event.cursor,
      sequenceNumber,
      streamEpoch: params.streamEpoch,
    };

    if (event.type === "assistant_message_done") {
      return {
        ...event,
        ...metadata,
        content: toLegacyChatWireContentParts(event.content),
      };
    }

    return {
      ...event,
      ...metadata,
    };
  };
}
