// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ChatSessionArchiveResponse, ChatSessionSnapshot, StartChatRunResponse } from "../../../../types";
import { createSessionResponse } from "../../../../api/ApiTestSupport";
import { resetApiClientStateForTests, resumeVerifiedBrowserSession } from "../../../../api/transport/transport";
import { parseSessionInfoResponse } from "../../../../apiContracts/account";
import { loadTranslationCatalog } from "../../../../i18n";
import { persistLocalePreference } from "../../../../i18n/runtime";
import {
  ApiErrorMock,
  ChatLiveTransportErrorMock,
  archiveChatSessionMock,
  createChatActiveRun,
  consumeChatLiveStreamMock,
  createChatSnapshot,
  createNewChatSessionMock,
  getChatSnapshotMock,
  getCurrentChatSnapshotMock,
  listChatSessionsMock,
  queryChatSendButton,
  setTextareaValue,
  setupChatPanelTest,
  startChatRunMock,
  stopChatRunMock,
  useAppDataMock,
} from "../support/ChatPanelTestSupport";
import {
  createCompletedToolCallAssistantMessage,
  createUnverifiedWorkspaceAppDataMock,
  createVerifiedWorkspaceAppDataMock,
} from "../support/ChatPanelTestFixtures";
import {
  loadChatDraftWorkspaceState,
  readChatDraftForSession,
} from "../../../composer/drafts/chatDraftStorage";
import {
  loadChatSessionWarmStartSnapshot,
  storeChatSessionWarmStartSnapshot,
} from "../../../sessionController/lifecycle/warmStart";

const {
  flushAsync,
  getContainer,
  renderChatPanel,
  setLocalePreference,
  unmountChatPanel,
  clickNewConversation,
  clickAddAttachment,
  sendMessage,
} = setupChatPanelTest();

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function click(selector: string): Promise<void> {
  const button = getContainer().querySelector<HTMLButtonElement>(selector);
  expect(button?.disabled).toBe(false);
  await act(async () => button?.click());
  await flushAsync();
}

async function openHistorySession(sessionId: string): Promise<void> {
  await click('[data-testid="chat-history-button"]');
  await click(`[data-chat-session-id="${sessionId}"] [data-testid="chat-history-open"]`);
}

function composer(): HTMLTextAreaElement {
  return getContainer().querySelector<HTMLTextAreaElement>('textarea[name="chatMessage"]')!;
}

function mockSavedChats(sessionIds: ReadonlyArray<string>): void {
  const timestamp = Date.now();
  listChatSessionsMock.mockResolvedValue({
    sessions: sessionIds.map((sessionId) => ({
      sessionId, title: sessionId, hasCustomTitle: true, preview: null, messageCount: 1,
      createdAt: timestamp, lastActivityAt: timestamp,
    })),
    nextCursor: null,
  });
}

