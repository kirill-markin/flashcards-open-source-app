import { MemoryRouter } from "react-router";
import { StrictMode, act, createElement, useEffect, useLayoutEffect, type ReactNode } from "react";
import ReactDOM from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { AppErrorDialogProvider } from "../../../../appError/AppErrorContext";
import { I18nProvider, loadTranslationCatalog, resolveLocaleState, useI18n } from "../../../../i18n";
import type { Locale, LocalePreference } from "../../../../i18n/types";
import type {
  ChatFileUploadRequestBody,
  ChatSessionSnapshot,
  StartChatRunRequestBody,
} from "../../../../types";
import type { AnalyticsSurface } from "../../../../analytics/events";
import { defaultChatConfig } from "../../../sessionController/support/config";
import { loadChatSessionWarmStartSnapshot } from "../../../sessionController/lifecycle/warmStart";
import { ChatDraftProvider } from "../../../composer/drafts/ChatDraftContext";
import { AIChatPreferencesProvider } from "../../../preferences/AIChatPreferencesContext";
import { ChatSessionControllerProvider } from "../../../sessionController";
import {
  loadChatDraftWorkspaceState,
  readChatDraftForSession,
} from "../../../composer/drafts/chatDraftStorage";
import { createChatPanelTestBrowserEnvironment } from "./ChatPanelTestBrowserEnvironment";

