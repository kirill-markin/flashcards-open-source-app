import { createBrowserUuidV4 } from "../../../browserUuid";
import { useMemo, useReducer } from "react";
import { hasChatDraftContent } from "../chatComposerState";
import {
  areChatDraftContentsEqual,
  createChatDraftContent,
  createUpdatedChatDraft,
  type ChatDraftContent,
  type StoredChatDraft,
} from "./chatDraftStorage";

export type SessionBoundDraft = Readonly<{
  id: symbol;
  sessionId: string;
  originalContent: ChatDraftContent;
  autoSendDraftUpdatedAt: number | null;
  lastRequest: Readonly<{ id: string; content: ChatDraftContent }> | null;
  draft: StoredChatDraft;
}>;

export type AiImportSendReadiness = Readonly<{
  workspaceId: string | null;
  sessionId: string | null;
  isHistoryLoaded: boolean;
  canSendPendingMessage: boolean;
}>;

type ImportDraftScope = {
  draftsBySessionId: Map<string, SessionBoundDraft>;
  unparkedSessionId: string | null;
  isRestartRequired: boolean;
};

export function useSessionBoundImportDraft(
  accountId: string | null,
  activeWorkspaceId: string | null,
  activeSessionId: string | null,
) {
  const scope = useMemo<ImportDraftScope>(() => ({
    draftsBySessionId: new Map(),
    unparkedSessionId: null,
    isRestartRequired: false,
  }), [accountId, activeWorkspaceId]);
  const [, update] = useReducer((version: number) => version + 1, 0);
  const activeDraft = readForSession(activeSessionId);
  const unparkedDraft = readForSession(scope.unparkedSessionId);

  function storeDraft(nextDraft: SessionBoundDraft): void {
    scope.draftsBySessionId.set(nextDraft.sessionId, nextDraft);
    update();
  }

  function removeDraft(sessionId: string): void {
    if (scope.unparkedSessionId === sessionId) scope.unparkedSessionId = null;
    if (scope.draftsBySessionId.delete(sessionId)) update();
  }

  function readForSession(sessionId: string | null): SessionBoundDraft | null {
    return sessionId === null ? null : scope.draftsBySessionId.get(sessionId) ?? null;
  }

  function stage(sessionId: string, content: ChatDraftContent): boolean {
    if (activeWorkspaceId === null) {
      return false;
    }

    const draft = createUpdatedChatDraft(content);
    pauseForNavigation(scope.unparkedSessionId);
    scope.unparkedSessionId = sessionId;
    storeDraft({
      id: Symbol(),
      sessionId,
      originalContent: createChatDraftContent(content.inputText.trim(), content.pendingAttachments),
      autoSendDraftUpdatedAt: draft.updatedAt,
      lastRequest: null,
      draft,
    });
    dismissRestart();
    return true;
  }

  function replaceForSession(sessionId: string, content: ChatDraftContent): boolean {
    const currentDraft = readForSession(sessionId);
    if (currentDraft === null) {
      return false;
    }

    if (!hasChatDraftContent(content.inputText, content.pendingAttachments)) {
      removeDraft(sessionId);
      return true;
    }

    const hasImportAttachments = content.pendingAttachments.some((attachment) =>
      currentDraft.originalContent.pendingAttachments.includes(attachment));
    if (hasImportAttachments || content.inputText.trim() === currentDraft.originalContent.inputText) {
      storeDraft({ ...currentDraft, draft: createUpdatedChatDraft(content) });
      return true;
    }

    removeDraft(sessionId);
    return false;
  }

  function claimAutoSend(readiness: AiImportSendReadiness): string | null {
    const currentDraft = readForSession(scope.unparkedSessionId);
    if (!readiness.isHistoryLoaded || currentDraft === null || currentDraft.autoSendDraftUpdatedAt === null
      || currentDraft.id !== unparkedDraft?.id) {
      return null;
    }

    const isTargetCurrent = readiness.workspaceId === activeWorkspaceId
      && readiness.sessionId === currentDraft.sessionId;
    const isUnedited = currentDraft.draft.updatedAt === currentDraft.autoSendDraftUpdatedAt;
    if (!isTargetCurrent) {
      if (readiness.workspaceId === activeWorkspaceId && isUnedited) {
        requireRestart(currentDraft);
      } else {
        storeDraft({ ...currentDraft, autoSendDraftUpdatedAt: null });
      }
      return null;
    }

    if (!isUnedited || activeDraft?.draft.updatedAt !== currentDraft.autoSendDraftUpdatedAt) {
      storeDraft({ ...currentDraft, autoSendDraftUpdatedAt: null });
      return null;
    }

    if (!readiness.canSendPendingMessage) {
      return null;
    }

    storeDraft({ ...currentDraft, autoSendDraftUpdatedAt: null });
    return currentDraft.sessionId;
  }

  function getRequestIdForSend(content: ChatDraftContent): string | null {
    const currentDraft = readForSession(activeSessionId);
    if (currentDraft === null || currentDraft.id !== activeDraft?.id
      || currentDraft.draft.updatedAt !== activeDraft.draft.updatedAt) {
      return null;
    }

    const requestContent = createChatDraftContent(content.inputText.trim(), content.pendingAttachments);
    if (currentDraft.lastRequest !== null && areChatDraftContentsEqual(currentDraft.lastRequest.content, requestContent)) {
      return currentDraft.lastRequest.id;
    }

    const requestId = createBrowserUuidV4();
    storeDraft({ ...currentDraft, lastRequest: { id: requestId, content: requestContent } });
    return requestId;
  }

  function clearIfUnchanged(sessionId: string | null, expectedUpdatedAt: number | null): void {
    if (sessionId !== null && readForSession(sessionId)?.draft.updatedAt === expectedUpdatedAt) {
      removeDraft(sessionId);
    }
  }

  function requireRestart(draft: SessionBoundDraft): void {
    scope.isRestartRequired = true;
    removeDraft(draft.sessionId);
  }

  function dismissRestart(): void {
    if (!scope.isRestartRequired) return;
    scope.isRestartRequired = false;
    update();
  }

  function discardAfterSuppressedCarryover(sourceSessionId: string | null): void {
    if (sourceSessionId !== null && scope.unparkedSessionId === sourceSessionId) removeDraft(sourceSessionId);
    dismissRestart();
  }

  function pauseForNavigation(sessionId: string | null): void {
    const currentDraft = readForSession(sessionId);
    if (currentDraft !== null && scope.unparkedSessionId === currentDraft.sessionId) {
      scope.unparkedSessionId = null;
      storeDraft({ ...currentDraft, autoSendDraftUpdatedAt: null });
    }
  }

  function requireRestartIfSessionChanged(): void {
    const currentDraft = readForSession(scope.unparkedSessionId);
    if (currentDraft !== null && currentDraft.sessionId !== activeSessionId) requireRestart(currentDraft);
  }

  return {
    activeDraft,
    isAutoSendPending: activeDraft !== null && activeDraft.autoSendDraftUpdatedAt !== null,
    isRestartRequired: scope.isRestartRequired,
    stage,
    readForSession,
    replaceForSession,
    claimAutoSend,
    getRequestIdForSend,
    clearIfUnchanged,
    dismissRestart,
    discardAfterSuppressedCarryover,
    pauseForNavigation,
    requireRestartIfSessionChanged,
  };
}
