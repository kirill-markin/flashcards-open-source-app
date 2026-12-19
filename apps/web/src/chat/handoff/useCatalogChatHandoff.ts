import { useEffect, useEffectEvent, useState, useSyncExternalStore, type RefObject } from "react";
import { useAppData } from "../../appData";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../appError/AppErrorContext";
import { createBrowserUuidV4 } from "../../browserUuid";
import { useI18n } from "../../i18n";
import { hasChatDraftContent } from "../composer/chatComposerState";
import { useChatDraft } from "../composer/drafts/ChatDraftContext";
import {
  areChatDraftContentsEqual,
  clearStoredChatDraftForSessionIfUnchanged,
  loadChatDraftWorkspaceState,
  type StoredChatDraft,
} from "../composer/drafts/chatDraftStorage";
import { useChatSession } from "../sessionController";
import { withChatSessionWarmStartLock } from "../sessionController/lifecycle/warmStart";
import {
  acceptCheckoutChatTransfer,
  type CatalogChatDraftTransfer,
  consumeCatalogChatDraftTransfer,
  consumeCatalogChatTopic,
  readCatalogChatGuestSignInUserId,
  readCatalogChatHandoff,
  readCheckoutChatTransfer,
  subscribeToCatalogChatHandoff,
} from "./catalogChatHandoff";

type StoredCatalogDraft = Readonly<{ sessionId: string; draft: StoredChatDraft }>;

function findCatalogDraft(workspaceId: string, draftId: string): StoredCatalogDraft | null {
  for (const [sessionId, draft] of Object.entries(loadChatDraftWorkspaceState(workspaceId))) {
    if (draft.catalogHandoffId === draftId) return { sessionId, draft };
  }
  return null;
}

