import { createBrowserUuidV4 } from "../../browserUuid";
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { isCapturedSyncFailure } from "../../appData/sync/observation/syncErrorObservation";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../appError/AppErrorContext";
import { listOutboxRecords } from "../../localDb/sync/outbox";
import type { ChatComposerSendPhase } from "./drafts/ChatDraftContext";
import {
  clearStoredChatDraftForSessionIfUnchanged,
  createChatDraftContent,
  type ChatDraftContent,
} from "./drafts/chatDraftStorage";
import {
  findPendingAttachmentLimitViolation,
  type PendingAttachment,
} from "../attachments/FileAttachment";
import { reportChatAttachmentSendRejection } from "../attachments/chatAttachmentUploads";
import { buildContentParts } from "../shared/chatHelpers";
import type { ChatAttachmentLimitMessages } from "../shared/chatSizePolicy";
import type { ChatDictationState } from "./dictation/chatDictation";
import type {
  SendChatMessageParams,
  SendChatMessageResult,
} from "../sessionController";
import type { ChatComposerAction } from "../sessionController/state/runState";

type UseChatComposerSendParams = Readonly<{
  accountId: string | null;
  activeWorkspaceId: string | null;
  attachmentLimitMessages: ChatAttachmentLimitMessages;
  clearDraftForSession: (sessionId: string | null) => void;
  clearSessionBoundDraftIfUnchanged: (sessionId: string | null, expectedUpdatedAt: number | null) => void;
  clearTrackedDraftSelection: () => void;
  composerAction: ChatComposerAction;
  currentSessionId: string | null;
  dictationState: ChatDictationState;
  draftInputText: string;
  isDraftSessionBound: boolean;
  getSessionBoundRequestIdForSend: (content: ChatDraftContent) => string | null;
  draftPendingAttachments: ReadonlyArray<PendingAttachment>;
  draftUpdatedAt: number | null;
  isSessionVerified: boolean;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  pendingSyncMessage: string;
  moveDraftToSession: (sourceSessionId: string | null, sourceDraftUpdatedAt: number | null, targetSessionId: string, nextDraft: ChatDraftContent) => number | null;
  onCapturedTechnicalError: (error: unknown) => void;
  onTechnicalError: (error: unknown) => boolean;
  replacePendingAttachments: (nextPendingAttachments: ReadonlyArray<PendingAttachment>) => boolean;
  requestComposerFocusRestore: () => void;
  runSync: () => Promise<void>;
  sendChatMessage: (params: SendChatMessageParams) => Promise<SendChatMessageResult>;
  sendPhase: ChatComposerSendPhase;
  sessionRestoringMessage: string;
  setAppErrorMessage: (message: string) => void;
  setSendPhase: (nextSendPhase: ChatComposerSendPhase) => void;
  technicalErrorMessage: string;
  workspaceRequiredMessage: string;
}>;

export type ChatComposerSend = Readonly<{
  finishNewConversationComposerReset: (nextSessionId: string | null) => void;
  inputText: string;
  pendingAttachments: ReadonlyArray<PendingAttachment>;
  pendingAttachmentsRef: MutableRefObject<ReadonlyArray<PendingAttachment>>;
  sendPendingMessage: (requiredSessionId: string | null) => Promise<void>;
  setPendingAttachmentsState: (nextAttachments: ReadonlyArray<PendingAttachment>) => boolean;
  startNewConversationComposerReset: (sourceSessionId: string | null) => void;
}>;

