import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { track } from "../../analytics/client";
import {
  createChatControllerDebugId,
  createClientChatSessionId,
  logChatControllerDebug,
} from "./support/helpers";
import {
  chatSessionControllerReducer,
  createInitialChatSessionControllerBootstrap,
  selectChatConfig,
  selectChatSessionComposerAction,
  selectIsAssistantRunActive,
} from "./state/state";
import { isChatRunActive } from "./state/runState";
import { getLatestLocalUserMessage, isChatSessionStale } from "./lifecycle/freshness";
import type {
  ChatSessionController,
  SendChatMessageParams,
  SendChatMessageResult,
  UseChatSessionControllerParams,
} from "./support/types";
import {
  loadChatSessionWarmStartSnapshot,
  readChatSessionWarmStartGeneration,
  refreshChatSessionWarmStartActivity,
  storeChatSessionWarmStartSnapshot,
} from "./lifecycle/warmStart";
import { checkoutChatDraftScope, readCheckoutChatDraft } from "../composer/drafts/chatDraftStorage";
import { readCatalogChatHandoff, readCheckoutChatTransfer } from "../handoff/catalogChatHandoff";
import { useChatHistory } from "../history/useChatHistory";
import { useChatAiUsage } from "./aiUsage/useAiUsage";
import { useChatSessionActions } from "./actions/useActions";
import { useChatSessionHydrationLifecycle } from "./lifecycle/useHydrationLifecycle";
import { useChatSessionSnapshotSync } from "./snapshotSync/useSnapshotSync";

export type {
  ChatSessionController,
  SendChatMessageParams,
  SendChatMessageResult,
  UseChatSessionControllerParams,
} from "./support/types";

