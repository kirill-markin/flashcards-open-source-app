import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Link, useLocation } from "react-router";
import { GuestSignIn } from "../../screens/settings/account/guest/GuestSignIn";
import { useAppData } from "../../appData";
import { startGuestChatDictation } from "../../appData/session/guest/browserGuestStorage";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useEntitlementSnapshot } from "../../premium/entitlementStore";
import { usePremiumPresenter } from "../../premium/PremiumProvider";
import { canOfferPremium } from "../../premium/styleSettings";
import { getPublicSiteMcpUrl } from "../../publicSiteUrl";
import { useI18n } from "../../i18n";
import type { BrowserGuestAiRefusal } from "../../types";
import type { WebAppOperation } from "../../observability/webObservability";
import { useChatDraft } from "../composer/drafts/ChatDraftContext";
import { useChatLayout } from "../layout/ChatLayoutContext";
import { FileAttachment } from "../attachments/FileAttachment";
import { ChatDraftFile } from "../attachments/ChatDraftFile";
import { MathText } from "../../components/MathText";
import { formatChatAttachmentLimitMessages } from "../shared/chatSizePolicy";
import {
  formatAiLimitReachedMessageForHeldUsage,
  formatBrowserGuestAiRefusal,
  getBrowserGuestAiAdmissionRefusal,
  getChatMessageBalance,
  readGuestImageRefusal,
  reconcileBrowserGuestAiRefusal,
} from "../shared/chatAiLimitPolicy";
import { isOwnOpenAIKeyActive, useIsOwnOpenAIKeyActive } from "../preferences/ownOpenAIKeyStorage";
import {
  getCanSendPendingMessage,
  getCanShowComposerSuggestions,
  getChatComposerCapabilities,
  getChatComposerState,
  hasChatDraftContent,
} from "../composer/chatComposerState";
import { renderStoredMessageContent } from "../history/chatMessageContent";
import { ChatHistoryPanel } from "../history/ChatHistoryPanel";
import { ChatHistoryLoadError } from "../history/chatHistoryShared";
import { useChatAutoScroll } from "../history/useChatAutoScroll";
import { useAIChatPreferences } from "../preferences/AIChatPreferencesContext";
import { useChatSession } from "../sessionController";
import { useChatAttachments } from "../attachments/useChatAttachments";
import { useChatComposerKeyboard } from "../composer/useChatComposerKeyboard";
import { useChatComposerSend } from "../composer/useChatComposerSend";
import { useChatDictationCapture } from "../composer/dictation/useChatDictationCapture";
import { useChatSidebarResize } from "../layout/useChatSidebarResize";
import { takeChatSignInBalance } from "../handoff/catalogChatHandoff";
import { useCatalogChatHandoff } from "../handoff/useCatalogChatHandoff";
import { useChatOfferTab } from "./useChatOfferTab";
import {
  useWorkspaceChatInstructions,
  useWorkspaceChatInstructionsScope,
} from "../customInstructions/workspaceChatInstructionsStore";
import { chatRoute, settingsChatInstructionsRoute, settingsOwnOpenAIKeyRoute, splitWorkspaceRoutePath } from "../../routes";
import { useWorkspacePath } from "../../useWorkspacePath";
import { ChatCardResult } from "./ChatCardResult";

type Props = Readonly<{
  mode: "sidebar" | "fullscreen";
}>;

type SendSelection = Readonly<{
  sessionId: string | null;
  start: number;
  end: number;
  direction: HTMLTextAreaElement["selectionDirection"];
  scrollTop: number;
}>;
type RefusedSend = Readonly<{
  sessionId: string | null;
  updatedAt: number | null;
  selection: SendSelection | null;
  monthly: boolean;
}>;

