import { bootstrapPullSyncState } from "../../../api";
import { webAppVersion } from "../../../clientIdentity";
import { StudySyncChangedError } from "../../../localDb/sync/studySync";
import { loadStudyState } from "../../../localDb/reviews/studyState";
import { loadActiveCardCount } from "../../../localDb/cards/cards";
import {
  applyCanonicalHydrationPage,
  applyHotSyncPage,
  hasReviewDeferralSnapshot,
  loadLastAppliedHotChangeId,
  loadReviewDeferralSnapshot,
  loadWorkspaceSyncState,
} from "../../../localDb/cards/workspace";
import type { CanonicalReceiptRecovery } from "../../../localDb/cards/workspace/cardStatusSync";
import { listOutboxRecords, listStatusReceipts, type PersistedOutboxRecord } from "../../../localDb/sync/outbox";
import { readIndexedDbOpenLifecycleSnapshotForDiagnostics } from "../../../localDb/core/database";
import {
  bindReviewModeSyncAccount,
  ensurePersistentStorage,
  loadCloudSettings,
  readPersistentStorageState,
  type PersistentStorageState,
} from "../../../localDb/sync/cloudSettings";
import type {
  SyncBootstrapTimingDetails,
  SyncLocalDbRecoveryFailurePhase,
  SyncRestoreLocalBootstrapState,
} from "../../../observability/webObservability";
import { seedDemoCardForNewWorkspace } from "../local/demoCard";
import {
  observeLocalDbMissing,
  observeLocalDbRecoveryFailed,
  observeLocalDbRecoverySucceeded,
  observePersistentStorageState,
  observeSlowHotBootstrap,
  observeToleratedSlowHotBootstrap,
} from "../observation/syncLifecycleObservation";
import {
  canWriteSyncRestoreHistory,
  loadSyncRestoreHistoryEntry,
  needsSyncRestoreHistoryBackfill,
  storeSyncRestoreHistoryEntry,
  type SyncRestoreHistoryEntry,
} from "../restore/syncRestoreHistory";
import {
  slowHotBootstrapBaseWarningBudgetMs,
  slowHotBootstrapBreadcrumbThresholdMs,
  slowHotBootstrapMinimumWarningThresholdMs,
  slowHotBootstrapPerEntryWarningBudgetMs,
  slowHotBootstrapPerPageWarningBudgetMs,
  syncBootstrapPageSize,
} from "./constants";
import { publishReviewDeferralChanges, publishWorkspaceSettingsFromEntries } from "./hotSyncEntries";
import { createEmptyRemoteSyncFlags } from "./syncFlags";
import type {
  RemoteSyncFlags,
  WorkspaceRemoteSyncInput,
} from "./types";

const maximumBootstrapPageDurationCount = 20;

type DeferralHydration = "hydrated" | "unsupported";

export async function ensureReviewDeferralSnapshot(input: WorkspaceRemoteSyncInput): Promise<"current" | DeferralHydration> {
  const isHydrated = () => hasReviewDeferralSnapshot(input.workspaceId, input);
  if (await isHydrated()) return "current";
  if (typeof navigator.locks?.request !== "function") return pullReviewDeferralSnapshot(input);
  const lockName = `flashcards-deferral-snapshot:${JSON.stringify([input.userId, input.workspaceId])}`;
  return navigator.locks.request(lockName, { signal: input.signal }, async () =>
    await isHydrated() ? "current" : pullReviewDeferralSnapshot(input));
}