const {
  ApiErrorMock,
  ApiNetworkErrorMock,
  AuthRedirectErrorMock,
  ApiContractErrorMock,
  ChatLiveContractErrorMock,
  ChatLiveHttpErrorMock,
  ChatLiveTransportErrorMock,
  addWebBreadcrumbMock,
  captureWebExceptionMock,
  captureWebWarningMock,
  setWebObservabilityUserMock,
  useChatLayoutMock,
  useAppDataMock,
  getChatSnapshotMock,
  getCurrentChatSnapshotMock,
  listChatSessionsMock,
  archiveChatSessionMock,
  startChatRunMock,
  createNewChatSessionMock,
  stopChatRunMock,
  transcribeChatAudioMock,
  bindSessionIdentitySignalMock,
  createChatFileUploadMock,
  putChatFileUploadMock,
  ChatFileUploadTransferErrorMock,
  loadAiUsageMock,
  consumeChatLiveStreamMock,
  listOutboxRecordsMock,
  checkFileSizeMock,
  prepareAttachmentMock,
  recompressImageAttachmentMock,
  findPendingAttachmentLimitViolationMock,
  ChatAttachmentTooLargeErrorMock,
  isBinaryPendingAttachmentMock,
  trackAnalyticsEventMock,
} = vi.hoisted(() => ({
  ApiErrorMock: class ApiError extends Error {
    readonly statusCode: number;
    readonly code: string | null;
    readonly requestId: string | null;

    constructor(statusCode: number, message: string, code: string | null = null) {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
      this.requestId = null;
    }
  },
  ApiNetworkErrorMock: class ApiNetworkError extends Error {
    readonly statusCode: number;
    readonly code: string;
    readonly requestId: string | null;
    readonly endpoint: string;
    readonly responseBodyKind: "empty";
    readonly originalErrorName: string;
    readonly originalErrorMessage: string;
    readonly attemptCount: number;

    constructor(params: Readonly<{
      endpoint: string;
      originalErrorName: string;
      originalErrorMessage: string;
      attemptCount: number;
    }>) {
      super(`The API is unavailable. Try again. (${params.endpoint}; ${params.originalErrorName}: ${params.originalErrorMessage})`);
      this.name = "ApiNetworkError";
      this.statusCode = 0;
      this.code = "API_NETWORK_ERROR";
      this.requestId = null;
      this.endpoint = params.endpoint;
      this.responseBodyKind = "empty";
      this.originalErrorName = params.originalErrorName;
      this.originalErrorMessage = params.originalErrorMessage;
      this.attemptCount = params.attemptCount;
    }
  },
  AuthRedirectErrorMock: class AuthRedirectError extends Error {
    readonly redirectUrl: string;

    constructor(redirectUrl: string) {
      super("Browser session expired. Redirecting to sign in.");
      this.redirectUrl = redirectUrl;
    }
  },
  ApiContractErrorMock: class ApiContractError extends Error {
    readonly endpoint: string;
    readonly fieldPath: string;
    readonly expected: string;

    constructor(endpoint: string, fieldPath: string, expected: string) {
      super(`Invalid API response for ${endpoint}: ${fieldPath} must be ${expected}`);
      this.name = "ApiContractError";
      this.endpoint = endpoint;
      this.fieldPath = fieldPath;
      this.expected = expected;
    }
  },
  ChatLiveContractErrorMock: class ChatLiveContractError extends Error {
    readonly eventType: string | null;
    readonly payloadSnippet: string;
    requestId: string | null;
    statusCode: number | null;
    code: string | null;

    constructor(message: string, eventType: string | null, payload: string) {
      super(message);
      this.name = "ChatLiveContractError";
      this.eventType = eventType;
      this.payloadSnippet = payload.trim().slice(0, 240);
      this.requestId = null;
      this.statusCode = null;
      this.code = null;
    }
  },
  ChatLiveHttpErrorMock: class ChatLiveHttpError extends Error {
    readonly statusCode: number;
    readonly requestId: string | null;
    readonly code: string | null;
    readonly retryAfterMs: number | null;

    constructor(
      message: string,
      statusCode: number,
      requestId: string | null,
      code: string | null,
      retryAfterMs: number | null,
    ) {
      super(message);
      this.name = "ChatLiveHttpError";
      this.statusCode = statusCode;
      this.requestId = requestId;
      this.code = code;
      this.retryAfterMs = retryAfterMs;
    }
  },
  ChatLiveTransportErrorMock: class ChatLiveTransportError extends Error {
    readonly requestId: string | null;
    readonly statusCode: number | null;
    readonly code: string | null;
    readonly originalErrorName: string | null;

    constructor(
      message: string,
      metadata: Readonly<{
        requestId: string | null;
        statusCode: number | null;
        code: string | null;
      }>,
      originalErrorName: string | null,
      cause: unknown,
    ) {
      super(message, { cause });
      this.name = "ChatLiveTransportError";
      this.requestId = metadata.requestId;
      this.statusCode = metadata.statusCode;
      this.code = metadata.code;
      this.originalErrorName = originalErrorName;
    }
  },
  addWebBreadcrumbMock: vi.fn(),
  captureWebExceptionMock: vi.fn(),
  captureWebWarningMock: vi.fn(),
  setWebObservabilityUserMock: vi.fn(),
  useChatLayoutMock: vi.fn(),
  useAppDataMock: vi.fn(),
  getChatSnapshotMock: vi.fn(),
  getCurrentChatSnapshotMock: vi.fn(),
  listChatSessionsMock: vi.fn(),
  archiveChatSessionMock: vi.fn(),
  startChatRunMock: vi.fn(),
  createNewChatSessionMock: vi.fn(),
  stopChatRunMock: vi.fn(),
  transcribeChatAudioMock: vi.fn(),
  bindSessionIdentitySignalMock: vi.fn((signal: AbortSignal) => ({ signal, dispose: () => undefined })),
  createChatFileUploadMock: vi.fn(),
  putChatFileUploadMock: vi.fn(),
  ChatFileUploadTransferErrorMock: class ChatFileUploadTransferError extends Error {
    readonly statusCode: number | null;

    constructor(statusCode: number | null, message: string) {
      super(message);
      this.name = "ChatFileUploadTransferError";
      this.statusCode = statusCode;
    }
  },
  loadAiUsageMock: vi.fn(),
  consumeChatLiveStreamMock: vi.fn(),
  listOutboxRecordsMock: vi.fn(),
  checkFileSizeMock: vi.fn(),
  prepareAttachmentMock: vi.fn(),
  recompressImageAttachmentMock: vi.fn(),
  findPendingAttachmentLimitViolationMock: vi.fn(),
  ChatAttachmentTooLargeErrorMock: class ChatAttachmentTooLargeError extends Error {
    constructor() {
      super("AI chat attachment is too large.");
      this.name = "ChatAttachmentTooLargeError";
    }
  },
  isBinaryPendingAttachmentMock: vi.fn(),
  trackAnalyticsEventMock: vi.fn(),
}));

vi.mock("../../../../appData", () => ({
  useAppData: useAppDataMock,
}));

vi.mock("../../../../appData/context/recentTagBadges", () => {
  const recordRecentTagBadges = vi.fn();
  return { useRecordRecentTagBadges: () => recordRecentTagBadges };
});