export function ChatPanel(props: Props): ReactElement {
  const { mode } = props;
  const appData = useAppData();
  const entitlement = useEntitlementSnapshot(appData.session?.userId ?? null);
  const presentPremium = usePremiumPresenter();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError, showTechnicalError } = useAppErrorDialog();
  const { locale, t, formatCount, formatDate, formatNumber, messages: translationMessages } = useI18n();
  const { aiChatComposerSuggestionsEnabled } = useAIChatPreferences();
  const hasOwnOpenAIKey = useIsOwnOpenAIKeyActive();
  const {
    draft,
    guestSignInPending,
    setDictationHold,
    otherDraftFiles,
    getDraftNavigationBlocker,
    beginAttachmentPreparation,
    focusComposerRequestVersion,
    replaceInputText,
    updateInputText,
    moveDraftToSession,
    replacePendingAttachments,
    clearDraftForSession,
    clearSentDraftIfUnchanged,
    clearSessionBoundDraftIfUnchanged,
    getSessionBoundRequestIdForSend,
    isAiImportRestartRequired,
    isAiImportAutoSendPending,
    claimAiImportAutoSend,
    dismissAiImportRestart,
    composerSendPhase: localSendPhase,
    replaceComposerSendPhase: setSendPhase,
    suppressNextSessionDraftCarryover,
    preserveDraftOnSessionSwitch,
  } = useChatDraft();
  const { setIsOpen, chatWidth, setChatWidth } = useChatLayout();
  const draftInputText = draft.inputText;
  const draftPendingAttachments = draft.pendingAttachments;

  const activeWorkspaceId = appData.activeWorkspace?.workspaceId ?? null;
  const {
    runState,
    messages,
    isHistoryLoaded,
    hasHistoryLoadFailed,
    isAssistantRunActive,
    isStopping,
    currentSessionId,
    chatConfig,
    composerSuggestions,
    composerAction,
    composerNotice,
    errorDialogMessage,
    aiUsage,
    aiUsageLoadStatus,
    refreshAiUsage,
    presentAiLimitOnce,
    dismissErrorDialog,
    ensureRemoteSession,
    runComposerSend,
    sendMessage: sendChatMessage,
    stopMessage,
    clearConversation,
    openHistorySession,
    retryOpenConversation,
    canReturnToDefaultConversation,
    returnToDefaultConversation,
    isCurrentSessionStartPending,
    isCurrentSessionArchiving,
    archivedSessionIds,
    archiveConversation,
  } = useChatSession();
  const sendPhase = localSendPhase === "idle" && isCurrentSessionStartPending && !isAssistantRunActive
    ? "startingRun" : localSendPhase;

  useEffect(() => {
    refreshAiUsage();
    const refreshVisible = (): void => {
      if (document.visibilityState === "visible") refreshAiUsage();
    };
    document.addEventListener("visibilitychange", refreshVisible);
    return () => document.removeEventListener("visibilitychange", refreshVisible);
  }, [refreshAiUsage, hasOwnOpenAIKey, entitlement?.hasPremiumAi, entitlement?.limits.aiMonthlyMessages]);

  useEffect(() => {
    if (aiUsage === null || aiUsageLoadStatus !== "ready") return;
    const reset = aiUsage.browserGuestAiTrial?.sharedResetsAt ?? aiUsage.usage.monthEndsAt;
    const delay = Date.parse(reset) - Date.now();
    if (delay > 0) {
      const timer = window.setTimeout(refreshAiUsage, Math.min(delay, 2 ** 31 - 1));
      return () => window.clearTimeout(timer);
    }
  }, [aiUsage, aiUsageLoadStatus, refreshAiUsage]);

  const rootRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const messagesContentRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const sendingRef = useRef<SendSelection | null>(null);
  const [refusedSend, setRefusedSend] = useState<RefusedSend | null>(null);
  const [awaitingLimitRefresh, setAwaitingLimitRefresh] = useState(false);
  const [signInBalanceOwner, setSignInBalanceOwner] = useState<Readonly<{ userId: string; workspaceId: string }> | null>(null);
  const restoredSelection = useRef<RefusedSend | null>(null);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [showOtherDraftFiles, setShowOtherDraftFiles] = useState(false);
  const [guestAiRefusal, setGuestAiRefusal] = useState<BrowserGuestAiRefusal | null>(null);
  const lastImageRefusalRef = useRef<string | null>(null);
  const hasReviewedInitialImageHistoryRef = useRef(false);
  const wasAssistantRunActiveRef = useRef(false);
  const guestCapabilities = aiUsage?.browserGuestCapabilities ?? appData.session?.browserGuestCapabilities ?? null;
  const isBrowserGuest = appData.session?.browserGuestCapabilities?.isGuest === true;
  const isGuestUsageUnavailable = isBrowserGuest && !hasOwnOpenAIKey
    && guestCapabilities?.platformFundedAi === true && aiUsage === null;
  const visibleGuestAiRefusal = guestAiRefusal === null ? null
    : reconcileBrowserGuestAiRefusal(guestAiRefusal, null, guestCapabilities);
  const guestRecordingLimitSeconds = isBrowserGuest && !hasOwnOpenAIKey && aiUsage?.browserGuestAiTrial?.enabled
    ? Math.min(120, aiUsage.browserGuestAiTrial.maxRecordingSeconds, aiUsage.browserGuestAiTrial.dictation.lifetimeRemaining)
    : null;

  function showGuestAiRefusal(refusal: BrowserGuestAiRefusal): void {
    setGuestAiRefusal(reconcileBrowserGuestAiRefusal(refusal, null, guestCapabilities));
    refreshAiUsage();
  }

  useEffect(() => {
    setGuestAiRefusal(null);
    setRefusedSend((previous) => previous?.sessionId === currentSessionId ? previous : null);
    lastImageRefusalRef.current = null;
    hasReviewedInitialImageHistoryRef.current = false;
    wasAssistantRunActiveRef.current = false;
  }, [activeWorkspaceId, currentSessionId, isBrowserGuest]);

  useEffect(() => {
    if (aiUsage === null) return;
    setGuestAiRefusal((refusal) => refusal === null ? null
      : reconcileBrowserGuestAiRefusal(refusal, aiUsage, guestCapabilities));
  }, [aiUsage, guestCapabilities]);

  useEffect(() => {
    const isHistoryReplay = !hasReviewedInitialImageHistoryRef.current
      || (!isAssistantRunActive && !wasAssistantRunActiveRef.current);
    hasReviewedInitialImageHistoryRef.current = isHistoryLoaded;
    wasAssistantRunActiveRef.current = isAssistantRunActive;
    if (!isBrowserGuest) return;
    try {
      for (const { message, part } of [...messages].reverse().flatMap(
        (message) => message.content.map((part) => ({ message, part })),
      )) {
        if (part.type !== "tool_call") continue;
        const refusal = readGuestImageRefusal([part]);
        if (refusal === null) continue;
        const identity = JSON.stringify([message.itemId, part.id, part.streamPosition?.outputIndex, refusal]);
        if (lastImageRefusalRef.current !== identity) {
          lastImageRefusalRef.current = identity;
          if (isHistoryReplay) {
            setGuestAiRefusal(reconcileBrowserGuestAiRefusal(refusal, aiUsage, guestCapabilities));
          } else {
            showGuestAiRefusal(refusal);
          }
        }
        break;
      }
    } catch (error) {
      showChatTechnicalError(error, "chat_send_prepare");
    }
  }, [messages, isBrowserGuest, isHistoryLoaded, isAssistantRunActive, aiUsage, guestCapabilities, refreshAiUsage]);
  const isHistoryPanelVisible = isHistoryOpen && activeWorkspaceId !== null && appData.isSessionVerified;

  const { handleMessagesScroll } = useChatAutoScroll({
    // The History panel unmounts the messages scroller; closing it must rebind and re-restore the new one.
    isHydrated: isHistoryLoaded && isHistoryPanelVisible === false,
    isStreaming: isAssistantRunActive,
    messages,
    messagesRef,
    messagesContentRef,
    scrollKey: currentSessionId,
  });
  const isInitialHistoryLoading = !isHistoryLoaded && !hasHistoryLoadFailed && messages.length === 0;
  const location = useLocation();
  const workspacePath = useWorkspacePath();
  const accountId = appData.sessionVerificationState === "verified"
    ? appData.session?.canonicalAccountId ?? appData.session?.userId ?? null
    : null;
  const instructionsScope = useWorkspaceChatInstructionsScope(appData.session, appData.sessionVerificationState, activeWorkspaceId);
  const savedChatInstructions = useWorkspaceChatInstructions(instructionsScope) ?? null;
  const isNewChatEmpty = isHistoryLoaded && messages.length === 0 && !isAssistantRunActive && activeWorkspaceId !== null;
  const attachmentLimitMessages = formatChatAttachmentLimitMessages({ t, formatNumber });
  const attachmentUnsupportedMessage = t("chatPanel.alerts.attachmentUnsupported");
  const technicalErrorMessage = t("appError.technicalError.message");
  function showChatTechnicalError(error: unknown, operation: WebAppOperation): boolean {
    return showTechnicalError(error, {
      feature: "chat",
      operation,
      userId: appData.session?.userId ?? null,
      workspaceId: activeWorkspaceId,
      installationId: appData.cloudSettings?.installationId ?? null,
      entityId: currentSessionId,
    });
  }
  const {
    beginResizeDrag,
    isDragging,
    localWidth,
  } = useChatSidebarResize({
    chatWidth,
    rootRef,
    setChatWidth,
  });
  const {
    clearTrackedDraftSelection,
    dictationState,
    discardDictation: discardCapture,
    handleMicrophoneClick,
    requestComposerFocusRestore,
    updateTrackedDraftSelection,
  } = useChatDictationCapture({
    activeWorkspaceId,
    currentSessionId,
    ensureRemoteSession,
    focusComposerRequestVersion,
    inputText: draftInputText,
    indexedDbOpenRecoveryState,
    onTechnicalError: showChatTechnicalError,
    formatAiLimitReachedMessage: () => formatAiLimitReachedMessageForHeldUsage({ aiUsage, t, formatDate }),
    refreshAiUsage,
    guestRecordingLimitSeconds,
    onGuestAiRefusal: showGuestAiRefusal,
    t,
    textareaRef,
    updateInputText,
  });
  const {
    finishNewConversationComposerReset,
    inputText,
    pendingAttachments,
    pendingAttachmentsRef,
    sendPendingMessage: sendPreparedMessage,
    setPendingAttachmentsState,
    resetComposerForSessionChange,
  } = useChatComposerSend({
    accountId,
    activeWorkspaceId,
    attachmentLimitMessages,
    clearDraftForSession,
    clearSentDraftIfUnchanged,
    clearSessionBoundDraftIfUnchanged,
    clearTrackedDraftSelection,
    composerAction,
    currentSessionId,
    dictationState,
    draftInputText,
    isDraftSessionBound: draft.sessionBoundDraftId !== null,
    getSessionBoundRequestIdForSend,
    draftPendingAttachments,
    draftUpdatedAt: draft.updatedAt,
    indexedDbOpenRecoveryState,
    isSessionVerified: appData.isSessionVerified,
    pendingSyncMessage: t("chatPanel.transientErrors.pendingSync"),
    moveDraftToSession,
    onCapturedTechnicalError: showCapturedTechnicalError,
    onTechnicalError: (error) => showChatTechnicalError(error, "chat_send_prepare"),
    replacePendingAttachments,
    requestComposerFocusRestore,
    runSync: appData.runSync,
    sendChatMessage,
    onSendResult: (result, updatedAt) => {
      if (result.accepted) {
        setSignInBalanceOwner(null);
        setRefusedSend(null);
      } else if (result.aiLimitReached || result.guestAiRefusal !== undefined) {
        if (result.guestAiRefusal !== undefined) showGuestAiRefusal(result.guestAiRefusal);
        setAwaitingLimitRefresh(result.aiLimitReached === true);
        setRefusedSend({
          sessionId: result.sessionId,
          updatedAt,
          selection: sendingRef.current,
          monthly: result.aiLimitReached === true,
        });
      }
    },
    sendPhase,
    sessionRestoringMessage: t("chatPanel.transientErrors.sessionRestoring"),
    setAppErrorMessage: appData.setErrorMessage,
    setSendPhase,
    technicalErrorMessage,
    workspaceRequiredMessage: t("chatPanel.transientErrors.workspaceRequired"),
  });
  const rootClassName = mode === "sidebar" ? "chat-sidebar" : "chat-sidebar-fullscreen";
  const isDictationVisible = dictationState !== "idle";
  const isSessionUnavailable = !appData.isSessionVerified || indexedDbOpenRecoveryState.hasFailed();
  const isChatActionLocked = guestSignInPending || isSessionUnavailable;
  const isAiActionLocked = isChatActionLocked || isGuestUsageUnavailable || isCurrentSessionArchiving;
  const isAiImportAutoSendActive = mode === "fullscreen" && isAiImportAutoSendPending;
  const aiImportRestartMessage = isAiImportRestartRequired ? t("workspaceImport.ai.chatChanged") : null;
  const visibleErrorDialogMessage = errorDialogMessage ?? aiImportRestartMessage;

  async function runPendingMessageSend(requiredSessionId: string | null): Promise<void> {
    if (!canSendPendingMessage || sendingRef.current?.sessionId === currentSessionId) return;
    const refusal = isOwnOpenAIKeyActive() ? null : getBrowserGuestAiAdmissionRefusal(aiUsage, guestCapabilities, "chat");
    if (refusal !== null) {
      showGuestAiRefusal(refusal);
      return;
    }
    setGuestAiRefusal(null);
    const textarea = textareaRef.current;
    const selection = {
      sessionId: currentSessionId,
      start: textarea?.selectionStart ?? 0,
      end: textarea?.selectionEnd ?? 0,
      direction: textarea?.selectionDirection ?? "none",
      scrollTop: textarea?.scrollTop ?? 0,
    };
    sendingRef.current = selection;
    try {
      await runComposerSend(() => sendPreparedMessage(requiredSessionId));
    } finally {
      if (sendingRef.current === selection) sendingRef.current = null;
    }
  }

  async function sendPendingMessage(): Promise<void> {
    if (!isAiImportAutoSendActive) {
      await runPendingMessageSend(null);
    }
  }

  const guestDictationStartup = useRef<(() => void) | undefined>(undefined);

  function cancelDictationStartup(): void {
    guestDictationStartup.current?.();
    guestDictationStartup.current = undefined;
  }

  function discardDictation(): void {
    cancelDictationStartup();
    discardCapture();
  }

  async function startGuestMicrophone(userId: string, workspaceId: string): Promise<void> {
    if (guestDictationStartup.current !== undefined) return;
    let release = (): void => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    guestDictationStartup.current = release;
    try {
      const started = await startGuestChatDictation(userId, workspaceId, async () => {
        if (guestDictationStartup.current !== release) return;
        // A permission prompt can outlive the panel or finish before the recording hold is acquired.
        await Promise.race([released, handleMicrophoneClick(true).then((active) => active ? released : undefined)]);
      });
      if (!started && guestDictationStartup.current === release) appData.setErrorMessage(t("chatPanel.transientErrors.sessionRestoring"));
    } catch (error) {
      showChatTechnicalError(error, "chat_dictation_start");
    } finally {
      if (guestDictationStartup.current === release) guestDictationStartup.current = undefined;
    }
  }

  useLayoutEffect(() => cancelDictationStartup, [accountId, activeWorkspaceId, isBrowserGuest, isSessionUnavailable]);
  useLayoutEffect(() => {
    if (!isDictationVisible) return;
    setDictationHold({ onHeld: guestDictationStartup.current });
    return () => setDictationHold(null);
  }, [isDictationVisible, setDictationHold]);
  useEffect(() => {
    if (isSessionUnavailable && dictationState !== "idle") discardDictation();
  }, [isSessionUnavailable, dictationState, discardDictation]);
  const areAttachmentsEnabled = chatConfig.features.attachmentsEnabled;
  const isDictationEnabled = chatConfig.features.dictationEnabled;
  const isChatConversationReadyForAttachments = isHistoryLoaded && currentSessionId !== null;
  const {
    canAttachDraftFiles,
    canStartDictation,
    isDictationButtonDisabled,
    isDraftInputBlocked: composerInputBlocked,
  } = getChatComposerCapabilities({
    areAttachmentsEnabled,
    dictationState,
    isChatActionLocked: isAiActionLocked,
    isChatConversationReadyForAttachments,
    isDictationEnabled,
    isStopping,
    sendPhase,
  });
  const isDraftInputBlocked = composerInputBlocked || guestSignInPending;
  const isCatalogDraftWaiting = useCatalogChatHandoff(
    mode === "fullscreen" && location.hash === "" && !isHistoryPanelVisible && !isDraftInputBlocked
      && splitWorkspaceRoutePath(location.pathname).workspaceId === activeWorkspaceId?.toLowerCase(),
    textareaRef,
  );
  // The History panel hides the draft, so a drop there must not attach to it unseen.
  const canDropDraftFiles = canAttachDraftFiles && isHistoryPanelVisible === false;
  const {
    handleDragEnter,
    handleDragLeave,
    handleDragOver,
    handleDrop,
    handlePaste,
    ingestFiles,
    isDragOver,
    removeAttachment,
  } = useChatAttachments({
    attachmentLimitMessages,
    attachmentUnsupportedMessage,
    canAttachDraftFiles: canDropDraftFiles,
    beginAttachmentPreparation,
    sessionId: currentSessionId,
    indexedDbOpenRecoveryState,
    onTechnicalError: (error) => {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      showChatTechnicalError(error, "chat_attachment_prepare");
    },
    pastedFileIconOnlyMessage: t("chatPanel.dropFileInsteadOfPastedIcon"),
    pendingAttachmentsRef,
    setPendingAttachmentsState,
  });
  const { handleKeyDown, isMobileChatLayout } = useChatComposerKeyboard({
    composerAction,
    sendPendingMessage,
  });
  const isMobileSidebar = mode === "sidebar" && isMobileChatLayout;
  const hasDraftContent = hasChatDraftContent(inputText, pendingAttachments);
  const composerState = getChatComposerState({
    composerAction,
    isAssistantRunActive,
    isStopping,
    sendPhase,
  });
  const canSendPendingMessage = getCanSendPendingMessage({
    composerAction,
    dictationState,
    hasDraftContent,
    isChatActionLocked: isAiActionLocked,
    isHistoryLoaded,
    isStopping,
    sendPhase,
  });
  const sendAiImport = useEffectEvent((sessionId: string): void => {
    void runPendingMessageSend(sessionId);
  });

  useEffect(() => {
    if (mode !== "fullscreen") {
      return;
    }

    const sessionId = claimAiImportAutoSend({
      workspaceId: activeWorkspaceId,
      sessionId: currentSessionId,
      isHistoryLoaded,
      canSendPendingMessage,
    });
    if (sessionId !== null) {
      sendAiImport(sessionId);
    }
  }, [activeWorkspaceId, canSendPendingMessage, claimAiImportAutoSend, currentSessionId, isHistoryLoaded, mode]);

  const isSendButtonBusy = sendPhase === "preparingSend" || sendPhase === "startingRun";
  const canShowComposerSuggestions = getCanShowComposerSuggestions({
    areComposerSuggestionsEnabled: aiChatComposerSuggestionsEnabled,
    composerAction,
    composerSuggestionsCount: composerSuggestions.length,
    dictationState,
    inputText,
    isAssistantRunActive,
    isChatActionLocked: isAiActionLocked,
    isHistoryLoaded,
    isStopping,
    pendingAttachmentCount: pendingAttachments.length,
    sendPhase,
  });
  const composerSuggestionsRow = canShowComposerSuggestions ? (
    <div
      className="chat-composer-suggestions"
      aria-label={t("chatPanel.suggestedReplies")}
      data-testid="chat-composer-suggestions"
      data-suggestion-count={composerSuggestions.length}
    >
      {composerSuggestions.map((suggestion, index) => (
        <button
          key={suggestion.id}
          type="button"
          className="chat-composer-suggestion"
          data-testid="chat-composer-suggestion"
          data-suggestion-id={suggestion.id}
          data-suggestion-index={index}
          onClick={() => {
            if (indexedDbOpenRecoveryState.hasFailed()) {
              return;
            }
            updateInputText((currentText) =>
              currentText.length === 0
                ? suggestion.text
                : `${currentText}${currentText.endsWith(" ") ? "" : " "}${suggestion.text}`);
            requestComposerFocusRestore();
          }}
        >
          <MathText text={suggestion.text} />
        </button>
      ))}
    </div>
  ) : null;
  const balance = hasOwnOpenAIKey || aiUsageLoadStatus !== "ready" ? null : getChatMessageBalance(aiUsage);
  const isRefusedDraft = refusedSend !== null && refusedSend.sessionId === currentSessionId
    && refusedSend.updatedAt === draft.updatedAt;
  const accountZero = balance?.scope === "account" && balance.remaining === 0;
  const monthlyAllowance = canOfferPremium(entitlement) || entitlement?.hasPremiumAi === true;
  const isMonthlyLimit = !hasOwnOpenAIKey && !isBrowserGuest && ((accountZero && monthlyAllowance)
    || ((accountZero || (balance === null && awaitingLimitRefresh)) && isRefusedDraft && refusedSend.monthly));
  const isOneLeft = balance?.remaining === 1 && (balance.scope === "account"
    || (balance.scope === "browser-trial" && visibleGuestAiRefusal?.feature !== "chat"));
  const userId = appData.session?.userId;
  const showSignInBalance = mode === "fullscreen" && appData.isSessionVerified && signInBalanceOwner !== null
    && signInBalanceOwner.userId === userId && signInBalanceOwner.workspaceId === activeWorkspaceId;
  useEffect(() => {
    if (mode === "fullscreen" && appData.isSessionVerified && userId !== undefined && activeWorkspaceId !== null
      && balance?.scope === "account" && balance.remaining !== null && takeChatSignInBalance(userId, activeWorkspaceId)) {
      setSignInBalanceOwner({ userId, workspaceId: activeWorkspaceId });
    }
  }, [mode, appData.isSessionVerified, userId, activeWorkspaceId, balance?.scope, balance?.remaining]);
  const showRemaining = balance?.remaining != null && (balance.scope === "account"
    ? accountZero || showSignInBalance || draft.catalogHandoffId !== undefined || isCatalogDraftWaiting || isRefusedDraft
    : balance.scope !== "browser-trial" && balance.remaining <= 3);
  const canShowPremium = !isBrowserGuest && presentPremium !== null && canOfferPremium(entitlement);
  const navigationBlocker = isMonthlyLimit || (isOneLeft && canShowPremium) || visibleGuestAiRefusal?.feature === "chat"
    ? getDraftNavigationBlocker() : null;

  useEffect(() => {
    if (awaitingLimitRefresh && aiUsageLoadStatus === "ready" && getChatMessageBalance(aiUsage) !== null) {
      setAwaitingLimitRefresh(false);
    }
  }, [aiUsageLoadStatus, aiUsage, awaitingLimitRefresh]);

  function openChatOffer(entryPoint: "ai_limit" | "ai_low_balance"): boolean {
    if (presentPremium === null || getDraftNavigationBlocker() !== null) return false;
    const held = getChatMessageBalance(aiUsage);
    const result = entryPoint === "ai_limit" && isMonthlyLimit
      ? presentPremium({ reason: "ai-limit", entryPoint,
        aiUsage: held?.scope === "account" && held.remaining === 0 ? aiUsage : null })
      : presentPremium({ reason: "offer", entryPoint });
    if (result === "unavailable") appData.setErrorMessage(t("stripe.subscription.accountChanged"));
    return result === "presented";
  }

  const offerEntry = isMonthlyLimit ? "ai_limit" : "ai_low_balance";
  const offerTab = useChatOfferTab({
    accountId, workspaceId: activeWorkspaceId, entry: canShowPremium && navigationBlocker !== null ? offerEntry : null,
    canReceive: mode === "fullscreen" && !isChatActionLocked && !hasOwnOpenAIKey && canShowPremium
      && (aiUsageLoadStatus === "ready" || aiUsageLoadStatus === "error") && navigationBlocker === null,
    present: openChatOffer,
  });

  const restoreRefusal = useEffectEvent((refusal: RefusedSend): void => {
    if (!isRefusedDraft || isChatActionLocked || isHistoryPanelVisible) return;
    const textarea = textareaRef.current;
    const selection = refusal.selection;
    if (textarea !== null && selection !== null) {
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(selection.start, selection.end, selection.direction);
      textarea.scrollTop = selection.scrollTop;
      updateTrackedDraftSelection(textarea);
    }
    restoredSelection.current = refusal;
    if (isMonthlyLimit && refusal.monthly && navigationBlocker === null) {
      presentAiLimitOnce(refusal.updatedAt, () => openChatOffer("ai_limit"));
    }
  });
  useLayoutEffect(() => {
    if (sendPhase === "idle" && refusedSend !== null && restoredSelection.current !== refusedSend) restoreRefusal(refusedSend);
  }, [refusedSend, sendPhase, isRefusedDraft, isChatActionLocked, isHistoryPanelVisible]);

  const microphoneAriaLabel = dictationState === "recording" ? t("chatPanel.dictation.stop") : t("chatPanel.dictation.start");
  const dictationStatusLabel = dictationState === "requesting_permission"
    ? t("chatPanel.dictation.waitingForPermission")
    : dictationState === "recording"
      ? t("chatPanel.dictation.listening")
      : t("chatPanel.dictation.transcribing");

  async function handleStartNewConversation(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      suppressNextSessionDraftCarryover(currentSessionId);
      resetComposerForSessionChange();
      clearDraftForSession(null);
      discardDictation();
      dismissAiImportRestart();
      const nextSessionId = await clearConversation();
      indexedDbOpenRecoveryState.throwIfFailed();
      finishNewConversationComposerReset(nextSessionId);
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      throw error;
    }
  }

  function handleOpenHistorySession(sessionId: string): void {
    if (isChatActionLocked) return;
    if (sessionId !== currentSessionId) preserveDraftOnSessionSwitch(currentSessionId);
    resetComposerForSessionChange();
    openHistorySession(sessionId);
    setIsHistoryOpen(false);
  }

  function handleReturnToDefaultConversation(): void {
    if (isChatActionLocked) return;
    preserveDraftOnSessionSwitch(currentSessionId);
    resetComposerForSessionChange();
    returnToDefaultConversation();
    setIsHistoryOpen(false);
  }

  function handleMessageTechnicalError(error: unknown): boolean {
    if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
      return true;
    }
    return showChatTechnicalError(error, "chat_tool_call_copy");
  }

  function canStartMessageAction(): boolean {
    return indexedDbOpenRecoveryState.hasFailed() === false;
  }

  async function handleStopMessage(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      await stopMessage();
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      throw error;
    }
  }

  return (
    <div
      ref={rootRef}
      className={rootClassName}
      data-testid="chat-panel"
      style={mode === "sidebar" ? { width: localWidth } : undefined}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={(event) => void handleDrop(event)}
    >
      {isDragOver && canDropDraftFiles ? <div className="chat-drop-overlay">{t("chatPanel.dropFiles")}</div> : null}
      {mode === "sidebar" ? (
        <div
          className={`chat-resize-handle${isDragging ? " dragging" : ""}`}
          onMouseDown={(event) => {
            event.preventDefault();
            if (indexedDbOpenRecoveryState.hasFailed() === false) {
              beginResizeDrag();
            }
          }}
        />
      ) : null}

      <div className="chat-header">
        <div>
          <span className="chat-header-title">{t("chatPanel.providerTitle")}</span>
        </div>
        <div className="chat-header-actions">
          {canReturnToDefaultConversation ? (
            <button
              type="button"
              className="chat-close-btn"
              onClick={handleReturnToDefaultConversation}
              disabled={isChatActionLocked || isDictationVisible}
              data-testid="chat-return-to-default"
            >
              {t("deckDetail.actions.back")}
            </button>
          ) : null}
          <button
            type="button"
            className="chat-close-btn chat-icon-btn"
            aria-label={t("chatPanel.actions.history")}
            title={t("chatPanel.actions.history")}
            onClick={() => setIsHistoryOpen(true)}
            disabled={isChatActionLocked || activeWorkspaceId === null || isDictationVisible}
            data-testid="chat-history-button"
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M9 6h11" />
              <path d="M9 12h11" />
              <path d="M9 18h11" />
              <path d="M4 6h.01" />
              <path d="M4 12h.01" />
              <path d="M4 18h.01" />
            </svg>
          </button>
          <button
            type="button"
            className="chat-close-btn"
            onClick={() => {
              setIsHistoryOpen(false);
              void handleStartNewConversation();
            }}
            disabled={isStopping || isChatActionLocked}
            data-testid="chat-new-button"
          >
            {t("chatPanel.actions.newChat")}
          </button>
          {mode === "sidebar" ? (
            <button
              type="button"
              className="chat-close-btn"
              onClick={() => {
                if (indexedDbOpenRecoveryState.hasFailed() === false) {
                  discardDictation();
                  setIsOpen(false);
                }
              }}
              disabled={isChatActionLocked}
            >
              &laquo;
            </button>
          ) : null}
        </div>
      </div>

      {isHistoryPanelVisible ? (
        <ChatHistoryPanel
          key={`${accountId ?? ""}:${activeWorkspaceId}`}
          workspaceId={activeWorkspaceId}
          currentSessionId={currentSessionId}
          isCurrentChatArchiveDisabled={isAssistantRunActive || isStopping || isSendButtonBusy || isChatActionLocked || isCurrentSessionArchiving}
          archivedSessionIds={archivedSessionIds}
          onArchive={(sessionId) => archiveConversation(sessionId, preserveDraftOnSessionSwitch)}
          onOpen={handleOpenHistorySession}
          onClose={() => setIsHistoryOpen(false)}
        />
      ) : (
        <>
      <div className="chat-messages" ref={messagesRef} onScroll={handleMessagesScroll} data-testid="chat-messages">
        <div className="chat-messages-content" ref={messagesContentRef}>
          {isInitialHistoryLoading ? (
            <div className="chat-empty chat-empty-loading" aria-live="polite">
              <p className="chat-empty-title" data-testid="chat-loading-title">{t("chatPanel.loadingTitle")}</p>
              <div className="chat-loading-lines" aria-hidden="true">
                <span className="chat-loading-line chat-loading-line-title" />
                <span className="chat-loading-line" />
                <span className="chat-loading-line" />
                <span className="chat-loading-line chat-loading-line-short" />
              </div>
            </div>
          ) : null}
          {hasHistoryLoadFailed && currentSessionId !== null ? (
            <ChatHistoryLoadError
              message={t("chatPanel.history.readerLoadError")}
              onRetry={() => void retryOpenConversation(currentSessionId)}
              testId="chat-history-open-error"
            />
          ) : null}

          {isNewChatEmpty && instructionsScope !== null ? (
            <div className="chat-custom-instructions-entry">
              <Link
                className="chat-custom-instructions-button"
                to={workspacePath(settingsChatInstructionsRoute)}
                state={{ parentPath: `${location.pathname}${location.search}` }}
                onClick={() => {
                  if (isMobileSidebar) {
                    discardDictation();
                  }
                }}
                data-testid="chat-custom-instructions-button"
                data-state={savedChatInstructions === null ? "unset" : "set"}
              >
                <span className="chat-custom-instructions-label">
                  {savedChatInstructions === null
                    ? t("chatPanel.customInstructions.add")
                    : t("chatPanel.customInstructions.title")}
                </span>
                {savedChatInstructions === null ? null : (
                  <span className="chat-custom-instructions-preview" data-testid="chat-custom-instructions-preview">
                    {savedChatInstructions}
                  </span>
                )}
              </Link>
            </div>
          ) : null}

          {messages.map((message, index) => {
            const isLastAssistant = isAssistantRunActive && message.role === "assistant" && index === messages.length - 1;
            return (
              <div
                key={`${message.timestamp}-${index}`}
                className={`chat-msg chat-msg-${message.role}`}
              >
                {renderStoredMessageContent(
                  message,
                  t,
                  handleMessageTechnicalError,
                  canStartMessageAction,
                  isLastAssistant,
                  { workspaceId: activeWorkspaceId, localReadVersion: appData.localReadVersion },
                )}
                {isLastAssistant ? (
                  <span className="chat-streaming-indicator">
                    <span className="chat-dots" />
                  </span>
                ) : null}
              </div>
            );
          })}
          <ChatCardResult isRequestingPermission={dictationState === "requesting_permission"} />
          {isNewChatEmpty ? null : composerSuggestionsRow}
          {isBrowserGuest && visibleGuestAiRefusal !== null && visibleGuestAiRefusal.feature !== "chat" ? (
            <section className="chat-guest-sign-in" role="status" data-testid="guest-ai-sign-in" data-feature={visibleGuestAiRefusal.feature} data-scope={visibleGuestAiRefusal.scope}>
              <p>{formatBrowserGuestAiRefusal(visibleGuestAiRefusal, t)}</p>
              <GuestSignIn label={t("guest.signIn")} testId="guest-ai-sign-in-button" />
            </section>
          ) : null}
        </div>
      </div>

      <div
        className="chat-input-area"
        data-testid="chat-composer-state"
        data-composer-state={composerState}
        data-composer-action={composerAction}
        data-chat-run-state={runState}
        data-send-phase={sendPhase}
        data-chat-session-id={currentSessionId ?? ""}
        data-history-loaded={isHistoryLoaded ? "true" : "false"}
        data-assistant-run-active={isAssistantRunActive ? "true" : "false"}
        data-stopping={isStopping ? "true" : "false"}
        data-draft-state={hasDraftContent ? "filled" : "empty"}
        data-can-send={canSendPendingMessage && !isAiImportAutoSendActive ? "true" : "false"}
      >
        {isGuestUsageUnavailable ? (
          <p className="chat-ai-usage-notice" role="status" data-testid="guest-ai-usage-status" data-load-status={aiUsageLoadStatus}>
            {aiUsageLoadStatus === "error" ? <>
              {t("chatPanel.errors.refreshFailedPrefix")}{" "}
              <button type="button" className="ghost-btn" data-testid="guest-ai-usage-retry"
                disabled={isChatActionLocked} onClick={refreshAiUsage}>{t("common.retry")}</button>
            </> : t("common.loading")}
          </p>
        ) : null}

        {isCatalogDraftWaiting ? (
          <p className="chat-ai-usage-notice" role="status" data-testid="catalog-chat-draft-waiting">
            {t("chatPanel.catalogDraftWaiting")}
          </p>
        ) : null}

        {composerNotice !== null ? (
          <p className="chat-ai-usage-notice" role="status" data-testid="chat-composer-notice">
            {composerNotice}
          </p>
        ) : null}

        {isBrowserGuest && !hasOwnOpenAIKey && visibleGuestAiRefusal?.feature === "chat" ? (
          <section className="chat-ai-usage-notice" role="status" data-testid="guest-ai-sign-in"
            data-feature="chat" data-scope={visibleGuestAiRefusal.scope}>
            <p>{formatBrowserGuestAiRefusal(visibleGuestAiRefusal, t)}</p>
            {navigationBlocker === "files" ? <p>{t("chatPanel.guestAttachmentSignIn")}</p> : (
              <GuestSignIn label={t("paywall.signInAndContinue")} testId="guest-ai-sign-in-button"
                returnUrl={window.location.origin + chatRoute} />
            )}
          </section>
        ) : null}

        {!isBrowserGuest && !hasOwnOpenAIKey && aiUsageLoadStatus === "error" ? (
          <p className="chat-ai-usage-notice" role="status" data-testid="chat-ai-usage-error">
            {t("chatPanel.errors.refreshFailedPrefix")}{" "}
            <button type="button" className="ghost-btn" disabled={isChatActionLocked}
              data-testid="chat-ai-usage-retry" onClick={refreshAiUsage}>{t("common.retry")}</button>
          </p>
        ) : null}

        {isMonthlyLimit || isOneLeft || showRemaining ? (
          <div className="chat-ai-usage-notice" role="status" data-testid="chat-ai-usage-remaining">
            {isMonthlyLimit ? formatAiLimitReachedMessageForHeldUsage({ aiUsage: balance === null ? null : aiUsage, t, formatDate })
              : accountZero ? t("chatPanel.aiUsage.noneAvailable")
              : isOneLeft ? t("chatPanel.aiUsage.oneLeft")
              : showRemaining ? t(balance.scope === "standalone-day" ? "chatPanel.aiUsage.remainingSharedToday" : "chatPanel.aiUsage.remaining", {
                count: formatCount(balance.remaining, translationMessages.chatPanel.aiUsage.countLabels.aiMessage),
              }) : null}
            {navigationBlocker !== null && !isBrowserGuest ? <>{" "}
              {t(navigationBlocker === "files" ? "chatPanel.attachmentsStayHere"
                : navigationBlocker === "dictation" ? "chatPanel.finishDictation" : "chatPanel.errors.draftSaveFailed")}
            </> : null}
            {canShowPremium && (isMonthlyLimit || isOneLeft) ? <>{" "}
              {navigationBlocker !== null && offerTab !== null ? (
                <Link className="ghost-btn" {...offerTab} onAuxClick={offerTab.onClick}
                  target="_blank" rel="noopener noreferrer" data-testid="chat-ai-premium-new-tab">{t("premium.offer")}</Link>
              ) : (
                <button type="button" className="ghost-btn" disabled={isChatActionLocked || isSendButtonBusy}
                  data-testid={isMonthlyLimit ? "chat-ai-limit-premium" : "chat-ai-low-balance-premium"}
                  onClick={() => openChatOffer(offerEntry)}>
                  {t("premium.offer")}
                </button>
              )}
            </> : null}
            {isMonthlyLimit ? <>{" "}
              <Link className="ghost-btn" to={workspacePath(settingsOwnOpenAIKeyRoute)} target="_blank"
                rel="noopener noreferrer" data-testid="chat-ai-limit-own-key">{t("stripe.ownKey.action")}</Link>{" "}
              <a className="ghost-btn" href={getPublicSiteMcpUrl(locale).split("?")[0]} target="_blank"
                rel="noopener noreferrer" data-testid="chat-ai-limit-mcp">{t("paywall.externalAi")}</a>
            </> : null}
          </div>
        ) : null}

        {otherDraftFiles.length > 0 ? (
          <details className="chat-ai-usage-notice chat-other-draft-files" data-testid="chat-other-draft-files"
            onToggle={(event) => setShowOtherDraftFiles(event.currentTarget.open)}>
            <summary>{t("chatPanel.otherDraftFiles")} · {formatNumber(otherDraftFiles.length)}</summary>
            {showOtherDraftFiles ? (
              <div className="chat-attachment-preview">
                {otherDraftFiles.map(({ attachment, isCurrent, remove }, index) => (
                  <ChatDraftFile key={index} attachment={attachment} isCurrent={isCurrent} disabled={isDraftInputBlocked} onRemove={remove} />
                ))}
              </div>
            ) : null}
          </details>
        ) : null}

        {pendingAttachments.length > 0 ? (
          <div className="chat-attachment-preview">
            {pendingAttachments.map((attachment, index) => (
              <ChatDraftFile key={`${attachment.type === "binary" ? attachment.fileName : attachment.attachmentId}-${index}`}
                attachment={attachment} disabled={isDraftInputBlocked} onRemove={() => removeAttachment(index)} />
            ))}
          </div>
        ) : null}

        {isNewChatEmpty ? composerSuggestionsRow : null}

        {isDictationVisible ? (
          <div className={`chat-dictation-surface chat-dictation-surface-${dictationState}`} aria-live="polite">
            <div className="chat-dictation-wave" aria-hidden="true">
              <span className="chat-dictation-bar" />
              <span className="chat-dictation-bar" />
              <span className="chat-dictation-bar" />
              <span className="chat-dictation-bar" />
              <span className="chat-dictation-bar" />
            </div>
            <span className="chat-dictation-label">{dictationStatusLabel}</span>
            {dictationState === "recording" && guestRecordingLimitSeconds !== null
              ? <span className="chat-dictation-label">{t("guest.aiRecordingLimit", { seconds: guestRecordingLimitSeconds })}</span> : null}
          </div>
        ) : (
          <textarea
            ref={textareaRef}
            name="chatMessage"
            className="chat-textarea"
            placeholder={t("chatPanel.composerPlaceholder")}
            value={inputText}
            rows={1}
            disabled={isDraftInputBlocked}
            data-testid="chat-composer-input"
            onChange={(event) => {
              if (indexedDbOpenRecoveryState.hasFailed()) {
                return;
              }
              replaceInputText(event.target.value);
              updateTrackedDraftSelection(event.target);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onSelect={(event) => updateTrackedDraftSelection(event.currentTarget)}
            onClick={(event) => updateTrackedDraftSelection(event.currentTarget)}
            onKeyUp={(event) => updateTrackedDraftSelection(event.currentTarget)}
            onFocus={(event) => updateTrackedDraftSelection(event.currentTarget)}
          />
        )}

        <div className="chat-controls">
          <div className="chat-controls-right">
            <FileAttachment
              // The file chooser is this client's stand-in for a photo library: it opens over the
              // person's stored files, which is what that value names here.
              onFiles={(files) => ingestFiles(files, "photo_library")}
              disabled={!canAttachDraftFiles}
            />
            <button
              type="button"
              className={`chat-mic-btn${dictationState === "recording" ? " chat-mic-btn-recording" : ""}`}
              aria-label={microphoneAriaLabel}
              onClick={() => {
                if (indexedDbOpenRecoveryState.hasFailed() === false) {
                  const refusal = dictationState === "recording" || isOwnOpenAIKeyActive()
                    ? null : getBrowserGuestAiAdmissionRefusal(aiUsage, guestCapabilities, "dictation");
                  if (refusal !== null) showGuestAiRefusal(refusal);
                  else {
                    if (dictationState === "idle") setGuestAiRefusal(null);
                    if (canStartDictation && isBrowserGuest && userId !== undefined && activeWorkspaceId !== null
                      && typeof navigator.locks?.request === "function") {
                      void startGuestMicrophone(userId, activeWorkspaceId);
                    } else void handleMicrophoneClick(canStartDictation);
                  }
                }
              }}
              disabled={isDictationButtonDisabled}
            >
              {dictationState === "recording" ? (
                <span className="chat-stop-btn-icon" aria-hidden="true" />
              ) : (
                <svg
                  className="chat-mic-btn-icon"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 3.75a3 3 0 0 1 3 3v5.5a3 3 0 1 1-6 0v-5.5a3 3 0 0 1 3-3Z" />
                  <path d="M6.75 11.5a5.25 5.25 0 0 0 10.5 0" />
                  <path d="M12 16.75v3.5" />
                  <path d="M9.25 20.25h5.5" />
                </svg>
              )}
            </button>
            {composerAction === "stop" ? (
              <button
                type="button"
                className="chat-stop-btn"
                aria-label={t("chatPanel.actions.stopAriaLabel")}
                onClick={() => {
                  if (indexedDbOpenRecoveryState.hasFailed() === false) {
                    void handleStopMessage();
                  }
                }}
                disabled={isStopping || isChatActionLocked}
                data-testid="chat-stop-button"
              >
                <span className="chat-stop-btn-icon" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className="chat-send-btn"
                aria-label={t("chatPanel.actions.sendAriaLabel")}
                aria-busy={isSendButtonBusy ? "true" : "false"}
                onClick={() => void sendPendingMessage()}
                disabled={!canSendPendingMessage || isAiImportAutoSendActive}
                data-testid="chat-send-button"
              >
                <span
                  className="chat-send-btn-spinner"
                  aria-hidden="true"
                  data-testid="chat-send-button-busy-indicator"
                  hidden={!isSendButtonBusy}
                />
                <span>{t("chatPanel.actions.send")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
        </>
      )}

      {visibleErrorDialogMessage !== null ? (
        <div
          className="chat-error-dialog-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="chat-error-dialog-title"
        >
          <div className="panel chat-error-dialog">
            <h2 id="chat-error-dialog-title">{t("chatPanel.errorTitle")}</h2>
            <p>{visibleErrorDialogMessage}</p>
            <button
              type="button"
              className="primary-btn"
              onClick={() => {
                if (indexedDbOpenRecoveryState.hasFailed() === false) {
                  if (errorDialogMessage !== null) {
                    dismissErrorDialog();
                  }
                  if (visibleErrorDialogMessage === aiImportRestartMessage) {
                    dismissAiImportRestart();
                  }
                }
              }}
              disabled={isChatActionLocked}
            >
              OK
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