export function useChatSessionController(
  params: UseChatSessionControllerParams,
): ChatSessionController {
  const {
    indexedDbOpenRecoveryState,
    workspaceId,
    accountId,
    uploadAccount,
    isRemoteReady,
    uiLocale,
    onToolRunPostSyncRequested,
    onPossibleCardAddition,
    uiMessages,
  } = params;
  const controllerIdRef = useRef<string>(createChatControllerDebugId());
  const controllerId = controllerIdRef.current;
  const checkoutUserId = isRemoteReady && uploadAccount?.auth.kind === "registered" ? uploadAccount.userId : null;
  const checkoutScope = checkoutUserId !== null && workspaceId !== null ? checkoutChatDraftScope(checkoutUserId, workspaceId) : null;
  // Only an existing handoff needs hydration on an account change within the same workspace.
  // Later arrivals are handled by the open editor under the handoff lock.
  const checkoutOwner = useMemo(() => {
    if (checkoutScope === null || checkoutUserId === null || workspaceId === null) return null;
    return readCheckoutChatDraft(checkoutScope) !== null || readCheckoutChatTransfer(checkoutUserId, workspaceId) !== null
      ? checkoutScope : null;
  }, [checkoutScope, checkoutUserId, workspaceId]);
  const initialWarmStartSnapshotRef = useRef<ReturnType<typeof loadChatSessionWarmStartSnapshot>>(null);
  const didLoadInitialWarmStartSnapshotRef = useRef<boolean>(false);
  if (didLoadInitialWarmStartSnapshotRef.current === false) {
    didLoadInitialWarmStartSnapshotRef.current = true;
    initialWarmStartSnapshotRef.current = indexedDbOpenRecoveryState.hasFailed()
      ? null
      : loadChatSessionWarmStartSnapshot(workspaceId, readCheckoutChatDraft(checkoutOwner)?.sessionId);
  }
  const initialWarmStartSnapshot = initialWarmStartSnapshotRef.current;
  const catalogHandoff = readCatalogChatHandoff();
  const shouldRecoverCheckoutChat = checkoutUserId !== null && workspaceId !== null
    && readCheckoutChatTransfer(checkoutUserId, workspaceId) !== null && readCheckoutChatDraft(checkoutScope) === null;
  const shouldRecoverCurrentCatalogChat = catalogHandoff?.topic != null || catalogHandoff?.transfer?.destinationWorkspaceId != null
    || shouldRecoverCheckoutChat;
  const initialWarmStartSnapshotIsStale = initialWarmStartSnapshot !== null
    && !shouldRecoverCurrentCatalogChat && !initialWarmStartSnapshot.pendingToolRunPostSync
    && isChatSessionStale(initialWarmStartSnapshot.latestUserMessageTimestamp, Date.now())
    && readCheckoutChatDraft(checkoutOwner) === null;
  const initialFreshSessionIdRef = useRef<string>(createClientChatSessionId());
  const initialFreshSessionId = initialFreshSessionIdRef.current;
  const bootstrapRef = useRef(createInitialChatSessionControllerBootstrap(
    workspaceId,
    initialWarmStartSnapshot,
    initialWarmStartSnapshotIsStale,
    initialFreshSessionId,
  ));
  const bootstrap = bootstrapRef.current;
  const [state, dispatch] = useReducer(chatSessionControllerReducer, bootstrap.initialState);
  const history = useChatHistory(bootstrap.initialMessages);
  const { aiUsage, aiUsageLoadStatus, readHeldAiUsage, refreshAiUsageInBackground } = useChatAiUsage({
    indexedDbOpenRecoveryState,
    workspaceId,
    isRemoteReady,
  });
  const snapshotSync = useChatSessionSnapshotSync({
    indexedDbOpenRecoveryState,
    controllerId,
    workspaceId,
    accountId,
    isRemoteReady,
    shouldRecoverCurrentCatalogChat,
    uiMessages,
    state,
    dispatch,
    history,
    onToolRunPostSyncRequested,
    onPossibleCardAddition,
    initialLastSnapshotUpdatedAt: initialWarmStartSnapshot !== null && initialWarmStartSnapshotIsStale === false
      ? initialWarmStartSnapshot.updatedAt
      : null,
    initialServerSessionId: initialWarmStartSnapshot !== null
      && initialWarmStartSnapshotIsStale === false
      && initialWarmStartSnapshot.isSessionOnServer
      ? initialWarmStartSnapshot.sessionId
      : null,
  });
  const actions = useChatSessionActions({
    indexedDbOpenRecoveryState,
    workspaceId,
    accountId,
    uploadAccount,
    isRemoteReady,
    uiLocale,
    uiMessages,
    state,
    dispatch,
    history,
    snapshotSync,
    readHeldAiUsage,
    refreshAiUsageInBackground,
  });

  useChatSessionHydrationLifecycle({
    indexedDbOpenRecoveryState,
    workspaceId,
    isRemoteReady,
    shouldRecoverCurrentCatalogChat,
    shouldRecoverCheckoutChat,
    checkoutOwner,
    uiLocale,
    uiMessages,
    state,
    dispatch,
    history,
    snapshotSync,
    initialWarmStartSnapshot,
    initialFreshSessionId,
    initialShouldBootstrapFreshLocalSession: bootstrap.shouldBootstrapFreshLocalSession,
    ensureRemoteSessionForHydration: actions.ensureRemoteSessionForHydration,
    ensureFreshSessionInBackground: actions.ensureFreshSessionInBackground,
    ensureFreshSessionWithRefreshError: actions.ensureFreshSessionWithRefreshError,
    getFreshSessionRequestSequence: actions.getFreshSessionRequestSequence,
  });

  useEffect(() => {
    logChatControllerDebug(controllerId, "controller_mounted", {
      workspaceId,
      isRemoteReady,
      currentSessionId: state.currentSessionId,
      isHistoryLoaded: state.isHistoryLoaded,
    });
  }, []);

  const previousRunStateRef = useRef(state.runState);
  useEffect(() => {
    const previousRunState = previousRunStateRef.current;
    previousRunStateRef.current = state.runState;
    if (isChatRunActive(previousRunState) && isChatRunActive(state.runState) === false) {
      refreshAiUsageInBackground();
    }
  }, [refreshAiUsageInBackground, state.runState]);

  const selectedHistorySessionId = snapshotSync.getSelectedHistorySessionId();
  const latestUser = selectedHistorySessionId !== null
    && selectedHistorySessionId === state.currentSessionId
    && selectedHistorySessionId === actions.getDefaultConversationSessionId()
    ? getLatestLocalUserMessage(history.messages) : null;
  const historyActivity = latestUser !== null && (latestUser.cursor !== null || latestUser.itemId !== null)
    ? latestUser.timestamp : null;
  const { currentSessionIdRef } = snapshotSync.runtimeRefs;
  useEffect(() => {
    if (indexedDbOpenRecoveryState.hasFailed() || workspaceId === null || selectedHistorySessionId === null
      || selectedHistorySessionId !== currentSessionIdRef.current || !state.isHistoryLoaded || historyActivity === null) {
      return;
    }

    void refreshChatSessionWarmStartActivity(workspaceId, selectedHistorySessionId, historyActivity);
  }, [currentSessionIdRef, historyActivity, indexedDbOpenRecoveryState, selectedHistorySessionId, state.isHistoryLoaded, workspaceId]);

  const warmStartGeneration = useMemo(() => readChatSessionWarmStartGeneration(), [accountId]);
  const warmStartScopeRef = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    warmStartScopeRef.current = Symbol();
    return () => { warmStartScopeRef.current = null; };
  }, [accountId, workspaceId]);

  const persistWarmStartSnapshot = useEffectEvent((): void => {
    const scope = warmStartScopeRef.current;
    if (
      scope === null
      || accountId === null
      || indexedDbOpenRecoveryState.hasFailed()
      || workspaceId === null
      || state.currentSessionId === null
      || snapshotSync.getSelectedHistorySessionId() !== null
      || state.currentSessionId !== snapshotSync.runtimeRefs.currentSessionIdRef.current
      || state.isHistoryLoaded === false
    ) {
      return;
    }

    const sessionId = state.currentSessionId;
    void storeChatSessionWarmStartSnapshot(
      workspaceId,
      {
        sessionId,
        conversationScopeId: sessionId,
        conversation: {
          updatedAt: snapshotSync.runtimeRefs.lastSnapshotUpdatedAtRef.current ?? Date.now(),
          mainContentInvalidationVersion: state.mainContentInvalidationVersion,
          messages: history.messages,
        },
        composerSuggestions: [],
        chatConfig: state.chatConfig,
        activeRun: null,
        // Custom instructions stay in memory only.
        customInstructions: null,
      },
      state.pendingToolRunPostSync,
      snapshotSync.runtimeRefs.serverSessionIdRef.current === sessionId,
      () => warmStartScopeRef.current === scope && currentSessionIdRef.current === sessionId
        && !indexedDbOpenRecoveryState.hasFailed()
        && readChatSessionWarmStartGeneration() === warmStartGeneration,
    ).catch((error: unknown) => {
      console.error("Could not save chat warm start snapshot", { workspaceId, sessionId, error });
    });
  });

  useEffect(() => {
    persistWarmStartSnapshot();
  }, [
    accountId,
    history.messages,
    persistWarmStartSnapshot,
    state.chatConfig,
    state.currentSessionId,
    state.isHistoryLoaded,
    state.mainContentInvalidationVersion,
    state.pendingToolRunPostSync,
    workspaceId,
  ]);

  const dismissErrorDialog = useCallback((): void => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    dispatch({ type: "error_dismissed" });
  }, [indexedDbOpenRecoveryState]);

  const acceptServerSessionId = useCallback((sessionId: string | null): void => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    dispatch({
      type: "accept_server_session_id",
      sessionId,
    });
  }, [indexedDbOpenRecoveryState]);

  const sendMessage = useCallback(async (
    sendParams: SendChatMessageParams,
  ): Promise<SendChatMessageResult> => {
    indexedDbOpenRecoveryState.throwIfFailed();
    const result = await actions.sendMessage(sendParams);
    indexedDbOpenRecoveryState.throwIfFailed();
    return result;
  }, [actions, indexedDbOpenRecoveryState]);

  const ensureRemoteSession = useCallback(async (): Promise<string> => {
    indexedDbOpenRecoveryState.throwIfFailed();
    const sessionId = await actions.ensureRemoteSession();
    indexedDbOpenRecoveryState.throwIfFailed();
    return sessionId;
  }, [actions, indexedDbOpenRecoveryState]);

  const { composerSendCountRef } = snapshotSync.runtimeRefs;
  const runComposerSend = useCallback(async (send: () => Promise<void>): Promise<void> => {
    composerSendCountRef.current += 1;
    try {
      await send();
    } finally {
      composerSendCountRef.current -= 1;
    }
  }, [composerSendCountRef]);

  const stopMessage = useCallback(async (): Promise<void> => {
    indexedDbOpenRecoveryState.throwIfFailed();
    await actions.stopMessage();
    indexedDbOpenRecoveryState.throwIfFailed();
  }, [actions, indexedDbOpenRecoveryState]);

  const clearConversation = useCallback(async (): Promise<string | null> => {
    indexedDbOpenRecoveryState.throwIfFailed();
    const sessionId = actions.clearConversation(null);
    indexedDbOpenRecoveryState.throwIfFailed();
    return sessionId;
  }, [actions, indexedDbOpenRecoveryState]);

  // History selection and Back change the active session synchronously. Archive and recovery bypass these controls.
  function switchChatFromHistory(open: () => void): void {
    const { currentSessionIdRef } = snapshotSync.runtimeRefs;
    const previous = currentSessionIdRef.current;
    open();
    if (currentSessionIdRef.current !== previous) track({ name: "chat_switched", screen: "ai" });
  }

  const canStartCatalogConversation = isRemoteReady && workspaceId !== null
    && state.isHistoryLoaded && snapshotSync.isWorkspaceRunReconciled
    && !state.isStopping && !selectIsAssistantRunActive(state) && !state.pendingToolRunPostSync;

  function startCatalogConversation(prepareDraft: (sessionId: string) => void, resumeSessionId?: string): string | null {
    if (!canStartCatalogConversation || snapshotSync.isRunRecoveryPending()
      || snapshotSync.hasPendingToolRunPostSync() || composerSendCountRef.current > 0) return null;
    indexedDbOpenRecoveryState.throwIfFailed();
    return actions.clearConversation(prepareDraft, resumeSessionId);
  }

  return {
    messages: history.messages,
    runState: state.runState,
    isHistoryLoaded: state.isHistoryLoaded,
    hasHistoryLoadFailed: state.hasHistoryLoadFailed,
    isHistorySessionSelected: selectedHistorySessionId !== null,
    isAssistantRunActive: selectIsAssistantRunActive(state),
    isLiveStreamConnected: snapshotSync.isLiveStreamConnected,
    isStopping: state.isStopping,
    currentSessionId: state.currentSessionId,
    mainContentInvalidationVersion: state.mainContentInvalidationVersion,
    chatConfig: selectChatConfig(state),
    composerSuggestions: state.composerSuggestions,
    composerAction: selectChatSessionComposerAction(state),
    composerNotice: state.composerNotice,
    errorDialogMessage: state.errorDialogMessage,
    aiUsage,
    aiUsageLoadStatus,
    refreshAiUsage: refreshAiUsageInBackground,
    dismissErrorDialog,
    acceptServerSessionId,
    ensureRemoteSession,
    runComposerSend,
    sendMessage,
    stopMessage,
    canStartCatalogConversation,
    startCatalogConversation,
    clearConversation,
    openHistorySession: (sessionId) => switchChatFromHistory(() => actions.openHistorySession(sessionId)),
    retryOpenConversation: actions.retryOpenConversation,
    canReturnToDefaultConversation: actions.canReturnToDefaultConversation,
    returnToDefaultConversation: () => switchChatFromHistory(actions.returnToDefaultConversation),
    isCurrentSessionStartPending: actions.isCurrentSessionStartPending,
    isCurrentSessionArchiving: actions.isCurrentSessionArchiving,
    archivedSessionIds: actions.archivedSessionIds,
    archiveConversation: actions.archiveConversation,
  };
}