export async function pullReviewDeferralSnapshot(input: WorkspaceRemoteSyncInput): Promise<DeferralHydration> {
  let cursor: string | null = null;
  let watermark: number | null = null;
  let studyGeneration = (await loadStudyState(input)).generation;
  let deferralGeneration = (await loadReviewDeferralSnapshot(input.workspaceId, input))?.generation ?? 0;
  let restarted = false;
  while (true) {
    input.signal.throwIfAborted();
    input.indexedDbOpenRecoveryState.throwIfFailed();
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    const page = await bootstrapPullSyncState(
      input.workspaceId, input.installationId, "web", webAppVersion, cursor, syncBootstrapPageSize, false, input.signal, input.userId,
      "reviewDeferralsOnly",
    );
    input.signal.throwIfAborted();
    input.indexedDbOpenRecoveryState.throwIfFailed();
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    if (page.reviewDeferralsIncluded !== true) return "unsupported";
    watermark ??= page.bootstrapHotChangeId;
    if (page.bootstrapHotChangeId !== watermark || page.entries.some((entry) => entry.entityType !== "review_deferral")
      || (page.hasMore && (page.nextCursor === null || page.nextCursor === cursor))) {
      throw new Error(`Invalid review deferral snapshot page for workspace ${input.workspaceId}`);
    }

    const applied = await applyHotSyncPage(input.workspaceId, page.entries, {
      owner: input, lastAppliedHotChangeId: watermark, observedHotChangeId: page.observedHotChangeId,
      markHotStateHydrated: false, advanceCursor: false,
      reviewDeferralSnapshot: page.hasMore ? undefined : "complete", bootstrapStudyGeneration: studyGeneration, deferralGeneration,
    }).catch((error: unknown) => {
      if (!(error instanceof StudySyncChangedError) || restarted) throw error;
      return null;
    });
    if (applied === null) {
      restarted = true;
      cursor = null;
      watermark = null;
      studyGeneration = (await loadStudyState(input)).generation;
      deferralGeneration = (await loadReviewDeferralSnapshot(input.workspaceId, input))?.generation ?? 0;
      continue;
    }
    publishReviewDeferralChanges(input, applied.changedDeferralCardIds);
    if (!page.hasMore) return "hydrated";
    cursor = page.nextCursor;
  }
}

async function hydrateCanonicalHotRows(
  input: WorkspaceRemoteSyncInput,
  recoveryReceipts: CanonicalReceiptRecovery | null,
): Promise<RemoteSyncFlags> {
  let cursor: string | null = null;
  let didChangeReviewSchedule = false;
  let didApplyRemoteChanges = false;

  while (!input.hasFailed()) {
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    const page = await bootstrapPullSyncState(
      input.workspaceId, input.installationId, "web", webAppVersion, cursor, syncBootstrapPageSize, false, input.signal, input.userId,
    );
    if (input.hasFailed()) break;
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    const changes = await applyCanonicalHydrationPage(input.workspaceId, page, recoveryReceipts, input);
    didChangeReviewSchedule ||= changes.didChangeReviewSchedule;
    didApplyRemoteChanges ||= changes.didApplyRemoteChanges;
    if (input.hasFailed()) break;
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    if (changes.didApplyRemoteChanges || changes.didChangeReviewSchedule) {
      await input.publishCommittedHotChanges(input.workspaceId, changes);
    }
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }

  return { didChangeProgressHistory: false, didChangeReviewSchedule, didApplyRemoteChanges };
}

function indexCanonicalReceipts(
  records: ReadonlyArray<PersistedOutboxRecord>,
  throughHotChangeId: number | null,
): Readonly<{ cards: Map<string, Set<string>>; decks: Map<string, Set<string>> }> {
  const cards = new Map<string, Set<string>>();
  const decks = new Map<string, Set<string>>();
  for (const { statusReceipt, operation, operationId } of records) {
    if (statusReceipt === undefined || (throughHotChangeId !== null
      && statusReceipt.hotChangeId !== null && statusReceipt.hotChangeId > throughHotChangeId)) continue;
    const receipts = operation.entityType === "deck" ? decks : cards;
    const receiptIds = receipts.get(operation.entityId);
    if (receiptIds === undefined) {
      receipts.set(operation.entityId, new Set([operationId]));
    } else {
      receiptIds.add(operationId);
    }
  }
  return { cards, decks };
}

export async function recoverAcknowledgedHotWrites(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  const [lastApplied, records] = await Promise.all([
    loadLastAppliedHotChangeId(input.workspaceId),
    listStatusReceipts(input.workspaceId),
  ]);
  if (input.hasFailed()) return createEmptyRemoteSyncFlags();
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  // A later card change can coalesce the receipt's change out of the hot stream.
  const receipts = indexCanonicalReceipts(records, lastApplied);
  return receipts.cards.size === 0 && receipts.decks.size === 0
    ? createEmptyRemoteSyncFlags() : hydrateCanonicalHotRows(input, receipts);
}

