import { useMediaDownloads } from "../mediaDownloads/offlineMedia";
import { allowBrowserGuestInitialSeed, markBrowserGuestHydrated, readBrowserGuestVerificationGeneration, requireBrowserGuestVerificationGeneration } from "../../session/guest/browserGuestSession";
import { isDrainingBrowserGuestInThisTab, readBrowserGuestState, readPendingGuestConversion, requireBrowserGuestSyncReady, requireBrowserGuestWritesReady, runWithBrowserGuestLock, runWithBrowserGuestWorkLock, subscribeToBrowserGuestChanges } from "../../session/guest/browserGuestStorage";
import { queueMergedGuestDemoCleanup, type GuestDemoCapture } from "../../session/guest/demoCardCleanup";
import { listOutboxRecords } from "../../../localDb/sync/outbox";
import { requireWorkspaceMediaUploadsCompleted } from "../../../localDb/mediaTransfers";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { combineAbortSignals } from "../../../abortSignals";
import {
  bindSessionIdentitySignal,
  isAuthRedirectError,
} from "../../../api";
import { BrowserGuestSessionInvalidatedError, getCachedSessionAccountId } from "../../../api/transport/transport";
import {
  isIndexedDbOpenRecoveryFailureMark,
  type IndexedDbOpenRecoveryMarkResult,
  type IndexedDbOpenRecoveryState,
} from "../../../appError/AppErrorContext";
import {
  loadCloudSettings,
  SyncCacheOwnerChangedError,
  type SyncCacheOwner,
} from "../../../localDb/sync/cloudSettings";
import {
  loadWorkspaceSettings,
} from "../../../localDb/cards/workspace";
import type {
  Card,
  CloudSettings,
  CreateCardInput,
  CreateDeckInput,
  Deck,
  SessionInfo,
  UpdateCardInput,
  UpdateDeckInput,
  WorkspaceSchedulerSettings,
  WorkspaceSummary,
} from "../../../types";
import {
  normalizeCaughtError,
} from "../../../observability/webObservability";
import {
  captureAppOperationError,
} from "../../../observability/appOperationObservation";
import {
  getErrorMessage,
  nowIso,
} from "../../domain";
import {
  publishStudyBadgeChange,
  fullDeferredProgressRefresh,
  mergeDeferredProgressRefreshes,
  progressDeferredRefreshDelayMs,
  scheduleDeferredProgressRefresh,
  type DeferredProgressRefresh,
} from "../../progress/invalidation/deferredProgressRefresh";
import {
  invalidateLocalProgress,
  invalidateLocalReviewSchedule,
} from "../../progress/invalidation/progressInvalidation";
import { commitStudyAction, type StudyCommit, type StudyTap, type StudyUndo } from "../../../localDb/reviews/studyActions";
import {
  requireCloudInstallationId,
} from "../local/syncCloudSettings";
import {
  attachSyncFailureObservation,
  createWorkspaceSyncDiscardedError,
  isWorkspaceNotFoundError,
  isWorkspaceSyncDiscardedError,
  observeSyncFailure,
  observeSyncSuccess,
} from "../observation/syncErrorObservation";
import {
  createCardLocally,
  createDeckLocally,
  deleteCardLocally,
  deleteDeckLocally,
  requireCard,
  requireDeck,
  updateCardLocally,
  updateDeckLocally,
} from "../local/syncLocalMutations";
import {
  runWorkspaceRemoteSync,
} from "../remote/syncRemote";
import { matchesReviewModeSyncIssue } from "../remote/hotSyncEntries";
import { usePracticeHistoryBackfill } from "../remote/practiceHistoryBackfill";
import type { ReviewModeSyncIssue } from "../remote/types";
import {
  ensureWorkspaceSeedReady,
  seedWorkspaceLocally,
  validateSeedRequest,
} from "../local/syncSeed";
import type { TestSeedRequest, TestSeedResult } from "../local/testSeedBridge";
import type { LocalReviewSchedule, SessionLoadState } from "../../context/types";
import { useRecentTagBadgeSource } from "../../context/recentTagBadges";
import type { SessionVerificationState } from "../../session/workspaceSessionTypes";
import { verifiedSyncAccount } from "../../session/cloud/workspaceSessionCloud";
import {
  announceWorkspaceLocalDataChangeToOtherTabs,
  notifyReviewDeferralChanges,
  subscribeToWorkspaceLocalDataChangesFromOtherTabs,
  type WorkspaceLocalDataChange,
} from "./otherTabWorkspaceChanges";
import { useMediaUploadLifecycle } from "./useMediaUploadLifecycle";
import {
  WorkspaceMaintenancePendingError,
  runWithExclusiveWorkspaceMaintenance,
  runWithWorkspaceSyncLock,
  runWithWorkspaceWriteLock,
} from "./workspaceMaintenanceLock";
import { hasPendingWorkspaceMaintenance, readWorkspaceMaintenanceRecovery } from "./workspaceMaintenanceProtocol";

type UseSyncEngineParams = Readonly<{
  onReviewSaved: (userId: string) => Promise<void>;
  onCardAdditionSyncSettled: (owner: SyncCacheOwner, signal: AbortSignal, acknowledgedCreations: ReadonlyArray<string>) => void;
  maintenanceSyncFailureMessage: string;
  maintenanceOutcomeUnknownMessage: string;
  sessionLoadState: SessionLoadState;
  sessionVerificationState: SessionVerificationState;
  session: SessionInfo | null;
  cloudSettings: CloudSettings | null;
  activeWorkspace: WorkspaceSummary | null;
  availableWorkspaces: ReadonlyArray<WorkspaceSummary>;
  setWorkspaceSettings: Dispatch<SetStateAction<WorkspaceSchedulerSettings | null>>;
  setCloudSettings: Dispatch<SetStateAction<CloudSettings | null>>;
  setLocalReadVersion: Dispatch<SetStateAction<number>>;
  setSyncAppliedRemoteChangesVersion: Dispatch<SetStateAction<number>>;
  setLocalReviewSchedule: Dispatch<SetStateAction<LocalReviewSchedule>>;
  setIsSyncing: Dispatch<SetStateAction<boolean>>;
  setErrorMessage: Dispatch<SetStateAction<string>>;
  setTechnicalError: Dispatch<SetStateAction<Error | null>>;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  requireSyncCacheOwnerReload: (error: SyncCacheOwnerChangedError, captureFailure: () => void) => void;
}>;

type SyncEngine = Readonly<{
  offlineMedia: ReturnType<typeof useMediaDownloads>["source"];
  recentTagBadges: ReturnType<typeof useRecentTagBadgeSource>;
  reviewModeSyncIssues: ReadonlyArray<ReviewModeSyncIssue>;
  markReviewModeSyncIssuesDisplayed: () => void;
  runSync: (signal?: AbortSignal) => Promise<void>;
  scheduleReviewSync: (progress: DeferredProgressRefresh | null) => void;
  requireActiveWorkspaceSync: (workspaceId: string, presentSyncFailure: () => boolean) => Promise<void>;
  drainGuestWorkspace: () => Promise<void>;
  runSyncSilently: () => Promise<void>;
  runSyncForWorkspaceOnStartup: (workspace: WorkspaceSummary) => Promise<void>;
  runMediaUploadTransfers: () => void;
  discardWorkspaceSync: (workspaceId: string) => void;
  discardAllSyncWork: (runWhileDiscarding: () => Promise<void>) => Promise<void>;
  refreshLocalData: () => Promise<void>;
  runWithCardMaintenanceSync: <T>(workspaceId: string, action: (sync: () => Promise<void>) => Promise<T>) => Promise<T>;
  refreshWorkspaceView: (workspaceId: string) => Promise<void>;
  getCardById: (cardId: string) => Promise<Card>;
  getDeckById: (deckId: string) => Promise<Deck>;
  createCardItem: (input: CreateCardInput) => Promise<Card>;
  createDeckItem: (input: CreateDeckInput) => Promise<Deck>;
  updateCardItem: (cardId: string, input: UpdateCardInput) => Promise<Card>;
  updateDeckItem: (deckId: string, input: UpdateDeckInput) => Promise<Deck>;
  deleteCardItem: (cardId: string) => Promise<Card>;
  cleanUpMergedGuestDemoCards: (workspaceId: string, capture: GuestDemoCapture) => Promise<void>;
  deleteDeckItem: (deckId: string) => Promise<Deck>;
  submitStudyItem: (tap: StudyTap | StudyUndo) => Promise<StudyCommit>;
  seedLinkedWorkspace: (request: TestSeedRequest) => Promise<TestSeedResult>;
}>;

type WorkspaceSyncOutcome = "completed" | "skipped" | "contended";

type SyncFailureReport = Readonly<{
  error: Error;
  wasCaptured: boolean;
}>;