vi.mock("../../../layout/ChatLayoutContext", () => ({
  useChatLayout: useChatLayoutMock,
}));

vi.mock("../../../../api", () => ({
  ApiError: ApiErrorMock,
  ApiNetworkError: ApiNetworkErrorMock,
  AuthRedirectError: AuthRedirectErrorMock,
  ApiContractError: ApiContractErrorMock,
  getChatSnapshot: getChatSnapshotMock,
  getChatSnapshotWithResumeDiagnostics: getChatSnapshotMock,
  getCurrentChatSnapshot: getCurrentChatSnapshotMock,
  getCurrentChatSnapshotWithResumeDiagnostics: getCurrentChatSnapshotMock,
  listChatSessions: listChatSessionsMock,
  archiveChatSession: archiveChatSessionMock,
  startChatRun: startChatRunMock,
  createNewChatSession: createNewChatSessionMock,
  stopChatRun: stopChatRunMock,
  transcribeChatAudio: transcribeChatAudioMock,
  bindSessionIdentitySignal: bindSessionIdentitySignalMock,
  createChatFileUpload: createChatFileUploadMock,
  putChatFileUpload: putChatFileUploadMock,
  ChatFileUploadTransferError: ChatFileUploadTransferErrorMock,
  loadAiUsage: loadAiUsageMock,
}));

// The composer's dictation path reports `dictation_started` and `dictation_failed`, and its
// attachment path reports `media_attached` and `media_upload_failed`. Only `track` is replaced, so
// the real reason mapping still runs against the API error mocks above, and the surface reads as
// the one the chat composer sits on, so the attachment reports take their reporting path rather
// than the null-surface one.
vi.mock("../../../../analytics/client", () => ({
  track: trackAnalyticsEventMock,
  readCurrentAnalyticsSurface: (): AnalyticsSurface => "ai",
}));

vi.mock("../../../../observability/webObservability", () => ({
  addWebBreadcrumb: addWebBreadcrumbMock,
  captureWebException: captureWebExceptionMock,
  captureWebWarning: captureWebWarningMock,
  normalizeCaughtError: (error: unknown): Error => {
    if (error instanceof Error) {
      return error;
    }

    return new Error(`Caught non-Error value of type ${typeof error}`);
  },
  setWebObservabilityUser: setWebObservabilityUserMock,
}));

vi.mock("../../../../localDb/sync/outbox", () => ({
  listOutboxRecords: listOutboxRecordsMock,
}));

vi.mock("../../../streaming/liveStream", () => ({
  ChatLiveContractError: ChatLiveContractErrorMock,
  ChatLiveHttpError: ChatLiveHttpErrorMock,
  ChatLiveTransportError: ChatLiveTransportErrorMock,
  consumeChatLiveStream: consumeChatLiveStreamMock,
}));

vi.mock("../../../attachments/FileAttachment", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../attachments/FileAttachment")>(),
  checkFileSize: checkFileSizeMock,
  prepareAttachment: prepareAttachmentMock,
  recompressImageAttachment: recompressImageAttachmentMock,
  findPendingAttachmentLimitViolation: findPendingAttachmentLimitViolationMock,
  ChatAttachmentTooLargeError: ChatAttachmentTooLargeErrorMock,
  isChatAttachmentTooLargeError: (error: unknown) => error instanceof ChatAttachmentTooLargeErrorMock,
  isExpectedImageAttachmentPreparationError: () => false,
  isBinaryPendingAttachment: isBinaryPendingAttachmentMock,
  EXTRA_AGGRESSIVE_IMAGE_COMPRESSION: {
    maxSidePixels: 1_280,
    quality: 0.55,
  },
}));

import { ChatPanel } from "../../ChatPanel";

