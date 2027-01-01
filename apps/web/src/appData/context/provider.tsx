import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactElement,
  type SetStateAction,
} from "react";
import { listWorkspaces, revalidateSession } from "../../api";
import { loadCloudSettings, putCloudSettings } from "../../localDb/sync/cloudSettings";
import { buildLinkedCloudSettings } from "../session/cloud/workspaceSessionCloud";

import { registerAnalyticsSessionOwnerPublisher } from "../../analytics";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import { StandaloneMessagePage } from "../../components/StandaloneMessagePage";
import {
  useWorkspaceChatInstructionsScope,
  scopeWorkspaceChatInstructions,
} from "../../chat/customInstructions/workspaceChatInstructionsStore";
import { useI18n } from "../../i18n";
import { readEntitlementIdentityGeneration } from "../../premium/entitlementStore";
import { loadActiveCardCount } from "../../localDb/cards/cards";
import { isIndexedDbCursorLostError } from "../../localDb/core/database";
import { isIndexedDbUnavailableError } from "../../localDb/core/indexedDbAvailability";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import type {
  AccountPreferences,
  CloudSettings,
  ReviewFilter,
  SessionInfo,
  WorkspaceSchedulerSettings,
  WorkspaceSummary,
} from "../../types";
import { ALL_CARDS_REVIEW_FILTER, isReviewFilterEqual, makeTagsReviewFilter, markSelectedWorkspaces, normalizeReviewFilter } from "../domain";
import type { AppDataContextValue, LocalReviewSchedule, Props, SessionLoadState } from "./types";
import { RecentTagBadgeContext } from "./recentTagBadges";
import { useProgressInvalidationRefresh } from "../progress/invalidation/progressInvalidation";
import { isTestSeedBridgeEnabled, type AppDataTestSeedBridge } from "../sync/local/testSeedBridge";
import { OfflineMediaContext } from "../sync/mediaDownloads/offlineMedia";
import { useSyncEngine } from "../sync/engine/useSyncEngine";
import { beginAccountPreferenceRead, mergeRefreshedSessionPreferences } from "../session/accentColorWrite";
import { useFirstReviewOnboarding } from "../session/firstReviewOnboardingWrite";
import { useFirstCardAdditionOnboarding } from "../session/firstCardAdditionOnboarding";
import { migrateLegacySuggestions } from "../../premium/legacyChatSuggestions";
import { useAppLanguageSave } from "../session/useAppLanguageSave";
import { useWorkspaceSession } from "../session/useWorkspaceSession";
import type { SessionVerificationState } from "../session/workspaceSessionTypes";
import { loadWarmStartSnapshot, storeWarmStartSnapshot } from "../session/activation/warmStart";
import { supportsBrowserGuestLock } from "../session/guest/browserGuestStorage";
import {
  activateWorkspaceReviewFilterState,
  loadSelectedReviewFilterForWorkspace,
  storeSelectedReviewFilterForWorkspace,
  type WorkspaceReviewFilterState,
} from "./reviewFilterPersistence";

const AppDataContext = createContext<AppDataContextValue | null>(null);

const initialLocalReviewSchedule: LocalReviewSchedule = {
  reviewScheduleVersion: 0,
  lastLocalReview: null,
};

function mergeSessionAccountPreferences(
  session: SessionInfo,
  preferences: Partial<AccountPreferences>,
): SessionInfo {
  const keys = Object.keys(preferences) as Array<keyof AccountPreferences>;
  if (keys.every((key) => preferences[key] === session.preferences[key])) {
    return session;
  }

  return {
    ...session,
    preferences: { ...session.preferences, ...preferences },
  };
}

function mergeRefreshedAccountSession(
  previousSession: SessionInfo,
  refreshedSession: SessionInfo,
): SessionInfo {
  return {
    ...previousSession,
    canonicalAccountId: refreshedSession.canonicalAccountId,
    linkedAccountIds: refreshedSession.linkedAccountIds,
    selectedWorkspaceId: refreshedSession.selectedWorkspaceId,
    authTransport: refreshedSession.authTransport,
    browserGuestCapabilities: refreshedSession.browserGuestCapabilities,
    csrfToken: refreshedSession.csrfToken,
    preferences: refreshedSession.preferences,
    profile: refreshedSession.profile,
  };
}

