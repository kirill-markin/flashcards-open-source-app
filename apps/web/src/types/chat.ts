import type { BrowserGuestCapabilities } from "./account";
import type { EntitlementSnapshot } from "./entitlement";
import type { Locale } from "../i18n/types";

export type ChatTranscriptionSource = "ios" | "web";

export type ChatTranscriptionResponse = Readonly<{
  text: string;
  sessionId: string;
}>;

export type AiUsageAccountKind = "account" | "guest";

export type BrowserGuestAiTrialFeature = "chat" | "dictation" | "images";

export type BrowserGuestAiTrialQuota = Readonly<{
  feature: BrowserGuestAiTrialFeature;
  scope: "guest" | "shared";
  resetsAt: string | null;
}>;

export type BrowserGuestAiRefusal = BrowserGuestAiTrialQuota | Readonly<{
  feature: BrowserGuestAiTrialFeature;
  scope: "sign_in";
  resetsAt: null;
}>;

export type BrowserGuestAiTrialFeatureStatus = Readonly<{
  lifetimeLimit: number;
  lifetimeRemaining: number;
  sharedDailyLimit: number;
  sharedAvailable: boolean;
}>;

export type BrowserGuestAiTrialStatus = Readonly<{
  version: 1;
  enabled: boolean;
  sharedResetsAt: string;
  maxRecordingSeconds: number;
  chat: BrowserGuestAiTrialFeatureStatus;
  dictation: BrowserGuestAiTrialFeatureStatus;
  images: BrowserGuestAiTrialFeatureStatus;
}>;

export type StandaloneGuestChatBudget = Readonly<{
  guestMonthlyMessages: number;
  sharedDailyMessages: number;
  monthlyUsedMessages: number;
  monthlyRemainingMessages: number;
  sharedDailyRemainingMessages: number;
  remainingMessages: number;
  monthStartsAt: string;
  monthEndsAt: string;
  dayEndsAt: string;
}>;

export type AiUsageStatus = Readonly<{
  accountKind: AiUsageAccountKind;
  entitlement?: EntitlementSnapshot;
  premiumAiMonthlyMessages?: number | null;
  browserGuestAiTrial: BrowserGuestAiTrialStatus | null;
  standaloneGuestChatBudget?: StandaloneGuestChatBudget | null;
  standaloneGuestChatCanSignIn?: boolean;
  browserGuestCapabilities?: BrowserGuestCapabilities | null;
  usage: Readonly<{
    monthEndsAt: string;
    usedMessages?: number;
    remainingMessages: number | null;
    ownKeyMessages: number;
  }>;
}>;

export type ChatRunResult = Readonly<{
  runId: string;
  workspaceId: string;
  createdCardCount: number;
}>;

export type ChatSessionHistoryMessage = Readonly<{
  runResult?: ChatRunResult;
  role: "user" | "assistant";
  content: ReadonlyArray<ContentPart>;
  timestamp: number;
  isError: boolean;
  errorCode: string | null;
  isStopped: boolean;
  cursor: string | null;
  itemId: string | null;
  completedAt: number | null;
}>;

export type ChatConfig = Readonly<{
  features: Readonly<{
    dictationEnabled: boolean;
    attachmentsEnabled: boolean;
  }>;
}>;

export type ChatLiveStream = Readonly<{
  url: string;
  authorization: string;
  expiresAt: number;
}>;

export type ChatConversation = Readonly<{
  messages: ReadonlyArray<ChatSessionHistoryMessage>;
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
    stream: ChatLiveStream;
  }>;
  lastHeartbeatAt?: number;
}>;

export type ChatComposerSuggestion = Readonly<{
  id: string;
  text: string;
  source: "initial" | "assistant_follow_up";
  assistantItemId: string | null;
}>;

export type ChatSessionSnapshot = Readonly<{
  sessionId: string;
  conversationScopeId: string;
  conversation: ChatConversation;
  composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
  chatConfig: ChatConfig;
  activeRun: ChatActiveRun | null;
  /** The workspace's chat custom instructions; an older backend omits the field, read as null. */
  customInstructions: string | null;
}>;

/** A file or image staged through `POST /chat/files/uploads`; the backend stores it as a session file. */
export type UploadContentPart = Readonly<{
  type: "upload";
  uploadId: string;
  fileName: string;
  mediaType: string;
}>;

export type StartChatRunContentPart = TextContentPart | CardContentPart | UploadContentPart;

