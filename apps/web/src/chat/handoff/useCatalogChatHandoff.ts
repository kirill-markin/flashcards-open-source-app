import { useEffect, useEffectEvent, useState, useSyncExternalStore, type RefObject } from "react";
import { useAppData } from "../../appData";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../appError/AppErrorContext";
import { createBrowserUuidV4 } from "../../browserUuid";
import { useI18n } from "../../i18n";
import { hasChatDraftContent } from "../composer/chatComposerState";
import { useChatDraft } from "../composer/drafts/ChatDraftContext";
import {
  areChatDraftContentsEqual,
  checkoutChatDraftScope,
  loadChatDraftWorkspaceState,
  readCheckoutChatDraft,
  replaceCheckoutChatDraft,
  retireCheckoutChatDraftSource,
  sameChatDraftRevision,
} from "../composer/drafts/chatDraftStorage";
import { useChatSession } from "../sessionController";
import { withChatSessionWarmStartLock } from "../sessionController/lifecycle/warmStart";
import {
  acceptCheckoutChatTransfer,
  chatTransferSource,
  type CatalogChatDraftTransfer,
  consumeCatalogChatDraftTransfer,
  consumeCatalogChatTopic,
  findCatalogDraft,
  readCatalogChatGuestSignInUserId,
  readCatalogChatHandoff,
  readCheckoutChatTransfer,
  readChatTransferSource,
  subscribeToCatalogChatHandoff,
} from "./catalogChatHandoff";

