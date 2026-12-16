import { useEffect, useEffectEvent, useReducer, useRef, useSyncExternalStore } from "react";
import { ApiError, ApiNetworkError, isAuthRedirectError } from "../../api";
import { markIndexedDbOpenRecoveryFailureAndCheckActive } from "../../appError/AppErrorContext";
import { loadReviewTiming, type ReviewTimingState } from "../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { readEntitlementIdentityGeneration, subscribeToEntitlement } from "../../premium/entitlementStore";
import { reviewTimingRead } from "../../types/account";
import { getErrorMessage } from "../domain";
import { useWorkspaceActions } from "./actions/useWorkspaceActions";
import { useWorkspaceActivation } from "./activation/useWorkspaceActivation";
import { useWorkspaceLifecycle } from "./lifecycle/useWorkspaceLifecycle";
import {
  consumeReviewTimingRejection,
  deliverReviewTimingPreferences,
  reconcileReviewTiming,
  type ReviewTimingRejection,
  subscribeToReviewTimingChanges,
} from "./reviewTimingPreferences";
import type {
  UseWorkspaceSessionParams,
  WorkspaceSession,
} from "./workspaceSessionTypes";

function useReviewTimingPreferenceSync(params: UseWorkspaceSessionParams, initialize: () => Promise<void>): void {
  const { session, sessionLoadState, sessionVerificationState, cloudSettings,
    setSession, setErrorMessage, indexedDbOpenRecoveryState, t } = params;
  const userId = session?.userId ?? null;
  const guest = session?.browserGuestCapabilities?.isGuest === true;
  const installationId = cloudSettings?.linkedUserId === userId ? cloudSettings.installationId : null;
  const verified = sessionVerificationState === "verified";
  const generation = useSyncExternalStore(subscribeToEntitlement, readEntitlementIdentityGeneration);
  const read = session?.preferences[reviewTimingRead];
  // A peer reset can leave the same session marked verified until its next successful /me.
  const initialOwner = useRef({ userId, generation });
  const verifiedOwner = verified && (read?.generation === generation || initialOwner.current.generation === generation
    || initialOwner.current.userId !== userId);
  const retry = useRef<(() => void) | null>(null);
  const reconcile = useRef<(() => void) | null>(null);
  const [reconnect, onReconnect] = useReducer((version: number) => version + 1, 0);
  const handledReconnect = useRef(0);
  const reportRejection = useEffectEvent(() => {
    setErrorMessage(`${t("settingsHome.title")} — ${t("app.syncFailed")}`);
  });

  useEffect(() => {
    window.addEventListener("online", onReconnect);
    return () => window.removeEventListener("online", onReconnect);
  }, []);

  useEffect(() => {
    if (initialOwner.current.userId !== userId) initialOwner.current = { userId, generation };
    if (verified && sessionLoadState === "ready") handledReconnect.current = reconnect;
    if (reconnect === handledReconnect.current || (sessionLoadState !== "error" && sessionLoadState !== "guest_recovery")) return;
    let active = true;
    void loadReviewTiming().then(async (state) => {
      if (!active || state?.pendingReviewTiming === undefined || (userId !== null && state.userId !== userId)
        || (installationId !== null && state.installationId !== installationId)) return;
      handledReconnect.current = reconnect;
      await initialize();
    }).catch((error: unknown) => {
      if (!active || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
      setErrorMessage(getErrorMessage(error));
    });
    return () => { active = false; };
  }, [generation, indexedDbOpenRecoveryState, initialize, installationId, reconnect, sessionLoadState, setErrorMessage, userId, verified]);

  useEffect(() => {
    if (userId === null || sessionLoadState !== "ready" || indexedDbOpenRecoveryState.hasFailed()) return;
    const controller = new AbortController();
    const unsubscribe = subscribeToEntitlement(() => {
      if (generation !== readEntitlementIdentityGeneration()) controller.abort();
    });
    const isCurrent = (): boolean => !controller.signal.aborted && !indexedDbOpenRecoveryState.hasFailed()
      && generation === readEntitlementIdentityGeneration();
    let readVersion = 0;
    const publish = (state: ReviewTimingState): void => {
      readVersion += 1;
      setSession((previous) => !isCurrent() || previous?.userId !== userId ? previous
        : reconcileReviewTiming(previous, state));
    };
    const report = (error: unknown): void => {
      if (!isCurrent() || isAuthRedirectError(error)) return;
      indexedDbOpenRecoveryState.markFailed(error);
      if (!isCurrent()) return;
      if (error instanceof ApiNetworkError || (error instanceof ApiError
        && (error.statusCode === 408 || error.statusCode === 429 || error.statusCode >= 500))) {
        console.warn("Review timing preferences remain queued for sync", { userId, error });
        return;
      }
      captureAppOperationError(error, { feature: "settings", operation: "account_preferences_update",
        userId, workspaceId: null, installationId, entityId: null });
      setErrorMessage(getErrorMessage(error));
    };

    let delivering = false;
    let requested = false;
    const flush = (): void => {
      if (!isCurrent() || !verifiedOwner || installationId === null || !navigator.onLine) return;
      if (delivering) {
        requested = true;
        return;
      }
      delivering = true;
      void deliverReviewTimingPreferences({ userId, installationId }, guest, controller.signal, publish)
        .catch(report).finally(() => {
          delivering = false;
          if (requested) {
            requested = false;
            flush();
          }
        });
    };
    const refresh = (notice: ReviewTimingRejection | null): void => {
      const version = ++readVersion;
      void loadReviewTiming().then((state) => {
        if (!isCurrent()) return;
        // A warm start may precede the publication of verified cloud settings.
        const owned = state?.userId === userId && (installationId === null || state.installationId === installationId);
        if (owned && notice !== null && consumeReviewTimingRejection(state, notice)) reportRejection();
        if (version === readVersion) publish(owned ? state : {});
      }).catch(report);
    };
    const unsubscribeChanges = subscribeToReviewTimingChanges(userId, refresh);
    retry.current = flush;
    reconcile.current = () => refresh(null);
    return () => {
      controller.abort();
      unsubscribe();
      unsubscribeChanges();
      retry.current = null;
      reconcile.current = null;
    };
  }, [generation, guest, indexedDbOpenRecoveryState, installationId, sessionLoadState, setErrorMessage, setSession,
    userId, verified, verifiedOwner]);

  useEffect(() => {
    reconcile.current?.();
  }, [generation, guest, installationId, read, reconnect, sessionLoadState, userId, verified, verifiedOwner]);

  const pending = session?.preferences.pendingReviewTiming;
  useEffect(() => {
    if (pending !== undefined) retry.current?.();
  }, [generation, guest, installationId, pending, read, reconnect, sessionLoadState, userId, verifiedOwner]);
}

export function useWorkspaceSession(params: UseWorkspaceSessionParams): WorkspaceSession {
  const activation = useWorkspaceActivation(params);
  const { initialize } = useWorkspaceLifecycle({
    ...params,
    resolveInitialWorkspace: activation.resolveInitialWorkspace,
    clearConfirmedUserScopedState: activation.clearConfirmedUserScopedState,
  });
  useReviewTimingPreferenceSync(params, initialize);
  const actions = useWorkspaceActions({
    ...params,
    activateWorkspace: activation.activateWorkspace,
  });

  return {
    initialize,
    chooseWorkspace: actions.chooseWorkspace,
    createWorkspace: actions.createWorkspace,
    renameWorkspace: actions.renameWorkspace,
    deleteWorkspace: actions.deleteWorkspace,
    loadWorkspaceResetProgressPreview: actions.loadWorkspaceResetProgressPreview,
    resetWorkspaceProgress: actions.resetWorkspaceProgress,
  };
}