function createSyncRunId(): string {
  const cryptoValue = globalThis.crypto;
  if (typeof cryptoValue?.randomUUID === "function") {
    return cryptoValue.randomUUID();
  }

  return `sync-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// Background sync is fire-and-forget from effects and mutations. Failures are
// already observed (observeSyncFailure) and surfaced (reportSyncError) inside
// runSyncForWorkspace before it rethrows for awaited callers, so here we attach
// a no-op catch only to keep the fire-and-forget promise from surfacing as a
// context-less unhandled rejection (for example "Failed to open IndexedDB" when
// the browser blocks local storage).
function runSyncInBackground(syncTask: Promise<void>): void {
  void syncTask.catch((): void => undefined);
}

const deckProgressRefresh: WorkspaceLocalDataChange = {
  didChangeCardTags: false,
  didChangeLocalProgress: false,
  didChangeReviewSchedule: false,
  didChangeServerProgress: false,
};

// A brand-new user owns exactly one workspace, the one created for the account at sign-up.
// Creating a further workspace never removes the earlier ones, so an account that still has
// a single workspace is the only user-scoped signal remote sync needs to tell a new user
// apart from an existing user who deliberately created another empty workspace.
function isOnlyWorkspaceOfAccount(
  availableWorkspaces: ReadonlyArray<WorkspaceSummary>,
  workspaceId: string,
): boolean {
  return availableWorkspaces.length === 1 && availableWorkspaces[0].workspaceId === workspaceId;
}

export function useSyncEngine(params: UseSyncEngineParams): SyncEngine {
  const {
    onReviewSaved,
    onCardAdditionSyncSettled,
    maintenanceSyncFailureMessage,
    maintenanceOutcomeUnknownMessage,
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
  } = params;
  const practiceHistory = usePracticeHistoryBackfill(params);
  const activeWorkspaceRef = useRef<WorkspaceSummary | null>(activeWorkspace);
  const availableWorkspacesRef = useRef<ReadonlyArray<WorkspaceSummary>>(availableWorkspaces);
  const syncPromisesRef = useRef<Map<string, Promise<WorkspaceSyncOutcome>>>(new Map());
  const syncFailurePresentersRef = useRef<WeakMap<Promise<WorkspaceSyncOutcome>, () => boolean>>(new WeakMap());
  const syncAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const workspaceSyncGenerationsRef = useRef<Map<string, number>>(new Map());
  const localReadPromisesRef = useRef<Set<Promise<unknown>>>(new Set());
  const localMutationPromisesRef = useRef<Set<Promise<unknown>>>(new Set());
  const needsResyncWorkspaceIdsRef = useRef<Set<string>>(new Set());
  const syncingWorkspaceIdsRef = useRef<Set<string>>(new Set());
  const discardedSyncWorkspaceIdsRef = useRef<Set<string>>(new Set());
  // A sync that throws or is discarded may already have applied remote pages and moved the shared cursor, so no
  // later pull in any tab reports them; the next successful sync of that workspace in this tab handles them as
  // applied remote changes: docs/fsrs-scheduling-logic.md#non-blocking-review
  const workspaceIdsWithFailedSyncSinceLastViewRefreshRef = useRef<Set<string>>(new Set());
  const syncGenerationRef = useRef<number>(0);
  const isDiscardingAllSyncWorkRef = useRef<boolean>(false);
  const discardAllSyncWorkPromiseRef = useRef<Promise<void> | null>(null);
  const activeWorkspaceId = activeWorkspace?.workspaceId ?? null;
  const localDataOwnerId = session?.userId ?? null;
  const { source: offlineMedia, lifecycle: mediaDownloads } = useMediaDownloads(
    activeWorkspaceId, session, cloudSettings, sessionLoadState === "ready" && sessionVerificationState === "verified",
    indexedDbOpenRecoveryState,
  );
  const verifiedSessionRef = useRef<SessionInfo | null>(null);
  useLayoutEffect(() => {
    verifiedSessionRef.current = sessionVerificationState === "verified" ? session : null;
    return () => { verifiedSessionRef.current = null; };
  }, [session, sessionVerificationState]);
  const [reviewModeFailures, setReviewModeFailures] = useState<Readonly<{
    userId: string | null;
    byWorkspace: ReadonlyMap<string, ReadonlyArray<ReviewModeSyncIssue>>;
  }>>(() => ({ userId: localDataOwnerId, byWorkspace: new Map() }));
  useEffect(() => {
    setReviewModeFailures((current) => current.userId === localDataOwnerId
      ? current : { userId: localDataOwnerId, byWorkspace: new Map() });
  }, [localDataOwnerId]);

  const visibleReviewModeIssues = sessionVerificationState === "verified" && reviewModeFailures.userId === localDataOwnerId
    && activeWorkspaceId !== null ? reviewModeFailures.byWorkspace.get(activeWorkspaceId) : undefined;
  const displayedReviewModeIssues = useRef(new WeakSet<ReviewModeSyncIssue>());
  const markReviewModeSyncIssuesDisplayed = useCallback(function markReviewModeSyncIssuesDisplayed(): void {
    if (visibleReviewModeIssues === undefined) return;
    for (const issue of visibleReviewModeIssues) displayedReviewModeIssues.current.add(issue);
  }, [visibleReviewModeIssues]);

  const updateWorkspaceReviewModeIssues = useCallback(function updateWorkspaceReviewModeIssues(
    workspaceId: string,
    update: (previous: ReadonlyArray<ReviewModeSyncIssue>) => ReadonlyArray<ReviewModeSyncIssue>,
  ): void {
    setReviewModeFailures((current) => {
      if (current.userId !== localDataOwnerId) return current;
      const previous = current.byWorkspace.get(workspaceId) ?? [];
      const issues = update(previous);
      if (issues.length === previous.length && issues.every((issue, index) => issue === previous[index])) return current;
      const byWorkspace = new Map(current.byWorkspace);
      if (issues.length === 0) byWorkspace.delete(workspaceId);
      else byWorkspace.set(workspaceId, issues);
      return { userId: current.userId, byWorkspace };
    });
  }, [localDataOwnerId]);

  const recentTagBadges = useRecentTagBadgeSource(
    sessionLoadState === "ready" ? localDataOwnerId : null,
    activeWorkspaceId,
    indexedDbOpenRecoveryState.signal,
  );
  const { recordRecentTagBadges } = recentTagBadges;
  // Mirrored during render, not in an effect: workspace activation publishes the new
  // workspace list and starts the sync run for the new workspace in the same tick, and the
  // run must not decide "only workspace of the account" from the pre-creation list.
  availableWorkspacesRef.current = availableWorkspaces;

  useEffect(() => {
    activeWorkspaceRef.current = activeWorkspace;
    setIsSyncing(activeWorkspace !== null && syncingWorkspaceIdsRef.current.has(activeWorkspace.workspaceId));
  }, [activeWorkspace, setIsSyncing]);

  const bumpLocalReadVersion = useCallback(function bumpLocalReadVersion(): void {
    setLocalReadVersion((currentValue) => currentValue + 1);
  }, [setLocalReadVersion]);

  // Both move in one render, so Review rebuilds once and names the sync as its reason.
  const bumpLocalReadVersionForSyncAppliedRemoteChanges = useCallback(function bumpLocalReadVersionForSyncAppliedRemoteChanges(): void {
    setSyncAppliedRemoteChangesVersion((currentValue) => currentValue + 1);
    setLocalReadVersion((currentValue) => currentValue + 1);
  }, [setLocalReadVersion, setSyncAppliedRemoteChangesVersion]);

  const isVisibleWorkspace = useCallback(function isVisibleWorkspace(workspaceId: string): boolean {
    return activeWorkspaceRef.current?.workspaceId === workspaceId;
  }, []);

  const refreshSyncIndicator = useCallback(function refreshSyncIndicator(): void {
    const currentWorkspace = activeWorkspaceRef.current;
    setIsSyncing(currentWorkspace !== null && syncingWorkspaceIdsRef.current.has(currentWorkspace.workspaceId));
  }, [setIsSyncing]);

  const markIndexedDbOpenRecoveryFailure = useCallback(function markIndexedDbOpenRecoveryFailure(
    error: unknown,
  ): IndexedDbOpenRecoveryMarkResult {
    const markResult = indexedDbOpenRecoveryState.markFailed(error);
    if (isIndexedDbOpenRecoveryFailureMark(markResult) === false) {
      return markResult;
    }

    needsResyncWorkspaceIdsRef.current.clear();
    return markResult;
  }, [indexedDbOpenRecoveryState]);

  const waitForRecoveryGuardedSyncPhase = useCallback(async function waitForRecoveryGuardedSyncPhase<ResultType>(
    phase: Promise<ResultType>,
  ): Promise<ResultType> {
    try {
      const result = await phase;
      indexedDbOpenRecoveryState.throwIfFailed();
      return result;
    } catch (error) {
      indexedDbOpenRecoveryState.throwIfFailed();
      markIndexedDbOpenRecoveryFailure(error);
      indexedDbOpenRecoveryState.throwIfFailed();
      throw error;
    }
  }, [indexedDbOpenRecoveryState, markIndexedDbOpenRecoveryFailure]);

  const abortWorkspaceRemoteSync = useCallback(function abortWorkspaceRemoteSync(
    workspaceId: string,
    reason: Error,
  ): void {
    const controller = syncAbortControllersRef.current.get(workspaceId);
    if (controller === undefined) {
      return;
    }

    controller.abort(reason);
    syncAbortControllersRef.current.delete(workspaceId);
  }, []);

  const abortAllWorkspaceRemoteSyncs = useCallback(function abortAllWorkspaceRemoteSyncs(
    reason: Error,
  ): void {
    practiceHistory.current?.abort();
    for (const controller of syncAbortControllersRef.current.values()) {
      controller.abort(reason);
    }
    syncAbortControllersRef.current.clear();
  }, [practiceHistory]);

  useEffect(() => {
    if (indexedDbOpenRecoveryState.isFailed === false) {
      return;
    }

    let recoveryError: Error;
    try {
      indexedDbOpenRecoveryState.throwIfFailed();
      return;
    } catch (error) {
      if (error instanceof Error === false) {
        throw error;
      }
      recoveryError = error;
    }

    syncGenerationRef.current += 1;
    abortAllWorkspaceRemoteSyncs(recoveryError);
    syncPromisesRef.current.clear();
    syncingWorkspaceIdsRef.current.clear();
    needsResyncWorkspaceIdsRef.current.clear();
  }, [
    abortAllWorkspaceRemoteSyncs,
    indexedDbOpenRecoveryState,
  ]);

  useEffect(() => () => {
    syncGenerationRef.current += 1;
    abortAllWorkspaceRemoteSyncs(new Error("Workspace remote sync stopped because the sync engine unmounted"));
    syncPromisesRef.current.clear();
    syncingWorkspaceIdsRef.current.clear();
    needsResyncWorkspaceIdsRef.current.clear();
  }, [abortAllWorkspaceRemoteSyncs]);

  const isSyncWorkDiscarded = useCallback(function isSyncWorkDiscarded(workspaceId: string): boolean {
    return isDiscardingAllSyncWorkRef.current || discardedSyncWorkspaceIdsRef.current.has(workspaceId);
  }, []);

  const {
    runForWorkspace: runMediaUploadTransfersForWorkspace,
    discardWorkspace: discardWorkspaceMediaUploads,
    discardAll: discardAllMediaUploads,
  } = useMediaUploadLifecycle({
    sessionLoadState,
    sessionVerificationState,
    session,
    activeWorkspace,
    indexedDbOpenRecoveryState,
    isSyncWorkDiscarded,
  });

  const discardWorkspaceSync = useCallback(function discardWorkspaceSync(workspaceId: string): void {
    practiceHistory.current?.abort();
    discardedSyncWorkspaceIdsRef.current.add(workspaceId);
    workspaceSyncGenerationsRef.current.set(
      workspaceId,
      (workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0) + 1,
    );
    abortWorkspaceRemoteSync(
      workspaceId,
      new Error(`Workspace remote sync was discarded: workspaceId=${workspaceId}`),
    );
    syncPromisesRef.current.delete(workspaceId);
    discardWorkspaceMediaUploads(workspaceId);
    mediaDownloads.discard(workspaceId);
    updateWorkspaceReviewModeIssues(workspaceId, () => []);
    needsResyncWorkspaceIdsRef.current.delete(workspaceId);
    syncingWorkspaceIdsRef.current.delete(workspaceId);
    refreshSyncIndicator();
  }, [abortWorkspaceRemoteSync, discardWorkspaceMediaUploads, mediaDownloads, practiceHistory, refreshSyncIndicator, updateWorkspaceReviewModeIssues]);

  const discardAllSyncWork = useCallback(async function discardAllSyncWork(
    runWhileDiscarding: () => Promise<void>,
  ): Promise<void> {
    const activeDiscard = discardAllSyncWorkPromiseRef.current;
    if (activeDiscard !== null) {
      return waitForRecoveryGuardedSyncPhase(activeDiscard);
    }

    const discardTask = (async (): Promise<void> => {
      isDiscardingAllSyncWorkRef.current = true;
      const activeSyncTasks = [...syncPromisesRef.current.values()];
      const activeLocalReadTasks = [...localReadPromisesRef.current.values()];
      const activeLocalMutationTasks = [...localMutationPromisesRef.current.values()];
      syncGenerationRef.current += 1;
      abortAllWorkspaceRemoteSyncs(new Error("All workspace remote sync work was discarded"));
      mediaDownloads.discard();
      const discardMediaUploadTask = discardAllMediaUploads();
      syncPromisesRef.current.clear();
      needsResyncWorkspaceIdsRef.current.clear();
      syncingWorkspaceIdsRef.current.clear();
      discardedSyncWorkspaceIdsRef.current.clear();
      setReviewModeFailures((current) => ({ userId: current.userId, byWorkspace: new Map() }));
      refreshSyncIndicator();

      try {
        await waitForRecoveryGuardedSyncPhase(Promise.allSettled([
          ...activeSyncTasks,
          ...activeLocalReadTasks,
          ...activeLocalMutationTasks,
          discardMediaUploadTask,
        ]));
        await waitForRecoveryGuardedSyncPhase(runWhileDiscarding());
      } finally {
        discardAllSyncWorkPromiseRef.current = null;
        isDiscardingAllSyncWorkRef.current = false;
      }
    })();
    discardAllSyncWorkPromiseRef.current = discardTask;
    return discardTask;
  }, [abortAllWorkspaceRemoteSyncs, discardAllMediaUploads, mediaDownloads, refreshSyncIndicator, waitForRecoveryGuardedSyncPhase]);

  const isCurrentWorkspaceSync = useCallback(function isCurrentWorkspaceSync(
    workspaceId: string,
    syncGeneration: number,
    workspaceSyncGeneration: number,
  ): boolean {
    return syncGeneration === syncGenerationRef.current
      && workspaceSyncGeneration === (workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0);
  }, []);

  const requireWorkspaceSyncNotDiscarded = useCallback(function requireWorkspaceSyncNotDiscarded(
    workspaceId: string,
    syncGeneration: number,
    workspaceSyncGeneration: number,
  ): void {
    if (
      isCurrentWorkspaceSync(workspaceId, syncGeneration, workspaceSyncGeneration) === false
      || discardedSyncWorkspaceIdsRef.current.has(workspaceId)
    ) {
      throw createWorkspaceSyncDiscardedError(workspaceId);
    }
  }, [isCurrentWorkspaceSync]);

  const isStaleWorkspaceNotFoundError = useCallback(function isStaleWorkspaceNotFoundError(
    workspaceId: string,
    error: unknown,
  ): boolean {
    return isWorkspaceNotFoundError(error) && isVisibleWorkspace(workspaceId) === false;
  }, [isVisibleWorkspace]);

  const runLocalDataRead = useCallback(function runLocalDataRead<ResultType>(
    createReadTask: () => Promise<ResultType>,
  ): Promise<ResultType> {
    if (isDiscardingAllSyncWorkRef.current) {
      throw new Error("Workspace is unavailable");
    }

    indexedDbOpenRecoveryState.throwIfFailed();
    let readTask: Promise<ResultType>;
    try {
      readTask = createReadTask();
    } catch (error) {
      markIndexedDbOpenRecoveryFailure(error);
      indexedDbOpenRecoveryState.throwIfFailed();
      throw error;
    }
    const guardedReadTask = readTask.then(
      (result: ResultType): ResultType => {
        indexedDbOpenRecoveryState.throwIfFailed();
        return result;
      },
      (error: unknown): never => {
        markIndexedDbOpenRecoveryFailure(error);
        indexedDbOpenRecoveryState.throwIfFailed();
        throw error;
      },
    );
    const trackedReadTask = guardedReadTask.finally(() => {
      localReadPromisesRef.current.delete(trackedReadTask);
    });
    localReadPromisesRef.current.add(trackedReadTask);
    return trackedReadTask;
  }, [indexedDbOpenRecoveryState, markIndexedDbOpenRecoveryFailure]);

  const refreshLocalMetadata = useCallback(async function refreshLocalMetadata(workspaceId: string): Promise<void> {
    if (isDiscardingAllSyncWorkRef.current || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const metadataGeneration = syncGenerationRef.current;
    const [workspaceSettings, cloudSettings] = await runLocalDataRead(() => Promise.all([
      waitForRecoveryGuardedSyncPhase(loadWorkspaceSettings(workspaceId)),
      waitForRecoveryGuardedSyncPhase(loadCloudSettings()),
    ])).catch((error: unknown): never => {
      const normalizedError = normalizeCaughtError(error);
      if (isIndexedDbOpenRecoveryFailureMark(markIndexedDbOpenRecoveryFailure(normalizedError))) {
        throw normalizedError;
      }

      throw error;
    });
    if (
      metadataGeneration !== syncGenerationRef.current
      || isDiscardingAllSyncWorkRef.current
      || indexedDbOpenRecoveryState.hasFailed()
    ) {
      return;
    }

    setCloudSettings(cloudSettings);
    if (isVisibleWorkspace(workspaceId)) {
      setWorkspaceSettings(workspaceSettings);
    }
  }, [indexedDbOpenRecoveryState, isVisibleWorkspace, markIndexedDbOpenRecoveryFailure, runLocalDataRead, setCloudSettings, setWorkspaceSettings, waitForRecoveryGuardedSyncPhase]);

  // Resolves true when the workspace is still the visible one, so its views may re-read local data.
  const refreshVisibleWorkspaceMetadata = useCallback(async function refreshVisibleWorkspaceMetadata(
    workspaceId: string,
  ): Promise<boolean> {
    const metadataGeneration = syncGenerationRef.current;
    await waitForRecoveryGuardedSyncPhase(refreshLocalMetadata(workspaceId));
    return metadataGeneration === syncGenerationRef.current
      && indexedDbOpenRecoveryState.hasFailed() === false
      && isVisibleWorkspace(workspaceId);
  }, [indexedDbOpenRecoveryState, isVisibleWorkspace, refreshLocalMetadata, waitForRecoveryGuardedSyncPhase]);

  const refreshWorkspaceView = useCallback(async function refreshWorkspaceView(workspaceId: string): Promise<void> {
    if (await waitForRecoveryGuardedSyncPhase(refreshVisibleWorkspaceMetadata(workspaceId))) {
      mediaDownloads.reconcile(workspaceId);
      bumpLocalReadVersion();
    }
  }, [bumpLocalReadVersion, mediaDownloads, refreshVisibleWorkspaceMetadata, waitForRecoveryGuardedSyncPhase]);

  const refreshWorkspaceViewAfterRemoteChanges = useCallback(async function refreshWorkspaceViewAfterRemoteChanges(
    workspaceId: string,
  ): Promise<void> {
    if (await waitForRecoveryGuardedSyncPhase(refreshVisibleWorkspaceMetadata(workspaceId))) {
      bumpLocalReadVersionForSyncAppliedRemoteChanges();
    }
  }, [bumpLocalReadVersionForSyncAppliedRemoteChanges, refreshVisibleWorkspaceMetadata, waitForRecoveryGuardedSyncPhase]);
  // Mirrored during render so a new callback identity never drops a change another tab announced while hidden.
  const refreshWorkspaceViewAfterRemoteChangesRef = useRef(refreshWorkspaceViewAfterRemoteChanges);
  refreshWorkspaceViewAfterRemoteChangesRef.current = refreshWorkspaceViewAfterRemoteChanges;

  // Batch other tabs' changes so ratings in one window never re-read another window per rating:
  // docs/fsrs-scheduling-logic.md#non-blocking-review
  useEffect(() => {
    if (activeWorkspaceId === null || localDataOwnerId === null) {
      return;
    }

    const workspaceId = activeWorkspaceId;
    const ownerId = localDataOwnerId;
    const pendingDeferrals = new Set<string>();
    let pendingProgressRefreshFromOtherTabs: DeferredProgressRefresh | null = null;
    let pendingWorkspaceRefresh = false;
    let refreshFromOtherTabsTimeoutId: number | null = null;
    function clearRefreshFromOtherTabsTimeout(): void {
      if (refreshFromOtherTabsTimeoutId !== null) {
        window.clearTimeout(refreshFromOtherTabsTimeoutId);
        refreshFromOtherTabsTimeoutId = null;
      }
    }
    function refreshAfterChangesFromOtherTabs(): void {
      clearRefreshFromOtherTabsTimeout();
      if (pendingDeferrals.size > 0) {
        const cardIds = [...pendingDeferrals];
        pendingDeferrals.clear();
        notifyReviewDeferralChanges(ownerId, workspaceId, cardIds);
      }
      if (pendingProgressRefreshFromOtherTabs === null) {
        return;
      }

      scheduleDeferredProgressRefresh(pendingProgressRefreshFromOtherTabs);
      pendingProgressRefreshFromOtherTabs = null;
      if (pendingWorkspaceRefresh) {
        pendingWorkspaceRefresh = false;
        runSyncInBackground(refreshWorkspaceViewAfterRemoteChangesRef.current(workspaceId));
      }
    }
    function addPendingChangeFromOtherTabs(progressRefresh: WorkspaceLocalDataChange): void {
      pendingWorkspaceRefresh ||= !progressRefresh.progressOnly;
      pendingProgressRefreshFromOtherTabs = pendingProgressRefreshFromOtherTabs === null
        ? progressRefresh
        : mergeDeferredProgressRefreshes(pendingProgressRefreshFromOtherTabs, progressRefresh);
    }
    function handleChangeFromOtherTabs(progressRefresh: WorkspaceLocalDataChange): void {
      if (progressRefresh.mayChangeCardMedia) mediaDownloads.reconcile(workspaceId);
      if (progressRefresh.reviewDeferralCardIds !== undefined) {
        for (const cardId of progressRefresh.reviewDeferralCardIds) pendingDeferrals.add(cardId);
        if (progressRefresh.didChangeLocalProgress || progressRefresh.didChangeServerProgress) {
          addPendingChangeFromOtherTabs({ ...progressRefresh, didChangeReviewSchedule: false });
        }
      } else {
        addPendingChangeFromOtherTabs(progressRefresh);
      }
      if (document.visibilityState === "visible") {
        clearRefreshFromOtherTabsTimeout();
        refreshFromOtherTabsTimeoutId = window.setTimeout(refreshAfterChangesFromOtherTabs, progressDeferredRefreshDelayMs);
      }
    }
    function handleVisibilityChange(): void {
      if (document.visibilityState === "visible") {
        refreshAfterChangesFromOtherTabs();
      } else {
        clearRefreshFromOtherTabsTimeout();
      }
    }
    // Side-by-side windows both stay visible, so moving to this one fires only focus; with nothing pending it is a no-op.
    function handleWindowFocus(): void {
      refreshAfterChangesFromOtherTabs();
    }
    // A page restored from the back/forward cache missed every announcement made while it was cached.
    function handlePageShow(event: PageTransitionEvent): void {
      if (event.persisted) {
        addPendingChangeFromOtherTabs(fullDeferredProgressRefresh);
        if (document.visibilityState === "visible") {
          refreshAfterChangesFromOtherTabs();
        }
      }
    }

    const unsubscribe = subscribeToWorkspaceLocalDataChangesFromOtherTabs(localDataOwnerId, workspaceId, handleChangeFromOtherTabs);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      unsubscribe();
      clearRefreshFromOtherTabsTimeout();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [activeWorkspaceId, localDataOwnerId, mediaDownloads]);

  const publishWorkspaceSettings = useCallback(function publishWorkspaceSettings(
    workspaceId: string,
    workspaceSettings: WorkspaceSchedulerSettings,
  ): void {
    if (isVisibleWorkspace(workspaceId)) {
      setWorkspaceSettings(workspaceSettings);
    }
  }, [isVisibleWorkspace, setWorkspaceSettings]);

  const reportGlobalSyncError = useCallback(function reportGlobalSyncError(report: SyncFailureReport): void {
    markIndexedDbOpenRecoveryFailure(report.error);
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    setErrorMessage(getErrorMessage(report.error));
    if (report.wasCaptured) {
      setTechnicalError(report.error);
    } else {
      setTechnicalError(null);
    }
  }, [indexedDbOpenRecoveryState, markIndexedDbOpenRecoveryFailure, setErrorMessage, setTechnicalError]);

  const ignoreSyncError = useCallback(function ignoreSyncError(_report: SyncFailureReport): void {
  }, []);

  const waitForWorkspaceSyncToSettle = useCallback(async function waitForWorkspaceSyncToSettle(
    workspaceId: string,
  ): Promise<void> {
    while (true) {
      indexedDbOpenRecoveryState.throwIfFailed();
      const activeSync = syncPromisesRef.current.get(workspaceId);
      if (activeSync === undefined) {
        return;
      }

      await waitForRecoveryGuardedSyncPhase(activeSync);
    }
  }, [indexedDbOpenRecoveryState, waitForRecoveryGuardedSyncPhase]);

  const runSyncForWorkspaceInternal = useCallback(async function runSyncForWorkspaceInternal(
    workspace: WorkspaceSummary,
    reportSyncError: (report: SyncFailureReport) => void,
    exclusiveMaintenanceLock?: "held",
  ): Promise<WorkspaceSyncOutcome> {
    if (
      isDiscardingAllSyncWorkRef.current
      || indexedDbOpenRecoveryState.hasFailed()
      || session === null
      || (sessionVerificationState !== "verified"
        && (session.browserGuestCapabilities?.isGuest !== true || !isDrainingBrowserGuestInThisTab()))
    ) {
      return "skipped";
    }

    const guestVerificationGeneration = session.browserGuestCapabilities?.isGuest === true
      ? readBrowserGuestVerificationGeneration(session.userId) : null;
    if (session.browserGuestCapabilities?.isGuest === true && guestVerificationGeneration === null) return "skipped";

    // A resume callback can still hold the previous render's session after /me changed the transport identity.
    const transportAccountId = getCachedSessionAccountId();
    if (transportAccountId !== null && transportAccountId !== (session.canonicalAccountId ?? session.userId)) return "skipped";

    const workspaceId = workspace.workspaceId;
    const syncGeneration = syncGenerationRef.current;
    const workspaceSyncGeneration = workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0;
    if (discardedSyncWorkspaceIdsRef.current.has(workspaceId)) {
      return "skipped";
    }

    const activeSync = syncPromisesRef.current.get(workspaceId);
    if (activeSync !== undefined) {
      needsResyncWorkspaceIdsRef.current.add(workspaceId);
      return waitForRecoveryGuardedSyncPhase(activeSync);
    }

    syncingWorkspaceIdsRef.current.add(workspaceId);
    refreshSyncIndicator();
    const syncAbortController = new AbortController();
    const {
      signal: lifecycleSignal,
      dispose: disposeSyncSignal,
    } = combineAbortSignals([
      indexedDbOpenRecoveryState.signal,
      syncAbortController.signal,
    ]);
    const { signal: syncSignal, dispose: unbindSyncIdentity } = bindSessionIdentitySignal(lifecycleSignal);
    syncAbortControllersRef.current.set(workspaceId, syncAbortController);

    const owner = { userId: session.userId, workspaceId };
    const createSyncTask = async (): Promise<WorkspaceSyncOutcome> => {
      let hasUnresolvedMaintenance = false;
      const acknowledgedCreations: Array<string> = [];
      let didCompleteSync = false;
      let didCacheOwnerChange = false;
      let syncInstallationId: string | null = null;
      const syncRunId = createSyncRunId();
      const requireCurrentWorkspaceSync = function requireCurrentWorkspaceSync(currentWorkspaceId: string): void {
        syncSignal.throwIfAborted();
        requireWorkspaceSyncNotDiscarded(currentWorkspaceId, syncGeneration, workspaceSyncGeneration);
        if (guestVerificationGeneration !== null) requireBrowserGuestVerificationGeneration(session.userId, guestVerificationGeneration);
      };
      const publishCurrentWorkspaceSettings = function publishCurrentWorkspaceSettings(
        currentWorkspaceId: string,
        workspaceSettings: WorkspaceSchedulerSettings,
      ): void {
        requireCurrentWorkspaceSync(currentWorkspaceId);
        publishWorkspaceSettings(currentWorkspaceId, workspaceSettings);
      };
      const refreshCurrentWorkspaceViewAfterRemoteChanges = async function refreshCurrentWorkspaceViewAfterRemoteChanges(
        currentWorkspaceId: string,
      ): Promise<void> {
        requireCurrentWorkspaceSync(currentWorkspaceId);
        mediaDownloads.reconcile(currentWorkspaceId);
        await waitForRecoveryGuardedSyncPhase(refreshWorkspaceViewAfterRemoteChanges(currentWorkspaceId));
        requireCurrentWorkspaceSync(currentWorkspaceId);
      };
      const refreshCurrentWorkspaceMetadata = async function refreshCurrentWorkspaceMetadata(
        currentWorkspaceId: string,
      ): Promise<void> {
        requireCurrentWorkspaceSync(currentWorkspaceId);
        await waitForRecoveryGuardedSyncPhase(refreshVisibleWorkspaceMetadata(currentWorkspaceId));
        requireCurrentWorkspaceSync(currentWorkspaceId);
      };
      const observeWorkspaceSyncFailure = function observeWorkspaceSyncFailure(error: Error): boolean {
        Object.assign(error, {
          syncRunId,
        });
        return error instanceof WorkspaceMaintenancePendingError ? false : observeSyncFailure({
          error,
          userId: session.userId,
          workspaceId,
          installationId: syncInstallationId,
        });
      };
      const observeAndReportSyncFailure = function observeAndReportSyncFailure(error: Error): Error {
        const wasCaptured = observeWorkspaceSyncFailure(error);
        const visibleError = hasUnresolvedMaintenance && !(error instanceof WorkspaceMaintenancePendingError)
          ? new WorkspaceMaintenancePendingError(maintenanceOutcomeUnknownMessage, { cause: error })
          : error;
        const wasVisibleErrorCaptured = visibleError === error && wasCaptured;
        const isPresentedByCaller = syncFailurePresentersRef.current.get(syncTask)?.() === true;
        const observedError = attachSyncFailureObservation(visibleError, wasVisibleErrorCaptured, isPresentedByCaller);
        if (isPresentedByCaller === false) {
          reportSyncError({ error: observedError, wasCaptured: wasVisibleErrorCaptured });
        }
        return observedError;
      };

      try {
        if (session.browserGuestCapabilities?.isGuest === true) requireBrowserGuestSyncReady(session.userId);
        requireCurrentWorkspaceSync(workspaceId);
        const cloudSettings = await waitForRecoveryGuardedSyncPhase(loadCloudSettings());
        requireCurrentWorkspaceSync(workspaceId);
        if (indexedDbOpenRecoveryState.hasFailed()) {
          return "skipped";
        }

        if (cloudSettings?.linkedUserId !== session.userId) {
          throw new SyncCacheOwnerChangedError("Local sync owner differs from the verified session; preserve local data and reload.");
        }
        const installationId = requireCloudInstallationId(cloudSettings);
        syncInstallationId = installationId;
        const pendingMaintenance = session.browserGuestCapabilities?.isGuest === true
          ? null
          : readWorkspaceMaintenanceRecovery(owner);
        if (pendingMaintenance?.stage === "unresolved") {
          hasUnresolvedMaintenance = true;
          const isSettled = await waitForRecoveryGuardedSyncPhase(pendingMaintenance.reconcile(syncSignal));
          requireCurrentWorkspaceSync(workspaceId);
          if (!isSettled) throw new WorkspaceMaintenancePendingError(maintenanceOutcomeUnknownMessage);
        }
        const pendingConversion = readPendingGuestConversion();
        const isDemoOnlyConversionDestination = pendingConversion?.destinationUserId === session.userId
          && pendingConversion.selection?.type === "existing"
          && pendingConversion.selection.discardDemoOnly === true
          && pendingConversion.selection.workspaceId === workspaceId;
        const reviewModeSyncIssues: Array<ReviewModeSyncIssue> = [];
        const syncFlags = await waitForRecoveryGuardedSyncPhase(runWorkspaceRemoteSync({
          userId: session.userId,
          syncAccount: verifiedSyncAccount(session),
          workspaceId,
          installationId,
          syncRunId,
          signal: syncSignal,
          hasFailed: indexedDbOpenRecoveryState.hasFailed,
          indexedDbOpenRecoveryState,
          isOnlyWorkspaceForUser: isOnlyWorkspaceOfAccount(availableWorkspacesRef.current, workspaceId)
            && !isDemoOnlyConversionDestination
            && (session.browserGuestCapabilities?.isGuest !== true || allowBrowserGuestInitialSeed(session.userId)),
          requireWorkspaceSyncNotDiscarded: requireCurrentWorkspaceSync,
          publishWorkspaceSettings: publishCurrentWorkspaceSettings,
          onReviewModeSyncUnavailable: (...issues) => {
            requireCurrentWorkspaceSync(workspaceId);
            const fresh = issues.filter((issue) => !reviewModeSyncIssues.some((reported) => matchesReviewModeSyncIssue(reported, issue)));
            if (fresh.length === 0) return;
            reviewModeSyncIssues.push(...fresh);
            if (fresh.some((issue) => issue.kind === "study" && issue.reason === "rejected")) invalidateLocalProgress();
            updateWorkspaceReviewModeIssues(workspaceId, (previous) => [
              ...fresh,
              ...previous.filter((issue) => !fresh.some((reported) => matchesReviewModeSyncIssue(reported, issue))),
            ]);
          },
          onCardAdditionAcknowledged: (createdAt) => { acknowledgedCreations.push(createdAt); },
          publishCommittedHotChanges: async (currentWorkspaceId, changes) => {
            requireCurrentWorkspaceSync(currentWorkspaceId);
            const progressRefresh: DeferredProgressRefresh = {
              didChangeLocalProgress: false,
              didChangeReviewSchedule: changes.didChangeReviewSchedule,
              didChangeServerProgress: false,
            };
            announceWorkspaceLocalDataChangeToOtherTabs(session.userId, currentWorkspaceId, {
              ...progressRefresh, mayChangeCardMedia: changes.didApplyRemoteChanges ? true : undefined,
            });
            scheduleDeferredProgressRefresh(progressRefresh);
            if (changes.didApplyRemoteChanges) {
              await refreshCurrentWorkspaceViewAfterRemoteChanges(currentWorkspaceId);
            }
          },
          refreshWorkspaceView: refreshCurrentWorkspaceViewAfterRemoteChanges,
        }));

        if (indexedDbOpenRecoveryState.hasFailed()) {
          return "skipped";
        }

        // Cleared before the refresh: a failure from here on sets it again in the catch below.
        const hadFailedSyncSinceLastViewRefresh = workspaceIdsWithFailedSyncSinceLastViewRefreshRef.current.delete(workspaceId);
        const shouldRefreshWorkspace = hadFailedSyncSinceLastViewRefresh || pendingMaintenance !== null;
        const didApplyRemoteChanges = shouldRefreshWorkspace || syncFlags.didApplyRemoteChanges;
        const progressRefresh: DeferredProgressRefresh = shouldRefreshWorkspace
          ? fullDeferredProgressRefresh
          : {
            didChangeLocalProgress: syncFlags.didChangeProgressHistory,
            didChangeReviewSchedule: syncFlags.didChangeReviewSchedule,
            didChangeServerProgress: syncFlags.didChangeProgressHistory,
          };
        if (didApplyRemoteChanges) {
          announceWorkspaceLocalDataChangeToOtherTabs(session.userId, workspaceId, { ...progressRefresh, mayChangeCardMedia: true });
        }
        // Views re-read local data only when the pull applied remote changes, never for the echo of this
        // browser's own ratings: docs/fsrs-scheduling-logic.md#non-blocking-review
        await waitForRecoveryGuardedSyncPhase(didApplyRemoteChanges
          ? refreshCurrentWorkspaceViewAfterRemoteChanges(workspaceId)
          : refreshCurrentWorkspaceMetadata(workspaceId));
        if (indexedDbOpenRecoveryState.hasFailed()) {
          return "skipped";
        }

        scheduleDeferredProgressRefresh(progressRefresh);
        // A retired rejection cannot be fetched again. Keep it through hidden retries until shown.
        const displayed = displayedReviewModeIssues.current;
        updateWorkspaceReviewModeIssues(workspaceId, (previous) => previous.filter((issue) =>
          reviewModeSyncIssues.includes(issue) || (issue.reason === "rejected" && !displayed.has(issue))));
        if (isVisibleWorkspace(workspaceId)) setErrorMessage("");
        if (reviewModeSyncIssues.length === 0) observeSyncSuccess(workspaceId);
        if (session.browserGuestCapabilities?.isGuest === true) markBrowserGuestHydrated(session.userId);
        runMediaUploadTransfersForWorkspace(workspace);
        mediaDownloads.wake(workspaceId);
        pendingMaintenance?.retireAfterSync();
        didCompleteSync = true;
        return "completed";
      } catch (error) {
        // Set on every failure and discard, never re-read here, so offline ticks never rebuild.
        workspaceIdsWithFailedSyncSinceLastViewRefreshRef.current.add(workspaceId);
        const normalizedError = normalizeCaughtError(error);
        markIndexedDbOpenRecoveryFailure(normalizedError);
        indexedDbOpenRecoveryState.throwIfFailed();

        if (syncSignal.aborted || isCurrentWorkspaceSync(workspaceId, syncGeneration, workspaceSyncGeneration) === false) {
          return "skipped";
        }

        if (isAuthRedirectError(error)) {
          throw error;
        }

        if (isWorkspaceSyncDiscardedError(error)) {
          return "skipped";
        }

        // Every guest re-verification schedules a fresh sync, which replaces this stopped attempt.
        if (error instanceof BrowserGuestSessionInvalidatedError) {
          return "skipped";
        }

        if (discardedSyncWorkspaceIdsRef.current.has(workspaceId)) {
          return "skipped";
        }

        if (isStaleWorkspaceNotFoundError(workspaceId, error)) {
          mediaDownloads.discard(workspaceId);
          discardedSyncWorkspaceIdsRef.current.add(workspaceId);
          updateWorkspaceReviewModeIssues(workspaceId, () => []);
          needsResyncWorkspaceIdsRef.current.delete(workspaceId);
          return "skipped";
        }

        if (normalizedError instanceof SyncCacheOwnerChangedError) {
          mediaDownloads.discard();
          didCacheOwnerChange = true;
          needsResyncWorkspaceIdsRef.current.clear();
          requireSyncCacheOwnerReload(normalizedError, () => {
            observeWorkspaceSyncFailure(normalizedError);
          });
          throw normalizedError;
        }

        throw observeAndReportSyncFailure(normalizedError);
      } finally {
        if (!didCacheOwnerChange && (didCompleteSync || acknowledgedCreations.length > 0)
          && syncInstallationId !== null && !indexedDbOpenRecoveryState.hasFailed()
          && !syncSignal.aborted && isCurrentWorkspaceSync(workspaceId, syncGeneration, workspaceSyncGeneration)) {
          onCardAdditionSyncSettled({ userId: session.userId, installationId: syncInstallationId }, syncSignal, acknowledgedCreations);
        }
      }
    };
    const runGuestSyncTask = async (): Promise<WorkspaceSyncOutcome> => {
      try {
        return await runWithBrowserGuestWorkLock(syncSignal, createSyncTask);
      } catch (error) {
        // Aborted while queued for the guest lock, before createSyncTask could check its generation.
        markIndexedDbOpenRecoveryFailure(normalizeCaughtError(error));
        indexedDbOpenRecoveryState.throwIfFailed();

        if (syncSignal.aborted || isCurrentWorkspaceSync(workspaceId, syncGeneration, workspaceSyncGeneration) === false) {
          return "skipped";
        }

        throw error;
      }
    };
    const runRegisteredSyncTask = (): Promise<WorkspaceSyncOutcome> => {
      if (exclusiveMaintenanceLock === "held") return createSyncTask();
      // An exclusive maintenance holder may join a registered sync while starting its own pull.
      return runWithWorkspaceSyncLock(owner, createSyncTask);
    };
    const syncTask = Promise.resolve().then(session.browserGuestCapabilities?.isGuest === true
      ? runGuestSyncTask
      : runRegisteredSyncTask).finally(() => {
      unbindSyncIdentity();
      disposeSyncSignal();
      if (syncAbortControllersRef.current.get(workspaceId) === syncAbortController) {
        syncAbortControllersRef.current.delete(workspaceId);
        syncPromisesRef.current.delete(workspaceId);
      }
      if (
        isCurrentWorkspaceSync(workspaceId, syncGeneration, workspaceSyncGeneration)
        && indexedDbOpenRecoveryState.hasFailed() === false
      ) {
        syncingWorkspaceIdsRef.current.delete(workspaceId);
        refreshSyncIndicator();

        const needsResync = needsResyncWorkspaceIdsRef.current.has(workspaceId);
        needsResyncWorkspaceIdsRef.current.delete(workspaceId);
        if (
          needsResync
          && !syncSignal.aborted
          && indexedDbOpenRecoveryState.hasFailed() === false
          && discardedSyncWorkspaceIdsRef.current.has(workspaceId) === false
        ) {
          runSyncInBackground(runSyncForWorkspace(workspace));
        }
      }
    });

    syncPromisesRef.current.set(workspaceId, syncTask);
    return syncTask;
  }, [
    indexedDbOpenRecoveryState,
    isCurrentWorkspaceSync,
    isVisibleWorkspace,
    maintenanceOutcomeUnknownMessage,
    markIndexedDbOpenRecoveryFailure,
    mediaDownloads,
    onCardAdditionSyncSettled,
    publishWorkspaceSettings,
    refreshSyncIndicator,
    refreshVisibleWorkspaceMetadata,
    refreshWorkspaceViewAfterRemoteChanges,
    requireSyncCacheOwnerReload,
    requireWorkspaceSyncNotDiscarded,
    runMediaUploadTransfersForWorkspace,
    session,
    sessionVerificationState,
    updateWorkspaceReviewModeIssues,
    isStaleWorkspaceNotFoundError,
    waitForRecoveryGuardedSyncPhase,
  ]);

  const runSyncForWorkspace = useCallback(async function runSyncForWorkspace(
    workspace: WorkspaceSummary,
  ): Promise<void> {
    indexedDbOpenRecoveryState.throwIfFailed();
    const outcome = await waitForRecoveryGuardedSyncPhase(runSyncForWorkspaceInternal(workspace, reportGlobalSyncError));
    if (outcome === "contended") throw new WorkspaceMaintenancePendingError(maintenanceSyncFailureMessage);
  }, [indexedDbOpenRecoveryState, maintenanceSyncFailureMessage, reportGlobalSyncError, runSyncForWorkspaceInternal, waitForRecoveryGuardedSyncPhase]);

  const requireFreshWorkspaceSync = useCallback(async function requireFreshWorkspaceSync(
    workspace: WorkspaceSummary,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    signal?.throwIfAborted();
    const { workspaceId } = workspace;
    const syncGeneration = syncGenerationRef.current;
    const workspaceSyncGeneration = workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0;
    let previousSync = syncPromisesRef.current.get(workspaceId);
    while (previousSync !== undefined) {
      await waitForRecoveryGuardedSyncPhase(previousSync);
      signal?.throwIfAborted();
      previousSync = syncPromisesRef.current.get(workspaceId);
    }

    requireWorkspaceSyncNotDiscarded(workspaceId, syncGeneration, workspaceSyncGeneration);
    if (!isVisibleWorkspace(workspaceId)) throw createWorkspaceSyncDiscardedError(workspaceId);

    const outcome = await waitForRecoveryGuardedSyncPhase(runSyncForWorkspaceInternal(workspace, reportGlobalSyncError));
    signal?.throwIfAborted();
    if (outcome === "contended") throw new WorkspaceMaintenancePendingError(maintenanceSyncFailureMessage);
    if (outcome !== "completed" || !isVisibleWorkspace(workspaceId)) throw createWorkspaceSyncDiscardedError(workspaceId);
    requireWorkspaceSyncNotDiscarded(workspaceId, syncGeneration, workspaceSyncGeneration);
  }, [
    isVisibleWorkspace, maintenanceSyncFailureMessage, reportGlobalSyncError, requireWorkspaceSyncNotDiscarded,
    runSyncForWorkspaceInternal, waitForRecoveryGuardedSyncPhase,
  ]);

  const runSync = useCallback(async function runSync(signal?: AbortSignal): Promise<void> {
    indexedDbOpenRecoveryState.throwIfFailed();
    if (activeWorkspace === null) {
      return;
    }

    await requireFreshWorkspaceSync(activeWorkspace, signal);
  }, [activeWorkspace, indexedDbOpenRecoveryState, requireFreshWorkspaceSync]);

  const joinOrStartWorkspaceSync = useCallback(function joinOrStartWorkspaceSync(
    workspace: WorkspaceSummary,
    presentSyncFailure?: () => boolean,
  ): Promise<WorkspaceSyncOutcome> {
    const { workspaceId } = workspace;
    function joinOrStartCurrentSync(): Promise<WorkspaceSyncOutcome> {
      const sync = syncPromisesRef.current.get(workspaceId) ?? runSyncForWorkspaceInternal(workspace, reportGlobalSyncError);
      // The async starter wraps the task that reports failures.
      const task = syncPromisesRef.current.get(workspaceId);
      if (presentSyncFailure !== undefined && task !== undefined) {
        syncFailurePresentersRef.current.set(task, presentSyncFailure);
      }
      return sync;
    }

    const hadActiveSync = syncPromisesRef.current.has(workspaceId);
    const sync = joinOrStartCurrentSync();
    if (!hadActiveSync || sessionVerificationState !== "verified" || session?.canonicalAccountId === undefined
      || session.canonicalAccountId === session.userId) return sync;
    const syncGeneration = syncGenerationRef.current;
    const workspaceSyncGeneration = workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0;
    // Verification can cancel the old account's run before it leaves the workspace map.
    const identity = bindSessionIdentitySignal(indexedDbOpenRecoveryState.signal);
    return sync.then((outcome) => {
      const current = verifiedSessionRef.current;
      if (outcome !== "skipped" || identity.signal.aborted || isSyncWorkDiscarded(workspaceId)
        || !isCurrentWorkspaceSync(workspaceId, syncGeneration, workspaceSyncGeneration)
        || current?.userId !== session.userId
        || current.canonicalAccountId !== session.canonicalAccountId
        || getCachedSessionAccountId() !== session.canonicalAccountId) return outcome;
      return joinOrStartCurrentSync();
    }).finally(identity.dispose);
  }, [
    indexedDbOpenRecoveryState.signal, isCurrentWorkspaceSync, isSyncWorkDiscarded, reportGlobalSyncError,
    runSyncForWorkspaceInternal, session, sessionVerificationState,
  ]);

  const runSyncForWorkspaceOnStartup = useCallback(async function runSyncForWorkspaceOnStartup(
    workspace: WorkspaceSummary,
  ): Promise<void> {
    indexedDbOpenRecoveryState.throwIfFailed();
    await waitForRecoveryGuardedSyncPhase(joinOrStartWorkspaceSync(workspace));
  }, [indexedDbOpenRecoveryState, joinOrStartWorkspaceSync, waitForRecoveryGuardedSyncPhase]);

  const requireActiveWorkspaceSync = useCallback(async function requireActiveWorkspaceSync(
    workspaceId: string,
    presentSyncFailure: () => boolean,
  ): Promise<void> {
    indexedDbOpenRecoveryState.throwIfFailed();
    if (activeWorkspace?.workspaceId !== workspaceId || sessionVerificationState !== "verified") {
      throw createWorkspaceSyncDiscardedError(workspaceId);
    }

    const syncGeneration = syncGenerationRef.current;
    const workspaceSyncGeneration = workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0;
    const sync = joinOrStartWorkspaceSync(activeWorkspace, presentSyncFailure);
    const outcome = await waitForRecoveryGuardedSyncPhase(sync);
    if (outcome === "contended") throw new WorkspaceMaintenancePendingError(maintenanceSyncFailureMessage);
    if (outcome !== "completed" || isVisibleWorkspace(workspaceId) === false) {
      throw createWorkspaceSyncDiscardedError(workspaceId);
    }
    requireWorkspaceSyncNotDiscarded(workspaceId, syncGeneration, workspaceSyncGeneration);
  }, [
    activeWorkspace,
    indexedDbOpenRecoveryState,
    isVisibleWorkspace,
    maintenanceSyncFailureMessage,
    requireWorkspaceSyncNotDiscarded,
    joinOrStartWorkspaceSync,
    sessionVerificationState,
    waitForRecoveryGuardedSyncPhase,
  ]);

  const runSyncSilently = useCallback(async function runSyncSilently(): Promise<void> {
    indexedDbOpenRecoveryState.throwIfFailed();
    if (activeWorkspace === null) {
      return;
    }

    practiceHistory.current?.resume();
    const sync = syncPromisesRef.current.get(activeWorkspace.workspaceId)
      ?? runSyncForWorkspaceInternal(activeWorkspace, ignoreSyncError);
    const outcome = await waitForRecoveryGuardedSyncPhase(sync);
    if (outcome === "contended") throw new WorkspaceMaintenancePendingError(maintenanceSyncFailureMessage);
  }, [activeWorkspace, ignoreSyncError, indexedDbOpenRecoveryState, maintenanceSyncFailureMessage, practiceHistory,
    runSyncForWorkspaceInternal, waitForRecoveryGuardedSyncPhase]);

  const runMediaUploadTransfers = useCallback(function runMediaUploadTransfers(): void {
    if (activeWorkspace === null) {
      return;
    }

    runMediaUploadTransfersForWorkspace(activeWorkspace);
  }, [activeWorkspace, runMediaUploadTransfersForWorkspace]);

  useEffect(() => {
    if (
      indexedDbOpenRecoveryState.isFailed
      || sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || session === null
      || activeWorkspace === null
    ) {
      return;
    }

    void waitForRecoveryGuardedSyncPhase(refreshLocalMetadata(activeWorkspace.workspaceId)).catch((error: unknown): void => {
      const normalizedError = normalizeCaughtError(error);
      markIndexedDbOpenRecoveryFailure(normalizedError);
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      captureAppOperationError(normalizedError, {
        feature: "sync",
        operation: "refresh_local_metadata",
        userId: session.userId,
        workspaceId: activeWorkspace.workspaceId,
        installationId: null,
        entityId: null,
      });
    });
    runSyncInBackground(runSyncForWorkspaceOnStartup(activeWorkspace));
    runMediaUploadTransfersForWorkspace(activeWorkspace);
  }, [
    activeWorkspace,
    indexedDbOpenRecoveryState,
    markIndexedDbOpenRecoveryFailure,
    refreshLocalMetadata,
    runMediaUploadTransfersForWorkspace,
    runSyncForWorkspaceOnStartup,
    session,
    sessionLoadState,
    sessionVerificationState,
    waitForRecoveryGuardedSyncPhase,
  ]);

  useEffect(() => {
    if (
      indexedDbOpenRecoveryState.isFailed
      || sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || session === null
      || activeWorkspace === null
    ) {
      return;
    }

    const handleOnline = (): void => {
      practiceHistory.current?.refresh();
      runMediaUploadTransfersForWorkspace(activeWorkspace);
      if (session.browserGuestCapabilities?.isGuest !== true
        && hasPendingWorkspaceMaintenance({ userId: session.userId, workspaceId: activeWorkspace.workspaceId })) {
        runSyncInBackground(runSyncForWorkspaceOnStartup(activeWorkspace));
      }
    };

    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("online", handleOnline);
    };
  }, [
    activeWorkspace,
    indexedDbOpenRecoveryState.isFailed,
    practiceHistory,
    runMediaUploadTransfersForWorkspace,
    runSyncForWorkspaceOnStartup,
    session,
    sessionLoadState,
    sessionVerificationState,
  ]);

  const refreshLocalData = useCallback(async function refreshLocalData(): Promise<void> {
    indexedDbOpenRecoveryState.throwIfFailed();
    if (activeWorkspace === null) {
      return;
    }

    await waitForRecoveryGuardedSyncPhase(refreshWorkspaceView(activeWorkspace.workspaceId));
    await requireFreshWorkspaceSync(activeWorkspace, undefined);
  }, [activeWorkspace, indexedDbOpenRecoveryState, refreshWorkspaceView, requireFreshWorkspaceSync, waitForRecoveryGuardedSyncPhase]);

  const runWithCardMaintenanceSync = useCallback(async function runWithCardMaintenanceSync<T>(
    workspaceId: string,
    action: (sync: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (activeWorkspace?.workspaceId !== workspaceId || sessionVerificationState !== "verified"
      || session === null || session.browserGuestCapabilities?.isGuest === true) {
      throw createWorkspaceSyncDiscardedError(workspaceId);
    }

    const syncGeneration = syncGenerationRef.current;
    const workspaceSyncGeneration = workspaceSyncGenerationsRef.current.get(workspaceId) ?? 0;
    function requireCurrentWorkspace(): void {
      indexedDbOpenRecoveryState.throwIfFailed();
      requireWorkspaceSyncNotDiscarded(workspaceId, syncGeneration, workspaceSyncGeneration);
      if (!isVisibleWorkspace(workspaceId)) throw createWorkspaceSyncDiscardedError(workspaceId);
    }

    return runWithExclusiveWorkspaceMaintenance({ userId: session.userId, workspaceId }, async () => {
      requireCurrentWorkspace();
      return action(async () => {
        requireCurrentWorkspace();
        // A normal sync may still be retiring after releasing its lock. Start a new pull regardless of its result.
        let previousSync = syncPromisesRef.current.get(workspaceId);
        while (previousSync !== undefined) {
          await waitForRecoveryGuardedSyncPhase(Promise.allSettled([previousSync]));
          requireCurrentWorkspace();
          previousSync = syncPromisesRef.current.get(workspaceId);
        }
        const outcome = await runSyncForWorkspaceInternal(activeWorkspace, ignoreSyncError, "held");
        if (outcome !== "completed") throw createWorkspaceSyncDiscardedError(workspaceId);
        requireCurrentWorkspace();
        if ((await listOutboxRecords(workspaceId)).length !== 0) {
          throw new Error("Workspace outbox is not empty. Retry sync before changing study progress or tags.");
        }
        requireCurrentWorkspace();
      });
    });
  }, [
    activeWorkspace, ignoreSyncError, indexedDbOpenRecoveryState, isVisibleWorkspace, requireWorkspaceSyncNotDiscarded,
    runSyncForWorkspaceInternal, session, sessionVerificationState, waitForRecoveryGuardedSyncPhase,
  ]);

  const getCardById = useCallback(async function getCardById(cardId: string): Promise<Card> {
    if (activeWorkspace === null) {
      throw new Error("Workspace is unavailable");
    }

    return runLocalDataRead(() => requireCard(activeWorkspace.workspaceId, cardId));
  }, [activeWorkspace, runLocalDataRead]);

  const getDeckById = useCallback(async function getDeckById(deckId: string): Promise<Deck> {
    if (activeWorkspace === null) {
      throw new Error("Workspace is unavailable");
    }

    return runLocalDataRead(() => requireDeck(activeWorkspace.workspaceId, deckId));
  }, [activeWorkspace, runLocalDataRead]);

  const requireLocalWorkspaceMutationReady = useCallback(function requireLocalWorkspaceMutationReady(): void {
    if (isDiscardingAllSyncWorkRef.current || session === null || sessionLoadState === "guest_recovery"
      || (session.browserGuestCapabilities?.isGuest === true && (sessionVerificationState !== "verified"
        || readBrowserGuestVerificationGeneration(session.userId) === null))) {
      throw new Error("Workspace is unavailable");
    }

    indexedDbOpenRecoveryState.throwIfFailed();
  }, [indexedDbOpenRecoveryState, session, sessionLoadState, sessionVerificationState]);

  const runLocalWorkspaceMutation = useCallback(function runLocalWorkspaceMutation<T>(
    createMutationTask: () => Promise<T>,
  ): Promise<T> {
    requireLocalWorkspaceMutationReady();
    let mutationTask: Promise<T>;
    try {
      if (session?.browserGuestCapabilities?.isGuest === true) {
        requireBrowserGuestWritesReady(session.userId);
        const generation = readBrowserGuestVerificationGeneration(session.userId);
        if (generation === null) throw new Error("Browser guest session is unverified; local writes are paused.");
        mutationTask = runWithBrowserGuestLock("shared", async () => {
          requireBrowserGuestVerificationGeneration(session.userId, generation);
          requireBrowserGuestWritesReady(session.userId);
          return createMutationTask();
        });
      } else {
        if (session === null || activeWorkspaceId === null) throw new Error("Workspace is unavailable");
        const owner = { userId: session.userId, workspaceId: activeWorkspaceId };
        const mutationSyncGeneration = syncGenerationRef.current;
        const mutationWorkspaceGeneration = workspaceSyncGenerationsRef.current.get(activeWorkspaceId) ?? 0;
        mutationTask = runWithWorkspaceWriteLock(owner, async () => {
          requireLocalWorkspaceMutationReady();
          requireWorkspaceSyncNotDiscarded(activeWorkspaceId, mutationSyncGeneration, mutationWorkspaceGeneration);
          const pendingMaintenance = readWorkspaceMaintenanceRecovery(owner);
          if (pendingMaintenance !== null) {
            if (activeWorkspace !== null) runSyncInBackground(runSyncForWorkspaceOnStartup(activeWorkspace));
            throw new WorkspaceMaintenancePendingError(pendingMaintenance.stage === "unresolved"
              ? maintenanceOutcomeUnknownMessage
              : maintenanceSyncFailureMessage);
          }
          if (readPendingGuestConversion()?.destinationUserId === session.userId) {
            const settings = await loadCloudSettings();
            if (settings?.linkedUserId !== session.userId || settings.linkedWorkspaceId !== activeWorkspaceId) {
              throw new Error("The converted destination must be installed before writing workspace data.");
            }
          }
          return createMutationTask();
        });
      }
    } catch (error) {
      markIndexedDbOpenRecoveryFailure(error);
      indexedDbOpenRecoveryState.throwIfFailed();
      throw error;
    }
    const guardedMutationTask = mutationTask.then(
      (result: T): T => {
        indexedDbOpenRecoveryState.throwIfFailed();
        return result;
      },
      (error: unknown): never => {
        markIndexedDbOpenRecoveryFailure(error);
        indexedDbOpenRecoveryState.throwIfFailed();
        throw error;
      },
    );
    const trackedMutationTask = guardedMutationTask.finally(() => {
      localMutationPromisesRef.current.delete(trackedMutationTask);
    });
    localMutationPromisesRef.current.add(trackedMutationTask);
    return trackedMutationTask;
  }, [
    activeWorkspace, activeWorkspaceId, indexedDbOpenRecoveryState, maintenanceOutcomeUnknownMessage, maintenanceSyncFailureMessage,
    markIndexedDbOpenRecoveryFailure, requireLocalWorkspaceMutationReady, requireWorkspaceSyncNotDiscarded,
    runSyncForWorkspaceOnStartup, session,
  ]);

  const drainGuestWorkspace = useCallback(async function drainGuestWorkspace(): Promise<void> {
    if (session?.browserGuestCapabilities?.isGuest !== true || activeWorkspace === null) throw new Error("An active guest workspace is required for sign-in drain.");
    await Promise.all([...localMutationPromisesRef.current]);
    await waitForWorkspaceSyncToSettle(activeWorkspace.workspaceId);
    await runSyncForWorkspace(activeWorkspace);
    await waitForWorkspaceSyncToSettle(activeWorkspace.workspaceId);
    if ((await listOutboxRecords(activeWorkspace.workspaceId)).length !== 0) throw new Error("Guest outbox is not empty. Keep the guest session and retry sync before signing in.");
    await requireWorkspaceMediaUploadsCompleted(activeWorkspace.workspaceId);
  }, [activeWorkspace, runSyncForWorkspace, session, waitForWorkspaceSyncToSettle]);

  useEffect(() => subscribeToBrowserGuestChanges(() => {
    if (session?.browserGuestCapabilities?.isGuest !== true) return;
    const state = readBrowserGuestState();
    if (state?.status === "owned" && state.owner.userId === session.userId && state.owner.pending === null) return;
    syncGenerationRef.current += 1;
    abortAllWorkspaceRemoteSyncs(new Error("Browser guest ownership changed; sync is paused."));
    syncPromisesRef.current.clear();
    syncingWorkspaceIdsRef.current.clear();
    needsResyncWorkspaceIdsRef.current.clear();
    refreshSyncIndicator();
  }), [abortAllWorkspaceRemoteSyncs, refreshSyncIndicator, session]);

  const announceLocalWorkspaceChange = useCallback((workspaceId: string, progressRefresh: WorkspaceLocalDataChange): void => {
    if (localDataOwnerId !== null) {
      if (progressRefresh.mayChangeCardMedia) mediaDownloads.reconcile(workspaceId);
      announceWorkspaceLocalDataChangeToOtherTabs(localDataOwnerId, workspaceId, progressRefresh);
    }
  }, [localDataOwnerId, mediaDownloads]);

  const createCardItem = useCallback(async function createCardItem(input: CreateCardInput): Promise<Card> {
    if (activeWorkspaceId === null || activeWorkspace === null || session === null) {
      throw new Error("Workspace is unavailable");
    }

    const mutationResult = await runLocalWorkspaceMutation(() => createCardLocally(
      {
        workspaceId: activeWorkspaceId,
        userId: session.userId,
        input,
        clientUpdatedAt: nowIso(),
      },
      indexedDbOpenRecoveryState,
    ));
    indexedDbOpenRecoveryState.throwIfFailed();
    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, {
      mayChangeCardMedia: true,
      didChangeLocalProgress: false,
      didChangeReviewSchedule: mutationResult.didChangeReviewSchedule,
      didChangeServerProgress: false,
    });
    if (mutationResult.didChangeReviewSchedule) {
      invalidateLocalReviewSchedule();
    }
    runSyncInBackground(runSyncForWorkspace(activeWorkspace));
    if (mutationResult.recentTagSave !== null) {
      recordRecentTagBadges({ ...mutationResult.recentTagSave, userId: session.userId });
    }
    return mutationResult.card;
  }, [announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, bumpLocalReadVersion, indexedDbOpenRecoveryState, recordRecentTagBadges, runLocalWorkspaceMutation, runSyncForWorkspace, session]);

  const createDeckItem = useCallback(async function createDeckItem(input: CreateDeckInput): Promise<Deck> {
    if (activeWorkspaceId === null || activeWorkspace === null) {
      throw new Error("Workspace is unavailable");
    }

    const mutationResult = await runLocalWorkspaceMutation(() => createDeckLocally(
      {
        workspaceId: activeWorkspaceId,
        input,
        clientUpdatedAt: nowIso(),
      },
      indexedDbOpenRecoveryState,
    ));
    indexedDbOpenRecoveryState.throwIfFailed();
    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, deckProgressRefresh);
    runSyncInBackground(runSyncForWorkspace(activeWorkspace));
    return mutationResult.deck;
  }, [announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, bumpLocalReadVersion, indexedDbOpenRecoveryState, runLocalWorkspaceMutation, runSyncForWorkspace]);

  const updateCardItem = useCallback(async function updateCardItem(cardId: string, input: UpdateCardInput): Promise<Card> {
    if (activeWorkspaceId === null || activeWorkspace === null || session === null) {
      throw new Error("Workspace is unavailable");
    }

    const mutationResult = await runLocalWorkspaceMutation(() => updateCardLocally(
      {
        workspaceId: activeWorkspaceId,
        cardId,
        input,
        clientUpdatedAt: nowIso(),
      },
      indexedDbOpenRecoveryState,
    ));
    indexedDbOpenRecoveryState.throwIfFailed();
    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, {
      mayChangeCardMedia: true,
      didChangeLocalProgress: false,
      didChangeReviewSchedule: mutationResult.didChangeReviewSchedule,
      didChangeServerProgress: false,
    });
    if (mutationResult.didChangeReviewSchedule) {
      invalidateLocalReviewSchedule();
    }
    runSyncInBackground(runSyncForWorkspace(activeWorkspace));
    if (mutationResult.recentTagSave !== null) {
      recordRecentTagBadges({ ...mutationResult.recentTagSave, userId: session.userId });
    }
    return mutationResult.card;
  }, [announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, bumpLocalReadVersion, indexedDbOpenRecoveryState, recordRecentTagBadges, runLocalWorkspaceMutation, runSyncForWorkspace, session]);

  const updateDeckItem = useCallback(async function updateDeckItem(deckId: string, input: UpdateDeckInput): Promise<Deck> {
    if (activeWorkspaceId === null || activeWorkspace === null) {
      throw new Error("Workspace is unavailable");
    }

    const mutationResult = await runLocalWorkspaceMutation(() => updateDeckLocally(
      {
        workspaceId: activeWorkspaceId,
        deckId,
        input,
        clientUpdatedAt: nowIso(),
      },
      indexedDbOpenRecoveryState,
    ));
    indexedDbOpenRecoveryState.throwIfFailed();
    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, deckProgressRefresh);
    runSyncInBackground(runSyncForWorkspace(activeWorkspace));
    return mutationResult.deck;
  }, [announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, bumpLocalReadVersion, indexedDbOpenRecoveryState, runLocalWorkspaceMutation, runSyncForWorkspace]);

  const deleteCardItem = useCallback(async function deleteCardItem(cardId: string): Promise<Card> {
    if (activeWorkspaceId === null || activeWorkspace === null) {
      throw new Error("Workspace is unavailable");
    }

    const mutationResult = await runLocalWorkspaceMutation(() => deleteCardLocally(
      {
        workspaceId: activeWorkspaceId,
        cardId,
        clientUpdatedAt: nowIso(),
      },
      indexedDbOpenRecoveryState,
    ));
    indexedDbOpenRecoveryState.throwIfFailed();
    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, {
      mayChangeCardMedia: true,
      didChangeLocalProgress: false,
      didChangeReviewSchedule: mutationResult.didChangeReviewSchedule,
      didChangeServerProgress: false,
    });
    if (mutationResult.didChangeReviewSchedule) {
      invalidateLocalReviewSchedule();
    }
    runSyncInBackground(runSyncForWorkspace(activeWorkspace));
    return mutationResult.card;
  }, [announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, bumpLocalReadVersion, indexedDbOpenRecoveryState, runLocalWorkspaceMutation, runSyncForWorkspace]);

  const cleanUpMergedGuestDemoCards = useCallback(async function cleanUpMergedGuestDemoCards(
    workspaceId: string,
    capture: GuestDemoCapture,
  ): Promise<void> {
    if (activeWorkspace === null || activeWorkspace.workspaceId !== workspaceId) {
      throw new Error("Workspace is unavailable");
    }
    const didQueueCleanup = await runLocalWorkspaceMutation(() => queueMergedGuestDemoCleanup(workspaceId, capture, nowIso()));
    if (didQueueCleanup) runSyncInBackground(runSyncForWorkspace(activeWorkspace));
  }, [activeWorkspace, runLocalWorkspaceMutation, runSyncForWorkspace]);

  const deleteDeckItem = useCallback(async function deleteDeckItem(deckId: string): Promise<Deck> {
    if (activeWorkspaceId === null || activeWorkspace === null) {
      throw new Error("Workspace is unavailable");
    }

    const mutationResult = await runLocalWorkspaceMutation(() => deleteDeckLocally(
      {
        workspaceId: activeWorkspaceId,
        deckId,
        clientUpdatedAt: nowIso(),
      },
      indexedDbOpenRecoveryState,
    ));
    indexedDbOpenRecoveryState.throwIfFailed();
    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, deckProgressRefresh);
    runSyncInBackground(runSyncForWorkspace(activeWorkspace));
    return mutationResult.deck;
  }, [announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, bumpLocalReadVersion, indexedDbOpenRecoveryState, runLocalWorkspaceMutation, runSyncForWorkspace]);

  // Progress may already be visible when the Review screen's IndexedDB write commits.
  const reviewOwner = JSON.stringify([localDataOwnerId, cloudSettings?.linkedUserId, cloudSettings?.installationId, activeWorkspaceId]);
  const reviewOwnerRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    reviewOwnerRef.current = reviewOwner;
    return () => { reviewOwnerRef.current = null; };
  }, [reviewOwner]);

  const scheduleReviewSync = useCallback(function scheduleReviewSync(progress: DeferredProgressRefresh | null): void {
    if (activeWorkspace === null || reviewOwnerRef.current !== reviewOwner || indexedDbOpenRecoveryState.hasFailed()) return;
    if (progress !== null) scheduleDeferredProgressRefresh(progress);
    if (verifiedSessionRef.current !== null && navigator.onLine) runSyncInBackground(runSyncForWorkspace(activeWorkspace));
  }, [activeWorkspace, indexedDbOpenRecoveryState, reviewOwner, runSyncForWorkspace]);

  // Register each tap with the workspace lock immediately. Replica ID preparation is async,
  // so serialize the transactions even when several prepared cards are rated in one burst.
  const priorStudyWrite = useRef<Promise<void>>(Promise.resolve());
  const submitStudyItem = useCallback(async function submitStudyItem(tap: StudyTap | StudyUndo): Promise<StudyCommit> {
    if (activeWorkspaceId === null || activeWorkspace === null || session === null || cloudSettings === null) {
      throw new Error("Workspace is unavailable");
    }
    const previous = priorStudyWrite.current;
    const syncGeneration = syncGenerationRef.current;
    const workspaceGeneration = workspaceSyncGenerationsRef.current.get(activeWorkspaceId) ?? 0;
    const write = runLocalWorkspaceMutation(async () => {
      await previous;
      const guest = session.browserGuestCapabilities?.isGuest === true;
      if (cloudSettings.linkedUserId !== session.userId || (cloudSettings.cloudState === "guest") !== guest) {
        throw new SyncCacheOwnerChangedError("Review requires the current local workspace owner.");
      }
      const result = await commitStudyAction({
        workspaceId: activeWorkspaceId, userId: session.userId, installationId: requireCloudInstallationId(cloudSettings),
        guest, converting: !guest && readPendingGuestConversion()?.destinationUserId === session.userId,
        requireCurrentWorkspace: () => {
          requireWorkspaceSyncNotDiscarded(activeWorkspaceId, syncGeneration, workspaceGeneration);
          if (reviewOwnerRef.current !== reviewOwner) throw createWorkspaceSyncDiscardedError(activeWorkspaceId);
        },
      }, tap);
      if (tap.kind === "review_rating") await onReviewSaved(session.userId);
      return result;
    });
    // The submitting screen receives the error. A failed write must not block other cards.
    priorStudyWrite.current = write.then(() => undefined, () => undefined);
    const result = await write.catch((error: unknown): never => {
      if (error instanceof SyncCacheOwnerChangedError && reviewOwnerRef.current === reviewOwner) {
        requireSyncCacheOwnerReload(error, () => captureAppOperationError(error, {
          feature: "review", operation: "review_submit", userId: session.userId, workspaceId: activeWorkspaceId,
          installationId: cloudSettings.installationId, entityId: tap.kind === "undo" ? tap.targetActionId : tap.card.cardId,
        }));
      }
      throw error;
    });
    indexedDbOpenRecoveryState.throwIfFailed();
    if (reviewOwnerRef.current !== reviewOwner) return result;
    const { payload } = result.entry;
    const practice = "sessionId" in payload;
    const progress: WorkspaceLocalDataChange = {
      progressOnly: practice, didChangeCardTags: false, didChangeLocalProgress: result.didChangeProgressHistory,
      didChangeReviewSchedule: result.didChangeReviewSchedule, didChangeServerProgress: false,
      reviewDeferralCardIds: payload.kind === "review_later" ? [payload.cardId] : undefined,
    };
    const dueCountDelta = tap.kind === "review_rating" ? -1
      : tap.kind === "undo" && payload.kind === "review_rating" && Date.parse(payload.afterSchedule.dueAt) > tap.tappedAtMillis
        ? 1 : 0;
    setLocalReviewSchedule((value) => ({
      reviewScheduleVersion: value.reviewScheduleVersion + Number(result.didChangeReviewSchedule),
      lastLocalReview: {
        workspaceId: activeWorkspaceId, reviewedCard: result.card, dueCountDelta,
        reviewDeferredUntilMillis: result.didChangeReviewSchedule ? result.deferredUntilMillis : undefined,
        localReviewSequence: result.localReviewSequence,
      },
    }));
    publishStudyBadgeChange({
      userId: session.userId, workspaceId: activeWorkspaceId, installationId: cloudSettings.installationId,
    }, result.entry, tap.kind);
    announceLocalWorkspaceChange(activeWorkspaceId, progress);
    scheduleReviewSync(progress);
    return result;
  }, [
    announceLocalWorkspaceChange, activeWorkspace, activeWorkspaceId, cloudSettings, indexedDbOpenRecoveryState,
    onReviewSaved, requireSyncCacheOwnerReload, requireWorkspaceSyncNotDiscarded, reviewOwner, runLocalWorkspaceMutation,
    scheduleReviewSync, session, setLocalReviewSchedule,
  ]);

  const seedLinkedWorkspace = useCallback(async function seedLinkedWorkspace(
    request: TestSeedRequest,
  ): Promise<TestSeedResult> {
    if (
      activeWorkspace === null
      || activeWorkspaceId === null
      || sessionLoadState !== "ready"
      || sessionVerificationState !== "verified"
      || session === null
      || isDiscardingAllSyncWorkRef.current
    ) {
      throw new Error("Linked workspace is not ready for deterministic seed data");
    }

    validateSeedRequest(request);
    await runLocalDataRead(() => ensureWorkspaceSeedReady({
      indexedDbOpenRecoveryState,
      workspace: activeWorkspace,
      waitForWorkspaceSyncToSettle,
      refreshWorkspaceView,
      runSyncForWorkspace,
    }));
    indexedDbOpenRecoveryState.throwIfFailed();
    const seedMutationResult = await runLocalWorkspaceMutation(() => seedWorkspaceLocally({
      indexedDbOpenRecoveryState,
      workspaceId: activeWorkspaceId,
      request,
    }));
    indexedDbOpenRecoveryState.throwIfFailed();

    bumpLocalReadVersion();
    announceLocalWorkspaceChange(activeWorkspaceId, {
      mayChangeCardMedia: true,
      didChangeLocalProgress: seedMutationResult.didChangeProgressHistory,
      didChangeReviewSchedule: seedMutationResult.didChangeReviewSchedule,
      didChangeServerProgress: false,
    });
    if (seedMutationResult.didChangeReviewSchedule) {
      invalidateLocalReviewSchedule();
    }
    if (seedMutationResult.didChangeProgressHistory) {
      invalidateLocalProgress();
    }

    await runSyncForWorkspace(activeWorkspace);
    indexedDbOpenRecoveryState.throwIfFailed();
    await waitForWorkspaceSyncToSettle(activeWorkspaceId);
    indexedDbOpenRecoveryState.throwIfFailed();

    return seedMutationResult.seedResult;
  }, [
    activeWorkspace,
    announceLocalWorkspaceChange,
    activeWorkspaceId,
    bumpLocalReadVersion,
    indexedDbOpenRecoveryState,
    refreshWorkspaceView,
    runLocalDataRead,
    runLocalWorkspaceMutation,
    runSyncForWorkspace,
    session,
    sessionLoadState,
    sessionVerificationState,
    waitForWorkspaceSyncToSettle,
  ]);

  return {
    offlineMedia,
    recentTagBadges,
    reviewModeSyncIssues: visibleReviewModeIssues ?? [],
    markReviewModeSyncIssuesDisplayed,
    runSync,
    scheduleReviewSync,
    requireActiveWorkspaceSync,
    drainGuestWorkspace,
    runSyncSilently,
    runSyncForWorkspaceOnStartup,
    runMediaUploadTransfers,
    discardWorkspaceSync,
    discardAllSyncWork,
    refreshLocalData,
    runWithCardMaintenanceSync,
    refreshWorkspaceView,
    getCardById,
    getDeckById,
    createCardItem,
    createDeckItem,
    updateCardItem,
    updateDeckItem,
    deleteCardItem,
    cleanUpMergedGuestDemoCards,
    deleteDeckItem,
    submitStudyItem,
    seedLinkedWorkspace,
  };
}