export function useCatalogChatHandoff(
  canOpen: boolean,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): boolean {
  const { activeWorkspace, isSessionVerified, session, setErrorMessage } = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { t } = useI18n();
  const { draft, waitingCheckoutSessionId, readActiveDraft, stageCatalogDraftForSession, suppressNextSessionDraftCarryover } = useChatDraft();
  const { currentSessionId, isHistorySessionSelected, archivedSessionIds, canStartCatalogConversation, startCatalogConversation } = useChatSession();
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  const pending = useSyncExternalStore(subscribeToCatalogChatHandoff, readCatalogChatHandoff);
  const guestSignInUserId = useSyncExternalStore(subscribeToCatalogChatHandoff, readCatalogChatGuestSignInUserId);
  const hasDraft = hasChatDraftContent(draft.inputText, draft.pendingAttachments);
  const isReady = canOpen && isSessionVerified && workspaceId !== null && guestSignInUserId !== session?.userId
    && !indexedDbOpenRecoveryState.hasFailed();

  const hasTabRequest = pending !== null && pending.userId === session?.userId
    && (pending.topic !== null || pending.transfer?.destinationWorkspaceId === workspaceId);
  const canRecoverCheckout = isReady && !isHistorySessionSelected && !hasTabRequest && session?.profile?.email != null
    && session.browserGuestCapabilities?.isGuest !== true && workspaceId !== null;
  const checkout = useSyncExternalStore(subscribeToCatalogChatHandoff, () =>
    canRecoverCheckout ? readCheckoutChatTransfer(session.userId, workspaceId) : null);
  const waitingSessionId = canRecoverCheckout ? waitingCheckoutSessionId : null;
  const waitingArchived = waitingSessionId !== null && archivedSessionIds.has(waitingSessionId);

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
      // A catalog draft can already be visible before the editor ref catches up.
      const hasActiveDraft = hasDraft || hasChatDraftContent(activeDraft.inputText, activeDraft.pendingAttachments);
      const owner = checkoutChatDraftScope(session.userId, workspaceId);
      const restoreDraft = (transfer: CatalogChatDraftTransfer): boolean => {
        if (transfer.destinationWorkspaceId !== workspaceId || activeDraft.workspaceId !== workspaceId) return false;
        const source = chatTransferSource(transfer);
        const sourceDraft = readChatTransferSource(transfer);
        const received = expectedCheckout === null ? null : readCheckoutChatDraft(owner);
        // A marked source can already be hidden by an interrupted retirement.
        const destinationDraft = source === workspaceId
          ? sourceDraft ?? (transfer.workspaceSource === undefined ? received : null)
          : findCatalogDraft(workspaceId, transfer.draftId);
        if (expectedCheckout === null && source !== workspaceId && sourceDraft !== null && destinationDraft !== null
          && !areChatDraftContentsEqual(sourceDraft.draft, destinationDraft.draft)) {
          throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
        }
        const draftToRestore = received ?? destinationDraft ?? sourceDraft;
        if (draftToRestore === null) return expectedCheckout === null;

        const stage = (sessionId: string): void => {
          if (expectedCheckout === null) {
            stageCatalogDraftForSession(sessionId, draftToRestore.draft, destinationDraft);
          } else if (!replaceCheckoutChatDraft(owner, source === owner ? sourceDraft : null, {
            sessionId, draft: { ...draftToRestore.draft, catalogHandoffId: transfer.draftId },
          })) {
            throw new Error(t("appError.storageUnavailable.title"));
          }
        };
        let acceptedSessionId = received?.sessionId ?? activeDraft.sessionId;
        if (received === null && activeDraft.catalogHandoffId !== transfer.draftId) {
          if (hasActiveDraft) return false;
          const sessionId = startCatalogConversation((nextSessionId) => {
            const stored = loadChatDraftWorkspaceState(workspaceId);
            if (stored[nextSessionId] !== undefined || (currentSessionId !== null && stored[currentSessionId] !== undefined)) {
              throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
            }
            stage(nextSessionId);
            suppressNextSessionDraftCarryover(currentSessionId);
          });
          if (sessionId === null) return false;
          acceptedSessionId = sessionId;
          setFocusSessionId(sessionId);
        } else if (received === null && expectedCheckout !== null && acceptedSessionId !== null) {
          stage(acceptedSessionId);
        }

        const accepted = expectedCheckout === null ? findCatalogDraft(workspaceId, transfer.draftId) : readCheckoutChatDraft(owner);
        if (accepted === null || accepted.sessionId !== acceptedSessionId || accepted.draft.catalogHandoffId !== transfer.draftId
          || !areChatDraftContentsEqual(accepted.draft, draftToRestore.draft)) return false;
        if (destinationDraft !== null && expectedCheckout !== null && sameChatDraftRevision(destinationDraft.draft, accepted.draft)) {
          retireCheckoutChatDraftSource(workspaceId, transfer.draftId, destinationDraft);
        }
        if (sourceDraft !== null && source !== workspaceId && source !== owner
          && (expectedCheckout === null ? areChatDraftContentsEqual(sourceDraft.draft, accepted.draft)
            : sameChatDraftRevision({ ...sourceDraft.draft, catalogHandoffId: transfer.draftId }, accepted.draft))) {
          if (transfer.scopedSource === undefined) retireCheckoutChatDraftSource(source, transfer.draftId, sourceDraft);
          else if (!replaceCheckoutChatDraft(source, sourceDraft, null)) {
            throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
          }
        }
        return true;
      };

      if (expectedCheckout !== null || waitingSessionId !== null) {
        if (!canRecoverCheckout || expectedCheckout !== checkout) return;
        if (expectedCheckout !== null) acceptCheckoutChatTransfer(session.userId, workspaceId, expectedCheckout, restoreDraft);
        if (waitingSessionId === null || hasActiveDraft || currentSessionId === waitingSessionId
          || (currentSessionId !== null && loadChatDraftWorkspaceState(workspaceId)[currentSessionId] !== undefined)) return;
        const saved = readCheckoutChatDraft(owner);
        if (saved?.sessionId !== waitingSessionId) return;
        if (waitingArchived) {
          if (currentSessionId !== null && !archivedSessionIds.has(currentSessionId)
            && replaceCheckoutChatDraft(owner, saved, { ...saved, sessionId: currentSessionId })) {
            setFocusSessionId(currentSessionId);
          }
          return;
        }
        const resumed = startCatalogConversation(() => suppressNextSessionDraftCarryover(currentSessionId), waitingSessionId);
        if (resumed !== null) setFocusSessionId(resumed);
        return;
      }

      const handoff = readCatalogChatHandoff();
      if (handoff?.userId !== session.userId) return;
      // A tab-local catalog request must also wait for the main editor when a conversion draft is pending.
      if (isHistorySessionSelected && (waitingCheckoutSessionId !== null
        || readCheckoutChatTransfer(session.userId, workspaceId) !== null)) return;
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
    if (checkout === null && waitingSessionId === null) {
      if (pending !== null) openCatalogChat(null);
      return;
    }
    // A tab may have closed after saving the receiving draft but before retiring
    // its claim. That cleanup needs the lock, but no server or new conversation.
    const alreadyReceived = checkout !== null && canRecoverCheckout
      && readCheckoutChatDraft(checkoutChatDraftScope(session.userId, workspaceId)) !== null;
    if ((!canStartCatalogConversation && !alreadyReceived) || (checkout === null && hasDraft)) return;
    if (typeof navigator.locks?.request !== "function") {
      reportFailure(new Error("This browser cannot coordinate chat draft recovery between tabs (Web Locks unavailable)."));
      return;
    }
    let cancelled = false;
    void withChatSessionWarmStartLock(() => {
      if (!cancelled) openCatalogChat(checkout);
    }).catch((error: unknown) => { if (!cancelled) reportFailure(error); });
    return () => { cancelled = true; };
  }, [canStartCatalogConversation, checkout, waitingSessionId, waitingArchived, currentSessionId, isHistorySessionSelected,
    draft.catalogHandoffId, hasDraft, isReady, pending, session?.userId, workspaceId]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!isReady || focusSessionId === null || draft.sessionId !== focusSessionId || textarea === null) return;

    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    setFocusSessionId(null);
  }, [draft.sessionId, focusSessionId, isReady, textareaRef]);

  if (checkout !== null || waitingSessionId !== null) return hasDraft;
  const destinationWorkspaceId = pending?.transfer?.destinationWorkspaceId;
  return canOpen && isSessionVerified && hasDraft && pending?.userId === session?.userId
    && (destinationWorkspaceId == null || destinationWorkspaceId === workspaceId)
    && (pending?.topic != null || (destinationWorkspaceId != null
      && pending?.transfer?.draftId !== draft.catalogHandoffId));
}