type ChatPanelTestHarness = Readonly<{
  getContainer: () => HTMLDivElement;
  getScrollToMock: () => ReturnType<typeof vi.fn>;
  getClipboardWriteTextMock: () => ReturnType<typeof vi.fn>;
  getAlertMock: () => ReturnType<typeof vi.fn>;
  setMessagesScrollerMetrics: (metrics: MessagesScrollerMetrics) => void;
  setMobileViewport: (isMobile: boolean) => void;
  flushAsync: () => Promise<void>;
  renderChatPanel: (mode?: "sidebar" | "fullscreen") => Promise<void>;
  renderChatPanelStrictMode: () => Promise<void>;
  renderChatPanelShell: (panel: ReactNode, shouldUseStrictMode: boolean) => Promise<void>;
  hideChatPanel: () => Promise<void>;
  setLocalePreference: (localePreference: LocalePreference) => Promise<void>;
  unmountChatPanel: () => Promise<void>;
  sendMessage: (text: string) => Promise<void>;
  clickNewConversation: () => Promise<void>;
  clickStop: () => Promise<void>;
  clickAddAttachment: () => Promise<void>;
  selectAttachmentFiles: (files: ReadonlyArray<File>) => Promise<void>;
  clickMicrophone: () => Promise<void>;
}>;

type TextareaKeyboardParams = Readonly<{
  key: string;
  shiftKey: boolean;
  repeat: boolean;
}>;

export type MessagesScrollerMetrics = Readonly<{
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}>;

export {
  ApiContractErrorMock,
  ApiErrorMock,
  ApiNetworkErrorMock,
  AuthRedirectErrorMock,
  ChatLiveContractErrorMock,
  ChatLiveHttpErrorMock,
  ChatLiveTransportErrorMock,
  addWebBreadcrumbMock,
  captureWebExceptionMock,
  captureWebWarningMock,
  setWebObservabilityUserMock,
  checkFileSizeMock,
  getChatSnapshotMock,
  getCurrentChatSnapshotMock,
  listChatSessionsMock,
  archiveChatSessionMock,
  listOutboxRecordsMock,
  prepareAttachmentMock,
  recompressImageAttachmentMock,
  trackAnalyticsEventMock,
  findPendingAttachmentLimitViolationMock,
  ChatAttachmentTooLargeErrorMock,
  bindSessionIdentitySignalMock,
  createChatFileUploadMock,
  createNewChatSessionMock,
  putChatFileUploadMock,
  startChatRunMock,
  stopChatRunMock,
  transcribeChatAudioMock,
  loadAiUsageMock,
  consumeChatLiveStreamMock,
  useAppDataMock,
  useChatLayoutMock,
};

export function createChatActiveRun(
  overrides?: Partial<NonNullable<ChatSessionSnapshot["activeRun"]>>,
): NonNullable<ChatSessionSnapshot["activeRun"]> {
  return {
    runId: "run-1",
    status: "running",
    live: {
      cursor: null,
      stream: {
        url: "https://chat-live.example.com",
        authorization: "Live mock-token",
        expiresAt: Date.now() + 60_000,
      },
    },
    ...overrides,
  };
}

export function createChatSnapshot(
  overrides?: Partial<ChatSessionSnapshot>,
): ChatSessionSnapshot {
  return {
    sessionId: "session-1",
    conversationScopeId: "session-1",
    conversation: {
      updatedAt: 1,
      mainContentInvalidationVersion: 0,
      messages: [],
    },
    composerSuggestions: [],
    chatConfig: defaultChatConfig,
    activeRun: null,
    ...overrides,
  };
}

export function createChatSessionIdConflictError(): Error {
  return new ApiErrorMock(
    409,
    "Requested chat session id is already in use.",
    "CHAT_SESSION_ID_CONFLICT",
  );
}

export function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function setTextareaSelection(textarea: HTMLTextAreaElement, start: number, end: number): void {
  textarea.focus();
  textarea.setSelectionRange(start, end);
  textarea.dispatchEvent(new Event("select", { bubbles: true }));
}

export function pressTextareaKey(
  textarea: HTMLTextAreaElement,
  params: TextareaKeyboardParams,
): KeyboardEvent {
  const keyboardEvent = new KeyboardEvent("keydown", {
    key: params.key,
    shiftKey: params.shiftKey,
    repeat: params.repeat,
    bubbles: true,
    cancelable: true,
  });

  textarea.dispatchEvent(keyboardEvent);

  if (keyboardEvent.defaultPrevented || params.key !== "Enter") {
    return keyboardEvent;
  }

  const selectionStart = textarea.selectionStart;
  const selectionEnd = textarea.selectionEnd;
  const nextValue = `${textarea.value.slice(0, selectionStart)}\n${textarea.value.slice(selectionEnd)}`;
  setTextareaValue(textarea, nextValue);
  const nextSelection = selectionStart + 1;
  textarea.setSelectionRange(nextSelection, nextSelection);
  textarea.dispatchEvent(new Event("select", { bubbles: true }));
  return keyboardEvent;
}

