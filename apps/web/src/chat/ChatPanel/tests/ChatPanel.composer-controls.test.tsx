// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionResponse } from "../../../api/ApiTestSupport";
import {
  pauseBrowserGuestSession,
  readBrowserGuestVerificationGeneration,
  resetApiClientStateForTests,
  resumeVerifiedBrowserSession,
} from "../../../api/transport/transport";
import { parseSessionInfoResponse } from "../../../apiContracts/account";
import {
  bindSessionIdentitySignalMock,
  checkFileSizeMock,
  createChatActiveRun,
  createChatFileUploadMock,
  createChatPanelDragEnterEvent,
  createChatSnapshot,
  createDropEvent,
  createImagePasteEvent,
  createNewChatSessionMock,
  createTextPasteEvent,
  dispatchChatComposerPasteEvent,
  dispatchChatPanelDragEvent,
  getChatSnapshotMock,
  findPendingAttachmentLimitViolationMock,
  loadAiUsageMock,
  prepareAttachmentMock,
  putChatFileUploadMock,
  queryChatAttachButton,
  queryChatComposerInput,
  queryChatComposerState,
  queryChatMicrophoneButton,
  queryChatSendButton,
  queryChatSendButtonBusyIndicator,
  queryChatStopButton,
  readStoredDraftPendingAttachmentCount,
  setTextareaValue,
  setupChatPanelTest,
  startChatRunMock,
  stopChatRunMock,
  trackAnalyticsEventMock,
  transcribeChatAudioMock,
  useAppDataMock,
} from "./support/ChatPanelTestSupport";
import { createVerifiedWorkspaceAppDataMock } from "./support/ChatPanelTestFixtures";
import { buildAnalyticsEventProperties } from "../../../analytics/events";
import { getChatComposerCapabilities } from "../../composer/chatComposerState";

const {
  clickAddAttachment,
  clickMicrophone,
  clickStop,
  flushAsync,
  getAlertMock,
  getContainer,
  renderChatPanel,
  selectAttachmentFiles,
  sendMessage,
} = setupChatPanelTest();

function createChatConfigWithAttachmentsEnabled(
  attachmentsEnabled: boolean,
): ReturnType<typeof createChatSnapshot>["chatConfig"] {
  const chatConfig = createChatSnapshot().chatConfig;
  return {
    ...chatConfig,
    features: {
      ...chatConfig.features,
      attachmentsEnabled,
    },
  };
}