export type StartChatRunRequestBody = Readonly<{
  sessionId: string;
  // Optional on the wire until the minimum supported backend and first-party AI
  // client versions are greater than 1.5.0.
  workspaceId?: string;
  allowNonCurrentSession?: true;
  clientRequestId: string;
  content: ReadonlyArray<StartChatRunContentPart>;
  timezone: string;
  // Optional on the wire until the minimum supported backend and first-party AI
  // client versions are greater than 1.5.0.
  uiLocale?: Locale;
}>;

export type StartChatRunResponse = ChatSessionSnapshot & Readonly<{
  accepted: true;
  acceptedRunId?: string;
  deduplicated?: boolean;
}>;

export type ChatFileUploadRequestBody = Readonly<{
  fileName: string;
  mediaType: string;
  sizeBytes: number;
}>;

export type ChatFileUploadTarget = Readonly<{
  method: "PUT";
  url: string;
  headers: Readonly<Record<string, string>>;
  expiresAt: string;
}>;

export type ChatFileUploadResponse = Readonly<{
  uploadId: string;
  upload: ChatFileUploadTarget;
}>;

export type NewChatSessionRequestBody = Readonly<{
  sessionId: string;
  // Optional on the wire until the minimum supported backend and first-party AI
  // client versions are greater than 1.5.0.
  workspaceId?: string;
  // Optional on the wire until the minimum supported backend and first-party AI
  // client versions are greater than 1.5.0.
  uiLocale?: Locale;
}>;

export type NewChatSessionResponse = Readonly<{
  ok: true;
  sessionId: string;
  composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
  chatConfig: ChatConfig;
  customInstructions: string | null;
}>;

/** `GET`/`POST /workspaces/:workspaceId/chat-instructions`; the server owns `maxLength`. */
export type WorkspaceChatInstructions = Readonly<{
  customInstructions: string | null;
  maxLength: number;
  canEdit: boolean;
}>;

export type StopChatRunResponse = Readonly<{
  sessionId: string;
  stopped: boolean;
  stillRunning: boolean;
}>;

export type ChatSessionHistorySummary = Readonly<{
  sessionId: string;
  title: string | null;
  hasCustomTitle: boolean;
  preview: string | null;
  messageCount: number;
  createdAt: number;
  lastActivityAt: number;
}>;

export type ChatSessionsListResponse = Readonly<{
  sessions: ReadonlyArray<ChatSessionHistorySummary>;
  nextCursor: string | null;
}>;

export type ChatSessionArchiveResponse = Readonly<{
  sessionId: string;
  archivedAt: number;
}>;

export type StopChatRunRequestBody = Readonly<{
  sessionId: string;
  // Optional on the wire until the minimum supported backend and first-party AI
  // client versions are greater than 1.5.0.
  workspaceId?: string;
  // TODO: Make runId required once the minimum supported first-party AI client
  // version is greater than 1.5.0. This optional path supports older releases.
  runId?: string;
}>;

export type ChatRole = "user" | "assistant";

export type TextContentPart = Readonly<{
  type: "text";
  text: string;
}>;

export type ImageContentPart = Readonly<{
  type: "image";
  mediaType: string;
  base64Data: string;
}>;

export type FileContentPart = Readonly<{
  type: "file";
  mediaType: string;
  base64Data: string;
  fileName: string;
}>;

export type CardContentPart = Readonly<{
  type: "card";
  cardId: string;
  frontText: string;
  backText: string;
  tags: ReadonlyArray<string>;
}>;

export type ToolCallContentPart = Readonly<{
  type: "tool_call";
  id?: string;
  name: string;
  status: "started" | "completed";
  providerStatus?: string | null;
  input: string | null;
  output: string | null;
  streamPosition?: Readonly<{
    itemId: string;
    responseIndex?: number;
    outputIndex: number;
    contentIndex: number | null;
    sequenceNumber: number | null;
  }>;
}>;

export type ReasoningSummaryContentPart = Readonly<{
  type: "reasoning_summary";
  reasoningId?: string;
  summary: string;
  status?: "started" | "completed";
  streamPosition?: Readonly<{
    itemId: string;
    responseIndex?: number;
    outputIndex: number;
    contentIndex: number | null;
    sequenceNumber: number | null;
  }>;
}>;

export type ContentPart =
  | TextContentPart
  | ImageContentPart
  | FileContentPart
  | CardContentPart
  | ToolCallContentPart
  | ReasoningSummaryContentPart;

export type ChatMessage = Readonly<{
  role: ChatRole;
  content: ReadonlyArray<ContentPart>;
}>;
