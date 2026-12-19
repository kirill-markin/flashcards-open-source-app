import { useCallback, useEffect, useEffectEvent, useRef, type Dispatch } from "react";
import { BrowserGuestSessionInvalidatedError } from "../../../api/transport/transport";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../../appError/AppErrorContext";
import type { Locale } from "../../../i18n/types";
import { loadStoredChatConfig } from "../support/config";
import type {
  ChatSessionControllerAction,
  ChatSessionControllerState,
} from "../state/state";
import {
  createClientChatSessionId,
  resolveInitialHydrationSessionId,
  toErrorMessage,
} from "../support/helpers";
import { isChatSessionStale } from "./freshness";
import type { ChatSessionSnapshotSync } from "../snapshotSync/useSnapshotSync";
import {
  loadChatSessionWarmStartSnapshot,
  type WarmStartChatSessionSnapshot,
} from "./warmStart";
import { loadChatDraftWorkspaceState, readCheckoutChatDraft } from "../../composer/drafts/chatDraftStorage";
import type { ChatHistoryState } from "../../history/useChatHistory";
import type { ChatSessionControllerUiMessages } from "../support/types";

type UseChatSessionHydrationLifecycleParams = Readonly<{
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  workspaceId: string | null;
  isRemoteReady: boolean;
  shouldRecoverCurrentCatalogChat: boolean;
  shouldRecoverCheckoutChat: boolean;
  checkoutOwner: string | null;
  uiLocale: Locale;
  uiMessages: ChatSessionControllerUiMessages;
  state: ChatSessionControllerState;
  dispatch: Dispatch<ChatSessionControllerAction>;
  history: ChatHistoryState;
  snapshotSync: ChatSessionSnapshotSync;
  initialWarmStartSnapshot: WarmStartChatSessionSnapshot | null;
  initialFreshSessionId: string;
  initialShouldBootstrapFreshLocalSession: boolean;
  ensureRemoteSessionForHydration: () => Promise<string>;
  ensureFreshSessionInBackground: (sessionId: string, requestSequence: number) => void;
  ensureFreshSessionWithRefreshError: (sessionId: string, requestSequence: number) => void;
  getFreshSessionRequestSequence: () => number;
}>;