function appendBootstrapPageDurationMs(
  bootstrapPageDurationMs: ReadonlyArray<number>,
  durationMs: number,
): ReadonlyArray<number> {
  if (bootstrapPageDurationMs.length >= maximumBootstrapPageDurationCount) {
    return bootstrapPageDurationMs;
  }

  return [...bootstrapPageDurationMs, durationMs];
}

function isEmptyRemoteBootstrapNoise(
  remoteIsEmpty: boolean | null,
  entriesCount: number,
  localCardCountAfter: number,
): boolean {
  return remoteIsEmpty === true && localCardCountAfter === 0 && entriesCount <= 1;
}

type HotBootstrapObservationGateInput = Readonly<{
  durationMs: number;
  pageCount: number;
  entriesCount: number;
  localCardCountAfter: number;
  remoteIsEmpty: boolean | null;
}>;

function calculateSlowHotBootstrapWarningThresholdMs(input: Readonly<{
  pageCount: number;
  entriesCount: number;
}>): number {
  const warningBudgetMs = Math.ceil(
    slowHotBootstrapBaseWarningBudgetMs
    + input.pageCount * slowHotBootstrapPerPageWarningBudgetMs
    + input.entriesCount * slowHotBootstrapPerEntryWarningBudgetMs,
  );
  return Math.max(slowHotBootstrapMinimumWarningThresholdMs, warningBudgetMs);
}

function shouldObserveHotBootstrap(input: HotBootstrapObservationGateInput): boolean {
  if (isEmptyRemoteBootstrapNoise(input.remoteIsEmpty, input.entriesCount, input.localCardCountAfter)) {
    return false;
  }

  return input.durationMs >= calculateSlowHotBootstrapWarningThresholdMs(input);
}

// Tolerated-slow band: a non-empty bootstrap that is slow enough to record
// (>= the breadcrumb floor) but below the volume-aware warning threshold. The warning
// gate takes precedence, so the two paths stay mutually exclusive.
function shouldBreadcrumbSlowHotBootstrap(input: HotBootstrapObservationGateInput): boolean {
  if (isEmptyRemoteBootstrapNoise(input.remoteIsEmpty, input.entriesCount, input.localCardCountAfter)) {
    return false;
  }

  const warningThresholdMs = calculateSlowHotBootstrapWarningThresholdMs(input);
  return input.durationMs >= slowHotBootstrapBreadcrumbThresholdMs
    && input.durationMs < warningThresholdMs;
}

function determineLocalBootstrapState(
  syncStateBefore: Awaited<ReturnType<typeof loadWorkspaceSyncState>>,
  localCardCountBefore: number,
): SyncRestoreLocalBootstrapState {
  if (syncStateBefore === null) {
    return localCardCountBefore === 0 ? "no_sync_state_no_cards" : "no_sync_state_with_cards";
  }

  return localCardCountBefore === 0 ? "unhydrated_sync_state" : "unhydrated_with_cards";
}

function loadWorkspaceRestoreHistory(input: WorkspaceRemoteSyncInput): SyncRestoreHistoryEntry | null {
  return loadSyncRestoreHistoryEntry({
    userId: input.userId,
    workspaceId: input.workspaceId,
    installationId: input.installationId,
  });
}

async function storeCurrentWorkspaceRestoreHistory(
  input: WorkspaceRemoteSyncInput,
  lastAppliedHotChangeId: number,
  localCardCount: number,
  persistentStorageState: PersistentStorageState,
): Promise<void> {
  storeSyncRestoreHistoryEntry({
    userId: input.userId,
    workspaceId: input.workspaceId,
    installationId: input.installationId,
    lastAppliedHotChangeId,
    localCardCount,
    persistentStorageState,
  });
}

async function backfillWorkspaceRestoreHistory(
  input: WorkspaceRemoteSyncInput,
  lastAppliedHotChangeId: number,
  persistentStorageState: PersistentStorageState,
): Promise<void> {
  if (!needsSyncRestoreHistoryBackfill(input)) return;
  if ((await listOutboxRecords(input.workspaceId)).length > 0 || input.hasFailed()) return;
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  if (!canWriteSyncRestoreHistory()) return;
  const localCardCount = await loadActiveCardCount(input.workspaceId);
  if (input.hasFailed()) return;
  await loadCloudSettings(input);
  if (input.hasFailed()) return;
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  await storeCurrentWorkspaceRestoreHistory(input, lastAppliedHotChangeId, localCardCount, persistentStorageState);
}

