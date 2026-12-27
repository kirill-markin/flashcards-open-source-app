import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { track } from "../../analytics";
import { useAppData } from "../../appData";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import { buildWorkspaceRoute, chatRoute } from "../../routes";
import type { AiImportSource } from "../../screens/settings/workspace/packages/aiImportSources";
import type { BinaryPendingAttachment } from "../attachments/FileAttachment";
import { useOptionalChatDraft } from "../composer/drafts/ChatDraftContext";
import type { ChatDraftContent } from "../composer/drafts/chatDraftStorage";
import { useOptionalChatSession } from "../sessionController";

type AiImportRequest = Readonly<{
  workspaceId: string;
  draft: ChatDraftContent;
  pastedTextBytes: number | null;
}>;

type OpenAiImportChat = Readonly<{
  isOpening: boolean;
  errorMessage: string;
  start: (files: ReadonlyArray<BinaryPendingAttachment>, pastedText: BinaryPendingAttachment | null) => void;
}>;

export function useOpenAiImportChat(source: AiImportSource): OpenAiImportChat {
  const { activeWorkspace, isSessionVerified } = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { t } = useI18n();
  const navigate = useNavigate();
  const draftContext = useOptionalChatDraft();
  const session = useOptionalChatSession();
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const [request, setRequest] = useState<AiImportRequest | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const pendingRequestRef = useRef<AiImportRequest | null>(null);
  const releasePreparation = useRef<(() => void) | null>(null);
  function finishPreparation(): void {
    releasePreparation.current?.();
    releasePreparation.current = null;
  }
  useLayoutEffect(() => finishPreparation, []);
  const draft = draftContext?.draft;
  const hasTransientDraft = draft !== undefined && draft.updatedAt === null
    && (draft.inputText !== "" || draft.pendingAttachments.length > 0);

  function start(files: ReadonlyArray<BinaryPendingAttachment>, pastedText: BinaryPendingAttachment | null): void {
    if (request !== null || pendingRequestRef.current !== null || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (workspaceId === null || !isSessionVerified || draftContext === null || session === null) {
      setErrorMessage(t("chatPanel.transientErrors.remoteNotReady"));
      return;
    }

    releasePreparation.current = draftContext.beginAttachmentPreparation();
    if (releasePreparation.current === null) {
      setErrorMessage(t("chatPanel.transientErrors.remoteNotReady"));
      return;
    }
    const pendingAttachments = pastedText === null ? files : [...files, pastedText];
    track({ name: "import_started", source: source.id, fileCount: pendingAttachments.length });
    const nextRequest = {
      workspaceId,
      draft: { inputText: t("workspaceImport.ai.otherRequest"), pendingAttachments },
      pastedTextBytes: pastedText?.blob.size ?? null,
    };
    pendingRequestRef.current = nextRequest;
    setErrorMessage("");
    setRequest(nextRequest);
  }

  const openFreshChat = useEffectEvent(async (nextRequest: AiImportRequest): Promise<void> => {
    let navigated = false;
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      if (nextRequest.workspaceId !== workspaceId || !isSessionVerified
        || draftContext === null || session === null || session.hasHistoryLoadFailed) {
        setErrorMessage(t("chatPanel.transientErrors.remoteNotReady"));
        return;
      }

      if (!session.chatConfig.features.attachmentsEnabled) {
        setErrorMessage(t("common.unavailable"));
        return;
      }

      const sourceSessionId = session.currentSessionId;
      if (hasTransientDraft) {
        setErrorMessage(t("chatPanel.transientErrors.remoteNotReady"));
        return;
      }

      draftContext.preserveDraftOnSessionSwitch(sourceSessionId);
      const sessionId = await session.clearConversation();
      if (releasePreparation.current === null) return;
      indexedDbOpenRecoveryState.throwIfFailed();
      if (sessionId === null || sessionId === sourceSessionId) {
        setErrorMessage(t("chatPanel.errors.newChatFailedPrefix"));
        return;
      }

      if (!draftContext.stageAiImportDraft(sessionId, nextRequest.draft)) {
        setErrorMessage(t("chatPanel.transientErrors.remoteNotReady"));
        return;
      }

      // Picked files were counted on selection. A pasted export first becomes an attachment here.
      if (nextRequest.pastedTextBytes !== null) {
        track({
          name: "file_attached",
          screen: "library_import_source",
          origin: "import",
          source: source.id,
          format: "txt",
          sizeBytes: nextRequest.pastedTextBytes,
        });
      }

      finishPreparation();
      await navigate(buildWorkspaceRoute(nextRequest.workspaceId, chatRoute));
      navigated = true;
    } catch (error) {
      if (!markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        const message = error instanceof Error ? error.message : String(error);
        setErrorMessage(`${t("chatPanel.errors.newChatFailedPrefix")} ${message}`);
      }
    } finally {
      finishPreparation();
      if (!navigated) {
        setRequest(null);
      }
    }
  });

  const canOpenFreshChat = session?.isHistoryLoaded === true
    && !session.isStopping
    && draftContext?.composerSendPhase === "idle"
    && !(hasTransientDraft && session.currentSessionId !== null);
  const canWaitForChat = session !== null && !session.hasHistoryLoadFailed && draftContext !== null
    && !indexedDbOpenRecoveryState.hasFailed();
  useEffect(() => {
    if (request === null || pendingRequestRef.current !== request) {
      return;
    }
    if (request.workspaceId === workspaceId && isSessionVerified && canWaitForChat && !canOpenFreshChat) {
      return;
    }

    pendingRequestRef.current = null;
    void openFreshChat(request);
  }, [canOpenFreshChat, canWaitForChat, isSessionVerified, request, workspaceId]);

  return { isOpening: request !== null, errorMessage, start };
}