export function configureMessagesScroller(element: HTMLDivElement, metrics: MessagesScrollerMetrics): void {
  let scrollTop = metrics.scrollTop;

  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => metrics.clientHeight,
  });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
}

export function createDropEvent(file: File): DragEvent {
  const dropEvent = new Event("drop", { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(dropEvent, "dataTransfer", {
    value: {
      files: [file],
    },
  });
  return dropEvent;
}

export function createImagePasteEvent(file: File): ClipboardEvent {
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  const imageItem = {
    kind: "file",
    type: file.type,
    getAsFile: () => file,
  } as DataTransferItem;
  const textItem = {
    kind: "string",
    type: "text/plain",
    getAsFile: () => null,
  } as DataTransferItem;
  const htmlItem = {
    kind: "string",
    type: "text/html",
    getAsFile: () => null,
  } as DataTransferItem;
  Object.defineProperty(pasteEvent, "clipboardData", {
    value: {
      items: [textItem, htmlItem, imageItem],
      getData: () => "",
    },
  });
  return pasteEvent;
}

export function createTextPasteEvent(): ClipboardEvent {
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  const textItem = {
    kind: "string",
    type: "text/plain",
    getAsFile: () => null,
  } as DataTransferItem;
  Object.defineProperty(pasteEvent, "clipboardData", {
    value: {
      items: [textItem],
    },
  });
  return pasteEvent;
}

export function createChatPanelDragEnterEvent(file: File): DragEvent {
  const dragEvent = new Event("dragenter", { bubbles: true, cancelable: true }) as DragEvent;
  const dataTransfer: { files: ReadonlyArray<File>; dropEffect: DataTransfer["dropEffect"] } = {
    files: [file],
    dropEffect: "none",
  };
  Object.defineProperty(dragEvent, "dataTransfer", {
    value: dataTransfer,
  });
  return dragEvent;
}

export async function dispatchChatPanelDragEvent(
  container: HTMLDivElement,
  dragEvent: DragEvent,
): Promise<void> {
  const chatPanel = container.querySelector('[data-testid="chat-panel"]') as HTMLDivElement | null;
  expect(chatPanel).not.toBeNull();

  await act(async () => {
    chatPanel?.dispatchEvent(dragEvent);
    await Promise.resolve();
  });
}

export async function dispatchChatComposerPasteEvent(
  container: HTMLDivElement,
  pasteEvent: ClipboardEvent,
): Promise<void> {
  const textarea = queryChatComposerInput(container);
  expect(textarea).not.toBeNull();

  await act(async () => {
    textarea?.dispatchEvent(pasteEvent);
    await Promise.resolve();
  });
}

export function queryChatComposerInput(container: ParentNode): HTMLTextAreaElement | null {
  return container.querySelector('textarea[name="chatMessage"]') as HTMLTextAreaElement | null;
}

export function queryChatComposerState(container: ParentNode): HTMLDivElement | null {
  return container.querySelector('[data-testid="chat-composer-state"]') as HTMLDivElement | null;
}

export function queryChatSendButton(container: ParentNode): HTMLButtonElement | null {
  return container.querySelector('.chat-send-btn[aria-label="Send message"]') as HTMLButtonElement | null;
}

export function queryChatSendButtonBusyIndicator(container: ParentNode): HTMLSpanElement | null {
  return container.querySelector('[data-testid="chat-send-button-busy-indicator"]') as HTMLSpanElement | null;
}

export function queryChatStopButton(container: ParentNode): HTMLButtonElement | null {
  return container.querySelector('.chat-stop-btn[aria-label="Stop response"]') as HTMLButtonElement | null;
}

export function queryChatAttachButton(container: ParentNode): HTMLButtonElement | null {
  return container.querySelector('.chat-attach-btn[aria-label="Add attachment"]') as HTMLButtonElement | null;
}

export function queryChatMicrophoneButton(container: ParentNode): HTMLButtonElement | null {
  return container.querySelector(".chat-mic-btn") as HTMLButtonElement | null;
}

export function readStoredDraftInputText(workspaceId: string, sessionId: string): string | null {
  return readChatDraftForSession(loadChatDraftWorkspaceState(workspaceId), sessionId)?.inputText ?? null;
}

export function readStoredDraftPendingAttachmentCount(workspaceId: string, sessionId: string): number {
  return readChatDraftForSession(loadChatDraftWorkspaceState(workspaceId), sessionId)?.pendingAttachments.length ?? 0;
}

export function setupChatPanelTest(): ChatPanelTestHarness {
  let container: HTMLDivElement | null = null;
  let root: ReactDOM.Root | null = null;
  let messagesScrollerMetrics: MessagesScrollerMetrics | null = null;
  let setLocalePreferenceRef: ((localePreference: LocalePreference) => void) | null = null;
  const browserEnvironment = createChatPanelTestBrowserEnvironment();

  beforeEach(() => {
    messagesScrollerMetrics = null;
    browserEnvironment.install();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);
    setLocalePreferenceRef = null;

    useChatLayoutMock.mockReset();
    useAppDataMock.mockReset();
    addWebBreadcrumbMock.mockReset();
    captureWebExceptionMock.mockReset();
    captureWebWarningMock.mockReset();
    setWebObservabilityUserMock.mockReset();
    getChatSnapshotMock.mockReset();
    getCurrentChatSnapshotMock.mockReset();
    listChatSessionsMock.mockReset();
    archiveChatSessionMock.mockReset();
    startChatRunMock.mockReset();
    createNewChatSessionMock.mockReset();
    stopChatRunMock.mockReset();
    transcribeChatAudioMock.mockReset();
    bindSessionIdentitySignalMock.mockReset();
    createChatFileUploadMock.mockReset();
    putChatFileUploadMock.mockReset();
    loadAiUsageMock.mockReset();
    consumeChatLiveStreamMock.mockReset();
    listOutboxRecordsMock.mockReset();
    checkFileSizeMock.mockReset();
    prepareAttachmentMock.mockReset();
    recompressImageAttachmentMock.mockReset();
    findPendingAttachmentLimitViolationMock.mockReset();
    isBinaryPendingAttachmentMock.mockReset();
    trackAnalyticsEventMock.mockReset();

    useChatLayoutMock.mockReturnValue({
      isOpen: true,
      setIsOpen: vi.fn(),
      chatWidth: 560,
      setChatWidth: vi.fn(),
    });
    useAppDataMock.mockReturnValue({
      sessionVerificationState: "verified",
      session: { userId: "user-1", canonicalAccountId: "account-1" },
      activeWorkspace: {
        workspaceId: "workspace-1",
        name: "Primary",
        createdAt: "2026-03-10T00:00:00.000Z",
        isSelected: true,
      },
      isSessionVerified: true,
      localCardCount: 1,
      refreshLocalData: vi.fn(async (): Promise<void> => undefined),
      runSync: vi.fn(async (): Promise<void> => undefined),
      setErrorMessage: vi.fn(),
    });
    getChatSnapshotMock.mockImplementation(async (sessionId: string) => createChatSnapshot({
      sessionId,
      conversationScopeId: sessionId,
    }));
    // The server's latest chat is the one this client shows, which the controller keeps in its warm start.
    getCurrentChatSnapshotMock.mockImplementation(async (workspaceId: string, ...requestArguments: ReadonlyArray<unknown>) => {
      const shownSessionId = loadChatSessionWarmStartSnapshot(workspaceId)?.sessionId;
      if (shownSessionId === undefined) {
        throw new Error(`Latest chat requested for workspace ${workspaceId} without a shown chat`);
      }
      return getChatSnapshotMock(shownSessionId, workspaceId, ...requestArguments);
    });
    startChatRunMock.mockImplementation(async (requestBody: StartChatRunRequestBody) => ({
      accepted: true,
      sessionId: requestBody.sessionId,
      conversationScopeId: requestBody.sessionId,
      conversation: {
        updatedAt: 1,
        mainContentInvalidationVersion: 0,
        messages: [],
      },
      composerSuggestions: [],
      chatConfig: defaultChatConfig,
      activeRun: createChatActiveRun(),
    }));
    createNewChatSessionMock.mockImplementation(async (
      sessionId: string,
      _workspaceId: string,
      _uiLocale: Locale,
    ) => ({
      ok: true,
      sessionId,
      composerSuggestions: [],
      chatConfig: defaultChatConfig,
    }));
    stopChatRunMock.mockResolvedValue({
      sessionId: "session-1",
      stopped: true,
      stillRunning: false,
    });
    transcribeChatAudioMock.mockImplementation(async (
      _blob: Blob,
      _source: "web",
      sessionId: string,
      _workspaceId: string,
      _signal: AbortSignal,
    ) => ({
      text: "dictated text",
      sessionId,
    }));
    createChatFileUploadMock.mockImplementation(async (body: ChatFileUploadRequestBody) => ({
      uploadId: "00000000-0000-4000-8000-000000000001",
      upload: {
        method: "PUT",
        url: "https://uploads.example.test/chat-file-upload",
        headers: { "content-type": body.mediaType },
        expiresAt: "2026-03-10T00:15:00.000Z",
      },
    }));
    putChatFileUploadMock.mockResolvedValue(undefined);
    loadAiUsageMock.mockResolvedValue({
      accountKind: "account",
      browserGuestCapabilities: null,
      usage: {
        monthEndsAt: "2026-04-01T00:00:00.000Z",
        remainingMessages: null,
        ownKeyMessages: 0,
      },
    });
    consumeChatLiveStreamMock.mockImplementation(() => new Promise(() => undefined));
    listOutboxRecordsMock.mockResolvedValue([]);
    checkFileSizeMock.mockReturnValue(null);
    prepareAttachmentMock.mockResolvedValue({
      type: "binary",
      fileName: "attached.txt",
      mediaType: "text/plain",
      blob: new Blob(["attached"], { type: "text/plain" }),
    });
    recompressImageAttachmentMock.mockResolvedValue({
      type: "binary",
      fileName: "test-image.jpg",
      mediaType: "image/jpeg",
      blob: new Blob(["test"], { type: "image/jpeg" }),
    });
    findPendingAttachmentLimitViolationMock.mockReturnValue(null);
    isBinaryPendingAttachmentMock.mockImplementation((attachment) => attachment.type === "binary");
  });

  afterEach(() => {
    browserEnvironment.clearTimers();
    const mountedRoot = root;
    if (mountedRoot !== null) {
      act(() => mountedRoot.unmount());
      root = null;
    }
    if (container !== null) {
      container.remove();
      container = null;
    }
    browserEnvironment.restore();
  });

  function getContainer(): HTMLDivElement {
    expect(container).not.toBeNull();
    if (container === null) {
      throw new Error("Expected container to be mounted");
    }
    return container;
  }

  function getScrollToMock(): ReturnType<typeof vi.fn> {
    return browserEnvironment.getScrollToMock();
  }

  function getClipboardWriteTextMock(): ReturnType<typeof vi.fn> {
    return browserEnvironment.getClipboardWriteTextMock();
  }

  function getAlertMock(): ReturnType<typeof vi.fn> {
    return browserEnvironment.getAlertMock();
  }

  function setMessagesScrollerMetrics(metrics: MessagesScrollerMetrics): void {
    messagesScrollerMetrics = metrics;
  }

  function setMobileViewport(nextIsMobile: boolean): void {
    browserEnvironment.setMobileViewport(nextIsMobile);
  }

  async function flushAsync(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
    });
  }

  function LocalePreferenceProbe(): null {
    const { setLocalePreference } = useI18n();

    useEffect(() => {
      setLocalePreferenceRef = setLocalePreference;
      return () => {
        if (setLocalePreferenceRef === setLocalePreference) {
          setLocalePreferenceRef = null;
        }
      };
    }, [setLocalePreference]);

    return null;
  }

  function MessagesScrollerMetricsConfigurator(): null {
    useLayoutEffect(() => {
      const mountedContainer = container;
      if (mountedContainer === null || messagesScrollerMetrics === null) {
        return;
      }

      const messagesScroller = mountedContainer.querySelector('[data-testid="chat-messages"]') as HTMLDivElement | null;
      if (messagesScroller !== null) {
        configureMessagesScroller(messagesScroller, messagesScrollerMetrics);
      }
    });

    return null;
  }

  async function renderChatPanelShell(panel: ReactNode, shouldUseStrictMode: boolean): Promise<void> {
    expect(root).not.toBeNull();
    await act(async () => {
      const providerTree = createElement(
        I18nProvider,
        null,
        createElement(
          AppErrorDialogProvider,
          null,
          createElement(
            AIChatPreferencesProvider,
            null,
            createElement(
              ChatSessionControllerProvider,
              null,
              createElement(
                ChatDraftProvider,
                null,
                createElement(MessagesScrollerMetricsConfigurator),
                createElement(LocalePreferenceProbe),
                panel,
              ),
            ),
          ),
        ),
      );
      root?.render(
        shouldUseStrictMode
          ? createElement(StrictMode, null, providerTree)
          : providerTree,
      );
      await Promise.resolve();
    });
  }

  async function renderChatPanel(mode: "sidebar" | "fullscreen" = "fullscreen"): Promise<void> {
    // ChatPanel links to the custom-instructions editor, so it needs the router the app provides.
    await renderChatPanelShell(createElement(MemoryRouter, null, createElement(ChatPanel, { key: mode, mode })), false);
  }

  async function renderChatPanelStrictMode(): Promise<void> {
    await renderChatPanelShell(
      createElement(MemoryRouter, null, createElement(ChatPanel, { key: "strict-fullscreen", mode: "fullscreen" })),
      true,
    );
  }

  async function hideChatPanel(): Promise<void> {
    await renderChatPanelShell(null, false);
  }

  async function setLocalePreference(localePreference: LocalePreference): Promise<void> {
    expect(setLocalePreferenceRef).not.toBeNull();
    if (setLocalePreferenceRef === null) {
      throw new Error("Expected locale preference setter");
    }

    // The provider renders a locale only once its catalog chunk is loaded.
    await loadTranslationCatalog(resolveLocaleState(localePreference).locale);

    await act(async () => {
      setLocalePreferenceRef?.(localePreference);
      await Promise.resolve();
    });
  }

  async function unmountChatPanel(): Promise<void> {
    expect(root).not.toBeNull();
    await act(async () => {
      root?.render(null);
      await Promise.resolve();
    });
  }

  async function sendMessage(text: string): Promise<void> {
    const mountedContainer = getContainer();
    const textarea = mountedContainer.querySelector('textarea[name="chatMessage"]');
    expect(textarea).not.toBeNull();
    const sendButton = mountedContainer.querySelector(".chat-send-btn");
    expect(sendButton).not.toBeNull();

    await act(async () => {
      setTextareaValue(textarea as HTMLTextAreaElement, text);
    });

    await act(async () => {
      (sendButton as HTMLButtonElement | null)?.focus();
      sendButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function clickNewConversation(): Promise<void> {
    const mountedContainer = getContainer();
    const buttons = [...mountedContainer.querySelectorAll(".chat-close-btn")];
    const newButton = buttons.find((button) => button.textContent === "New");
    expect(newButton).toBeDefined();

    await act(async () => {
      (newButton as HTMLButtonElement | undefined)?.focus();
      newButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function clickStop(): Promise<void> {
    const mountedContainer = getContainer();
    const stopButton = mountedContainer.querySelector('.chat-stop-btn[aria-label="Stop response"]');
    expect(stopButton).not.toBeNull();

    await act(async () => {
      stopButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function clickAddAttachment(): Promise<void> {
    const mountedContainer = getContainer();
    const addAttachmentButton = mountedContainer.querySelector('.chat-attach-btn[aria-label="Add attachment"]');
    expect(addAttachmentButton).not.toBeNull();

    await selectAttachmentFiles([new File(["attached"], "attached.txt", { type: "text/plain" })]);
  }

  async function selectAttachmentFiles(files: ReadonlyArray<File>): Promise<void> {
    const input = getContainer().querySelector<HTMLInputElement>('input[name="chatAttachments"]');
    expect(input).not.toBeNull();
    Object.defineProperty(input, "files", { value: files, configurable: true });

    await act(async () => {
      input?.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function clickMicrophone(): Promise<void> {
    const mountedContainer = getContainer();
    const microphoneButton = mountedContainer.querySelector('.chat-mic-btn');
    expect(microphoneButton).not.toBeNull();

    await act(async () => {
      microphoneButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  return {
    getContainer,
    getScrollToMock,
    getClipboardWriteTextMock,
    getAlertMock,
    setMessagesScrollerMetrics,
    setMobileViewport,
    flushAsync,
    renderChatPanel,
    renderChatPanelStrictMode,
    renderChatPanelShell,
    hideChatPanel,
    setLocalePreference,
    unmountChatPanel,
    sendMessage,
    clickNewConversation,
    clickStop,
    clickAddAttachment,
    selectAttachmentFiles,
    clickMicrophone,
  };
}