async function observePersistentStorageForHydratedWorkspace(
  input: WorkspaceRemoteSyncInput,
): Promise<PersistentStorageState | null> {
  const persistentStorageState = await ensurePersistentStorage();
  if (input.hasFailed()) {
    return null;
  }
  observePersistentStorageState({
    userId: input.userId,
    workspaceId: input.workspaceId,
    installationId: input.installationId,
    persistentStorageState,
  });
  return persistentStorageState;
}

function readErrorName(error: unknown): string {
  if (typeof error !== "object" || error === null || "name" in error === false) {
    return "Error";
  }

  const errorName = (error as Readonly<{ name: unknown }>).name;
  return typeof errorName === "string" && errorName.trim() !== "" ? errorName : "Error";
}

export async function bootstrapHotState(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  if (input.syncAccount !== undefined && input.syncAccount.canonicalAccountId !== input.userId) {
    await bindReviewModeSyncAccount(input, input.syncAccount, () => {
      input.signal.throwIfAborted();
      input.indexedDbOpenRecoveryState.throwIfFailed();
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    });
  }
  const syncStateBefore = await loadWorkspaceSyncState(input.workspaceId);
  if (input.hasFailed()) {
    return {
      didChangeProgressHistory: false,
      didChangeReviewSchedule: false,
      didApplyRemoteChanges: false,
    };
  }
  const hotStateHydrated = syncStateBefore?.hasHydratedHotState ?? false;
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  if (hotStateHydrated) {
    if (syncStateBefore === null) {
      throw new Error(`Workspace ${input.workspaceId} hot state is hydrated without sync state`);
    }

    const persistentStorageState = await observePersistentStorageForHydratedWorkspace(input);
    if (input.hasFailed() || persistentStorageState === null) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule: false,
        didApplyRemoteChanges: false,
      };
    }
    await backfillWorkspaceRestoreHistory(
      input,
      syncStateBefore.lastAppliedHotChangeId,
      persistentStorageState,
    );
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule: false,
        didApplyRemoteChanges: false,
      };
    }
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    // A previous push can have retired rejected writes just before the browser closed.
    if ((await loadStudyState(input)).needsBootstrap) return rebootstrapHotState(input);
    if (syncStateBefore.hasHydratedCardStatuses !== true) {
      return hydrateCanonicalHotRows(input, null);
    }
    return {
      didChangeProgressHistory: false,
      didChangeReviewSchedule: false,
      didApplyRemoteChanges: false,
    };
  }

  return pullBootstrapHotState(input, syncStateBefore, null);
}

export async function rebootstrapHotState(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  const [syncStateBefore, records] = await Promise.all([
    loadWorkspaceSyncState(input.workspaceId),
    listStatusReceipts(input.workspaceId),
  ]);
  if (input.hasFailed()) return createEmptyRemoteSyncFlags();
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  // A scan can resolve even a null receipt, but only for operations acknowledged before it began.
  return pullBootstrapHotState(input, syncStateBefore, indexCanonicalReceipts(records, null).cards);
}