export function useChatSessionHydrationLifecycle(
  params: UseChatSessionHydrationLifecycleParams,
): void {
  const {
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
    initialShouldBootstrapFreshLocalSession,
    ensureRemoteSessionForHydration,
    ensureFreshSessionInBackground,
    ensureFreshSessionWithRefreshError,
    getFreshSessionRequestSequence,
  } = params;
  const { replaceMessages } = history;
  const {
    canRequestLatestSession,
    detachLiveStream,
    getSelectedHistorySessionId,
    invalidatePendingSnapshotRequests,
    isDocumentVisibleRef,
    loadAndApplyLatestSnapshot,
    loadAndApplySnapshot,
    loadOpenedConversation,
    resetSnapshotTracking,
    restoreToolRunPostSync,
    runtimeRefs,
    startSnapshotLiveStream,
  } = snapshotSync;
  const hydratedWorkspaceIdRef = useRef<string | null>(initialWarmStartSnapshot?.workspaceId ?? null);
  const hydratedUiLocaleRef = useRef<Locale | null>(workspaceId === null ? null : uiLocale);
  const shouldBootstrapFreshLocalSessionRef = useRef<boolean>(initialShouldBootstrapFreshLocalSession);

  const applyWarmStartSnapshot = useCallback((nextWorkspaceId: string, checkoutSessionId: string | null): boolean => {
    const warmStartSnapshot = loadChatSessionWarmStartSnapshot(nextWorkspaceId, checkoutSessionId);
    if (warmStartSnapshot === null
      || (isRemoteReady && checkoutSessionId === null && !shouldRecoverCurrentCatalogChat && !warmStartSnapshot.pendingToolRunPostSync)) {
      return false;
    }

    if (checkoutSessionId === null && !shouldRecoverCurrentCatalogChat && !warmStartSnapshot.pendingToolRunPostSync
      && isChatSessionStale(warmStartSnapshot.latestUserMessageTimestamp, Date.now())) {
      const nextSessionId = createClientChatSessionId();
      detachLiveStream(null, null);
      replaceMessages([]);
      dispatch({
        type: "warm_start_stale",
        sessionId: nextSessionId,
        chatConfig: loadStoredChatConfig(),
      });
      resetSnapshotTracking(null);
      restoreToolRunPostSync(false);
      runtimeRefs.currentSessionIdRef.current = nextSessionId;
      runtimeRefs.runStateRef.current = "idle";
      runtimeRefs.serverSessionIdRef.current = null;
      hydratedWorkspaceIdRef.current = nextWorkspaceId;
      hydratedUiLocaleRef.current = uiLocale;
      shouldBootstrapFreshLocalSessionRef.current = true;
      return true;
    }

    detachLiveStream(null, null);
    replaceMessages(warmStartSnapshot.messages);
    dispatch({
      type: "warm_start_applied",
      sessionId: warmStartSnapshot.sessionId,
      mainContentInvalidationVersion: warmStartSnapshot.mainContentInvalidationVersion,
      chatConfig: warmStartSnapshot.chatConfig,
      pendingToolRunPostSync: warmStartSnapshot.pendingToolRunPostSync,
    });
    resetSnapshotTracking(warmStartSnapshot.updatedAt);
    restoreToolRunPostSync(warmStartSnapshot.pendingToolRunPostSync);
    runtimeRefs.currentSessionIdRef.current = warmStartSnapshot.sessionId;
    runtimeRefs.runStateRef.current = "idle";
    runtimeRefs.serverSessionIdRef.current = warmStartSnapshot.isSessionOnServer ? warmStartSnapshot.sessionId : null;
    hydratedWorkspaceIdRef.current = nextWorkspaceId;
    hydratedUiLocaleRef.current = uiLocale;
    return true;
  }, [detachLiveStream, dispatch, isRemoteReady, replaceMessages, resetSnapshotTracking, restoreToolRunPostSync, runtimeRefs, shouldRecoverCurrentCatalogChat, uiLocale]);

  const runHydrationLifecycle = useEffectEvent((isDisposedRef: { current: boolean }): void => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    // Verification can follow a stale bootstrap. Keep anything typed into that fresh editor.
    const checkoutSessionId = readCheckoutChatDraft(checkoutOwner)?.sessionId ?? null;
    const currentSessionId = runtimeRefs.currentSessionIdRef.current;
    const resumeCheckout = isRemoteReady && (shouldRecoverCheckoutChat || checkoutSessionId !== null)
      && (shouldBootstrapFreshLocalSessionRef.current || currentSessionId === null
        || (checkoutSessionId !== null && currentSessionId !== checkoutSessionId && hydratedUiLocaleRef.current === uiLocale
          && !state.pendingToolRunPostSync && runtimeRefs.runStateRef.current === "idle" && runtimeRefs.composerSendCountRef.current === 0));
    const keepFreshDraft = resumeCheckout && currentSessionId !== null && loadChatDraftWorkspaceState(workspaceId)[currentSessionId] !== undefined;
    if (resumeCheckout) shouldBootstrapFreshLocalSessionRef.current = false;
    const isWorkspaceTransition = hydratedWorkspaceIdRef.current !== workspaceId || (resumeCheckout && !keepFreshDraft);
    const isLocaleTransition = isWorkspaceTransition === false
      && workspaceId !== null
      && hydratedUiLocaleRef.current !== uiLocale;
    const selectedSessionId = getSelectedHistorySessionId();
    if (selectedSessionId !== null) {
      hydratedUiLocaleRef.current = uiLocale;
      if (!isLocaleTransition) void loadOpenedConversation(selectedSessionId, null);
      return;
    }

    if (workspaceId === null) {
      invalidatePendingSnapshotRequests();
      detachLiveStream(null, null);
      replaceMessages([]);
      resetSnapshotTracking(null);
      restoreToolRunPostSync(false);
      runtimeRefs.currentWorkspaceIdRef.current = null;
      runtimeRefs.currentSessionIdRef.current = null;
      dispatch({ type: "workspace_cleared" });
      hydratedWorkspaceIdRef.current = null;
      hydratedUiLocaleRef.current = null;
      return;
    }

    if (isWorkspaceTransition) {
      shouldBootstrapFreshLocalSessionRef.current = false;
    }

    if (isLocaleTransition && (!shouldRecoverCurrentCatalogChat || snapshotSync.isWorkspaceRunReconciled)) {
      hydratedUiLocaleRef.current = uiLocale;
      const currentSessionId = runtimeRefs.currentSessionIdRef.current ?? initialFreshSessionId;
      const shouldRefreshIdleFreshSession = state.isHistoryLoaded
        && !state.pendingToolRunPostSync
        && runtimeRefs.messagesRef.current.length === 0
        && runtimeRefs.runStateRef.current === "idle";

      if (shouldRefreshIdleFreshSession === false) {
        return;
      }

      invalidatePendingSnapshotRequests();
      dispatch({
        type: "fresh_session_requested",
        sessionId: currentSessionId,
        chatConfig: loadStoredChatConfig(),
      });
      if (isRemoteReady) {
        ensureFreshSessionWithRefreshError(currentSessionId, getFreshSessionRequestSequence());
      }
      return;
    }

    if (shouldBootstrapFreshLocalSessionRef.current) {
      invalidatePendingSnapshotRequests();
      hydratedWorkspaceIdRef.current = workspaceId;
      hydratedUiLocaleRef.current = uiLocale;
      if (isRemoteReady === false) {
        return;
      }

      shouldBootstrapFreshLocalSessionRef.current = false;
      ensureFreshSessionInBackground(
        runtimeRefs.currentSessionIdRef.current ?? initialFreshSessionId,
        0,
      );
      dispatch({
        type: "set_history_loaded",
        isHistoryLoaded: true,
      });
      return;
    }

    if (isWorkspaceTransition && !applyWarmStartSnapshot(workspaceId, checkoutSessionId)) {
      detachLiveStream(null, null);
      replaceMessages([]);
      resetSnapshotTracking(null);
      restoreToolRunPostSync(false);
      runtimeRefs.currentWorkspaceIdRef.current = workspaceId;
      runtimeRefs.currentSessionIdRef.current = null;
      runtimeRefs.runStateRef.current = "idle";
      runtimeRefs.serverSessionIdRef.current = null;
      dispatch({ type: "workspace_hydration_started" });
      hydratedWorkspaceIdRef.current = workspaceId;
      hydratedUiLocaleRef.current = uiLocale;
    }

    if (!isRemoteReady) {
      invalidatePendingSnapshotRequests();
      return;
    }

    const initialHydrationSessionId = resolveInitialHydrationSessionId(workspaceId, runtimeRefs.currentSessionIdRef.current) ?? null;
    const requestSequence = getFreshSessionRequestSequence();
    void (async (): Promise<void> => {
      try {
        let snapshot;
        const shouldRecoverLatestCatalogSession = shouldRecoverCurrentCatalogChat && !keepFreshDraft
          && runtimeRefs.runStateRef.current !== "running"
          && runtimeRefs.composerSendCountRef.current === 0;
        if (shouldRecoverLatestCatalogSession) {
          snapshot = await loadAndApplyLatestSnapshot(initialHydrationSessionId, "catalog_hydration", null);
        } else {
          const ensuredSessionId = initialHydrationSessionId ?? await ensureRemoteSessionForHydration();
          if (isDisposedRef.current || indexedDbOpenRecoveryState.hasFailed() || requestSequence !== getFreshSessionRequestSequence()) return;
          snapshot = canRequestLatestSession(ensuredSessionId)
            ? await loadAndApplyLatestSnapshot(ensuredSessionId, "initial_hydration", null)
            : await loadAndApplySnapshot(ensuredSessionId, true, "initial_hydration", null);
        }
        if (indexedDbOpenRecoveryState.hasFailed() || isDisposedRef.current || snapshot === null) {
          return;
        }

        hydratedWorkspaceIdRef.current = workspaceId;
        hydratedUiLocaleRef.current = uiLocale;
        if (snapshot.activeRun !== null && isDocumentVisibleRef.current) {
          startSnapshotLiveStream(snapshot, null);
        }
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return;
        }

        if (isDisposedRef.current || requestSequence !== getFreshSessionRequestSequence()
          || error instanceof BrowserGuestSessionInvalidatedError) {
          return;
        }

        if (isWorkspaceTransition && runtimeRefs.messagesRef.current.length === 0) {
          replaceMessages([]);
        }

        dispatch({
          type: "error_shown",
          message: `${uiMessages.refreshFailedPrefix} ${toErrorMessage(error, uiMessages.errorFallbacks)}`,
        });
      } finally {
        if (!isDisposedRef.current && !indexedDbOpenRecoveryState.hasFailed()
          && requestSequence === getFreshSessionRequestSequence()) {
          dispatch({
            type: "set_history_loaded",
            isHistoryLoaded: true,
          });
        }
      }
    })();
  });

  useEffect(() => {
    const isDisposedRef = { current: false };
    runHydrationLifecycle(isDisposedRef);
    return () => {
      isDisposedRef.current = true;
    };
  }, [checkoutOwner, isRemoteReady, uiLocale, workspaceId]);

  useEffect(() => {
    if (indexedDbOpenRecoveryState.hasFailed() || state.isHistoryLoaded) {
      return;
    }

    if (workspaceId === null) {
      dispatch({
        type: "set_history_loaded",
        isHistoryLoaded: true,
      });
    }
  }, [dispatch, indexedDbOpenRecoveryState, state.isHistoryLoaded, workspaceId]);
}