export function useChatComposerSend(params: UseChatComposerSendParams): ChatComposerSend {
  const {
    accountId,
    activeWorkspaceId,
    attachmentLimitMessages,
    clearDraftForSession,
    clearSessionBoundDraftIfUnchanged,
    clearTrackedDraftSelection,
    composerAction,
    currentSessionId,
    dictationState,
    draftInputText,
    isDraftSessionBound,
    getSessionBoundRequestIdForSend,
    draftPendingAttachments,
    draftUpdatedAt,
    isSessionVerified,
    indexedDbOpenRecoveryState,
    pendingSyncMessage,
    moveDraftToSession,
    onCapturedTechnicalError,
    onTechnicalError,
    replacePendingAttachments,
    requestComposerFocusRestore,
    runSync,
    sendChatMessage,
    sendPhase,
    sessionRestoringMessage,
    setAppErrorMessage,
    setSendPhase,
    technicalErrorMessage,
    workspaceRequiredMessage,
  } = params;
  const [isDraftOptimisticallyClearedForSend, setIsDraftOptimisticallyClearedForSend] = useState<boolean>(false);
  const sendLifecycleRequestSequenceRef = useRef<number>(0);
  const attachmentUploadControllerRef = useRef<AbortController | null>(null);
  const activeWorkspaceIdRef = useRef<string | null>(activeWorkspaceId);
  const accountScopeRef = useRef({ accountId });
  const isComposerMountedRef = useRef<boolean>(true);
  const pendingAttachmentsRef = useRef<ReadonlyArray<PendingAttachment>>([]);
  const draftPendingAttachmentsRef = useRef<ReadonlyArray<PendingAttachment>>(draftPendingAttachments);
  draftPendingAttachmentsRef.current = draftPendingAttachments;
  const inputText = isDraftOptimisticallyClearedForSend ? "" : draftInputText;
  const pendingAttachments = isDraftOptimisticallyClearedForSend ? [] : draftPendingAttachments;

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments;
  }, [pendingAttachments]);

  useEffect(() => {
    isComposerMountedRef.current = true;
    return () => {
      isComposerMountedRef.current = false;
      attachmentUploadControllerRef.current?.abort();
    };
  }, []);

  useLayoutEffect(() => {
    const accountChanged = accountScopeRef.current.accountId !== accountId;
    if (
      indexedDbOpenRecoveryState.hasFailed()
      || (activeWorkspaceIdRef.current === activeWorkspaceId && accountChanged === false)
    ) {
      return;
    }

    if (accountChanged) {
      accountScopeRef.current = { accountId };
    }
    activeWorkspaceIdRef.current = activeWorkspaceId;
    invalidateSendLifecycleRequests();
    setIsDraftOptimisticallyClearedForSend(false);
    pendingAttachmentsRef.current = draftPendingAttachments;
    setSendPhase("idle");
  }, [accountId, activeWorkspaceId, draftPendingAttachments, indexedDbOpenRecoveryState, setSendPhase]);

  function setPendingAttachmentsState(nextAttachments: ReadonlyArray<PendingAttachment>): boolean {
    if (!replacePendingAttachments(nextAttachments)) {
      return false;
    }

    pendingAttachmentsRef.current = nextAttachments;
    return true;
  }

  function invalidateSendLifecycleRequests(): number {
    const nextSequence = sendLifecycleRequestSequenceRef.current + 1;
    sendLifecycleRequestSequenceRef.current = nextSequence;
    attachmentUploadControllerRef.current?.abort();
    return nextSequence;
  }

  function isSendLifecycleRequestCurrent(requestSequence: number): boolean {
    return sendLifecycleRequestSequenceRef.current === requestSequence;
  }

  function clearComposerForPendingSend(): void {
    setIsDraftOptimisticallyClearedForSend(true);
    pendingAttachmentsRef.current = [];
    clearTrackedDraftSelection();
  }

  function restoreComposerAfterPendingSend(
    nextAttachments: ReadonlyArray<PendingAttachment>,
  ): void {
    setIsDraftOptimisticallyClearedForSend(false);
    pendingAttachmentsRef.current = nextAttachments;
  }

  function restoreRejectedSend(
    inputText: string,
    nextAttachments: ReadonlyArray<PendingAttachment>,
    currentDraftSessionId: string | null,
    currentDraftUpdatedAt: number | null,
    resultSessionId: string | null,
  ): void {
    const restoredDraftUpdatedAt = resultSessionId === null
      ? null
      : moveDraftToSession(
        currentDraftSessionId,
        currentDraftUpdatedAt,
        resultSessionId,
        createChatDraftContent(inputText, nextAttachments),
      );
    restoreComposerAfterPendingSend(restoredDraftUpdatedAt === null
      ? draftPendingAttachmentsRef.current
      : nextAttachments);
  }

  function movePendingSendDraftToSession(
    inputText: string,
    nextAttachments: ReadonlyArray<PendingAttachment>,
    sourceSessionId: string | null,
    sourceDraftUpdatedAt: number | null,
    resultSessionId: string,
  ): number | null {
    if (resultSessionId === sourceSessionId) {
      return sourceDraftUpdatedAt;
    }

    return moveDraftToSession(
      sourceSessionId,
      sourceDraftUpdatedAt,
      resultSessionId,
      createChatDraftContent(inputText, nextAttachments),
    );
  }

  function finalizeAcceptedSend(sourceDraftUpdatedAt: number | null): void {
    if (sourceDraftUpdatedAt === null) {
      clearDraftForSession(null);
    }
    pendingAttachmentsRef.current = [];
    clearTrackedDraftSelection();
    setIsDraftOptimisticallyClearedForSend(false);
    requestComposerFocusRestore();
  }

  function clearAcceptedSendStoredDrafts(
    sourceSessionId: string | null,
    resultSessionId: string | null,
    acceptedDraft: ChatDraftContent,
    sourceDraftUpdatedAt: number | null,
    resultDraftUpdatedAt: number | null,
  ): void {
    clearStoredChatDraftForSessionIfUnchanged(activeWorkspaceId, sourceSessionId, acceptedDraft, sourceDraftUpdatedAt);
    if (resultSessionId !== null && resultSessionId !== sourceSessionId) {
      clearStoredChatDraftForSessionIfUnchanged(activeWorkspaceId, resultSessionId, acceptedDraft, resultDraftUpdatedAt);
    }
  }

  function startNewConversationComposerReset(sourceSessionId: string | null): void {
    invalidateSendLifecycleRequests();
    setIsDraftOptimisticallyClearedForSend(false);
    setSendPhase("idle");
    if (sourceSessionId === null) {
      clearDraftForSession(null);
    }
  }

  function finishNewConversationComposerReset(nextSessionId: string | null): void {
    clearDraftForSession(nextSessionId);
    pendingAttachmentsRef.current = [];
    clearTrackedDraftSelection();
    requestComposerFocusRestore();
  }

  async function sendPendingMessage(requiredSessionId: string | null): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    if (dictationState !== "idle" || composerAction !== "send" || sendPhase !== "idle") {
      return;
    }

    if (isSessionVerified === false) {
      setAppErrorMessage(sessionRestoringMessage);
      return;
    }

    if (activeWorkspaceId === null) {
      setAppErrorMessage(workspaceRequiredMessage);
      return;
    }

    const nextText = draftInputText;
    const nextAttachments = pendingAttachmentsRef.current;
    const sourceSessionId = currentSessionId;
    const sourceDraftUpdatedAt = draftUpdatedAt;
    const contentParts = buildContentParts(nextText, nextAttachments);
    if (contentParts.length === 0) {
      return;
    }

    const attachmentLimitViolation = findPendingAttachmentLimitViolation(nextAttachments);
    if (attachmentLimitViolation !== null) {
      reportChatAttachmentSendRejection(nextAttachments, attachmentLimitViolation);
      window.alert(attachmentLimitMessages[attachmentLimitViolation]);
      return;
    }

    const requestSequence = sendLifecycleRequestSequenceRef.current;
    const accountScope = accountScopeRef.current;
    clearComposerForPendingSend();
    setSendPhase("preparingSend");

    try {
      await runSync();
      if (isSendLifecycleRequestCurrent(requestSequence) === false) {
        return;
      }
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (isSendLifecycleRequestCurrent(requestSequence) === false) {
        return;
      }

      restoreComposerAfterPendingSend(nextAttachments);
      if (isCapturedSyncFailure(error)) {
        onCapturedTechnicalError(error);
        setAppErrorMessage(technicalErrorMessage);
      } else {
        setAppErrorMessage(error instanceof Error ? error.message : String(error));
      }
      setSendPhase("idle");
      return;
    }

    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const outboxRecords = await listOutboxRecords(activeWorkspaceId);
      indexedDbOpenRecoveryState.throwIfFailed();
      if (isSendLifecycleRequestCurrent(requestSequence) === false) {
        return;
      }

      const canClaimGuestDemoCleanup = typeof navigator.locks?.request === "function";
      if (outboxRecords.some(({ operation }) => canClaimGuestDemoCleanup || operation.action !== "delete_guest_demo")) {
        restoreComposerAfterPendingSend(nextAttachments);
        setAppErrorMessage(pendingSyncMessage);
        setSendPhase("idle");
        return;
      }
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (isSendLifecycleRequestCurrent(requestSequence) === false) {
        return;
      }

      restoreComposerAfterPendingSend(nextAttachments);
      const wasCaptured = onTechnicalError(error);
      setAppErrorMessage(wasCaptured ? technicalErrorMessage : error instanceof Error ? error.message : String(error));
      setSendPhase("idle");
      return;
    }

    if (isSendLifecycleRequestCurrent(requestSequence) === false) {
      return;
    }

    setSendPhase("startingRun");
    const attachmentUploadController = new AbortController();
    attachmentUploadControllerRef.current = attachmentUploadController;

    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      const clientRequestId = isDraftSessionBound
        ? getSessionBoundRequestIdForSend(createChatDraftContent(nextText, nextAttachments))
        : createBrowserUuidV4();
      if (clientRequestId === null) {
        restoreComposerAfterPendingSend(draftPendingAttachmentsRef.current);
        return;
      }

      let pendingDraftSessionId: string | null = sourceSessionId;
      let resultDraftUpdatedAt: number | null = sourceDraftUpdatedAt;
      const handleSessionDraftTargetReady = (targetSessionId: string): number | null => {
        if (
          indexedDbOpenRecoveryState.hasFailed()
          || isSendLifecycleRequestCurrent(requestSequence) === false
        ) {
          return null;
        }
        if (pendingDraftSessionId === targetSessionId) {
          return resultDraftUpdatedAt;
        }

        const movedDraftUpdatedAt = movePendingSendDraftToSession(
          nextText,
          nextAttachments,
          pendingDraftSessionId,
          resultDraftUpdatedAt,
          targetSessionId,
        );
        if (movedDraftUpdatedAt === null) {
          return null;
        }
        resultDraftUpdatedAt = movedDraftUpdatedAt;
        pendingDraftSessionId = targetSessionId;
        return resultDraftUpdatedAt;
      };
      const result = await sendChatMessage({
        clientRequestId,
        text: nextText,
        attachments: nextAttachments,
        requiredSessionId: requiredSessionId ?? (isDraftSessionBound ? sourceSessionId : null),
        attachmentUploadController,
        isDraftTargetCurrent: () => isSendLifecycleRequestCurrent(requestSequence) && isComposerMountedRef.current,
        onSessionDraftTargetReady: handleSessionDraftTargetReady,
      });
      indexedDbOpenRecoveryState.throwIfFailed();
      if (accountScopeRef.current !== accountScope) {
        return;
      }

      // Accepted sends clear their stored draft even after navigation within the account.
      if (result.accepted && isDraftSessionBound) {
        clearSessionBoundDraftIfUnchanged(sourceSessionId, sourceDraftUpdatedAt);
      } else if (result.accepted) {
        clearAcceptedSendStoredDrafts(
          sourceSessionId,
          result.sessionId,
          createChatDraftContent(nextText, nextAttachments),
          sourceDraftUpdatedAt,
          result.sessionId !== null && result.sessionId !== sourceSessionId
            ? resultDraftUpdatedAt
            : sourceDraftUpdatedAt,
        );
      }
      if (isSendLifecycleRequestCurrent(requestSequence) === false) {
        return;
      }

      if (result.status === "stale") {
        return;
      }

      if (isComposerMountedRef.current === false) {
        return;
      }

      if (result.accepted) {
        finalizeAcceptedSend(sourceDraftUpdatedAt);
      } else if (isDraftSessionBound) {
        restoreComposerAfterPendingSend(draftPendingAttachmentsRef.current);
      } else {
        restoreRejectedSend(
          nextText,
          nextAttachments,
          pendingDraftSessionId,
          resultDraftUpdatedAt,
          result.sessionId,
        );
      }
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      throw error;
    } finally {
      if (attachmentUploadControllerRef.current === attachmentUploadController) {
        attachmentUploadControllerRef.current = null;
      }
      if (indexedDbOpenRecoveryState.hasFailed() === false && isSendLifecycleRequestCurrent(requestSequence)) {
        setSendPhase("idle");
      }
    }
  }

  return {
    finishNewConversationComposerReset,
    inputText,
    pendingAttachments,
    pendingAttachmentsRef,
    sendPendingMessage,
    setPendingAttachmentsState,
    startNewConversationComposerReset,
  };
}