async function pullBootstrapHotState(
  input: WorkspaceRemoteSyncInput,
  syncStateBefore: Awaited<ReturnType<typeof loadWorkspaceSyncState>>,
  recoveryReceipts: Map<string, Set<string>> | null,
): Promise<RemoteSyncFlags> {
  const indexedDbOpenLifecycleSnapshot = readIndexedDbOpenLifecycleSnapshotForDiagnostics();
  const startedAtMs = Date.now();
  const localCardCountBefore = await loadActiveCardCount(input.workspaceId);
  if (input.hasFailed()) {
    return {
      didChangeProgressHistory: false,
      didChangeReviewSchedule: false,
      didApplyRemoteChanges: false,
    };
  }
  const localBootstrapState = determineLocalBootstrapState(syncStateBefore, localCardCountBefore);
  const lastAppliedHotChangeIdBefore = syncStateBefore?.lastAppliedHotChangeId ?? null;
  const restoreHistoryBefore = loadWorkspaceRestoreHistory(input);
  let didChangeReviewSchedule = false;
  let didApplyRemoteChanges = recoveryReceipts === null;
  let bootstrapCursor: string | null = null;
  let includedReviewDeferrals = true;
  let pageCount = 0;
  let entriesCount = 0;
  let nextHotChangeId: number | null = null;
  let remoteIsEmpty: boolean | null = null;
  let localCardCountAfter: number | null = null;
  let persistentStorageStateBeforeRecovery: PersistentStorageState | null = null;
  let persistentStorageStateAfterRecovery: PersistentStorageState | null = null;
  let bootstrapPullDurationMs = 0;
  let applyHotPagesDurationMs = 0;
  let finalRefreshDurationMs = 0;
  let persistentStorageDurationMs = 0;
  let bootstrapPageDurationMs: ReadonlyArray<number> = [];
  const readBootstrapTimingDetails = (): SyncBootstrapTimingDetails => ({
    bootstrapPullDurationMs,
    applyHotPagesDurationMs,
    finalRefreshDurationMs,
    persistentStorageDurationMs,
    bootstrapPageDurationMs,
  });
  let recoveryFailurePhase: SyncLocalDbRecoveryFailurePhase = "pre_bootstrap_storage_read";
  // The local IndexedDB is a best-effort cache, never a source of truth. Browsers can
  // evict it at any time — storage pressure, a denied navigator.storage.persist()
  // grant, or the user clearing site data — so finding it empty while restore history
  // shows it once held data is an expected condition, not a failure. The backend is the
  // source of truth and the loop below transparently re-hydrates the full hot state
  // from it. Because this path self-heals, the "missing" and "recovered" signals are
  // emitted as silent breadcrumbs (no Sentry issue); only a failed re-hydration (catch
  // block) escalates to a warning.
  const isLocalDbRecovery = recoveryReceipts === null && syncStateBefore === null
    && localCardCountBefore === 0
    && restoreHistoryBefore !== null;

  try {
    if (isLocalDbRecovery && restoreHistoryBefore !== null) {
      recoveryFailurePhase = "pre_bootstrap_storage_read";
      persistentStorageStateBeforeRecovery = await readPersistentStorageState();
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      observeLocalDbMissing({
        userId: input.userId,
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        syncRunId: input.syncRunId,
        localBootstrapState,
        localCardCountBefore,
        previousRestoreHistory: restoreHistoryBefore,
        currentWebAppVersion: webAppVersion,
        persistentStorageState: persistentStorageStateBeforeRecovery,
        indexedDbOpenLifecycleSnapshot,
      });
    }

    let studyGeneration = (await loadStudyState(input)).generation;
    let deferralGeneration = (await loadReviewDeferralSnapshot(input.workspaceId, input))?.generation ?? 0;
    let restarted = false;
    const originalReceipts = new Map(recoveryReceipts);
    while (true) {
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
      recoveryFailurePhase = "bootstrap_pull";
      const bootstrapPullStartedAtMs = Date.now();
      const bootstrapResult = await bootstrapPullSyncState(
        input.workspaceId,
        input.installationId,
        "web",
        webAppVersion,
        bootstrapCursor,
        syncBootstrapPageSize,
        true,
        input.signal,
        input.userId,
      );
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      const bootstrapPullElapsedMs = Date.now() - bootstrapPullStartedAtMs;
      bootstrapPullDurationMs += bootstrapPullElapsedMs;
      bootstrapPageDurationMs = appendBootstrapPageDurationMs(bootstrapPageDurationMs, bootstrapPullElapsedMs);
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
      pageCount += 1;
      includedReviewDeferrals &&= bootstrapResult.reviewDeferralsIncluded === true;
      entriesCount += bootstrapResult.entries.length;
      nextHotChangeId = bootstrapResult.bootstrapHotChangeId;
      remoteIsEmpty = bootstrapResult.remoteIsEmpty;

      recoveryFailurePhase = "apply_hot_page";
      const applyHotPageStartedAtMs = Date.now();
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      const appliedPage = await applyHotSyncPage(
        input.workspaceId,
        bootstrapResult.entries,
        {
          owner: input,
          lastAppliedHotChangeId: bootstrapResult.bootstrapHotChangeId,
          observedHotChangeId: bootstrapResult.observedHotChangeId,
          markHotStateHydrated: !bootstrapResult.hasMore,
          bootstrapStudyGeneration: studyGeneration, deferralGeneration,
          reviewDeferralSnapshot: bootstrapResult.hasMore ? undefined : includedReviewDeferrals ? "complete" : "unsupported",
          ...(bootstrapResult.hasMore ? { advanceCursor: false } : {}),
          ...(recoveryReceipts === null ? {} : { expiredCursorRecovery: recoveryReceipts }),
        },
      ).catch((error: unknown) => {
        if (!(error instanceof StudySyncChangedError) || restarted) throw error;
        return null;
      });
      if (appliedPage === null) {
        restarted = true;
        bootstrapCursor = null;
        includedReviewDeferrals = true;
        if (recoveryReceipts !== null) recoveryReceipts = new Map(originalReceipts);
        studyGeneration = (await loadStudyState(input)).generation;
        deferralGeneration = (await loadReviewDeferralSnapshot(input.workspaceId, input))?.generation ?? 0;
        continue;
      }
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      didChangeReviewSchedule ||= appliedPage.didChangeReviewSchedule;
      didApplyRemoteChanges ||= appliedPage.didApplyRemoteChanges;
      applyHotPagesDurationMs += Date.now() - applyHotPageStartedAtMs;
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
      publishWorkspaceSettingsFromEntries(input, appliedPage.appliedEntries);
      publishReviewDeferralChanges(input, appliedPage.changedDeferralCardIds);
      if (recoveryReceipts !== null) {
        for (const entry of bootstrapResult.entries) {
          if (entry.entityType === "card") recoveryReceipts.delete(entry.entityId);
        }
        const { didApplyRemoteChanges, didChangeReviewSchedule } = appliedPage;
        if (didApplyRemoteChanges || didChangeReviewSchedule) {
          await input.publishCommittedHotChanges(input.workspaceId, {
            didApplyRemoteChanges,
            didChangeReviewSchedule,
          });
        }
      }

      bootstrapCursor = bootstrapResult.nextCursor;
      if (bootstrapResult.hasMore === false) {
        break;
      }
    }

    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges: false,
      };
    }
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    recoveryFailurePhase = "final_refresh";
    const finalRefreshStartedAtMs = Date.now();
    if (didApplyRemoteChanges) await input.refreshWorkspaceView(input.workspaceId);
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges: false,
      };
    }
    finalRefreshDurationMs = Date.now() - finalRefreshStartedAtMs;
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    const durationMs = Date.now() - startedAtMs;
    recoveryFailurePhase = "local_card_count_after";
    localCardCountAfter = await loadActiveCardCount(input.workspaceId);
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges: false,
      };
    }
    recoveryFailurePhase = "validate_bootstrap_result";
    if (nextHotChangeId === null) {
      throw new Error(`Workspace ${input.workspaceId} bootstrap did not return a hot change id`);
    }

    recoveryFailurePhase = "persistent_storage";
    const persistentStorageStartedAtMs = Date.now();
    persistentStorageStateAfterRecovery = await observePersistentStorageForHydratedWorkspace(input);
    if (input.hasFailed() || persistentStorageStateAfterRecovery === null) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges: false,
      };
    }
    persistentStorageDurationMs = Date.now() - persistentStorageStartedAtMs;
    recoveryFailurePhase = "restore_history_store";
    const lastAppliedHotChangeId = await loadLastAppliedHotChangeId(input.workspaceId);
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges: false,
      };
    }
    await storeCurrentWorkspaceRestoreHistory(
      input,
      lastAppliedHotChangeId,
      localCardCountAfter,
      persistentStorageStateAfterRecovery,
    );
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges: false,
      };
    }

    if (isLocalDbRecovery && restoreHistoryBefore !== null) {
      observeLocalDbRecoverySucceeded({
        userId: input.userId,
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        syncRunId: input.syncRunId,
        localBootstrapState,
        localCardCountBefore,
        localCardCountAfter,
        previousRestoreHistory: restoreHistoryBefore,
        currentWebAppVersion: webAppVersion,
        durationMs,
        pageSize: syncBootstrapPageSize,
        pageCount,
        entriesCount,
        lastAppliedHotChangeIdBefore,
        nextHotChangeId,
        remoteIsEmpty,
        persistentStorageStateBefore: persistentStorageStateBeforeRecovery,
        persistentStorageStateAfter: persistentStorageStateAfterRecovery,
        ...readBootstrapTimingDetails(),
        indexedDbOpenLifecycleSnapshot,
      });
    }

    recoveryFailurePhase = "slow_bootstrap_observation";
    if (recoveryReceipts === null && isLocalDbRecovery === false) {
      const slowBootstrapObservation = {
        durationMs,
        pageCount,
        entriesCount,
        localCardCountAfter,
        remoteIsEmpty,
      };
      const slowHotBootstrapDetails = {
        userId: input.userId,
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        syncRunId: input.syncRunId,
        durationMs,
        pageSize: syncBootstrapPageSize,
        pageCount,
        entriesCount,
        localCardCountBefore,
        localCardCountAfter,
        localBootstrapState,
        lastAppliedHotChangeIdBefore,
        nextHotChangeId,
        remoteIsEmpty,
        ...readBootstrapTimingDetails(),
      };
      // Warning wins: durations above the volume-aware budget raise a Sentry issue;
      // tolerated-slow restores only add a silent breadcrumb. The two predicates never
      // overlap, so at most one fires.
      if (shouldObserveHotBootstrap(slowBootstrapObservation)) {
        observeSlowHotBootstrap(slowHotBootstrapDetails);
      } else if (shouldBreadcrumbSlowHotBootstrap(slowBootstrapObservation)) {
        observeToleratedSlowHotBootstrap(slowHotBootstrapDetails);
      }
    }

    // Brand-new user: the first successful bootstrap of the account's only workspace, when
    // that workspace is empty on the backend and holds no local cards. isOnlyWorkspaceForUser
    // is what makes this a new-user rule rather than a new-workspace rule, so an existing
    // user who deliberately creates another empty workspace is not onboarded again.
    // isLocalDbRecovery excludes a re-hydration of an evicted local cache, which is by
    // definition a workspace this browser already bootstrapped once. The seed runs after the
    // observations above so it cannot change localCardCountAfter, and after the
    // restore-history write so both keep describing the bootstrap result itself.
    if (recoveryReceipts === null && isLocalDbRecovery === false) {
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
      const demoCardSeedResult = await seedDemoCardForNewWorkspace({
        indexedDbOpenRecoveryState: input.indexedDbOpenRecoveryState,
        userId: input.userId,
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        isOnlyWorkspaceForUser: input.isOnlyWorkspaceForUser,
        remoteIsEmpty,
        localCardCount: localCardCountAfter,
      });
      if (input.hasFailed()) {
        return {
          didChangeProgressHistory: false,
          didChangeReviewSchedule,
          didApplyRemoteChanges: false,
        };
      }
      if (demoCardSeedResult !== null && demoCardSeedResult.didChangeReviewSchedule) {
        didChangeReviewSchedule = true;
      }
    }

    return {
      didChangeProgressHistory: false,
      didChangeReviewSchedule,
      didApplyRemoteChanges,
    };
  } catch (error) {
    input.indexedDbOpenRecoveryState.throwIfFailed();
    input.indexedDbOpenRecoveryState.markFailed(error);
    input.indexedDbOpenRecoveryState.throwIfFailed();
    if (isLocalDbRecovery && restoreHistoryBefore !== null) {
      observeLocalDbRecoveryFailed({
        userId: input.userId,
        workspaceId: input.workspaceId,
        installationId: input.installationId,
        syncRunId: input.syncRunId,
        failurePhase: recoveryFailurePhase,
        errorName: readErrorName(error),
        localBootstrapState,
        localCardCountBefore,
        localCardCountAfter,
        previousRestoreHistory: restoreHistoryBefore,
        currentWebAppVersion: webAppVersion,
        durationMs: Date.now() - startedAtMs,
        pageSize: syncBootstrapPageSize,
        pageCount,
        entriesCount,
        lastAppliedHotChangeIdBefore,
        nextHotChangeId,
        remoteIsEmpty,
        persistentStorageStateBefore: persistentStorageStateBeforeRecovery,
        persistentStorageStateAfter: persistentStorageStateAfterRecovery,
        ...readBootstrapTimingDetails(),
        indexedDbOpenLifecycleSnapshot,
      });
    }

    throw error;
  }
}
