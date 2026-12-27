// @vitest-environment jsdom
import { act, useState, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { buildWorkspaceRoute, chatRoute } from "../../../../routes";
import type { ChatSessionSnapshot, StartChatRunRequestBody } from "../../../../types";
import {
  ApiErrorMock,
  checkFileSizeMock,
  createChatSnapshot,
  createChatFileUploadMock,
  createNewChatSessionMock,
  findPendingAttachmentLimitViolationMock,
  getChatSnapshotMock,
  listChatSessionsMock,
  prepareAttachmentMock,
  queryChatComposerInput,
  queryChatSendButton,
  readStoredDraftInputText,
  recompressImageAttachmentMock,
  setTextareaValue,
  setupChatPanelTest,
  startChatRunMock,
  trackAnalyticsEventMock,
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
  const actual = await vi.importActual<typeof import("../../../attachments/FileAttachment")>("../../../attachments/FileAttachment");
  checkFileSizeMock.mockImplementation(actual.checkFileSize);
  prepareAttachmentMock.mockImplementation(actual.prepareAttachment);
  findPendingAttachmentLimitViolationMock.mockImplementation(actual.findPendingAttachmentLimitViolation);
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

async function pickFiles(files: ReadonlyArray<File>): Promise<void> {
  const input = getContainer().querySelector<HTMLInputElement>('[data-testid="workspace-ai-import-file-input"]');
  expect(input?.multiple).toBe(true);
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await act(async () => input?.dispatchEvent(new Event("change", { bubbles: true })));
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
    await pickFiles([new File(["hola,Hello"], "cards.csv")]);
    await act(async () => setTextareaValue(secondInput, "adios\tGoodbye"));
    await click('[data-testid="workspace-ai-import-start"]');
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(2);
    const secondRequest = startChatRunMock.mock.calls[1][0] as StartChatRunRequestBody;
    expect(secondRequest.sessionId).not.toBe(targetSessionId);
    expect(createChatFileUploadMock.mock.calls.map(([file]) => file.fileName)).toEqual([
      "quizlet.txt", "cards.csv", "quizlet.txt",
    ]);
    expect(trackAnalyticsEventMock).toHaveBeenCalledWith({ name: "import_started", source: "quizlet", fileCount: 2 });
    const attached = trackAnalyticsEventMock.mock.calls.map(([event]) => event).filter((event) => event.name === "file_attached");
    expect(attached.map((event) => [event.source, event.format])).toEqual([
      ["quizlet", "txt"], ["quizlet", "csv"], ["quizlet", "txt"],
    ]);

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

  it("counts pasted Quizlet text with dropped files and sends the batch after removing one file", async () => {
    await renderImport("quizlet", <ChatPanel mode="fullscreen" />);
    const picker = getContainer().querySelector<HTMLButtonElement>('[data-testid="workspace-ai-import-select"]')!;
    const input = getContainer().querySelector<HTMLTextAreaElement>('[data-testid="workspace-ai-import-text-input"]')!;
    const files = Array.from({ length: 10 }, (_, i) => new File(["hola,Hello"], `deck-${i}.csv`));
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files } });
    await act(async () => setTextareaValue(input, "  "));
    await act(async () => picker.dispatchEvent(drop));
    expect(drop.defaultPrevented).toBe(true);
    await act(async () => setTextareaValue(input, "adios\tGoodbye"));
    await click('[data-testid="workspace-ai-import-start"]');
    expect(getContainer().querySelector("[role='alert']")).not.toBeNull();
    expect(createChatFileUploadMock).not.toHaveBeenCalled();
    await click('[data-testid="workspace-ai-import-remove-file"]');
    await click('[data-testid="workspace-ai-import-start"]');
    await flushAsync();
    expect(createChatFileUploadMock.mock.calls.map(([file]) => file.fileName)).toEqual([
      ...files.slice(1).map((file) => file.name), "quizlet.txt",
    ]);
  });

  it("keeps the previous selection when another image exceeds the chat budget after recompression", async () => {
    await renderImport("quizlet", <ChatPanel mode="fullscreen" />);
    const blob = new Blob([new Uint8Array(8 * 1024 * 1024)], { type: "image/jpeg" });
    const first = { type: "binary", fileName: "first.png", mediaType: blob.type, blob };
    const second = { ...first, fileName: "second.png" };
    prepareAttachmentMock.mockResolvedValueOnce(first);
    await pickFiles([new File(["image"], first.fileName), new File(["hola,Hello"], "cards.csv")]);
    prepareAttachmentMock.mockResolvedValueOnce(second);
    recompressImageAttachmentMock.mockResolvedValueOnce(second);
    await pickFiles([new File(["image"], second.fileName)]);
    expect(recompressImageAttachmentMock).toHaveBeenCalledTimes(1);
    expect(getContainer().querySelector("[role='alert']")).not.toBeNull();
    await click('[data-testid="workspace-ai-import-start"]');
    await flushAsync();
    expect(createChatFileUploadMock.mock.calls.map(([file]) => [file.fileName, file.mediaType])).toEqual([
      ["first.png", "image/jpeg"], ["cards.csv", "text/csv"],
    ]);
  });

  it("keeps an edited file import for manual send when fullscreen chat opens", async () => {
    await renderImport("anki", <ImportChatWithSidebar />);

    await pickFiles([new File(["hola,Hello"], "cards.csv", { type: "text/csv" })]);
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
