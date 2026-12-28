import { bindCatalogChatHandoffOwner, carryCatalogChatHandoffThroughGuestConversion } from "../../../chat/handoff/catalogChatHandoff";
import { retireEntryWorkspaceAddress } from "../activation/workspaceActivationHelpers";
import { installConvertedGuestCache } from "../guest/browserGuestConversion";
import { requireWorkspaceMediaUploadsCompleted } from "../../../localDb/mediaTransfers";
import { isBrowserGuestSessionVerified, loadVerifiedRegisteredBrowserSession, pauseBrowserGuestSession, subscribeToBrowserGuestVerification } from "../../../api/transport/transport";
import { GuestConversionRequiredError, loadBrowserProductSession, loadCachedBrowserGuestOwner, readBrowserGuestVerificationGeneration, requireBrowserGuestVerificationGeneration, restoreBrowserGuestSessionAfterCleanup } from "../guest/browserGuestSession";
import { invalidateBrowserGuestOwnership, readBrowserGuestState, readPendingGuestConversion, runWithBrowserGuestLock, subscribeToBrowserGuestChanges } from "../guest/browserGuestStorage";
import { readBrowserSignInInformationGeneration } from "../../../api/browserHints";
import { clearAcceptedSignIn, markSessionAcceptedTracked, readAcceptedSignIn, readStoredAcceptedSignIn } from "../acceptedSignIn";
import { readPendingConnection, storePendingConnection } from "../../../screens/settings/account/accountConnectionPending";
import { getAppConfig } from "../../../config";
import { projectSessionToLocalOwner } from "../../../api/transport/sessionIdentity";
import { parseReviewTimingUpdate } from "../../../apiContracts/account";
import { reviewTimingFields, reviewTimingRead, type AccountPreferences } from "../../../types/account";
import { beginAccountPreferenceRead, mergeRefreshedSessionPreferences, readCardAdditionPreferences } from "../accentColorWrite";
import type { BeginCardAdditionPreferenceRead } from "../firstCardAdditionOnboarding";
import { clearEntitlementState, readEntitlementIdentityGeneration, setEntitlementIdentity } from "../../../premium/entitlementStore";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  buildLogoutLocalUrl,
  isAuthRedirectError,
  listWorkspaces,
  revalidateSession as revalidateSessionRequest,
} from "../../../api";
import {
  clearBrowserReauthRequired,
  hasAccountDeletedMarker,
  isAccountDeletionPending,
  isAccountDeletionServerConfirmed,
  isBrowserReauthRequired,
  markAccountDeletionServerConfirmed,
  removeAccountDeletedMarker,
  runWithAccountDeletionLock,
  setAccountDeletionPending,
  type LocalBrowserDataCleanupReason,
} from "../../../accountDeletion";
import {
  registerAnalyticsSessionOwnerPublisher,
  setAnalyticsConfirmedOwner,
  syncAnalyticsPreferencesWithAccount,
  track,
  readAnalyticsSessionOwnerId,
} from "../../../analytics";
import { clearAnalyticsVisitorCookie, resetAnalyticsSession } from "../../../analytics/identity";
import type { IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";
import type { TranslationKey } from "../../../i18n";
import { isIndexedDbUnavailableError } from "../../../localDb/core/indexedDbAvailability";
import { loadCloudSettings, putCloudSettings, type SyncCacheOwner } from "../../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import { normalizeCaughtError, setWebObservabilityUser } from "../../../observability/webObservability";
import {
  getSyncFailureObservationCaptureState,
  isSyncFailurePresentedByCaller,
} from "../../sync/observation/syncErrorObservation";
import { findWorkspaceById, getErrorMessage } from "../../domain";
import {
  buildLinkedCloudSettings,
  buildLinkingReadyCloudSettings,
  resolveLocalDataCleanupReasonForVerifiedSession,
} from "../cloud/workspaceSessionCloud";
import { linkWebGuestIdentityInBackground } from "../guest/webGuestIdentityLink";
import {
  readStoredWebGuestSession,
  readWebGuestIdentityGeneration,
} from "../guest/webGuestSession";
import {
  createSessionAccountSwitchError,
  hasLoggedOutMarker,
  isSessionAccountSwitchError,
  removeLoggedOutMarker,
  resumeRetryCount,
  resumeRetryDelayMs,
  waitForDelay,
} from "./workspaceLifecycleHelpers";
import {
  captureWorkspaceTransitionError,
  logWorkspaceTransition,
} from "../observation/workspaceSessionObservation";
import type {
  VerifiedGuestDestination,
  WorkspaceSessionActivation,
  WorkspaceSessionSetters,
  WorkspaceSessionState,
} from "../workspaceSessionTypes";
import type { CloudSettings, SessionInfo } from "../../../types";

const sessionInitializationInvalidatedMessage = "Session changed during initialization. Retry to verify the current account.";

type UseWorkspaceLifecycleParams =
  & Readonly<{
    t: (key: TranslationKey) => string;
    beginCardAdditionPreferenceRead: BeginCardAdditionPreferenceRead;
    runSyncSilently: () => Promise<void>;
    discardAllSyncWork: (action: () => Promise<void>) => Promise<void>;
    clearConfirmedUserScopedState: (reason: LocalBrowserDataCleanupReason) => Promise<void>;
    indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  }>
  & Pick<WorkspaceSessionActivation, "resolveInitialWorkspace">
  & WorkspaceSessionState
  & WorkspaceSessionSetters;

type WorkspaceLifecycle = Readonly<{
  initialize: () => Promise<void>;
}>;

function isExpectedWorkspaceSessionApiError(error: Error): boolean {
  if (error instanceof ApiError === false) {
    return false;
  }

  switch (error.code) {
    case "WORKSPACE_NOT_FOUND":
    case "WORKSPACE_SELECTION_REQUIRED":
    case "GUEST_BROWSER_CRAWLER_REFUSED":
      return true;
  }

  return false;
}

function runLifecycleTaskInBackground(task: Promise<void>): void {
  void task.catch((): void => undefined);
}

function initialReviewTimingRead(
  { generation, startedAt }: ReturnType<typeof beginAccountPreferenceRead>,
): Pick<AccountPreferences, typeof reviewTimingRead | "reviewTimingVersions"> {
  return {
    [reviewTimingRead]: { generation, startedAt },
    reviewTimingVersions: Object.fromEntries(reviewTimingFields.map((field) => [field, startedAt])),
  };
}

function requireSessionGeneration(generation: number): void {
  if (generation !== readEntitlementIdentityGeneration()) {
    throw createSessionAccountSwitchError(sessionInitializationInvalidatedMessage);
  }
}

// Cleanup invalidates the session response that preceded it, including on an account switch.
async function restoreEntitlementIdentityAfterCleanup(userId: string): Promise<Readonly<{
  generation: number; preferences: Partial<AccountPreferences>;
}>> {
  const read = beginAccountPreferenceRead();
  const { generation } = read;
  const currentSession = await revalidateSessionRequest();
  requireSessionGeneration(generation);
  if (currentSession.userId !== userId) {
    throw createSessionAccountSwitchError("Session identity changed during entitlement restoration");
  }
  if (setEntitlementIdentity(userId, generation) === false) {
    throw createSessionAccountSwitchError(sessionInitializationInvalidatedMessage);
  }
  return { generation, preferences: {
    ...readCardAdditionPreferences(currentSession.preferences),
    ...parseReviewTimingUpdate(currentSession.preferences, "GET /me", "preferences"),
    ...initialReviewTimingRead(read),
  } };
}

function requireBrowserGuestOwnerForInitialization(session: SessionInfo, generation: number | null): void {
  requireBrowserGuestVerificationGeneration(session.userId, generation);
  const saved = readBrowserGuestState();
  if (saved?.status !== "owned" || saved.owner.userId !== session.userId
    || saved.owner.workspaceId !== session.selectedWorkspaceId || saved.owner.pending !== null) {
    throw createSessionAccountSwitchError(sessionInitializationInvalidatedMessage);
  }
}

export function useWorkspaceLifecycle(params: UseWorkspaceLifecycleParams): WorkspaceLifecycle {
  const {
    t,
    beginCardAdditionPreferenceRead,
    cloudSettings,
    sessionLoadState,
    sessionVerificationState,
    session,
    activeWorkspace,
    availableWorkspaces,
    setSessionLoadState,
    setSessionVerificationState,
    setSessionErrorMessage,
    setSessionTechnicalError,
    setSession,
    setActiveWorkspace,
    setAvailableWorkspaces,
    setErrorMessage,
    setTechnicalError,
    setCloudSettings,
    runSyncSilently,
    discardAllSyncWork,
    resolveInitialWorkspace,
    clearConfirmedUserScopedState,
    indexedDbOpenRecoveryState,
  } = params;
  // The resume chain feeds the periodic revalidate timer, so it depends on the
  // active workspace id instead of the workspace object: publishing the same
  // workspace as a new object must not tear down and restart that timer.
  const activeWorkspaceId = activeWorkspace?.workspaceId ?? null;
  // Account readiness is reported once, not again on a ready-to-ready workspace switch.
  const hasReadyWorkspace = activeWorkspaceId !== null;
  const sessionUserId = session?.userId ?? null;
  const [guestConversionPending, setGuestConversionPending] = useState(() => readPendingGuestConversion() !== null);
  const [sessionAcceptedUserId, setSessionAcceptedUserId] = useState<string | null>(null);
  // The owner whose sign-in method is reported or known absent on this page load.
  const settledSignInUserIdRef = useRef<string | null>(null);
  const initializePromiseRef = useRef<Promise<void> | null>(null);
  const initializationGenerationRef = useRef(0);
  const revalidationPromiseRef = useRef<Promise<boolean> | null>(null);
  const resumePromiseRef = useRef<Readonly<{ initializationGeneration: number; promise: Promise<void> }> | null>(null);
  const analyticsReadyRef = useRef<Readonly<{ userId: string; ready: Promise<void> }> | null>(null);

  const showCachedGuestRecovery = useCallback(async (error: Error): Promise<boolean> => {
    if (error instanceof GuestConversionRequiredError) return false;
    let owner: CloudSettings | null;
    try {
      owner = await loadCachedBrowserGuestOwner();
    } catch (recoveryError) {
      const storageError = normalizeCaughtError(recoveryError);
      indexedDbOpenRecoveryState.markFailed(storageError);
      if (indexedDbOpenRecoveryState.hasFailed()) return true;
      setSessionLoadState("error");
      setSessionErrorMessage(getErrorMessage(storageError));
      setSessionTechnicalError(storageError);
      return true;
    }
    if (owner === null) return false;
    pauseBrowserGuestSession();
    await discardAllSyncWork(async () => {
      setSession(null);
      setActiveWorkspace(null);
      setAvailableWorkspaces([]);
      setCloudSettings(owner);
      setSessionVerificationState("unverified");
      setSessionLoadState("guest_recovery");
      setSessionErrorMessage(`${t("guest.recovery")} ${getErrorMessage(error)}`);
      setSessionTechnicalError(error);
      setTechnicalError(null);
    });
    return true;
  }, [discardAllSyncWork, indexedDbOpenRecoveryState, setActiveWorkspace, setAvailableWorkspaces, setCloudSettings, setSession, setSessionErrorMessage, setSessionLoadState, setSessionTechnicalError, setSessionVerificationState, setTechnicalError, t]);

  // Session acceptance does not wait for a workspace: workspace selection is part of signing in.
  useEffect(() => {
    if ((sessionLoadState !== "ready" && sessionLoadState !== "selecting_workspace") || sessionVerificationState !== "verified"
      || session?.browserGuestCapabilities?.isGuest === true || sessionUserId === null
      || settledSignInUserIdRef.current === sessionUserId) return;
    const userId = sessionUserId;
    const generation = readEntitlementIdentityGeneration();
    const informationGeneration = readBrowserSignInInformationGeneration();
    let current = true;
    const isCurrent = (): boolean => current && !indexedDbOpenRecoveryState.hasFailed()
      && informationGeneration === readBrowserSignInInformationGeneration()
      && generation === readEntitlementIdentityGeneration() && readAnalyticsSessionOwnerId() === userId;
    void (async (): Promise<void> => {
      const preferences = analyticsReadyRef.current;
      if (preferences?.userId !== userId) return;
      await preferences.ready;
      if (!isCurrent()) return;
      const verified = await revalidateSessionRequest();
      if (!isCurrent() || verified.userId !== userId) return;
      // Stored before any later check, so a superseded run leaves the answer to the next one.
      const accepted = await readAcceptedSignIn(userId);
      if (accepted === null) {
        settledSignInUserIdRef.current = userId;
        return;
      }
      if (!isCurrent()) return;
      if (!accepted.sessionAcceptedTracked) track({ name: "auth_session_accepted", screen: "signin", method: accepted.method });
      markSessionAcceptedTracked(userId);
      setSessionAcceptedUserId(userId);
    })().catch((error: unknown): void => {
      if (isCurrent()) setErrorMessage(normalizeCaughtError(error).message);
    });
    return () => { current = false; };
  }, [indexedDbOpenRecoveryState, session?.browserGuestCapabilities?.isGuest, sessionUserId, sessionLoadState, sessionVerificationState, setErrorMessage]);

  // A guest conversion is ready only once its guest credential is retired.
  useEffect(() => {
    if (sessionLoadState !== "ready" || sessionVerificationState !== "verified" || !hasReadyWorkspace
      || session?.browserGuestCapabilities?.isGuest === true || sessionUserId === null
      || sessionAcceptedUserId !== sessionUserId || guestConversionPending
      || indexedDbOpenRecoveryState.hasFailed() || readAnalyticsSessionOwnerId() !== sessionUserId) return;
    try {
      const accepted = readStoredAcceptedSignIn();
      if (accepted?.userId !== sessionUserId || !accepted.sessionAcceptedTracked) return;
      track({ name: "auth_account_ready", screen: "signin", method: accepted.method });
      if (accepted.guestUpgradeCompleted) {
        track({ name: "auth_guest_upgrade_finished", screen: "signin", method: accepted.method, outcome: "completed" });
      }
      clearAcceptedSignIn();
      settledSignInUserIdRef.current = sessionUserId;
      // Handed off only now, so it never interrupts workspace selection.
      const suggestion = accepted.connectionSuggestion;
      if (suggestion === null || readPendingConnection(sessionUserId) !== null) return;
      storePendingConnection({ userId: sessionUserId, phase: "suggestion", suggestion: suggestion.suggestion,
        csrfToken: suggestion.suggestion, expiresAt: Date.parse(suggestion.expiresAt) });
      window.location.assign(getAppConfig().appBaseUrl + "/settings/account-status");
    } catch (error) {
      setErrorMessage(normalizeCaughtError(error).message);
    }
  }, [guestConversionPending, hasReadyWorkspace, indexedDbOpenRecoveryState, session?.browserGuestCapabilities?.isGuest, sessionAcceptedUserId, sessionUserId, sessionLoadState, sessionVerificationState, setErrorMessage]);

  useEffect(() => {
    let hadPending = readPendingGuestConversion() !== null;
    setGuestConversionPending(hadPending);
    return subscribeToBrowserGuestChanges(() => {
      const saved = readBrowserGuestState();
      const wasPending = hadPending;
      hadPending = saved?.status === "owned" && saved.owner.pending !== null;
      setGuestConversionPending(hadPending);
      if (session?.browserGuestCapabilities?.isGuest !== true) return;
      if (saved?.status === "owned" && saved.owner.pending === null && saved.owner.userId === session.userId
        && saved.owner.workspaceId === session.selectedWorkspaceId) {
        if (wasPending || isBrowserGuestSessionVerified(saved.owner.userId, saved.owner.workspaceId) === false) {
          setSessionVerificationState("unverified");
        }
        return;
      }
      setSessionVerificationState("unverified");
    });
  }, [session, setSessionVerificationState]);

  useEffect(() => {
    if (session?.browserGuestCapabilities?.isGuest === true
      && (sessionLoadState === "ready" || sessionLoadState === "guest_conversion")
      && sessionVerificationState === "unverified" && guestConversionPending === false
      && readPendingGuestConversion() === null) {
      void initializeRef.current();
    }
  }, [guestConversionPending, session, sessionLoadState, sessionVerificationState]);

  const resumeConfirmedAccountDeletion = useCallback(async function resumeConfirmedAccountDeletion(): Promise<void> {
    await runWithAccountDeletionLock(
      indexedDbOpenRecoveryState.signal,
      async (): Promise<void> => {
        indexedDbOpenRecoveryState.throwIfFailed();
        if (
          isAccountDeletionPending() === false
          || isAccountDeletionServerConfirmed() === false
        ) {
          return;
        }

        await clearConfirmedUserScopedState("account_deletion_submit");
        indexedDbOpenRecoveryState.throwIfFailed();
        window.location.href = buildLogoutLocalUrl();
        setAccountDeletionPending(false);
      },
    );
    indexedDbOpenRecoveryState.throwIfFailed();
  }, [clearConfirmedUserScopedState, indexedDbOpenRecoveryState]);

  const initializeSession = useCallback(async function initializeSession(cachedEntitlementGeneration: number): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const shouldPreserveWarmStartState = sessionLoadState === "ready"
      && sessionVerificationState === "unverified"
      && session !== null
      && activeWorkspace !== null
      && availableWorkspaces.length > 0;

    if (shouldPreserveWarmStartState === false) {
      if (sessionLoadState !== "guest_conversion") setSessionLoadState("loading");
      setActiveWorkspace(null);
      setAvailableWorkspaces([]);
    }

    // A revalidation that just finished may have cleared the cached owner's entitlement.
    setEntitlementIdentity(session?.userId ?? null, cachedEntitlementGeneration);
    setSessionVerificationState("unverified");
    setSessionErrorMessage("");
    setErrorMessage("");
    setSessionTechnicalError(null);
    setTechnicalError(null);

    // Read before any of the identity-boundary cleanup below can clear it. This is the guest
    // identity this browser measured under while signed out, and the link at the end of a verified
    // sign-in is the only thing that carries its analytics history into the account.
    //
    // The generation is captured with it, because reading early also survives the boots where that
    // cleanup fires for the worst reason there is: a confirmed account switch or an unknown reauth
    // owner, where the envelope belongs to the person who left rather than to the one signing in.
    // The link refuses to run once this number has moved on.
    const storedGuestSession = readStoredWebGuestSession();
    const storedGuestIdentityGeneration = readWebGuestIdentityGeneration();

    let finishCardAdditionRead: ReturnType<BeginCardAdditionPreferenceRead> | null = null;
    try {
      if (hasLoggedOutMarker()) {
        await clearConfirmedUserScopedState("logout_marker");
        indexedDbOpenRecoveryState.throwIfFailed();
        removeLoggedOutMarker();
      }

      if (hasAccountDeletedMarker()) {
        await clearConfirmedUserScopedState("account_deleted_marker");
        indexedDbOpenRecoveryState.throwIfFailed();
        removeAccountDeletedMarker();

        setSession(null);
        setWebObservabilityUser(null);
        setSessionLoadState("deleted");
        setSessionVerificationState("verified");
        setSessionErrorMessage(t("app.accountDeleted"));
        setSessionTechnicalError(null);
        return;
      }

      if (isAccountDeletionPending() && isAccountDeletionServerConfirmed()) {
        await resumeConfirmedAccountDeletion();
        return;
      }

      const wasBrowserReauthRequired = isBrowserReauthRequired();
      let entitlementGeneration = readEntitlementIdentityGeneration();
      const initialCloudSettings = await loadCloudSettings();
      indexedDbOpenRecoveryState.throwIfFailed();
      const initialOwner = initialCloudSettings?.linkedUserId != null
        ? { userId: initialCloudSettings.linkedUserId, installationId: initialCloudSettings.installationId } : null;
      finishCardAdditionRead = beginCardAdditionPreferenceRead(initialOwner);
      const preferenceRead = beginAccountPreferenceRead();
      let currentSession: SessionInfo;
      try {
        const verified = await loadBrowserProductSession();
        currentSession = { ...verified, preferences: { ...verified.preferences, ...initialReviewTimingRead(preferenceRead) } };
      } catch (error) {
        if (
          isAccountDeletionPending()
          && error instanceof ApiError
          && error.code === "ACCOUNT_DELETED"
        ) {
          markAccountDeletionServerConfirmed();
          // Where a deletion this browser dispatched but never saw answered is confirmed instead,
          // so the visitor identity and the session reporting under it are retired together, for
          // the reason stated at the other confirmation site
          // (`accountDeletion/AccountDeletionRecoveryGate.tsx`). The resume above is not a third
          // site: it runs on a later load of a browser that has already retired both.
          //
          // Nothing is reported here, and that is a decision rather than an omission. There is no
          // usable credential — `getSession()` has just answered `410 ACCOUNT_DELETED` — and the
          // resume two statements below runs `clearConfirmedUserScopedState`, which resets
          // analytics and discards the queue with `shouldReportDiscard`. A `signed_out` row written
          // here would therefore be destroyed before any flush could carry it, and would add one
          // more to the boundary-loss signal on every single confirmed resume, teaching that
          // observability number to read a designed outcome as a loss. The fact itself is reported
          // at the site that dispatched the deletion and drained before it.
          clearAnalyticsVisitorCookie();
          resetAnalyticsSession();
          indexedDbOpenRecoveryState.throwIfFailed();
          await resumeConfirmedAccountDeletion();
          return;
        }

        indexedDbOpenRecoveryState.throwIfFailed();
        throw error;
      }
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      let guestVerificationGeneration = readBrowserGuestVerificationGeneration(currentSession.userId);
      let persistedCloudSettings = await loadCloudSettings();
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      requireSessionGeneration(entitlementGeneration);
      const requireCurrent = (): void => {
        indexedDbOpenRecoveryState.throwIfFailed();
        requireSessionGeneration(entitlementGeneration);
        if (currentSession.browserGuestCapabilities?.isGuest === true) {
          requireBrowserGuestOwnerForInitialization(currentSession, guestVerificationGeneration);
        }
      };

      const completion = readPendingGuestConversion();
      let guestDestination: VerifiedGuestDestination | undefined;
      if (completion?.phase === "completed") {
        const conversion = await runWithBrowserGuestLock("exclusive", async () => {
          const workspaces = await listWorkspaces();
          requireCurrent();
          const workspace = findWorkspaceById(workspaces, completion.result?.workspace.workspaceId ?? null);
          if (workspace === null || completion.destinationUserId !== currentSession.userId) return null;
          const verified = { workspaces, workspace };
          const destinationWorkspaceId = workspace.workspaceId;
          const destinationSession = { ...currentSession, selectedWorkspaceId: destinationWorkspaceId };
          const owner = await loadCloudSettings();
          requireCurrent();
          // The guest lock cannot prevent another tab from replacing the registered cookie during cache preparation.
          const requireDestinationSession = async (): Promise<void> => {
            const registered = await loadVerifiedRegisteredBrowserSession();
            requireCurrent();
            if (registered.userId !== destinationSession.userId || !registered.csrfToken || registered.csrfToken !== destinationSession.csrfToken) {
              throw new Error("The signed-in session changed while loading the destination workspace. Restore the original account and retry.");
            }
          };
          const alreadyOwnsDestination = owner?.linkedUserId === destinationSession.userId && owner.linkedWorkspaceId === destinationWorkspaceId;
          if (alreadyOwnsDestination) {
            await requireDestinationSession();
            if (owner?.cloudState === "guest") invalidateBrowserGuestOwnership();
            const installed = buildLinkedCloudSettings(destinationSession, destinationWorkspaceId, owner);
            await putCloudSettings(installed, { requireCurrent });
            return { installed, verified, destinationSession };
          }
          if (owner !== null && owner.linkedUserId !== completion.sourceUserId) {
            throw new Error("Local owner differs from both saved conversion accounts. Preserve local data before recovery.");
          }
          invalidateBrowserGuestOwnership();
          const destination = buildLinkedCloudSettings(destinationSession, destinationWorkspaceId, owner);
          await discardAllSyncWork(async () => {
            requireCurrent();
            if (owner !== null) await requireWorkspaceMediaUploadsCompleted(completion.sourceWorkspaceId);
            await requireDestinationSession();
            if (owner === null) {
              await putCloudSettings(destination, { creation: "guest_conversion", requireCurrent });
            } else {
              await installConvertedGuestCache({
                userId: completion.sourceUserId, workspaceId: completion.sourceWorkspaceId, installationId: owner.installationId,
              }, destination, requireCurrent);
            }
          });
          requireCurrent();
          const installed = await loadCloudSettings({ userId: destinationSession.userId, installationId: destination.installationId });
          if (installed?.linkedWorkspaceId !== destinationWorkspaceId) {
            throw new Error("The converted destination owner could not be installed.");
          }
          return { installed, verified, destinationSession };
        });
        requireCurrent();
        if (conversion === null) {
          setSessionLoadState("error");
          setSessionErrorMessage(t("app.workspaceUnavailable"));
          return;
        }
        persistedCloudSettings = conversion.installed;
        guestDestination = conversion.verified;
        currentSession = conversion.destinationSession;
        retireEntryWorkspaceAddress();
      }

      currentSession = projectSessionToLocalOwner(currentSession, persistedCloudSettings?.linkedUserId ?? null);
      if (setEntitlementIdentity(currentSession.userId, entitlementGeneration) === false) {
        throw createSessionAccountSwitchError(sessionInitializationInvalidatedMessage);
      }
      setWebObservabilityUser({ id: currentSession.userId });
      const localDataCleanupReason = guestDestination !== undefined ? null : resolveLocalDataCleanupReasonForVerifiedSession(
        persistedCloudSettings,
        currentSession,
        wasBrowserReauthRequired,
      );
      if (localDataCleanupReason !== null) {
        if (currentSession.browserGuestCapabilities?.isGuest === true) {
          currentSession = await restoreBrowserGuestSessionAfterCleanup(currentSession, guestVerificationGeneration, async () => {
            requireSessionGeneration(entitlementGeneration);
            await clearConfirmedUserScopedState(localDataCleanupReason);
            indexedDbOpenRecoveryState.throwIfFailed();
          });
          guestVerificationGeneration = readBrowserGuestVerificationGeneration(currentSession.userId);
        } else {
          await clearConfirmedUserScopedState(localDataCleanupReason);
        }
        if (indexedDbOpenRecoveryState.hasFailed()) {
          return;
        }
        const restored = await restoreEntitlementIdentityAfterCleanup(currentSession.userId);
        entitlementGeneration = restored.generation;
        currentSession = { ...currentSession, preferences: {
          ...currentSession.preferences,
          ...restored.preferences,
        } };
      }

      requireCurrent();
      clearBrowserReauthRequired();
      const retainedSettings = localDataCleanupReason === null ? persistedCloudSettings : null;
      const linkingReadyCloudSettings = buildLinkingReadyCloudSettings(currentSession, retainedSettings);
      await putCloudSettings(linkingReadyCloudSettings, {
        creation: retainedSettings?.linkedUserId == null ? "initialization" : undefined,
        requireCurrent,
      });
      requireCurrent();
      if (setEntitlementIdentity(currentSession.userId, entitlementGeneration) === false) {
        throw createSessionAccountSwitchError(sessionInitializationInvalidatedMessage);
      }
      setCloudSettings(linkingReadyCloudSettings);
      const sameOwner = initialOwner?.userId === currentSession.userId
        && initialOwner.installationId === linkingReadyCloudSettings.installationId
        && localDataCleanupReason === null;
      setSession((previousSession): SessionInfo => {
        if (!sameOwner) return currentSession;
        if (previousSession?.userId === currentSession.userId) {
          return mergeRefreshedSessionPreferences(previousSession, currentSession, preferenceRead);
        }
        return { ...currentSession, preferences: {
          ...currentSession.preferences,
          firstCardAdditionOnboardingCompleted: null,
          firstCardAdditionOnboardingResetAt: undefined,
        } };
      });
      finishCardAdditionRead(sameOwner ? currentSession : null);
      finishCardAdditionRead = null;
      await resolveInitialWorkspace(currentSession, linkingReadyCloudSettings, requireCurrent, guestDestination);
      requireCurrent();

      if (guestDestination !== undefined && completion !== null) {
        carryCatalogChatHandoffThroughGuestConversion(completion.sourceUserId, completion.sourceWorkspaceId,
          currentSession.userId, guestDestination.workspace.workspaceId, completion.chatDraftId, t("chatPanel.errors.draftSaveFailed"));
      }
      bindCatalogChatHandoffOwner(currentSession.userId);
      // Publishes the account this browser's credential belongs to. The analytics queue stores the
      // account it was filled under, so this is what lets analytics compare the two and either ship
      // or discard; until it is published nothing is sent, which is why it is only reached once the
      // session is verified and any user-scoped cleanup has already run.
      setAnalyticsConfirmedOwner(currentSession.userId);
      // Reconciles this browser's two analytics answers with the account's, which win where both
      // exist. Not awaited here, like the link below: no sign-in may wait on analytics. The link
      // does wait for it, because it must not spend the guest identity on answers this is about to
      // replace.
      const analyticsPreferencesSync = syncAnalyticsPreferencesWithAccount(
        currentSession.preferences,
      );
      analyticsReadyRef.current = { userId: currentSession.userId, ready: analyticsPreferencesSync };
      // Started after the owner publish above, and never awaited: no user action may be blocked,
      // delayed or failed by an analytics call. `getSession()` above is also the
      // request-context call the route requires to have run first, and the account it verified is
      // passed along so the link can assert, on every attempt and on every later load, that it is
      // still binding the envelope to the account it started for.
      if (currentSession.browserGuestCapabilities?.isGuest !== true) linkWebGuestIdentityInBackground(
        storedGuestSession,
        storedGuestIdentityGeneration,
        currentSession.userId,
        analyticsPreferencesSync,
      );
      setSessionVerificationState("verified");
    } catch (error) {
      if (error instanceof GuestConversionRequiredError) {
        setSessionLoadState("guest_conversion");
        setSessionErrorMessage("");
        setSessionTechnicalError(null);
        setTechnicalError(null);
        return;
      }
      const normalizedError = normalizeCaughtError(error);
      indexedDbOpenRecoveryState.markFailed(normalizedError);
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      if (isAuthRedirectError(error)) {
        logWorkspaceTransition("session_bootstrap_redirected", {
          redirected: true,
          sessionVerificationState,
        });
        clearEntitlementState();
        setSession(null);
        setWebObservabilityUser(null);
        setActiveWorkspace(null);
        setAvailableWorkspaces([]);
        setCloudSettings(null);
        setSessionLoadState("redirecting");
        return;
      }

      if (isIndexedDbUnavailableError(normalizedError)) {
        // This browser exposes no IndexedDB at all. It is not a fault of this app and retrying
        // cannot change it, so the gate below must not report it or offer a retry.
        setSessionLoadState("storage_unavailable");
        setSessionErrorMessage(t("appError.storageUnavailable.message"));
        setSessionTechnicalError(null);
        setTechnicalError(null);
        return;
      }

      const nextErrorMessage = getErrorMessage(normalizedError);
      if (await showCachedGuestRecovery(normalizedError)) return;
      const isExpectedError = isExpectedWorkspaceSessionApiError(normalizedError);
      if (isExpectedError === false) {
        captureWorkspaceTransitionError("session_bootstrap_failed", {
          errorMessage: nextErrorMessage,
          sessionVerificationState,
        }, normalizedError);
      }
      setSessionLoadState("error");
      setSessionErrorMessage(nextErrorMessage);
      setSessionTechnicalError(isExpectedError ? null : normalizedError);
      setTechnicalError(null);
    } finally {
      finishCardAdditionRead?.(null);
    }
  }, [
    beginCardAdditionPreferenceRead,
    clearConfirmedUserScopedState,
    discardAllSyncWork,
    indexedDbOpenRecoveryState,
    resolveInitialWorkspace,
    resumeConfirmedAccountDeletion,
    session,
    sessionLoadState,
    sessionVerificationState,
    t,
    activeWorkspace,
    availableWorkspaces,
    setActiveWorkspace,
    setAvailableWorkspaces,
    setCloudSettings,
    setErrorMessage,
    setSession,
    setSessionErrorMessage,
    setSessionLoadState,
    setSessionTechnicalError,
    setSessionVerificationState,
    setTechnicalError,
    showCachedGuestRecovery,
  ]);

  const initialize = useCallback(function initialize(): Promise<void> {
    if (initializePromiseRef.current !== null) return initializePromiseRef.current;
    initializationGenerationRef.current += 1;
    const cachedEntitlementGeneration = readEntitlementIdentityGeneration();
    // Resume sync can trigger initialization itself. Wait only for ownership verification.
    const initializing = Promise.resolve(revalidationPromiseRef.current).catch(() => undefined)
      .then(() => initializeSession(cachedEntitlementGeneration)).finally(() => {
        initializePromiseRef.current = null;
      });
    initializePromiseRef.current = initializing;
    return initializing;
  }, [initializeSession]);

  const initializeRef = useRef(initialize);

  useEffect(() => {
    initializeRef.current = initialize;
  }, [initialize]);

  const isReadyGuestSession = session?.browserGuestCapabilities?.isGuest === true
    && sessionLoadState === "ready" && sessionVerificationState === "verified";
  useEffect(() => {
    if (!isReadyGuestSession) return;
    return subscribeToBrowserGuestVerification((change) => {
      if (change === "identity_changed" && readPendingGuestConversion() === null) {
        runLifecycleTaskInBackground(initializeRef.current());
      }
    });
  }, [isReadyGuestSession]);

  // Announces, for as long as this layer is mounted, that an account owner can still be published on
  // this page load. Analytics reports nothing credential-free while that holds, so a signed-in
  // person's events wait for their session rather than going out as a visitor's. The share route
  // mounts no session layer.
  useEffect(() => {
    return registerAnalyticsSessionOwnerPublisher();
  }, []);

  useEffect(() => {
    void initializeRef.current();
  }, []);

  const revalidateActiveSession = useCallback(async function revalidateActiveSession(): Promise<boolean> {
    if (
      indexedDbOpenRecoveryState.hasFailed()
      || sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || session === null
    ) {
      return false;
    }

    const entitlementGeneration = readEntitlementIdentityGeneration();
    const preferenceRead = beginAccountPreferenceRead();
    const readOwner = cloudSettings?.linkedUserId === session.userId
      ? { userId: session.userId, installationId: cloudSettings.installationId } : null;
    const finishCardAdditionRead = beginCardAdditionPreferenceRead(readOwner);
    let cardAdditionResult: SessionInfo | null = null;
    let replacementGuideOwner: SyncCacheOwner | undefined;
    try {
      const verifiedSession = await loadBrowserProductSession();
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return false;
      }

      if (entitlementGeneration !== readEntitlementIdentityGeneration()) {
        return false;
      }

      const guestGeneration = readBrowserGuestVerificationGeneration(verifiedSession.userId);
      const persistedCloudSettings = await loadCloudSettings();
      if (indexedDbOpenRecoveryState.hasFailed() || entitlementGeneration !== readEntitlementIdentityGeneration()) {
        return false;
      }
      let currentSession = projectSessionToLocalOwner(verifiedSession, persistedCloudSettings?.linkedUserId ?? null);
      if (currentSession.userId !== session.userId) {
        try {
          setWebObservabilityUser({ id: currentSession.userId });
          await clearConfirmedUserScopedState("confirmed_account_switch");
          if (indexedDbOpenRecoveryState.hasFailed()) {
            return false;
          }

          const restored = await restoreEntitlementIdentityAfterCleanup(currentSession.userId);
          currentSession = { ...currentSession, preferences: {
            ...currentSession.preferences,
            ...restored.preferences,
          } };
          clearBrowserReauthRequired();
          const linkingReadyCloudSettings = buildLinkingReadyCloudSettings(currentSession, null);
          const requireCurrent = (): void => {
            indexedDbOpenRecoveryState.throwIfFailed();
            requireSessionGeneration(restored.generation);
          };
          await putCloudSettings(linkingReadyCloudSettings, { creation: "initialization", requireCurrent });
          requireCurrent();
          if (setEntitlementIdentity(currentSession.userId, restored.generation) === false) {
            throw createSessionAccountSwitchError(sessionInitializationInvalidatedMessage);
          }
          setCloudSettings(linkingReadyCloudSettings);
          await resolveInitialWorkspace(currentSession, linkingReadyCloudSettings, requireCurrent);
          requireCurrent();

          // No guest link here, deliberately. A different account now holds this browser, so any
          // envelope still stored was the previous person's: `clearConfirmedUserScopedState` above
          // dropped it and advanced the guest identity generation, which also stops a link started
          // by `initialize` from binding it to the account being published on this line.
          setAnalyticsConfirmedOwner(currentSession.userId);
          analyticsReadyRef.current = { userId: currentSession.userId,
            ready: syncAnalyticsPreferencesWithAccount(currentSession.preferences) };
          setSessionVerificationState("verified");
          setSessionErrorMessage("");
          setErrorMessage("");
          return false;
        } catch (error) {
          const normalizedError = normalizeCaughtError(error);
          indexedDbOpenRecoveryState.markFailed(normalizedError);
          indexedDbOpenRecoveryState.throwIfFailed();
          const nextErrorMessage = getErrorMessage(normalizedError);
          const isExpectedError = isExpectedWorkspaceSessionApiError(normalizedError);
          if (isExpectedError === false) {
            captureWorkspaceTransitionError("session_account_switch_failed", {
              errorMessage: nextErrorMessage,
              sessionVerificationState,
            }, normalizedError);
          }
          setSessionLoadState("error");
          setSessionErrorMessage(nextErrorMessage);
          setErrorMessage(nextErrorMessage);
          setSessionTechnicalError(isExpectedError ? null : normalizedError);
          setTechnicalError(isExpectedError ? null : normalizedError);
          throw createSessionAccountSwitchError(nextErrorMessage);
        }
      }

      // Storage eviction can remove the record without invalidating the verified session.
      let resolvedCloudSettings = persistedCloudSettings;
      if (resolvedCloudSettings === null) {
        const repairedCloudSettings = activeWorkspaceId === null
          ? buildLinkingReadyCloudSettings(currentSession, null)
          : buildLinkedCloudSettings(currentSession, activeWorkspaceId, null);
        const requireCurrent = (): void => {
          indexedDbOpenRecoveryState.throwIfFailed();
          requireSessionGeneration(entitlementGeneration);
          if (currentSession.browserGuestCapabilities?.isGuest === true) {
            requireBrowserGuestOwnerForInitialization(currentSession, guestGeneration);
          }
        };
        await putCloudSettings(repairedCloudSettings, { creation: "recovery", requireCurrent });
        requireCurrent();
        resolvedCloudSettings = repairedCloudSettings;
      }

      if (setEntitlementIdentity(currentSession.userId, entitlementGeneration) === false) {
        return false;
      }
      if (resolvedCloudSettings.linkedUserId === currentSession.userId) {
        if (readOwner?.installationId === resolvedCloudSettings.installationId) {
          cardAdditionResult = currentSession;
        } else {
          replacementGuideOwner = { userId: currentSession.userId, installationId: resolvedCloudSettings.installationId };
        }
        if (persistedCloudSettings === null || replacementGuideOwner !== undefined) setCloudSettings(resolvedCloudSettings);
      }
      setSession((previousSession): SessionInfo | null => previousSession?.userId === currentSession.userId
        && entitlementGeneration === readEntitlementIdentityGeneration()
        ? mergeRefreshedSessionPreferences(previousSession, currentSession, preferenceRead)
        : previousSession);
      clearBrowserReauthRequired();
      setSessionErrorMessage("");
      setErrorMessage("");
      setSessionTechnicalError(null);
      setTechnicalError(null);
      return true;
    } catch (error) {
      indexedDbOpenRecoveryState.markFailed(error);
      indexedDbOpenRecoveryState.throwIfFailed();
      if (error instanceof GuestConversionRequiredError) {
        setSessionVerificationState("unverified");
        setSessionLoadState("guest_conversion");
        setSessionErrorMessage("");
        setSessionTechnicalError(null);
        setTechnicalError(null);
        return false;
      }
      if (session?.browserGuestCapabilities?.isGuest === true && await showCachedGuestRecovery(normalizeCaughtError(error))) return false;
      if (isAuthRedirectError(error)) {
        return false;
      }

      throw error;
    } finally {
      finishCardAdditionRead(cardAdditionResult, replacementGuideOwner);
    }
  }, [
    activeWorkspaceId,
    beginCardAdditionPreferenceRead,
    cloudSettings?.installationId,
    cloudSettings?.linkedUserId,
    clearConfirmedUserScopedState,
    indexedDbOpenRecoveryState,
    resolveInitialWorkspace,
    session,
    sessionLoadState,
    sessionVerificationState,
    setCloudSettings,
    setErrorMessage,
    setSession,
    setSessionErrorMessage,
    setSessionLoadState,
    setSessionTechnicalError,
    setSessionVerificationState,
    setTechnicalError,
    showCachedGuestRecovery,
  ]);

  const resumeInBackground = useCallback(async function resumeInBackground(initializationGeneration: number): Promise<void> {
    // Initialization schedules its own workspace sync. A focus handler from before that
    // initialization cannot resume with the previous session or its pending retry.
    const isCurrent = (): boolean => initializationGeneration === initializationGenerationRef.current
      && initializePromiseRef.current === null && indexedDbOpenRecoveryState.hasFailed() === false;
    if (!isCurrent()) return;

    const activeResume = resumePromiseRef.current;
    if (activeResume?.initializationGeneration === initializationGeneration) {
      return activeResume.promise;
    }

    let trackedResumePromise: Promise<void>;
    trackedResumePromise = (async (): Promise<void> => {
      let attemptNumber = 1;
      let lastError: unknown = null;

      while (attemptNumber <= resumeRetryCount) {
        try {
          const revalidating = revalidateActiveSession().finally(() => {
            revalidationPromiseRef.current = null;
          });
          revalidationPromiseRef.current = revalidating;
          const isSessionValid = await revalidating;
          if (!isSessionValid || !isCurrent()) return;

          await runSyncSilently();
          if (!isCurrent()) return;
          setSessionErrorMessage("");
          setErrorMessage("");
          setSessionTechnicalError(null);
          setTechnicalError(null);
          return;
        } catch (error) {
          indexedDbOpenRecoveryState.markFailed(error);
          if (!isCurrent()) {
            return;
          }

          if (isAuthRedirectError(error)) {
            return;
          }

          if (isSessionAccountSwitchError(error)) {
            return;
          }

          if (isSyncFailurePresentedByCaller(error)) {
            throw error;
          }

          lastError = error;
          if (attemptNumber === resumeRetryCount) {
            break;
          }

          await waitForDelay(resumeRetryDelayMs);
          if (!isCurrent()) {
            return;
          }
          attemptNumber += 1;
        }
      }

      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }
      const normalizedError = normalizeCaughtError(lastError);
      const nextErrorMessage = getErrorMessage(normalizedError);
      const syncFailureCaptureState = getSyncFailureObservationCaptureState(normalizedError);
      const didCaptureResumeError = syncFailureCaptureState === null
        ? captureAppOperationError(normalizedError, {
          feature: "auth",
          operation: "session_resume",
          userId: session?.userId ?? null,
          workspaceId: activeWorkspace?.workspaceId ?? null,
          installationId: null,
          entityId: null,
        })
        : syncFailureCaptureState;
      setErrorMessage(nextErrorMessage);
      setTechnicalError(didCaptureResumeError ? normalizedError : null);
      throw normalizedError;
    })().finally(() => {
      if (resumePromiseRef.current?.promise === trackedResumePromise) {
        resumePromiseRef.current = null;
      }
    });

    resumePromiseRef.current = { initializationGeneration, promise: trackedResumePromise };
    return trackedResumePromise;
  }, [activeWorkspaceId, indexedDbOpenRecoveryState, revalidateActiveSession, runSyncSilently, session?.userId, setErrorMessage, setSessionErrorMessage, setSessionTechnicalError, setTechnicalError]);

  useEffect(() => {
    if (
      indexedDbOpenRecoveryState.isFailed
      || sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || session === null
    ) {
      return;
    }

    const initializationGeneration = initializationGenerationRef.current;
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        runLifecycleTaskInBackground(resumeInBackground(initializationGeneration));
      }
    }, 60_000);

    const handleResume = (): void => {
      runLifecycleTaskInBackground(resumeInBackground(initializationGeneration));
    };

    const handleFocus = (): void => {
      handleResume();
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        handleResume();
      }
    };

    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [
    indexedDbOpenRecoveryState.isFailed,
    resumeInBackground,
    session,
    sessionLoadState,
    sessionVerificationState,
  ]);

  return {
    initialize,
  };
}