describe("ChatPanel composer controls", () => {
  afterEach(resetApiClientStateForTests);

  it("prepares picker files through the shared file ingestion boundary", async () => {
    prepareAttachmentMock.mockResolvedValue({
      type: "binary",
      fileName: "attached.txt",
      mediaType: "text/plain",
      blob: new Blob(["attached"], { type: "text/plain" }),
    });

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    await clickAddAttachment();
    await flushAsync();

    expect(prepareAttachmentMock).toHaveBeenCalledTimes(1);
    expect(prepareAttachmentMock.mock.calls[0]?.[0]).toBeInstanceOf(File);
    expect(prepareAttachmentMock.mock.calls[0]?.[0]?.name).toBe("attached.txt");
    expect(getContainer().textContent).toContain("attached.txt");
  });

  it("prevents image paste and prepares the image through shared file ingestion", async () => {
    prepareAttachmentMock.mockResolvedValue({
      type: "binary",
      fileName: "pasted-image.png",
      mediaType: "image/png",
      blob: new Blob(["image"], { type: "image/png" }),
    });

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    const pasteEvent = createImagePasteEvent(new File(["image"], "", { type: "image/png" }));
    await dispatchChatComposerPasteEvent(getContainer(), pasteEvent);
    await flushAsync();

    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(prepareAttachmentMock).toHaveBeenCalledTimes(1);
    expect(prepareAttachmentMock.mock.calls[0]?.[0]).toBeInstanceOf(File);
    expect(prepareAttachmentMock.mock.calls[0]?.[0]?.name).toBe("pasted-image.png");
  });

  it("leaves text-only paste native without preparing an attachment", async () => {
    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    const pasteEvent = createTextPasteEvent();
    await dispatchChatComposerPasteEvent(getContainer(), pasteEvent);
    await flushAsync();

    expect(pasteEvent.defaultPrevented).toBe(false);
    expect(prepareAttachmentMock).not.toHaveBeenCalled();
  });

  it("includes an explicit sessionId in the first dictation upload", async () => {
    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    await clickMicrophone();
    await flushAsync();

    await clickMicrophone();
    await flushAsync();
    await flushAsync();

    expect(transcribeChatAudioMock).toHaveBeenCalledTimes(1);
    expect(transcribeChatAudioMock.mock.calls[0]?.[2]).toBe(createNewChatSessionMock.mock.calls[0]?.[0]);
  });

  it("keeps draft preparation controls enabled while an assistant run is active", async () => {
    getChatSnapshotMock.mockResolvedValue(createChatSnapshot({
      activeRun: createChatActiveRun(),
    }));
    prepareAttachmentMock.mockResolvedValue({
      type: "binary",
      fileName: "next-draft.txt",
      mediaType: "text/plain",
      blob: new Blob(["next"], { type: "text/plain" }),
    });

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    const composerState = queryChatComposerState(getContainer());
    const textarea = queryChatComposerInput(getContainer());
    const attachButton = queryChatAttachButton(getContainer());
    const microphoneButton = queryChatMicrophoneButton(getContainer());
    const stopButton = queryChatStopButton(getContainer());
    const sendButton = queryChatSendButton(getContainer());

    expect(composerState?.getAttribute("data-composer-action")).toBe("stop");
    expect(textarea).not.toBeNull();
    expect(textarea?.disabled).toBe(false);
    expect(attachButton).not.toBeNull();
    expect(attachButton?.disabled).toBe(false);
    expect(microphoneButton).not.toBeNull();
    expect(microphoneButton?.disabled).toBe(false);
    expect(stopButton).not.toBeNull();
    expect(sendButton).toBeNull();

    await setTextareaValue(textarea as HTMLTextAreaElement, "next draft");
    await flushAsync();
    await dispatchChatPanelDragEvent(getContainer(), createDropEvent(new File(["next"], "next-draft.txt", { type: "text/plain" })));
    await flushAsync();

    expect(prepareAttachmentMock).toHaveBeenCalledTimes(1);
    expect(textarea?.value).toBe("next draft");
    expect(getContainer().textContent).toContain("next-draft.txt");
  });

  it("locks draft preparation controls while an active assistant run is stopping", async () => {
    let resolveStopRun: (() => void) | null = null;
    stopChatRunMock.mockImplementation(() => new Promise((resolve) => {
      resolveStopRun = () => resolve({
        sessionId: "session-1",
        stopped: true,
        stillRunning: false,
      });
    }));
    getChatSnapshotMock.mockResolvedValue(createChatSnapshot({
      activeRun: createChatActiveRun(),
    }));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    await clickStop();
    await flushAsync();

    expect(stopChatRunMock).toHaveBeenCalledWith("session-1", "workspace-1", "run-1");

    const composerState = queryChatComposerState(getContainer());
    const textarea = queryChatComposerInput(getContainer());
    const attachButton = queryChatAttachButton(getContainer());
    const microphoneButton = queryChatMicrophoneButton(getContainer());
    const stopButton = queryChatStopButton(getContainer());
    const getUserMediaMock = navigator.mediaDevices?.getUserMedia as ReturnType<typeof vi.fn>;

    expect(composerState?.getAttribute("data-composer-state")).toBe("stopping");
    expect(composerState?.getAttribute("data-stopping")).toBe("true");
    expect(textarea).not.toBeNull();
    expect(textarea?.disabled).toBe(true);
    expect(attachButton).not.toBeNull();
    expect(attachButton?.disabled).toBe(true);
    expect(microphoneButton).not.toBeNull();
    expect(microphoneButton?.disabled).toBe(true);
    expect(stopButton).not.toBeNull();
    expect(stopButton?.disabled).toBe(true);

    await clickMicrophone();
    await flushAsync();

    expect(getUserMediaMock).not.toHaveBeenCalled();

    const file = new File(["stopping"], "stopping.txt", { type: "text/plain" });
    await dispatchChatPanelDragEvent(getContainer(), createChatPanelDragEnterEvent(file));

    expect(getContainer().querySelector(".chat-drop-overlay")).toBeNull();

    await dispatchChatPanelDragEvent(getContainer(), createDropEvent(file));
    await flushAsync();

    expect(prepareAttachmentMock).not.toHaveBeenCalled();

    resolveStopRun?.();
    await flushAsync();
  });

  it("keeps active recording stoppable when dictation becomes disabled", () => {
    const capabilities = getChatComposerCapabilities({
      areAttachmentsEnabled: true,
      dictationState: "recording",
      isChatActionLocked: false,
      isChatConversationReadyForAttachments: true,
      isDictationEnabled: false,
      isStopping: false,
      sendPhase: "idle",
    });

    expect(capabilities.canStartDictation).toBe(false);
    expect(capabilities.isDictationButtonDisabled).toBe(false);
  });

  it("ignores dropped files when attachments are disabled by chat config", async () => {
    const chatConfig = createChatConfigWithAttachmentsEnabled(false);
    createNewChatSessionMock.mockImplementation(async (sessionId: string) => ({
      ok: true,
      sessionId,
      composerSuggestions: [],
      chatConfig,
    }));
    getChatSnapshotMock.mockImplementation(async (sessionId: string) => createChatSnapshot({
      sessionId,
      conversationScopeId: sessionId,
      chatConfig,
    }));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    const attachButton = queryChatAttachButton(getContainer());
    const file = new File(["disabled"], "disabled.txt", { type: "text/plain" });
    expect(attachButton).not.toBeNull();
    expect(attachButton?.disabled).toBe(true);

    await dispatchChatPanelDragEvent(getContainer(), createChatPanelDragEnterEvent(file));

    expect(getContainer().querySelector(".chat-drop-overlay")).toBeNull();

    await dispatchChatPanelDragEvent(getContainer(), createDropEvent(file));
    await flushAsync();

    expect(prepareAttachmentMock).not.toHaveBeenCalled();
    expect(getContainer().textContent).not.toContain("disabled.txt");
  });

  it("reports the exact bytes when the picker rejects a file one byte over 100 MiB", async () => {
    const actual = await vi.importActual<typeof import("../../attachments/FileAttachment")>("../../attachments/FileAttachment");
    checkFileSizeMock.mockImplementationOnce(actual.checkFileSize);
    const sizeBytes = 104_857_601;
    const file = new File([new Uint8Array(sizeBytes)], "large.txt", { type: "text/plain" });

    await renderChatPanel();
    await flushAsync();
    const textarea = queryChatComposerInput(getContainer());
    expect(textarea).not.toBeNull();
    await setTextareaValue(textarea as HTMLTextAreaElement, "draft stays");
    await selectAttachmentFiles([file]);
    await flushAsync();

    expect(prepareAttachmentMock).not.toHaveBeenCalled();
    expect(textarea?.value).toBe("draft stays");
    const attempts = trackAnalyticsEventMock.mock.calls.map(([event]) => event)
      .filter((event) => event.name === "chat_file_upload_attempted");
    expect(attempts.map(buildAnalyticsEventProperties)).toEqual([
      { outcome: "selection_failed", size_bytes: 104_857_601 },
    ]);
  });

  it("reports the image budget rejection once without failing other attachments", async () => {
    prepareAttachmentMock.mockResolvedValue({
      type: "binary",
      fileName: "restored.txt",
      mediaType: "text/plain",
      blob: new Blob(["restored"], { type: "text/plain" }),
    });

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    const textarea = queryChatComposerInput(getContainer());
    expect(textarea).not.toBeNull();
    await setTextareaValue(textarea as HTMLTextAreaElement, "draft stays");
    await dispatchChatPanelDragEvent(getContainer(), createDropEvent(new File(["restored"], "restored.txt", { type: "text/plain" })));
    await flushAsync();
    expect(getContainer().textContent).toContain("restored.txt");

    findPendingAttachmentLimitViolationMock.mockReturnValue("images_too_large");
    await sendMessage("draft stays");
    await flushAsync();

    expect(startChatRunMock).not.toHaveBeenCalled();
    expect(textarea?.value).toBe("draft stays");
    expect(getContainer().textContent).toContain("restored.txt");
    expect(trackAnalyticsEventMock.mock.calls.filter(([event]) => event.name.startsWith("chat_"))).toEqual([
      [{ name: "chat_attachment_send_rejected", reason: "images_too_large" }],
    ]);
  });

  it.each(["provider", "transport", "guest verification"])("cancels serial staging when %s invalidates uploads during the first PUT", async (boundary) => {
    if (boundary === "guest verification") {
      const baseSession = parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /session");
      const session = resumeVerifiedBrowserSession({
        ...baseSession,
        userId: "user-1",
        canonicalAccountId: "account-1",
        selectedWorkspaceId: "workspace-1",
        authTransport: "guest",
        browserGuestCapabilities: {
          isGuest: true,
          platformFundedAi: true,
          ownKeyAi: true,
          requiresAccountLinking: true,
        },
      });
      useAppDataMock.mockReturnValue({ ...useAppDataMock(), session });
      const availableTrialFeature = {
        lifetimeLimit: 10,
        lifetimeRemaining: 10,
        sharedDailyLimit: 100,
        sharedAvailable: true,
      };
      loadAiUsageMock.mockResolvedValue({
        accountKind: "guest",
        browserGuestCapabilities: session.browserGuestCapabilities,
        browserGuestAiTrial: {
          version: 1,
          enabled: true,
          sharedResetsAt: "2026-03-11T00:00:00.000Z",
          maxRecordingSeconds: 120,
          chat: availableTrialFeature,
          dictation: availableTrialFeature,
          images: availableTrialFeature,
        },
        usage: { monthEndsAt: "2026-04-01T00:00:00.000Z", remainingMessages: null, ownKeyMessages: 0 },
      });
    }
    const transport = new AbortController();
    if (boundary === "transport") {
      bindSessionIdentitySignalMock.mockReturnValueOnce({ signal: transport.signal, dispose: () => undefined });
    }
    const firstPut = Promise.withResolvers<void>();
    putChatFileUploadMock.mockReturnValueOnce(firstPut.promise);
    prepareAttachmentMock.mockImplementation(async (file: File) => ({
      type: "binary", fileName: file.name, mediaType: file.type, blob: file,
    }));
    await renderChatPanel();
    await flushAsync();
    await selectAttachmentFiles([
      new File(["first"], "first.txt", { type: "text/plain" }),
      new File(["second"], "second.txt", { type: "text/plain" }),
    ]);
    await sendMessage("stage these two files");
    await flushAsync();

    expect(createChatFileUploadMock).toHaveBeenCalledExactlyOnceWith(
      { fileName: "first.txt", mediaType: "text/plain", sizeBytes: 5 },
      {
        accountId: "account-1",
        userId: "user-1",
        auth: boundary === "guest verification"
          ? { kind: "guest", generation: readBrowserGuestVerificationGeneration("user-1") }
          : { kind: "registered" },
      },
      expect.any(AbortSignal),
    );
    const signal = putChatFileUploadMock.mock.calls[0]?.[2] as AbortSignal;
    expect(signal.aborted).toBe(false);

    if (boundary === "transport") {
      transport.abort();
    } else if (boundary === "guest verification") {
      await act(async () => pauseBrowserGuestSession());
    } else {
      useAppDataMock.mockReturnValue({
        ...createVerifiedWorkspaceAppDataMock({
          refreshLocalData: vi.fn(async (): Promise<void> => undefined),
          runSync: vi.fn(async (): Promise<void> => undefined),
          setErrorMessage: vi.fn(),
        }),
        session: { userId: "user-2", canonicalAccountId: "account-2" },
      });
      await renderChatPanel();
    }
    expect(signal.aborted).toBe(true);
    await act(async () => firstPut.resolve());
    await flushAsync();

    expect(createChatFileUploadMock).toHaveBeenCalledTimes(1);
    expect(putChatFileUploadMock).toHaveBeenCalledTimes(1);
    expect(startChatRunMock).not.toHaveBeenCalled();
    expect(trackAnalyticsEventMock).not.toHaveBeenCalledWith(expect.objectContaining({
      name: "chat_file_upload_attempted", outcome: "upload_failed",
    }));
    if (boundary !== "provider") {
      expect(queryChatComposerState(getContainer())?.getAttribute("data-send-phase")).toBe("idle");
      expect(queryChatComposerInput(getContainer())?.value).toBe("stage these two files");
      expect(getContainer().textContent).toContain("first.txt");
      expect(getContainer().textContent).toContain("second.txt");
    }
  });

  it("ignores dropped files while a send is being prepared", async () => {
    const runSyncMock = vi.fn(() => new Promise<void>(() => undefined));
    useAppDataMock.mockReturnValue(createVerifiedWorkspaceAppDataMock({
      refreshLocalData: vi.fn(async (): Promise<void> => undefined),
      runSync: runSyncMock,
      setErrorMessage: vi.fn(),
    }));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    await sendMessage("hello");
    await flushAsync();

    const composerState = queryChatComposerState(getContainer());
    const attachButton = queryChatAttachButton(getContainer());
    const sendButton = queryChatSendButton(getContainer());
    expect(composerState?.getAttribute("data-send-phase")).toBe("preparingSend");
    expect(attachButton).not.toBeNull();
    expect(attachButton?.disabled).toBe(true);
    expect(sendButton).not.toBeNull();
    expect(sendButton?.disabled).toBe(true);
    expect(sendButton?.getAttribute("aria-busy")).toBe("true");
    expect(queryChatSendButtonBusyIndicator(getContainer())?.hidden).toBe(false);

    await dispatchChatPanelDragEvent(getContainer(), createDropEvent(new File(["pending"], "pending.txt", { type: "text/plain" })));
    await flushAsync();

    expect(prepareAttachmentMock).not.toHaveBeenCalled();
  });

  it("ignores delayed attachment processing after the composer becomes locked", async () => {
    let resolveDelayedAttachment: (() => void) | null = null;
    const runSyncMock = vi.fn(() => new Promise<void>(() => undefined));
    useAppDataMock.mockReturnValue(createVerifiedWorkspaceAppDataMock({
      refreshLocalData: vi.fn(async (): Promise<void> => undefined),
      runSync: runSyncMock,
      setErrorMessage: vi.fn(),
    }));
    prepareAttachmentMock.mockImplementation(() => new Promise((resolve) => {
      resolveDelayedAttachment = () => resolve({
        type: "binary",
        fileName: "delayed.txt",
        mediaType: "text/plain",
        blob: new Blob(["delayed"], { type: "text/plain" }),
      });
    }));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    const sessionId = createNewChatSessionMock.mock.calls[0]?.[0];
    expect(typeof sessionId).toBe("string");

    await dispatchChatPanelDragEvent(getContainer(), createDropEvent(new File(["delayed"], "delayed.txt", { type: "text/plain" })));
    await flushAsync();

    expect(prepareAttachmentMock).toHaveBeenCalledTimes(1);

    await sendMessage("hello");
    await flushAsync();

    const composerState = queryChatComposerState(getContainer());
    const sendButton = queryChatSendButton(getContainer());
    expect(composerState?.getAttribute("data-send-phase")).toBe("preparingSend");
    expect(sendButton).not.toBeNull();
    expect(sendButton?.getAttribute("aria-busy")).toBe("true");
    expect(queryChatSendButtonBusyIndicator(getContainer())?.hidden).toBe(false);
    expect(resolveDelayedAttachment).not.toBeNull();

    await act(async () => {
      resolveDelayedAttachment?.();
      await Promise.resolve();
    });
    await flushAsync();

    expect(getContainer().textContent).not.toContain("delayed.txt");
    expect(readStoredDraftPendingAttachmentCount("workspace-1", sessionId as string)).toBe(0);
  });
});