describe("ChatPanel new chat", () => {
  afterEach(resetApiClientStateForTests);

  it("reopens a historical run and its composer after switching chats or starting a new chat", async () => {
    const historyId = "historical-session";
    const secondHistoryId = "second-historical-session";
    const defaultId = "session-1";
    const initialRun = createChatActiveRun({ runId: "historical-run" });
    const resumedRun = createChatActiveRun({
      runId: initialRun.runId,
      live: { ...initialRun.live, cursor: "resume-cursor" },
    });
    const oldMessage = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "Historical answer" }],
      timestamp: Date.now() - 7 * 60 * 60 * 1000,
      isError: false,
      isStopped: false,
    };
    let activeRun: typeof initialRun | null = null;
    function snapshotFor(sessionId: string) {
      if (sessionId === secondHistoryId) {
        return createChatSnapshot({
          sessionId, conversationScopeId: sessionId,
          conversation: { updatedAt: 1, mainContentInvalidationVersion: 0, messages: [oldMessage] },
        });
      }
      if (sessionId !== historyId) return createChatSnapshot({ sessionId: defaultId, conversationScopeId: defaultId });
      return createChatSnapshot({
        sessionId: historyId,
        conversationScopeId: historyId,
        conversation: {
          updatedAt: 1,
          mainContentInvalidationVersion: 0,
          messages: activeRun === null ? [oldMessage] : [oldMessage, {
            ...oldMessage,
            content: [{ type: "text", text: "Partial response from the original run" }],
          }],
        },
        activeRun,
      });
    }

    getChatSnapshotMock.mockImplementation(async (sessionId: string) => snapshotFor(sessionId));
    listChatSessionsMock.mockImplementation(async () => ({
      sessions: [historyId, secondHistoryId, defaultId].map((sessionId) => ({
        sessionId, title: sessionId, hasCustomTitle: true, preview: null,
        messageCount: snapshotFor(sessionId).conversation.messages.length,
        createdAt: oldMessage.timestamp, lastActivityAt: oldMessage.timestamp,
      })).filter(({ messageCount }) => messageCount > 0),
      nextCursor: null,
    }));
    const pendingStart = Promise.withResolvers<StartChatRunResponse>();
    startChatRunMock.mockReturnValueOnce(pendingStart.promise);

    await renderChatPanel();
    await act(async () => setTextareaValue(composer(), "Other conversation draft"));
    await clickAddAttachment();
    await click('[data-testid="chat-history-button"]');
    expect(getContainer().querySelector(`[data-chat-session-id="${defaultId}"]`)).toBeNull();
    await click(`[data-chat-session-id="${historyId}"] [data-testid="chat-history-open"]`);
    expect(composer().value).toBe("");
    expect(getContainer().textContent).toContain("Historical answer");
    await sendMessage("Continue the historical chat");
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: historyId,
      workspaceId: "workspace-1",
      allowNonCurrentSession: true,
    }), "account-1");
    await openHistorySession(secondHistoryId);
    await openHistorySession(historyId);
    expect(consumeChatLiveStreamMock).not.toHaveBeenCalled();
    expect(getContainer().textContent).not.toContain("Partial response from the original run");
    expect(queryChatSendButton(getContainer())?.disabled).toBe(true);
    expect(queryChatSendButton(getContainer())?.getAttribute("aria-busy")).toBe("true");
    expect(startChatRunMock).toHaveBeenCalledTimes(1);

    activeRun = initialRun;
    await act(async () => pendingStart.resolve({ ...snapshotFor(historyId), accepted: true }));
    await flushAsync();
    expect(getChatSnapshotMock.mock.lastCall?.[0]).toBe(historyId);
    expect(getContainer().textContent).toContain("Partial response from the original run");
    expect(composer().value).toBe("");
    const initialAttach = consumeChatLiveStreamMock.mock.lastCall?.[0];
    expect(initialAttach).toMatchObject({ sessionId: historyId, runId: initialRun.runId, afterCursor: null });
    await act(async () => setTextareaValue(composer(), "Historical draft"));
    await clickAddAttachment();

    await click('[data-testid="chat-return-to-default"]');
    expect(initialAttach.signal.aborted).toBe(true);
    expect(composer().value).toBe("Other conversation draft");
    expect(getContainer().textContent).toContain("attached.txt");

    startChatRunMock.mockResolvedValueOnce({ ...snapshotFor(defaultId), accepted: true });
    await click('[data-testid="chat-send-button"]');
    expect(startChatRunMock.mock.lastCall?.[0]).toMatchObject({
      sessionId: defaultId,
      content: expect.arrayContaining([expect.objectContaining({ text: "Other conversation draft" })]),
    });
    expect(startChatRunMock.mock.lastCall?.[0]).not.toHaveProperty("allowNonCurrentSession");

    activeRun = resumedRun;
    await openHistorySession(historyId);
    expect(getContainer().textContent).toContain("Partial response from the original run");
    expect(composer().value).toBe("Historical draft");
    expect(getContainer().textContent).toContain("attached.txt");
    const resumedAttach = consumeChatLiveStreamMock.mock.lastCall?.[0];
    expect(resumedAttach).toMatchObject({ sessionId: historyId, runId: resumedRun.runId, afterCursor: "resume-cursor" });
    expect(getContainer().querySelector('[data-testid="chat-composer-state"]')?.getAttribute("data-can-send")).toBe("false");

    await click('[data-testid="chat-new-button"]');
    expect(resumedAttach.signal.aborted).toBe(true);
    expect(composer().value).toBe("");
    expect(getContainer().textContent).not.toContain("Partial response from the original run");
    await openHistorySession(historyId);
    expect(composer().value).toBe("Historical draft");
    expect(getContainer().textContent).toContain("attached.txt");
    expect(consumeChatLiveStreamMock.mock.lastCall?.[0]).toMatchObject({
      sessionId: historyId, runId: resumedRun.runId, afterCursor: "resume-cursor",
    });
    expect(stopChatRunMock).not.toHaveBeenCalled();
    expect(getCurrentChatSnapshotMock).not.toHaveBeenCalled();
  });

  it("loads the saved default run after leaving again before Back finishes", async () => {
    const defaultId = "session-1";
    const historyId = "saved-chat";
    const run = createChatActiveRun();
    const snapshot = createChatSnapshot({
      sessionId: defaultId,
      activeRun: run,
    });
    getChatSnapshotMock.mockResolvedValueOnce(snapshot);
    mockSavedChats([historyId]);

    await renderChatPanel();
    await openHistorySession(historyId);
    const firstBack = Promise.withResolvers<ChatSessionSnapshot>();
    getChatSnapshotMock.mockReturnValueOnce(firstBack.promise);
    await click('[data-testid="chat-return-to-default"]');
    expect(getChatSnapshotMock.mock.lastCall?.[0]).toBe(defaultId);

    await openHistorySession(historyId);
    getChatSnapshotMock.mockResolvedValueOnce(snapshot);
    const provisionCount = createNewChatSessionMock.mock.calls.length;
    await click('[data-testid="chat-return-to-default"]');
    expect(createNewChatSessionMock).toHaveBeenCalledTimes(provisionCount);
    expect(getChatSnapshotMock.mock.lastCall?.[0]).toBe(defaultId);
    expect(consumeChatLiveStreamMock.mock.lastCall?.[0]).toMatchObject({ sessionId: defaultId, runId: run.runId });
    const resumeCount = consumeChatLiveStreamMock.mock.calls.length;

    await act(async () => firstBack.resolve(createChatSnapshot({ sessionId: defaultId })));
    expect(consumeChatLiveStreamMock).toHaveBeenCalledTimes(resumeCount);
    expect(getContainer().querySelector('[data-testid="chat-composer-state"]')?.getAttribute("data-chat-run-state")).toBe("running");
  });

  it.each(["replacement", "reopened"] as const)(
    "settles an original POST during the %s chat's exact load after a workspace round trip",
    async (destination) => {
      const originalId = "session-1";
      const returnedId = "returned-chat";
      mockSavedChats([originalId]);
      const idleSnapshot = createChatSnapshot({ sessionId: originalId });
      getChatSnapshotMock.mockResolvedValueOnce(idleSnapshot);
      const pendingStart = Promise.withResolvers<StartChatRunResponse>();
      startChatRunMock.mockReturnValueOnce(pendingStart.promise);
      const appData = useAppDataMock();
      await renderChatPanel();
      await sendMessage("Message from the original workspace visit");
      expect(startChatRunMock.mock.lastCall?.[0]).toMatchObject({ sessionId: originalId, workspaceId: "workspace-1" });

      useAppDataMock.mockReturnValue({
        ...appData,
        activeWorkspace: { ...appData.activeWorkspace, workspaceId: "workspace-2" },
      });
      await renderChatPanel();

      const hydration = Promise.withResolvers<ChatSessionSnapshot>();
      const returnedSnapshot = createChatSnapshot({ sessionId: returnedId, conversationScopeId: returnedId });
      getChatSnapshotMock.mockReturnValueOnce(hydration.promise);
      useAppDataMock.mockReturnValue(appData);
      await renderChatPanel();
      expect(getChatSnapshotMock.mock.lastCall?.[1]).toBe("workspace-1");

      const reopened = Promise.withResolvers<ChatSessionSnapshot>();
      if (destination === "reopened") {
        await act(async () => hydration.resolve(returnedSnapshot));
        getChatSnapshotMock.mockResolvedValueOnce(idleSnapshot);
        await openHistorySession(originalId);
        expect(queryChatSendButton(getContainer())?.getAttribute("aria-busy")).toBe("true");
        getChatSnapshotMock.mockReturnValueOnce(reopened.promise);
      }

      const run = createChatActiveRun({ live: { ...createChatActiveRun().live, cursor: "accepted-cursor" } });
      const accepted = createChatSnapshot({ sessionId: originalId, activeRun: run });
      await act(async () => pendingStart.resolve({ ...accepted, accepted: true }));
      if (destination === "reopened") {
        expect(getChatSnapshotMock.mock.lastCall?.slice(0, 2)).toEqual([originalId, "workspace-1"]);
        expect(queryChatSendButton(getContainer())?.getAttribute("aria-busy")).toBe("true");
        const updatedRun = { ...run, live: { ...run.live, cursor: "exact-cursor" } };
        await act(async () => reopened.resolve({ ...accepted, activeRun: updatedRun }));
        expect(consumeChatLiveStreamMock.mock.lastCall?.[0]).toMatchObject({
          sessionId: originalId, runId: run.runId, afterCursor: "exact-cursor",
        });
      } else {
        expect(consumeChatLiveStreamMock).not.toHaveBeenCalled();
        await act(async () => hydration.resolve(returnedSnapshot));
        expect(getContainer().querySelector('[data-testid="chat-composer-state"]')
          ?.getAttribute("data-chat-session-id")).toBe(returnedId);
        expect(getContainer().textContent).not.toContain("Message from the original workspace visit");
      }
      expect(startChatRunMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["pre-commit", "newer terminal", "live terminal"] as const)(
    "reconciles an accepted start after a failed follow-up GET with a %s snapshot",
    async (snapshotOnReturn) => {
      const historyId = "saved-chat";
      const otherId = "another-chat";
      const timestamp = Date.now();
      const run = createChatActiveRun({ live: { ...createChatActiveRun().live, cursor: "accepted-cursor" } });
      const message = {
        role: "user" as const, content: [{ type: "text" as const, text: "Reconciled user turn" }],
        timestamp, isError: false, isStopped: false,
      };
      const accepted = createChatSnapshot({
        sessionId: historyId, conversationScopeId: historyId, activeRun: run,
        conversation: { updatedAt: timestamp, mainContentInvalidationVersion: 0, messages: [message] },
      });
      const later = createChatSnapshot({
        sessionId: historyId, conversationScopeId: historyId,
        conversation: { updatedAt: timestamp + 1, mainContentInvalidationVersion: 0, messages: [message, {
          ...message, role: "assistant", content: [{ type: "text", text: "Newer terminal answer" }],
        }] },
      });
      mockSavedChats([historyId, otherId]);
      const pendingStart = Promise.withResolvers<StartChatRunResponse>();
      startChatRunMock.mockReturnValueOnce(pendingStart.promise);

      await renderChatPanel();
      await openHistorySession(historyId);
      await sendMessage("Reconciled user turn");
      await openHistorySession(otherId);
      if (snapshotOnReturn === "newer terminal") getChatSnapshotMock.mockResolvedValueOnce(later);
      if (snapshotOnReturn === "live terminal") {
        getChatSnapshotMock.mockResolvedValueOnce(createChatSnapshot({
          ...accepted,
          conversation: { ...accepted.conversation, updatedAt: timestamp - 1 },
        }));
      }
      await openHistorySession(historyId);
      if (snapshotOnReturn === "live terminal") {
        const stream = consumeChatLiveStreamMock.mock.lastCall?.[0];
        expect(stream).toBeDefined();
        await act(async () => {
          const eventScope = {
            sessionId: historyId, conversationScopeId: historyId, runId: run.runId, streamEpoch: "epoch-1",
          };
          stream!.onEvent({
            ...eventScope, type: "assistant_delta", sequenceNumber: 1, cursor: "live-delta",
            itemId: "assistant-item-1", text: "Completed on the live stream",
          });
          stream!.onEvent({
            ...eventScope, type: "assistant_message_done", sequenceNumber: 2, cursor: "live-answer",
            itemId: "assistant-item-1", content: [{ type: "text", text: "Completed on the live stream" }],
            isError: false, errorCode: null, isStopped: false, completedAt: timestamp + 1,
          });
          stream!.onEvent({
            ...eventScope, type: "run_terminal", sequenceNumber: 3, cursor: null, outcome: "completed",
          });
        });
        expect(getContainer().textContent).toContain("Completed on the live stream");
      }
      await act(async () => setTextareaValue(composer(), "New draft"));
      getChatSnapshotMock.mockRejectedValueOnce(new ApiErrorMock(503, "Exact chat unavailable"));
      await act(async () => pendingStart.resolve({ ...accepted, accepted: true }));

      expect(getChatSnapshotMock.mock.lastCall?.[0]).toBe(historyId);
      expect(getContainer().querySelector('[data-testid="chat-composer-state"]')
        ?.getAttribute("data-history-loaded")).toBe("true");
      expect(composer().value).toBe("New draft");
      expect(getContainer().textContent?.split("Reconciled user turn")).toHaveLength(2);
      if (snapshotOnReturn === "pre-commit") {
        expect(consumeChatLiveStreamMock.mock.lastCall?.[0]).toMatchObject({
          sessionId: historyId, runId: run.runId, afterCursor: "accepted-cursor",
        });
      } else if (snapshotOnReturn === "newer terminal") {
        expect(consumeChatLiveStreamMock).not.toHaveBeenCalled();
        expect(getContainer().textContent).toContain("Newer terminal answer");
      } else {
        expect(consumeChatLiveStreamMock).toHaveBeenCalledTimes(1);
        expect(getContainer().textContent).toContain("Completed on the live stream");
      }
    },
  );

  it("keeps the active stream recovery when an earlier send is accepted", async () => {
    const historyId = "saved-chat";
    const otherId = "another-chat";
    const run = createChatActiveRun();
    const pendingStart = Promise.withResolvers<StartChatRunResponse>();
    const disconnectedStream = Promise.withResolvers<void>();
    const recoveryRead = Promise.withResolvers<ChatSessionSnapshot>();
    mockSavedChats([historyId, otherId]);
    startChatRunMock.mockReturnValueOnce(pendingStart.promise);
    consumeChatLiveStreamMock.mockReturnValueOnce(disconnectedStream.promise);

    await renderChatPanel();
    await openHistorySession(historyId);
    await sendMessage("Keep the stream");
    await openHistorySession(otherId);
    const activeSnapshot = createChatSnapshot({
      sessionId: historyId, conversationScopeId: historyId, activeRun: run,
    });
    getChatSnapshotMock.mockResolvedValueOnce(activeSnapshot);
    await openHistorySession(historyId);
    await act(async () => consumeChatLiveStreamMock.mock.lastCall?.[0].onEvent({
      type: "assistant_delta", sessionId: historyId, conversationScopeId: historyId, runId: run.runId,
      cursor: "live-progress", streamEpoch: "epoch-1", sequenceNumber: 1,
      itemId: "assistant-item-1", text: "Visible partial answer",
    }));

    getChatSnapshotMock.mockReturnValueOnce(recoveryRead.promise);
    await act(async () => disconnectedStream.reject(new ChatLiveTransportErrorMock(
      "Connection lost", { requestId: null, statusCode: 200, code: null }, "TypeError", new TypeError(),
    )));
    const readCount = getChatSnapshotMock.mock.calls.length;
    expect(getChatSnapshotMock.mock.lastCall?.[0]).toBe(historyId);
    await act(async () => pendingStart.resolve({ ...activeSnapshot, accepted: true }));
    expect(getChatSnapshotMock).toHaveBeenCalledTimes(readCount);
    expect(getContainer().textContent).toContain("Visible partial answer");

    await act(async () => recoveryRead.resolve({
      ...activeSnapshot, activeRun: { ...run, live: { ...run.live, cursor: "recovered-cursor" } },
    }));
    expect(consumeChatLiveStreamMock).toHaveBeenCalledTimes(2);
    expect(consumeChatLiveStreamMock.mock.lastCall?.[0]).toMatchObject({
      sessionId: historyId, runId: run.runId, afterCursor: "recovered-cursor",
    });
  });

  it.each(["unchanged", "edited"] as const)(
    "clears only an unchanged file-only draft when acceptance follows Back (%s)",
    async (draftAfterBack) => {
      const defaultId = "session-1";
      const historyId = "saved-chat";
      getChatSnapshotMock.mockResolvedValueOnce(createChatSnapshot({ sessionId: defaultId }));
      mockSavedChats([historyId]);
      const pendingStart = Promise.withResolvers<StartChatRunResponse>();
      startChatRunMock.mockReturnValueOnce(pendingStart.promise);

      await renderChatPanel();
      await clickAddAttachment();
      expect(composer().value).toBe("");
      await click('[data-testid="chat-send-button"]');
      expect(startChatRunMock.mock.lastCall?.[0]).toMatchObject({
        sessionId: defaultId, content: [expect.objectContaining({ type: "upload", fileName: "attached.txt" })],
      });
      expect(readChatDraftForSession(loadChatDraftWorkspaceState("workspace-1"), defaultId)).toBeNull();

      await openHistorySession(historyId);
      await click('[data-testid="chat-return-to-default"]');
      expect(getContainer().textContent).toContain("attached.txt");
      if (draftAfterBack === "edited") await act(async () => setTextareaValue(composer(), "Keep this edit"));
      await act(async () => pendingStart.resolve({ ...createChatSnapshot({ sessionId: defaultId }), accepted: true }));

      expect(composer().value).toBe(draftAfterBack === "edited" ? "Keep this edit" : "");
      expect(getContainer().textContent?.includes("attached.txt")).toBe(draftAfterBack === "edited");
      expect(startChatRunMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["same chat", "reopened history", "different chat", "different account"] as const)(
    "reconciles an archive that settles after closing history in the %s",
    async (destination) => {
      const archivedId = "archive-session";
      const otherId = "other-session";
      const timestamp = Date.now();
      listChatSessionsMock.mockResolvedValue({
        sessions: [archivedId, otherId].map((sessionId) => ({
          sessionId, title: sessionId, hasCustomTitle: true, preview: null, messageCount: 1,
          createdAt: timestamp, lastActivityAt: timestamp,
        })),
        nextCursor: null,
      });
      const archive = Promise.withResolvers<ChatSessionArchiveResponse>();
      archiveChatSessionMock.mockReturnValueOnce(archive.promise);

      await renderChatPanel();
      const sessionIdBeforeHistory = getContainer().querySelector('[data-testid="chat-composer-state"]')
        ?.getAttribute("data-chat-session-id");
      await openHistorySession(archivedId);
      await click('[data-testid="chat-history-button"]');
      await click(`[data-chat-session-id="${archivedId}"] [data-testid="chat-history-archive"]`);
      await click('[data-testid="chat-history-archive-confirm"]');
      expect(archiveChatSessionMock).toHaveBeenCalledWith(archivedId, "workspace-1", "account-1");
      await click('[data-testid="chat-history-close"]');
      if (destination === "reopened history") await click('[data-testid="chat-history-button"]');
      if (destination === "different chat") await openHistorySession(otherId);
      if (destination === "different account") {
        const appData = useAppDataMock();
        useAppDataMock.mockReturnValue({
          ...appData,
          session: { userId: "user-2", canonicalAccountId: "account-2", preferences: { aiChatSuggestionsEnabled: true } },
        });
        await renderChatPanel();
      }

      await act(async () => archive.resolve({ sessionId: archivedId, archivedAt: timestamp }));
      await flushAsync();
      if (destination === "reopened history") {
        expect(getContainer().querySelector(`[data-chat-session-id="${archivedId}"]`)).toBeNull();
        await click('[data-testid="chat-history-close"]');
      }
      const expectedId = destination === "different chat" ? otherId
        : destination === "different account" ? archivedId : sessionIdBeforeHistory;
      expect(getContainer().querySelector('[data-testid="chat-composer-state"]')
        ?.getAttribute("data-chat-session-id")).toBe(expectedId);
    },
  );

  it.each(["signed-in", "guest"] as const)("clears the conversation for a %s session", async (kind) => {
    if (kind === "guest") {
      const baseSession = parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /session");
      const session = resumeVerifiedBrowserSession({
        ...baseSession,
        userId: "guest-user-1",
        canonicalAccountId: "guest-account-1",
        authTransport: "guest",
        browserGuestCapabilities: {
          isGuest: true,
          platformFundedAi: true,
          ownKeyAi: true,
          requiresAccountLinking: true,
        },
      });
      useAppDataMock.mockReturnValue({ ...useAppDataMock(), session });
    }
    getChatSnapshotMock.mockResolvedValue(createChatSnapshot({
      sessionId: "session-1",
      conversation: {
        updatedAt: 1,
        mainContentInvalidationVersion: 0,
        messages: [{
          role: "assistant",
          content: [{ type: "text", text: "Existing response" }],
          timestamp: 1,
          isError: false,
          isStopped: false,
        }],
      },
    }));

    await renderChatPanel();
    await clickNewConversation();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    expect(createNewChatSessionMock.mock.lastCall?.[3]).toBe(kind === "guest" ? "guest-account-1" : "account-1");
    expect(getContainer().querySelectorAll('[data-testid="chat-custom-instructions-button"]')).toHaveLength(kind === "guest" ? 0 : 1);
    expect(getContainer().querySelectorAll(".chat-msg").length).toBe(0);
    expect(getContainer().querySelector(".chat-msg-error")).toBeNull();
    expect(getContainer().querySelector(".chat-empty")).toBeNull();
  });

  it("keeps the previous session draft when rolling to a fresh chat", async () => {
    getChatSnapshotMock.mockResolvedValue(createChatSnapshot({
      sessionId: "session-1",
      conversation: {
        updatedAt: 1,
        mainContentInvalidationVersion: 0,
        messages: [],
      },
    }));

    await renderChatPanel();
    await flushAsync();

    expect(getContainer().querySelector(".chat-empty")).toBeNull();

    const textarea = getContainer().querySelector('textarea[name="chatMessage"]') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();

    await setTextareaValue(textarea as HTMLTextAreaElement, "keep this draft");
    await flushAsync();

    const draftsBeforeNew = loadChatDraftWorkspaceState("workspace-1");
    expect(readChatDraftForSession(draftsBeforeNew, "session-1")?.inputText).toBe("keep this draft");

    await clickNewConversation();
    await flushAsync();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    expect(textarea?.value).toBe("");

    const draftsAfterNew = loadChatDraftWorkspaceState("workspace-1");
    expect(readChatDraftForSession(draftsAfterNew, "session-1")?.inputText).toBe("keep this draft");
    expect(readChatDraftForSession(draftsAfterNew, createNewChatSessionMock.mock.calls[1]?.[0] as string)).toBeNull();
  });

  it("keeps bootstrap drafts transient while the snapshot refresh is unresolved", async () => {
    getChatSnapshotMock.mockImplementation(() => new Promise(() => undefined));

    await renderChatPanel();
    await flushAsync();

    const textarea = getContainer().querySelector('textarea[name="chatMessage"]') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();

    await setTextareaValue(textarea as HTMLTextAreaElement, "pending draft");
    await flushAsync();

    const draftsBeforeNew = loadChatDraftWorkspaceState("workspace-1");
    const draftSessionIdsBeforeNew = Object.keys(draftsBeforeNew);
    expect(draftSessionIdsBeforeNew).toHaveLength(0);
    expect(textarea?.value).toBe("pending draft");

    await clickNewConversation();
    await flushAsync();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    const draftsAfterNew = loadChatDraftWorkspaceState("workspace-1");
    expect(Object.keys(draftsAfterNew)).toHaveLength(0);
    expect(createNewChatSessionMock.mock.calls[1]?.[0]).toMatch(UUID_PATTERN);
    expect(textarea?.value).toBe("");
  });

  it("clears a stale pending post-run sync flag when starting a new conversation", async () => {
    const runSyncMock = vi.fn(async (): Promise<void> => {
      throw new Error("sync failed");
    });
    const staleToolSnapshot = createChatSnapshot({
      sessionId: "session-old",
      conversationScopeId: "session-old",
      conversation: {
        updatedAt: 2,
        mainContentInvalidationVersion: 0,
        messages: [createCompletedToolCallAssistantMessage({
          timestamp: 2,
          isStopped: false,
          itemId: null,
          cursor: null,
        })],
      },
    });
    storeChatSessionWarmStartSnapshot("workspace-1", staleToolSnapshot, true, false);
    getChatSnapshotMock.mockImplementation(async (sessionId: string) => createChatSnapshot({
      sessionId,
      conversationScopeId: sessionId,
      conversation: {
        updatedAt: 3,
        mainContentInvalidationVersion: 0,
        messages: [],
      },
    }));
    useAppDataMock.mockReturnValue(createVerifiedWorkspaceAppDataMock({
      refreshLocalData: vi.fn(async (): Promise<void> => undefined),
      runSync: runSyncMock,
      setErrorMessage: vi.fn(),
    }));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    expect(runSyncMock).toHaveBeenCalledTimes(1);

    await clickNewConversation();
    await flushAsync();
    await flushAsync();

    const freshSessionId = createNewChatSessionMock.mock.calls[0]?.[0];
    expect(typeof freshSessionId).toBe("string");
    expect(loadChatSessionWarmStartSnapshot("workspace-1")?.sessionId).toBe(freshSessionId);
    expect(loadChatSessionWarmStartSnapshot("workspace-1")?.pendingToolRunPostSync).toBe(false);

    await unmountChatPanel();
    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    expect(runSyncMock).toHaveBeenCalledTimes(1);
  });

  it("shows an in-chat error dialog when a user-initiated new chat reset fails", async () => {
    getChatSnapshotMock.mockResolvedValue(createChatSnapshot({
      sessionId: "session-1",
      conversation: {
        updatedAt: 1,
        mainContentInvalidationVersion: 0,
        messages: [{
          role: "assistant",
          content: [{ type: "text", text: "Existing response" }],
          timestamp: 1,
          isError: false,
          isStopped: false,
        }],
      },
    }));
    createNewChatSessionMock
      .mockResolvedValueOnce({
        ok: true,
        sessionId: "session-bootstrap",
        composerSuggestions: [],
        chatConfig: createChatSnapshot().chatConfig,
      })
      .mockRejectedValueOnce(new Error("Request failed with status 500"));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();
    await clickNewConversation();
    await flushAsync();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    expect(getContainer().querySelector(".chat-msg-error")).toBeNull();
    expect(getContainer().textContent).toContain("AI chat error");
    expect(getContainer().textContent).toContain("New chat failed. Request failed with status 500");
  });

  it("keeps stale warm-start background bootstrap failures silent", async () => {
    const staleTimestamp = Date.UTC(2026, 0, 1, 0, 0, 0);
    vi.setSystemTime(new Date(staleTimestamp + (6 * 60 * 60 * 1000) + 1_000));
    storeChatSessionWarmStartSnapshot("workspace-1", createChatSnapshot({
      sessionId: "session-stale",
      conversationScopeId: "session-stale",
      conversation: {
        updatedAt: staleTimestamp,
        mainContentInvalidationVersion: 0,
        messages: [{
          role: "user",
          content: [{ type: "text", text: "Old question" }],
          timestamp: staleTimestamp,
          isError: false,
          isStopped: false,
        }],
      },
    }), false, false);
    createNewChatSessionMock.mockRejectedValueOnce(new Error("Request failed with status 500"));

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(1);
    expect(getContainer().textContent).not.toContain("AI chat error");
    expect(getContainer().textContent).not.toContain("New chat failed. Request failed with status 500");
  });

  it("disables the new-chat action while the session is restoring", async () => {
    useAppDataMock.mockReturnValue(createUnverifiedWorkspaceAppDataMock({
      refreshLocalData: vi.fn(async (): Promise<void> => undefined),
      runSync: vi.fn(async (): Promise<void> => undefined),
      setErrorMessage: vi.fn(),
    }));

    await renderChatPanel();
    await flushAsync();

    const newButton = getContainer().querySelector('[data-testid="chat-new-button"]') as HTMLButtonElement | null;
    expect(newButton).not.toBeNull();
    expect(newButton?.disabled).toBe(true);
  });

  it("returns focus to the composer after a successful new chat reset", async () => {
    await renderChatPanel();
    await flushAsync();

    const newButton = [...getContainer().querySelectorAll(".chat-close-btn")]
      .find((button) => button.textContent === "New") as HTMLButtonElement | undefined;
    const textarea = getContainer().querySelector('textarea[name="chatMessage"]') as HTMLTextAreaElement | null;

    expect(newButton).toBeDefined();
    expect(textarea).not.toBeNull();

    newButton?.focus();
    expect(document.activeElement).toBe(newButton);

    await clickNewConversation();
    await flushAsync();
    await flushAsync();

    expect(document.activeElement).toBe(textarea);
  });

  it("ignores a late accepted send from the previous conversation after a new chat reset", async () => {
    let resolveStartRun: (() => void) | null = null;
    let initialSessionId: string | null = null;
    const staleSuggestions = [{
      id: "stale-1",
      text: "Stale suggestion",
      source: "assistant_follow_up" as const,
      assistantItemId: "assistant-stale",
    }];

    startChatRunMock.mockImplementation(async (requestBody) => new Promise((resolve) => {
      initialSessionId = requestBody.sessionId;
      resolveStartRun = () => resolve({
        ...createChatSnapshot({
          sessionId: requestBody.sessionId,
          conversationScopeId: requestBody.sessionId,
          composerSuggestions: staleSuggestions,
          activeRun: createChatActiveRun(),
        }),
        accepted: true,
      });
    }));

    await renderChatPanel();
    await flushAsync();

    await sendMessage("hello before reset");
    await flushAsync();

    const newButton = getContainer().querySelector('[data-testid="chat-new-button"]') as HTMLButtonElement | null;
    expect(newButton).not.toBeNull();
    expect(newButton?.disabled).toBe(false);

    await clickNewConversation();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);

    const textarea = getContainer().querySelector('textarea[name="chatMessage"]') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();

    await setTextareaValue(textarea as HTMLTextAreaElement, "fresh draft");
    await flushAsync();

    resolveStartRun?.();
    await flushAsync();
    await flushAsync();

    expect(initialSessionId).not.toBeNull();
    expect(textarea?.value).toBe("fresh draft");
    expect(getContainer().querySelectorAll(".chat-msg").length).toBe(0);
    expect(getContainer().textContent).not.toContain("Stale suggestion");
  });

  it("waits for the new-session provisioning response before starting the next send", async () => {
    let resolveNewSession: ((value: {
      ok: true;
      sessionId: string;
      composerSuggestions: [];
      chatConfig: ReturnType<typeof createChatSnapshot>["chatConfig"];
    }) => void) | null = null;
    createNewChatSessionMock.mockImplementation((sessionId: string) => new Promise((resolve) => {
      resolveNewSession = resolve;
      if (createNewChatSessionMock.mock.calls.length === 1) {
        resolve({
          ok: true,
          sessionId,
          composerSuggestions: [],
          chatConfig: createChatSnapshot().chatConfig,
        });
      }
    }));

    await renderChatPanel();
    await flushAsync();

    await clickNewConversation();
    await flushAsync();

    await sendMessage("hello after new");
    await flushAsync();

    const createdSessionId = createNewChatSessionMock.mock.calls[1]?.[0];
    expect(typeof createdSessionId).toBe("string");
    expect(startChatRunMock).not.toHaveBeenCalled();

    resolveNewSession?.({
      ok: true,
      sessionId: createdSessionId as string,
      composerSuggestions: [],
      chatConfig: createChatSnapshot().chatConfig,
    });
    await flushAsync();
    await flushAsync();

    expect(startChatRunMock).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: createdSessionId,
    }), "account-1");
  });

  it("sends the current app locale when provisioning a fresh chat session", async () => {
    persistLocalePreference("es-MX");
    // The provider renders a locale only once its catalog chunk is loaded.
    await loadTranslationCatalog("es-MX");

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledWith(
      expect.any(String),
      "workspace-1",
      "es-MX",
      "account-1",
    );
  });

  it("reprovisions idle composer suggestions when the app locale changes", async () => {
    const englishSuggestion = [{
      id: "suggestion-en",
      text: "Study with spaced repetition",
      source: "initial" as const,
      assistantItemId: null,
    }];
    const spanishSuggestion = [{
      id: "suggestion-es",
      text: "Estudia con repeticion espaciada",
      source: "initial" as const,
      assistantItemId: null,
    }];
    let secondRequestResolved = false;
    let resolveSecondRequest: ((value: {
      ok: true;
      sessionId: string;
      composerSuggestions: typeof spanishSuggestion;
      chatConfig: ReturnType<typeof createChatSnapshot>["chatConfig"];
    }) => void) | null = null;

    getChatSnapshotMock.mockImplementation(async (sessionId: string) => createChatSnapshot({
      sessionId,
      conversationScopeId: sessionId,
      composerSuggestions: englishSuggestion,
      conversation: {
        updatedAt: 1,
        mainContentInvalidationVersion: 0,
        messages: [],
      },
    }));
    createNewChatSessionMock.mockImplementation((sessionId: string, _workspaceId: string, uiLocale: string) => {
      if (uiLocale === "en") {
        return Promise.resolve({
          ok: true,
          sessionId,
          composerSuggestions: [],
          chatConfig: createChatSnapshot().chatConfig,
        });
      }

      return new Promise((resolve) => {
        resolveSecondRequest = (value) => {
          secondRequestResolved = true;
          resolve(value);
        };
      });
    });

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    expect(getContainer().textContent).toContain("Study with spaced repetition");

    await setLocalePreference("es-MX");
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    expect(createNewChatSessionMock.mock.calls[0]?.[0]).toBe(createNewChatSessionMock.mock.calls[1]?.[0]);
    expect(createNewChatSessionMock.mock.calls[1]?.[2]).toBe("es-MX");
    expect(getContainer().textContent).not.toContain("Study with spaced repetition");
    expect(secondRequestResolved).toBe(false);

    resolveSecondRequest?.({
      ok: true,
      sessionId: createNewChatSessionMock.mock.calls[1]?.[0] as string,
      composerSuggestions: spanishSuggestion,
      chatConfig: createChatSnapshot().chatConfig,
    });
    await flushAsync();
    await flushAsync();

    expect(getContainer().textContent).toContain("Estudia con repeticion espaciada");
    expect(getContainer().textContent).not.toContain("Study with spaced repetition");
  });

  it("shows a refresh error when locale-driven fresh-session reprovisioning fails", async () => {
    const englishSuggestion = [{
      id: "suggestion-en",
      text: "Study with spaced repetition",
      source: "initial" as const,
      assistantItemId: null,
    }];

    getChatSnapshotMock.mockImplementation(async (sessionId: string) => createChatSnapshot({
      sessionId,
      conversationScopeId: sessionId,
      composerSuggestions: englishSuggestion,
      conversation: {
        updatedAt: 1,
        mainContentInvalidationVersion: 0,
        messages: [],
      },
    }));
    createNewChatSessionMock.mockImplementation((sessionId: string, _workspaceId: string, uiLocale: string) => {
      if (uiLocale === "en") {
        return Promise.resolve({
          ok: true,
          sessionId,
          composerSuggestions: [],
          chatConfig: createChatSnapshot().chatConfig,
        });
      }

      return Promise.reject(new Error("Request failed with status 500"));
    });

    await renderChatPanel();
    await flushAsync();
    await flushAsync();

    expect(getContainer().textContent).toContain("Study with spaced repetition");

    await setLocalePreference("es-MX");
    await flushAsync();
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    expect(getContainer().textContent).toContain("Request failed with status 500");
    expect(getContainer().textContent).not.toContain("Study with spaced repetition");
  });

  it("ignores late fresh-session provisioning responses from the previous locale", async () => {
    const englishSuggestion = [{
      id: "suggestion-en",
      text: "Old locale suggestion",
      source: "initial" as const,
      assistantItemId: null,
    }];
    const spanishSuggestion = [{
      id: "suggestion-es",
      text: "Nueva sugerencia",
      source: "initial" as const,
      assistantItemId: null,
    }];
    let freshSessionId: string | null = null;
    let resolveEnglishRequest: ((value: {
      ok: true;
      sessionId: string;
      composerSuggestions: typeof englishSuggestion;
      chatConfig: ReturnType<typeof createChatSnapshot>["chatConfig"];
    }) => void) | null = null;
    let resolveSpanishRequest: ((value: {
      ok: true;
      sessionId: string;
      composerSuggestions: typeof spanishSuggestion;
      chatConfig: ReturnType<typeof createChatSnapshot>["chatConfig"];
    }) => void) | null = null;

    createNewChatSessionMock.mockImplementation((sessionId: string, _workspaceId: string, uiLocale: string) => {
      if (uiLocale === "en") {
        if (createNewChatSessionMock.mock.calls.length === 1) {
          return Promise.resolve({
            ok: true,
            sessionId,
            composerSuggestions: [],
            chatConfig: createChatSnapshot().chatConfig,
          });
        }

        freshSessionId = sessionId;
        return new Promise((resolve) => {
          resolveEnglishRequest = resolve;
        });
      }

      freshSessionId = sessionId;
      return new Promise((resolve) => {
        resolveSpanishRequest = resolve;
      });
    });

    await renderChatPanel();
    await flushAsync();

    await clickNewConversation();
    await flushAsync();

    await setLocalePreference("es-MX");
    await flushAsync();

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(3);
    expect(createNewChatSessionMock.mock.calls[1]?.[0]).toBe(freshSessionId);
    expect(createNewChatSessionMock.mock.calls[2]?.[0]).toBe(freshSessionId);
    expect(createNewChatSessionMock.mock.calls[2]?.[2]).toBe("es-MX");

    resolveSpanishRequest?.({
      ok: true,
      sessionId: freshSessionId ?? "session-1",
      composerSuggestions: spanishSuggestion,
      chatConfig: createChatSnapshot().chatConfig,
    });
    await flushAsync();
    await flushAsync();

    expect(getContainer().textContent).toContain("Nueva sugerencia");

    resolveEnglishRequest?.({
      ok: true,
      sessionId: freshSessionId ?? "session-1",
      composerSuggestions: englishSuggestion,
      chatConfig: createChatSnapshot().chatConfig,
    });
    await flushAsync();
    await flushAsync();

    expect(getContainer().textContent).toContain("Nueva sugerencia");
    expect(getContainer().textContent).not.toContain("Old locale suggestion");
  });

  it("does not let a late new-session ensure overwrite fresh suggestions after send", async () => {
    const initialSuggestions = [{
      id: "initial-1",
      text: "Initial suggestion",
      source: "initial" as const,
      assistantItemId: null,
    }];
    const freshSuggestions = [{
      id: "fresh-1",
      text: "Fresh suggestion",
      source: "assistant_follow_up" as const,
      assistantItemId: "assistant-1",
    }];
    type NewChatSessionResponse = Readonly<{
      ok: true;
      sessionId: string;
      composerSuggestions: typeof initialSuggestions;
      chatConfig: ReturnType<typeof createChatSnapshot>["chatConfig"];
    }>;
    let createdSessionId: string | null = null;
    let resolveEnsure: ((response: NewChatSessionResponse) => void) | null = null;

    createNewChatSessionMock.mockImplementation((sessionId: string) => {
      if (createNewChatSessionMock.mock.calls.length === 1) {
        return Promise.resolve({
          ok: true,
          sessionId,
          composerSuggestions: [],
          chatConfig: createChatSnapshot().chatConfig,
        });
      }

      createdSessionId = sessionId;
      return new Promise<NewChatSessionResponse>((resolve) => {
        resolveEnsure = resolve;
      });
    });
    startChatRunMock.mockImplementation(async (requestBody) => {
      expect(requestBody.sessionId).toBe(createdSessionId);
      return {
        accepted: true,
        sessionId: createdSessionId ?? "session-new",
        conversationScopeId: createdSessionId ?? "session-new",
        conversation: {
          updatedAt: 2,
          mainContentInvalidationVersion: 0,
          messages: [],
        },
        composerSuggestions: freshSuggestions,
        chatConfig: createChatSnapshot().chatConfig,
        activeRun: null,
      };
    });
    getChatSnapshotMock.mockImplementation(async (sessionId: string) => {
      if (sessionId === createdSessionId) {
        return createChatSnapshot({
          sessionId,
          conversationScopeId: sessionId,
          composerSuggestions: freshSuggestions,
          conversation: {
            updatedAt: 2,
            mainContentInvalidationVersion: 0,
            messages: [],
          },
        });
      }

      return createChatSnapshot();
    });

    await renderChatPanel();
    await flushAsync();

    await clickNewConversation();
    await flushAsync();

    await sendMessage("hello after new");
    await flushAsync();

    resolveEnsure?.({
      ok: true,
      sessionId: createdSessionId ?? "session-new",
      composerSuggestions: initialSuggestions,
      chatConfig: createChatSnapshot().chatConfig,
    });
    await flushAsync();
    await flushAsync();
    await flushAsync();

    expect(getContainer().textContent).toContain("Fresh suggestion");
    expect(getContainer().textContent).not.toContain("Initial suggestion");
  });
});
