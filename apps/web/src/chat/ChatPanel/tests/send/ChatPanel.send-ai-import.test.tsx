// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { describe, expect, it } from "vitest";
import { buildWorkspaceRoute, chatRoute } from "../../../../routes";
import type { ChatSessionSnapshot, StartChatRunRequestBody } from "../../../../types";
import {
  ApiErrorMock,
  createChatSnapshot,
  createChatFileUploadMock,
  createNewChatSessionMock,
  getChatSnapshotMock,
  listChatSessionsMock,
  queryChatComposerInput,
  queryChatSendButton,
  readStoredDraftInputText,
  setTextareaValue,
  setupChatPanelTest,
  startChatRunMock,
} from "../support/ChatPanelTestSupport";
import { WorkspaceAiImport } from "../../../../screens/settings/workspace/packages/WorkspaceAiImport";
import { aiImportSources, type AiImportSource } from "../../../../screens/settings/workspace/packages/aiImportSources";
import { ChatPanel } from "../../ChatPanel";

const { flushAsync, getContainer, renderChatPanelShell } = setupChatPanelTest();
const importRoute = "/import";
const workspaceChatRoute = buildWorkspaceRoute("workspace-1", chatRoute);

function findImportSource(id: AiImportSource["id"]): AiImportSource {
  const source = aiImportSources.find((candidate) => candidate.id === id);
  if (source === undefined) {
    throw new Error(`Missing import source ${id}`);
  }
  return source;
}

function ImportChatWithSidebar(): ReactElement {
  const [mode, setMode] = useState<"sidebar" | "fullscreen">("sidebar");
  return (
    <>
      <button data-testid="show-fullscreen-chat" type="button" onClick={() => setMode("fullscreen")}>Open fullscreen chat</button>
      <ChatPanel key={mode} mode={mode} />
    </>
  );
}

function ImportChatWithReturn(): ReactElement {
  const navigate = useNavigate();
  return (
    <>
      <button data-testid="start-another-import" type="button" onClick={() => void navigate(importRoute)}>Start another import</button>
      <ChatPanel mode="fullscreen" />
    </>
  );
}

async function renderImport(sourceId: AiImportSource["id"], destination: ReactElement): Promise<void> {
  await renderChatPanelShell(
    <MemoryRouter initialEntries={[importRoute]}>
      <Routes>
        <Route path={importRoute} element={<WorkspaceAiImport source={findImportSource(sourceId)} />} />
        <Route path={workspaceChatRoute} element={destination} />
      </Routes>
    </MemoryRouter>,
    true,
  );
}

async function click(selector: string): Promise<void> {
  const button = getContainer().querySelector<HTMLButtonElement>(selector);
  expect(button?.disabled).toBe(false);
  await act(async () => button?.click());
}