function resolveTechnicalErrorAction(
  currentError: Error | null,
  nextErrorAction: SetStateAction<Error | null>,
): Error | null {
  return typeof nextErrorAction === "function" ? nextErrorAction(currentError) : nextErrorAction;
}

export function AppDataProvider(props: Props): ReactElement {
  // Warm starts and pending guest conversions can render before session verification runs.
  if (import.meta.env.VITE_LOCAL_AUTH_MODE !== "none" && !supportsBrowserGuestLock()) {
    return <WebLocksUnavailablePanel />;
  }
  return <WorkspaceDataProvider {...props} />;
}

function WebLocksUnavailablePanel(): ReactElement {
  const { locale, t } = useI18n();

  // Keep the first analytics flush and later retries from probing a blocked guest session.
  useLayoutEffect(registerAnalyticsSessionOwnerPublisher, []);

  return (
    <StandaloneMessagePage locale={locale} className="page-state" data-testid="web-locks-unavailable">
      <section className="panel panel-center state-panel">
        <h1 className="panel-subtitle">{t("app.sessionUnavailable")}</h1>
        <p className="subtitle">{t("appError.storageUnavailable.guidance")}</p>
      </section>
    </StandaloneMessagePage>
  );
}

function WorkspaceDataProvider(props: Props): ReactElement {
  const { children } = props;
  const { locale, t } = useI18n();
  const { indexedDbOpenRecoveryState, requireSyncCacheOwnerReload, showCapturedTechnicalError } = useAppErrorDialog();
  useProgressInvalidationRefresh();
  const [warmStartSnapshot] = useState(loadWarmStartSnapshot);
  const [sessionLoadState, setSessionLoadState] = useState<SessionLoadState>(
    warmStartSnapshot === null ? "loading" : "ready",
  );
  const [sessionVerificationState, setSessionVerificationState] = useState<SessionVerificationState>(
    "unverified",
  );
  const [sessionErrorMessage, setSessionErrorMessageState] = useState<string>("");
  const [sessionTechnicalError, setSessionTechnicalErrorState] = useState<Error | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(warmStartSnapshot?.session ?? null);
  const [workspaceReviewFilterState, setWorkspaceReviewFilterState] = useState<WorkspaceReviewFilterState>(() => {
    const activeWorkspace = warmStartSnapshot?.activeWorkspace ?? null;
    const workspaceId = activeWorkspace?.workspaceId ?? null;
    return {
      activeWorkspace,
      selection: {
        workspaceId,
        reviewFilter: loadSelectedReviewFilterForWorkspace(workspaceId),
      },
    };
  });
  const workspaceReviewFilterStateRef = useRef<WorkspaceReviewFilterState>(workspaceReviewFilterState);
  workspaceReviewFilterStateRef.current = workspaceReviewFilterState;
  const activeWorkspace = workspaceReviewFilterState.activeWorkspace;
  const instructionsScope = useWorkspaceChatInstructionsScope(session, sessionVerificationState, activeWorkspace?.workspaceId ?? null);

  useLayoutEffect(() => {
    scopeWorkspaceChatInstructions(instructionsScope);
    return () => scopeWorkspaceChatInstructions(null);
  }, [instructionsScope]);
  const setActiveWorkspace = useCallback(function setActiveWorkspace(
    nextActiveWorkspace: WorkspaceSummary | null,
  ): void {
    const nextState = activateWorkspaceReviewFilterState(
      workspaceReviewFilterStateRef.current,
      nextActiveWorkspace,
      loadSelectedReviewFilterForWorkspace,
    );
    workspaceReviewFilterStateRef.current = nextState;
    setWorkspaceReviewFilterState(nextState);
  }, []);
  const [availableWorkspaces, setAvailableWorkspaces] = useState<ReadonlyArray<WorkspaceSummary>>(
    warmStartSnapshot?.availableWorkspaces ?? [],
  );
  const [isChoosingWorkspace, setIsChoosingWorkspace] = useState<boolean>(false);
  const [workspaceSettings, setWorkspaceSettings] = useState<WorkspaceSchedulerSettings | null>(null);
  const [cloudSettings, setCloudSettings] = useState<CloudSettings | null>(null);
  const [localReadVersion, setLocalReadVersion] = useState<number>(0);
  const [syncAppliedRemoteChangesVersion, setSyncAppliedRemoteChangesVersion] = useState<number>(0);
  const [localReviewSchedule, setLocalReviewSchedule] = useState<LocalReviewSchedule>(initialLocalReviewSchedule);
  const [localCardCount, setLocalCardCount] = useState<number>(0);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [errorMessage, setErrorMessageState] = useState<string>("");
  const [technicalError, setTechnicalErrorState] = useState<Error | null>(null);
  const sessionTechnicalErrorRef = useRef<Error | null>(sessionTechnicalError);
  const technicalErrorRef = useRef<Error | null>(technicalError);
  const shownSessionTechnicalErrorRef = useRef<Error | null>(null);
  const shownGlobalTechnicalErrorRef = useRef<Error | null>(null);
  sessionTechnicalErrorRef.current = sessionTechnicalError;
  technicalErrorRef.current = technicalError;
  const preferenceMutations = useRef<Partial<Record<keyof AccountPreferences, number>>>({});

  const setSessionTechnicalError = useCallback<Dispatch<SetStateAction<Error | null>>>((nextErrorAction): void => {
    const nextError = resolveTechnicalErrorAction(sessionTechnicalErrorRef.current, nextErrorAction);
    if (nextError !== null) {
      indexedDbOpenRecoveryState.markFailed(nextError);
    }
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    sessionTechnicalErrorRef.current = nextError;
    setSessionTechnicalErrorState(nextError);
  }, [indexedDbOpenRecoveryState]);

  const setTechnicalError = useCallback<Dispatch<SetStateAction<Error | null>>>((nextErrorAction): void => {
    const nextError = resolveTechnicalErrorAction(technicalErrorRef.current, nextErrorAction);
    if (nextError !== null) {
      indexedDbOpenRecoveryState.markFailed(nextError);
    }
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    technicalErrorRef.current = nextError;
    setTechnicalErrorState(nextError);
  }, [indexedDbOpenRecoveryState]);

  const setSessionErrorMessage = useCallback<Dispatch<SetStateAction<string>>>((nextMessageAction): void => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    setSessionTechnicalError(null);
    setSessionErrorMessageState(nextMessageAction);
  }, [indexedDbOpenRecoveryState, setSessionTechnicalError]);

  const setErrorMessage = useCallback<Dispatch<SetStateAction<string>>>((nextMessageAction): void => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    setTechnicalError(null);
    setErrorMessageState(nextMessageAction);
  }, [indexedDbOpenRecoveryState, setTechnicalError]);

  useEffect(() => {
    if (sessionLoadState !== "error" || sessionTechnicalError === null) {
      shownSessionTechnicalErrorRef.current = null;
      return;
    }

    if (shownSessionTechnicalErrorRef.current === sessionTechnicalError) {
      return;
    }

    shownSessionTechnicalErrorRef.current = sessionTechnicalError;
    showCapturedTechnicalError(sessionTechnicalError);
  }, [sessionLoadState, sessionTechnicalError, showCapturedTechnicalError]);

  useEffect(() => {
    if (errorMessage === "" || technicalError === null) {
      shownGlobalTechnicalErrorRef.current = null;
      return;
    }

    if (shownGlobalTechnicalErrorRef.current === technicalError) {
      return;
    }

    shownGlobalTechnicalErrorRef.current = technicalError;
    showCapturedTechnicalError(technicalError);
  }, [errorMessage, showCapturedTechnicalError, technicalError]);

  const setAccountPreferences = useCallback(function setAccountPreferences(
    userId: string,
    preferences: Partial<AccountPreferences>,
    canApply?: () => boolean,
  ): void {
    const generation = readEntitlementIdentityGeneration();
    if (canApply === undefined) {
      const versions = { ...preferenceMutations.current };
      for (const key of Object.keys(preferences) as Array<keyof AccountPreferences>) {
        versions[key] = (versions[key] ?? 0) + 1;
      }
      preferenceMutations.current = versions;
    }
    setSession((currentSession): SessionInfo | null => {
      if (currentSession === null || currentSession.userId !== userId
        || generation !== readEntitlementIdentityGeneration() || canApply?.() === false) {
        return currentSession;
      }

      return mergeSessionAccountPreferences(currentSession, preferences);
    });
  }, []);

  useEffect(() => {
    const userId = session?.userId;
    if (userId === undefined || sessionVerificationState !== "verified" || cloudSettings?.linkedUserId !== userId
      || (warmStartSnapshot !== null && warmStartSnapshot.session.userId !== userId)) return;
    const controller = new AbortController();
    void migrateLegacySuggestions({ userId, signal: controller.signal }, cloudSettings.installationId, setAccountPreferences).catch((error) => {
      if (!controller.signal.aborted) console.error("Could not migrate AI chat suggestions", { userId, error });
    });
    return () => controller.abort();
  }, [warmStartSnapshot, session, sessionVerificationState, cloudSettings?.linkedUserId, cloudSettings?.installationId, setAccountPreferences]);

  const applyOnboardingCompleted = useCallback((userId: string, completed: boolean): void => {
    setAccountPreferences(userId, { firstReviewOnboardingCompleted: completed });
  }, [setAccountPreferences]);
  const firstReviewOnboarding = useFirstReviewOnboarding({
    session,
    verified: sessionVerificationState === "verified",
    writable: sessionLoadState === "ready",
    cachedPreferenceKnown: warmStartSnapshot?.session.userId === session?.userId
      && warmStartSnapshot?.firstReviewOnboardingKnown === true,
    syncInProgress: isSyncing,
    applyCompleted: applyOnboardingCompleted,
  });

  const firstCardAddition = useFirstCardAdditionOnboarding({
    session,
    verifiedAndReady: sessionLoadState === "ready" && sessionVerificationState === "verified",
    owner: session !== null && cloudSettings?.linkedUserId === session.userId
      ? { userId: session.userId, installationId: cloudSettings.installationId }
      : null,
    cachedLegacyOwner: warmStartSnapshot !== null && warmStartSnapshot.session.userId === session?.userId
      && warmStartSnapshot.session.preferences.firstCardAdditionOnboardingCompleted === undefined,
    localReadVersion,
    signal: indexedDbOpenRecoveryState.signal,
    unavailableMessage: t("app.sessionRestoringActionLocked"),
    applyPreferences: setAccountPreferences,
  });
  const beginCardAdditionPreferenceRead = firstCardAddition.beginPreferenceRead;
  const syncEngine = useSyncEngine({
    onReviewSaved: firstReviewOnboarding.completeAfterReview,
    onCardAdditionSyncSettled: firstCardAddition.onSyncSettled,
    maintenanceSyncFailureMessage: t("cardMaintenance.syncFailed"),
    maintenanceOutcomeUnknownMessage: `${t("cardMaintenance.outcomeUnknown")} ${t("cardMaintenance.syncFailed")}`,
    sessionLoadState,
    sessionVerificationState,
    session,
    cloudSettings,
    activeWorkspace,
    availableWorkspaces,
    setWorkspaceSettings,
    setCloudSettings,
    setLocalReadVersion,
    setSyncAppliedRemoteChangesVersion,
    setLocalReviewSchedule,
    setIsSyncing,
    setErrorMessage,
    setTechnicalError,
    indexedDbOpenRecoveryState,
    requireSyncCacheOwnerReload,
  });

  const activeWorkspaceId = activeWorkspace?.workspaceId ?? null;
  useAppLanguageSave({
    locale,
    session,
    sessionLoadState,
    sessionVerificationState,
    setSession,
    workspaceId: activeWorkspaceId,
    installationId: cloudSettings?.installationId ?? null,
  });
  const selectedReviewFilterState = workspaceReviewFilterState.selection.reviewFilter;

  useEffect(() => {
    if (workspaceReviewFilterState.selection.workspaceId === null) {
      return;
    }

    storeSelectedReviewFilterForWorkspace(
      workspaceReviewFilterState.selection.workspaceId,
      workspaceReviewFilterState.selection.reviewFilter,
    );
  }, [workspaceReviewFilterState.selection]);

  useEffect(() => {
    if (
      sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || session === null
      || activeWorkspace === null
      || availableWorkspaces.length === 0
    ) {
      return;
    }

    storeWarmStartSnapshot({
      version: 1,
      firstReviewOnboardingKnown: true,
      session,
      activeWorkspace,
      availableWorkspaces,
      savedAt: new Date().toISOString(),
    });
  }, [activeWorkspace, availableWorkspaces, session, sessionLoadState, sessionVerificationState]);

  useEffect(() => {
    let isCancelled = false;

    async function refreshLocalCardCount(): Promise<void> {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      if (activeWorkspace === null) {
        setLocalCardCount(0);
        return;
      }

      const cardCount = await loadActiveCardCount(activeWorkspace.workspaceId);
      if (isCancelled || indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      setLocalCardCount(cardCount);
    }

    void refreshLocalCardCount().catch((error: unknown): void => {
      indexedDbOpenRecoveryState.markFailed(error);
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      // Session bootstrap already presents a missing IndexedDB factory.
      if (isIndexedDbUnavailableError(error)) {
        return;
      }

      if (isIndexedDbCursorLostError(error)) {
        captureAppOperationError(error, {
          feature: "cards",
          operation: "active_card_count_refresh",
          userId: null,
          workspaceId: activeWorkspace?.workspaceId ?? null,
          installationId: null,
          entityId: null,
        });
        return;
      }

      throw error;
    });

    return () => {
      isCancelled = true;
    };
  }, [activeWorkspace, indexedDbOpenRecoveryState, localReadVersion]);

  useEffect(() => {
    if (
      isTestSeedBridgeEnabled(window) === false
      || sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || activeWorkspace === null
    ) {
      delete window.__FLASHCARDS_TEST_SEED_BRIDGE__;
      return;
    }

    const bridge: AppDataTestSeedBridge = {
      workspaceId: activeWorkspace.workspaceId,
      workspaceName: activeWorkspace.name,
      seedLinkedWorkspace: syncEngine.seedLinkedWorkspace,
    };

    window.__FLASHCARDS_TEST_SEED_BRIDGE__ = bridge;

    return () => {
      if (window.__FLASHCARDS_TEST_SEED_BRIDGE__ === bridge) {
        delete window.__FLASHCARDS_TEST_SEED_BRIDGE__;
      }
    };
  }, [
    activeWorkspace,
    sessionLoadState,
    sessionVerificationState,
    syncEngine.seedLinkedWorkspace,
  ]);

  const selectReviewFilter = useCallback(function selectReviewFilter(reviewFilter: ReviewFilter): void {
    if (activeWorkspaceId === null || isReviewFilterEqual(selectedReviewFilterState, reviewFilter)) {
      return;
    }

    setWorkspaceReviewFilterState((currentState): WorkspaceReviewFilterState => ({
      ...currentState,
      selection: {
        workspaceId: activeWorkspaceId,
        reviewFilter: reviewFilter.kind === "tags" ? makeTagsReviewFilter(reviewFilter.tags) : reviewFilter,
      },
    }));
  }, [activeWorkspaceId, selectedReviewFilterState]);

  const resetUserScopedUiState = useCallback(function resetUserScopedUiState(): void {
    setWorkspaceReviewFilterState((currentState): WorkspaceReviewFilterState => ({
      ...currentState,
      selection: {
        workspaceId: currentState.activeWorkspace?.workspaceId ?? null,
        reviewFilter: ALL_CARDS_REVIEW_FILTER,
      },
    }));
    setWorkspaceSettings(null);
    setLocalReadVersion(0);
    setSyncAppliedRemoteChangesVersion(0);
    setLocalReviewSchedule(initialLocalReviewSchedule);
    setLocalCardCount(0);
    setIsSyncing(false);
  }, []);

  const openReview = useCallback(function openReview(reviewFilter: ReviewFilter): void {
    if (activeWorkspaceId === null) {
      return;
    }

    setWorkspaceReviewFilterState((currentState): WorkspaceReviewFilterState => ({
      ...currentState,
      selection: {
        workspaceId: activeWorkspaceId,
        reviewFilter: normalizeReviewFilter(reviewFilter),
      },
    }));
  }, [activeWorkspaceId]);

  const refreshAccountPreferences = useCallback(async function refreshAccountPreferences(): Promise<AccountPreferences> {
    const sessionUserId = session?.userId ?? null;
    if (sessionUserId === null) {
      throw new Error(t("app.sessionUnavailable"));
    }

    if (sessionLoadState !== "ready" || sessionVerificationState !== "verified") {
      throw new Error(t("app.sessionRestoringActionLocked"));
    }

    const generation = readEntitlementIdentityGeneration();
    const initialMutations = preferenceMutations.current;
    const preferenceRead = beginAccountPreferenceRead();
    const owner = cloudSettings?.linkedUserId === sessionUserId
      ? { userId: sessionUserId, installationId: cloudSettings.installationId } : null;
    const finishCardAdditionRead = beginCardAdditionPreferenceRead(owner);
    let cardAdditionResult: SessionInfo | null = null;
    try {
      const refreshedSession = await revalidateSession();
      if (refreshedSession.userId !== sessionUserId || generation !== readEntitlementIdentityGeneration()) {
        throw new Error(t("app.sessionUnavailable"));
      }
      cardAdditionResult = refreshedSession;
      setSession((currentSession): SessionInfo | null => {
        if (currentSession === null || currentSession.userId !== refreshedSession.userId
          || generation !== readEntitlementIdentityGeneration()) {
          return currentSession;
        }
        const merged = mergeRefreshedSessionPreferences(currentSession, refreshedSession, preferenceRead);
        const keys = Object.keys(preferenceMutations.current) as Array<keyof AccountPreferences>;
        const changed = keys.filter((key) => initialMutations[key] !== preferenceMutations.current[key]);
        return mergeRefreshedAccountSession(currentSession, mergeSessionAccountPreferences(merged,
          Object.fromEntries(changed.map((key) => [key, currentSession.preferences[key]]))));
      });
      setSessionErrorMessage("");
      setErrorMessage("");
      return refreshedSession.preferences;
    } finally {
      finishCardAdditionRead(cardAdditionResult);
    }
  }, [
    beginCardAdditionPreferenceRead,
    cloudSettings?.installationId,
    cloudSettings?.linkedUserId,
    session?.userId,
    sessionLoadState,
    sessionVerificationState,
    t,
    setErrorMessage,
    setSessionErrorMessage,
  ]);

  const refreshConnectedAccount = useCallback(async function refreshConnectedAccount(): Promise<void> {
    const userId = session?.userId ?? null;
    const workspaceId = activeWorkspace?.workspaceId ?? null;
    if (userId === null || workspaceId === null || sessionLoadState !== "ready" || sessionVerificationState !== "verified") {
      throw new Error(t("app.sessionRestoringActionLocked"));
    }
    const generation = readEntitlementIdentityGeneration();
    const preferenceRead = beginAccountPreferenceRead();
    const owner = cloudSettings?.linkedUserId === userId
      ? { userId, installationId: cloudSettings.installationId } : null;
    const finishCardAdditionRead = beginCardAdditionPreferenceRead(owner);
    let cardAdditionResult: SessionInfo | null = null;
    try {
      const [freshSession, workspaces] = await Promise.all([revalidateSession(), listWorkspaces()]);
      indexedDbOpenRecoveryState.throwIfFailed();
      const retainedWorkspace = workspaces.find((workspace) => workspace.workspaceId === workspaceId);
      const persisted = await loadCloudSettings();
      indexedDbOpenRecoveryState.throwIfFailed();
      if (generation !== readEntitlementIdentityGeneration() || freshSession.userId !== userId
        || workspaceReviewFilterStateRef.current.activeWorkspace?.workspaceId !== workspaceId
        || retainedWorkspace === undefined || persisted?.linkedUserId !== userId || persisted.linkedWorkspaceId !== workspaceId) {
        throw new Error(t("app.sessionUnavailable"));
      }
      const retainedSettings = buildLinkedCloudSettings(freshSession, workspaceId, persisted);
      await putCloudSettings(retainedSettings);
      indexedDbOpenRecoveryState.throwIfFailed();
      if (generation !== readEntitlementIdentityGeneration()
        || workspaceReviewFilterStateRef.current.activeWorkspace?.workspaceId !== workspaceId) {
        throw new Error(t("app.sessionUnavailable"));
      }
      setCloudSettings(retainedSettings);
      setAvailableWorkspaces(markSelectedWorkspaces(workspaces, workspaceId));
      setActiveWorkspace({ ...retainedWorkspace, isSelected: true });
      if (owner?.installationId === retainedSettings.installationId) cardAdditionResult = freshSession;
      setSession((previous): SessionInfo | null => previous?.userId === userId
        ? mergeRefreshedSessionPreferences(previous, { ...freshSession, selectedWorkspaceId: workspaceId }, preferenceRead)
        : previous);
    } finally {
      finishCardAdditionRead(cardAdditionResult);
    }
  }, [activeWorkspace?.workspaceId, beginCardAdditionPreferenceRead, cloudSettings?.installationId, cloudSettings?.linkedUserId,
    indexedDbOpenRecoveryState, session?.userId, sessionLoadState, sessionVerificationState, setActiveWorkspace, t]);

  const {
    initialize,
    chooseWorkspace,
    createWorkspace,
    renameWorkspace,
    deleteWorkspace,
    loadWorkspaceResetProgressPreview,
    resetWorkspaceProgress,
  } = useWorkspaceSession({
    t,
    beginCardAdditionPreferenceRead,
    sessionLoadState,
    sessionVerificationState,
    session,
    activeWorkspace,
    availableWorkspaces,
    cloudSettings,
    setSessionLoadState,
    setSessionVerificationState,
    setSessionErrorMessage,
    setSessionTechnicalError,
    setSession,
    setActiveWorkspace,
    setAvailableWorkspaces,
    setIsChoosingWorkspace,
    setErrorMessage,
    setTechnicalError,
    setCloudSettings,
    refreshWorkspaceView: syncEngine.refreshWorkspaceView,
    runSync: syncEngine.runSync,
    runSyncSilently: syncEngine.runSyncSilently,
    runSyncForWorkspace: syncEngine.runSyncForWorkspaceOnStartup,
    discardWorkspaceSync: syncEngine.discardWorkspaceSync,
    discardAllSyncWork: syncEngine.discardAllSyncWork,
    resetUserScopedUiState,
    indexedDbOpenRecoveryState,
  });

  const value: AppDataContextValue = {
    firstReviewOnboardingCompleted: firstReviewOnboarding.completed,
    setFirstReviewOnboardingCompleted: (completed) => firstReviewOnboarding.setCompleted(completed, "settings"),
    firstCardAdditionOnboardingCompleted: firstCardAddition.completed,
    reconcileCardAdditionOnboarding: firstCardAddition.reconcileRemoteAddition,
    setFirstCardAdditionOnboardingCompleted: firstCardAddition.setCompleted,
    sessionLoadState,
    sessionVerificationState,
    isSessionVerified: sessionVerificationState === "verified",
    sessionErrorMessage,
    sessionTechnicalError,
    session,
    activeWorkspace,
    availableWorkspaces,
    isChoosingWorkspace,
    workspaceSettings,
    cloudSettings,
    localReadVersion,
    syncAppliedRemoteChangesVersion,
    reviewScheduleVersion: localReviewSchedule.reviewScheduleVersion,
    lastLocalReview: localReviewSchedule.lastLocalReview,
    localCardCount,
    isSyncing,
    selectedReviewFilter: selectedReviewFilterState,
    errorMessage,
    reviewModeSyncIssues: syncEngine.reviewModeSyncIssues,
    markReviewModeSyncIssuesDisplayed: syncEngine.markReviewModeSyncIssuesDisplayed,
    technicalError,
    setErrorMessage,
    setAccountPreferences,
    refreshAccountPreferences,
    refreshConnectedAccount,
    initialize,
    chooseWorkspace,
    createWorkspace,
    renameWorkspace,
    deleteWorkspace,
    loadWorkspaceResetProgressPreview,
    resetWorkspaceProgress,
    runSync: syncEngine.runSync,
    scheduleReviewSync: syncEngine.scheduleReviewSync,
    requireActiveWorkspaceSync: syncEngine.requireActiveWorkspaceSync,
    drainGuestWorkspace: syncEngine.drainGuestWorkspace,
    runMediaUploadTransfers: syncEngine.runMediaUploadTransfers,
    refreshLocalData: syncEngine.refreshLocalData,
    runWithCardMaintenanceSync: syncEngine.runWithCardMaintenanceSync,
    getCardById: syncEngine.getCardById,
    getDeckById: syncEngine.getDeckById,
    createCardItem: syncEngine.createCardItem,
    createDeckItem: syncEngine.createDeckItem,
    updateCardItem: syncEngine.updateCardItem,
    updateDeckItem: syncEngine.updateDeckItem,
    deleteCardItem: syncEngine.deleteCardItem,
    cleanUpMergedGuestDemoCards: syncEngine.cleanUpMergedGuestDemoCards,
    deleteDeckItem: syncEngine.deleteDeckItem,
    selectReviewFilter,
    openReview,
    submitStudyItem: syncEngine.submitStudyItem,
  };

  return (
    <AppDataContext.Provider value={value}>
      <RecentTagBadgeContext.Provider value={syncEngine.recentTagBadges}>
        <OfflineMediaContext.Provider value={syncEngine.offlineMedia}>
          {children}
        </OfflineMediaContext.Provider>
      </RecentTagBadgeContext.Provider>
    </AppDataContext.Provider>
  );
}

export function useAppData(): AppDataContextValue {
  const contextValue = useContext(AppDataContext);
  if (contextValue === null) {
    throw new Error("useAppData must be used within AppDataProvider");
  }

  return contextValue;
}