export function useCatalogChatHandoff(
  canOpen: boolean,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): boolean {
  const { activeWorkspace, isSessionVerified, session, setErrorMessage } = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { t } = useI18n();
  const { draft, readActiveDraft, stageCatalogDraftForSession, suppressNextSessionDraftCarryover } = useChatDraft();
  const { currentSessionId, canStartCatalogConversation, startCatalogConversation } = useChatSession();
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  const pending = useSyncExternalStore(subscribeToCatalogChatHandoff, readCatalogChatHandoff);
  const guestSignInUserId = useSyncExternalStore(subscribeToCatalogChatHandoff, readCatalogChatGuestSignInUserId);
  const hasDraft = hasChatDraftContent(draft.inputText, draft.pendingAttachments);
  const isReady = canOpen && isSessionVerified && workspaceId !== null && guestSignInUserId !== session?.userId
    && !indexedDbOpenRecoveryState.hasFailed();

  const hasTabRequest = pending !== null && pending.userId === session?.userId
    && (pending.topic !== null || pending.transfer?.destinationWorkspaceId === workspaceId);
  const checkout = useSyncExternalStore(subscribeToCatalogChatHandoff, () =>
    isReady && !hasTabRequest && session?.profile?.email != null && session.browserGuestCapabilities?.isGuest !== true && workspaceId !== null
      ? readCheckoutChatTransfer(session.userId, workspaceId) : null);

  const reportFailure = useEffectEvent((error: unknown): void => {
    if (!markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
      const detail = error instanceof Error ? error.message : String(error);
      setErrorMessage(t("chatPanel.errors.newChatFailedPrefix") + " " + detail);
    }
  });

  const openCatalogChat = useEffectEvent((expectedCheckout: string | null): void => {
    if (!isReady || session === null || workspaceId === null || readCatalogChatGuestSignInUserId() === session.userId
      || indexedDbOpenRecoveryState.hasFailed()) return;

    try {
      const activeDraft = readActiveDraft();
      const hasActiveDraft = hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments);
      const restoreDraft = (transfer: CatalogChatDraftTransfer): boolean => {
        if (transfer.destinationWorkspaceId !== workspaceId || activeDraft.workspaceId !== workspaceId) return false;
        const sourceDraft = findCatalogDraft(transfer.sourceWorkspaceId, transfer.draftId);
        const destinationDraft = transfer.sourceWorkspaceId === workspaceId
          ? sourceDraft
          : findCatalogDraft(workspaceId, transfer.draftId);
        const draftToRestore = destinationDraft ?? sourceDraft;
        if (draftToRestore === null) return expectedCheckout === null;

        let acceptedSessionId = activeDraft.sessionId;
        if (activeDraft.catalogHandoffId !== transfer.draftId) {
          if (hasActiveDraft) return false;
          const sessionId = startCatalogConversation((nextSessionId) => {
            const stored = loadChatDraftWorkspaceState(workspaceId);
            if (stored[nextSessionId] !== undefined || (currentSessionId !== null && stored[currentSessionId] !== undefined)) {
              throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
            }
            stageCatalogDraftForSession(nextSessionId, draftToRestore.draft, destinationDraft);
            suppressNextSessionDraftCarryover(currentSessionId);
          });
          if (sessionId === null) return false;
          acceptedSessionId = sessionId;
          setFocusSessionId(sessionId);
        }

        const accepted = findCatalogDraft(workspaceId, transfer.draftId);
        if (accepted === null || accepted.sessionId !== acceptedSessionId
          || !areChatDraftContentsEqual(accepted.draft, draftToRestore.draft)) return false;
        if (sourceDraft !== null && transfer.sourceWorkspaceId !== workspaceId) {
          clearStoredChatDraftForSessionIfUnchanged(transfer.sourceWorkspaceId, sourceDraft.sessionId,
            sourceDraft.draft, sourceDraft.draft.updatedAt);
        }
        return true;
      };

      if (expectedCheckout !== null) {
        if (expectedCheckout === checkout) {
          acceptCheckoutChatTransfer(session.userId, workspaceId, expectedCheckout, restoreDraft);
        }
        return;
      }

      const handoff = readCatalogChatHandoff();
      if (handoff?.userId !== session.userId) return;
      if (handoff.transfer?.destinationWorkspaceId != null) {
        if (restoreDraft(handoff.transfer)) consumeCatalogChatDraftTransfer(handoff);
        return;
      }

      // Switching away would leave the current unsent draft in read-only history.
      const { topic } = handoff;
      if (topic === null || hasActiveDraft) return;
      const sessionId = startCatalogConversation((nextSessionId) => {
        stageCatalogDraftForSession(nextSessionId, {
          inputText: t("chatPanel.catalogTopicPrompt", { topic }),
          pendingAttachments: [],
          catalogHandoffId: session.browserGuestCapabilities?.isGuest === true ? createBrowserUuidV4() : undefined,
        }, null);
        suppressNextSessionDraftCarryover(currentSessionId);
      });
      if (sessionId === null) return;

      consumeCatalogChatTopic(handoff);
      setFocusSessionId(sessionId);
    } catch (error) {
      reportFailure(error);
    }
  });

  useEffect(() => {
    if (!isReady) return;
    if (checkout === null) {
      if (pending !== null) openCatalogChat(null);
      return;
    }
    if (!canStartCatalogConversation) return;
    if (typeof navigator.locks?.request !== "function") {
      reportFailure(new Error("This browser cannot coordinate chat draft recovery between tabs (Web Locks unavailable)."));
      return;
    }
    let cancelled = false;
    void withChatSessionWarmStartLock(() => {
      if (!cancelled) openCatalogChat(checkout);
    }).catch((error: unknown) => { if (!cancelled) reportFailure(error); });
    return () => { cancelled = true; };
  }, [canStartCatalogConversation, checkout, currentSessionId, draft.catalogHandoffId, hasDraft, isReady, pending, session?.userId, workspaceId]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!isReady || focusSessionId === null || draft.sessionId !== focusSessionId || textarea === null) return;

    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    setFocusSessionId(null);
  }, [draft.sessionId, focusSessionId, isReady, textareaRef]);

  if (checkout !== null) return hasDraft;
  const destinationWorkspaceId = pending?.transfer?.destinationWorkspaceId;
  return canOpen && isSessionVerified && hasDraft && pending?.userId === session?.userId
    && (destinationWorkspaceId == null || destinationWorkspaceId === workspaceId)
    && (pending?.topic != null || (destinationWorkspaceId != null
      && pending?.transfer?.draftId !== draft.catalogHandoffId));
}