describe("ChatPanel AI import handoff", () => {
  it.each(["after visiting History", "directly"] as const)("retries both imports with their original request IDs when starting the second import %s", async (switchMode) => {
    const history = Promise.withResolvers<ChatSessionSnapshot>();
    getChatSnapshotMock.mockReturnValueOnce(history.promise);
    startChatRunMock.mockRejectedValueOnce(new ApiErrorMock(503, "Run start response lost"));

    await renderImport("quizlet", <ImportChatWithReturn />);

    const textInput = getContainer().querySelector<HTMLTextAreaElement>('[data-testid="workspace-ai-import-text-input"]');
    expect(textInput).not.toBeNull();
    await act(async () => setTextareaValue(textInput!, "hola\tHello"));
    await click('[data-testid="workspace-ai-import-start"]');

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(1);
    expect(startChatRunMock).not.toHaveBeenCalled();

    const sourceSessionId = createNewChatSessionMock.mock.calls[0][0] as string;
    await act(async () => history.resolve(createChatSnapshot({
      sessionId: sourceSessionId,
      conversationScopeId: sourceSessionId,
    })));
    await flushAsync();

    expect(getContainer().querySelector('[data-testid="chat-panel"]')).not.toBeNull();
    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    const targetSessionId = createNewChatSessionMock.mock.calls[1][0] as string;
    expect(targetSessionId).not.toBe(sourceSessionId);
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    const firstRequest = startChatRunMock.mock.calls[0][0] as StartChatRunRequestBody;
    expect(firstRequest.sessionId).toBe(targetSessionId);
    expect(createChatFileUploadMock).toHaveBeenCalledWith(expect.objectContaining({
      fileName: "quizlet.txt",
      sizeBytes: new Blob(["hola\tHello"]).size,
    }), expect.any(Object), expect.any(AbortSignal));
    expect(queryChatComposerInput(getContainer())?.value).not.toBe("");
    expect(readStoredDraftInputText("workspace-1", targetSessionId)).toBeNull();
    expect(queryChatSendButton(getContainer())?.disabled).toBe(false);

    const draftText = queryChatComposerInput(getContainer())?.value;
    const timestamp = Date.now();
    listChatSessionsMock.mockResolvedValue({
      sessions: [{
        sessionId: "saved-chat", title: "Saved chat", hasCustomTitle: true, preview: null, messageCount: 1,
        createdAt: timestamp, lastActivityAt: timestamp,
      }, {
        sessionId: targetSessionId, title: "First import", hasCustomTitle: true, preview: null, messageCount: 1,
        createdAt: timestamp, lastActivityAt: timestamp,
      }],
      nextCursor: null,
    });
    if (switchMode === "after visiting History") {
      await click('[data-testid="chat-history-button"]');
      await click('[data-chat-session-id="saved-chat"] [data-testid="chat-history-open"]');
      expect(queryChatComposerInput(getContainer())?.value).toBe("");
      expect(getContainer().textContent).not.toContain("quizlet.txt");

      await click('[data-testid="chat-return-to-default"]');
      await flushAsync();
    }
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    expect(queryChatComposerInput(getContainer())?.value).toBe(draftText);
    expect(getContainer().textContent).toContain("quizlet.txt");
    expect(queryChatSendButton(getContainer())?.disabled).toBe(false);

    startChatRunMock.mockRejectedValueOnce(new ApiErrorMock(503, "Second run start response lost"));
    await click('[data-testid="start-another-import"]');
    const secondInput = getContainer().querySelector<HTMLTextAreaElement>('[data-testid="workspace-ai-import-text-input"]')!;
    await act(async () => setTextareaValue(secondInput, "adios\tGoodbye"));
    await click('[data-testid="workspace-ai-import-start"]');
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(2);
    const secondRequest = startChatRunMock.mock.calls[1][0] as StartChatRunRequestBody;
    expect(secondRequest.sessionId).not.toBe(targetSessionId);

    await click('[data-testid="chat-history-button"]');
    await click(`[data-chat-session-id="${targetSessionId}"] [data-testid="chat-history-open"]`);
    expect(startChatRunMock).toHaveBeenCalledTimes(2);
    expect(queryChatComposerInput(getContainer())?.value).toBe(draftText);
    expect(getContainer().textContent).toContain("quizlet.txt");
    await click('[data-testid="chat-send-button"]');
    await flushAsync();

    expect(startChatRunMock).toHaveBeenCalledTimes(3);
    const retryRequest = startChatRunMock.mock.calls[2][0] as StartChatRunRequestBody;
    expect(retryRequest).toMatchObject({ sessionId: targetSessionId, allowNonCurrentSession: true });
    expect(retryRequest.clientRequestId).toBe(firstRequest.clientRequestId);
    expect(retryRequest.content).toEqual(firstRequest.content);
    expect(queryChatComposerInput(getContainer())?.value).toBe("");

    await click('[data-testid="chat-return-to-default"]');
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(3);
    expect(getContainer().textContent).toContain("quizlet.txt");
    await click('[data-testid="chat-send-button"]');
    expect(startChatRunMock).toHaveBeenCalledTimes(4);
    expect(startChatRunMock.mock.lastCall?.[0]).toMatchObject({
      sessionId: secondRequest.sessionId, clientRequestId: secondRequest.clientRequestId,
    });
  });

  it("keeps an edited file import for manual send when fullscreen chat opens", async () => {
    await renderImport("other", <ImportChatWithSidebar />);

    const file = new File(["hola,Hello"], "cards.csv", { type: "text/csv" });
    const fileInput = getContainer().querySelector<HTMLInputElement>('[data-testid="workspace-ai-import-file-input"]');
    expect(fileInput).not.toBeNull();
    Object.defineProperty(fileInput, "files", { value: [file] });
    await act(async () => fileInput?.dispatchEvent(new Event("change", { bubbles: true })));
    await click('[data-testid="workspace-ai-import-start"]');

    expect(createNewChatSessionMock).toHaveBeenCalledTimes(2);
    const targetSessionId = createNewChatSessionMock.mock.calls[1][0] as string;
    expect(startChatRunMock).not.toHaveBeenCalled();
    const composerInput = queryChatComposerInput(getContainer());
    expect(composerInput?.value).toBeTruthy();
    await act(async () => setTextareaValue(composerInput!, "Import this file into the Spanish deck"));

    await click('[data-testid="show-fullscreen-chat"]');
    expect(startChatRunMock).not.toHaveBeenCalled();
    expect(queryChatComposerInput(getContainer())?.value).toBe("Import this file into the Spanish deck");

    await click('[data-testid="chat-send-button"]');
    await flushAsync();

    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    const request = startChatRunMock.mock.calls[0][0] as StartChatRunRequestBody;
    expect(request.sessionId).toBe(targetSessionId);
    expect(request.content).toContainEqual({ type: "text", text: "Import this file into the Spanish deck" });
    expect(createChatFileUploadMock).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: "cards.csv" }), expect.any(Object), expect.any(AbortSignal),
    );
  });
});
