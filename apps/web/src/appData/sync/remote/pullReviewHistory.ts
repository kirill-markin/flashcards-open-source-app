import { pullReviewHistorySync, pullSyncChanges } from "../../../api";
import { bindSessionIdentitySignal, getCachedSessionAccountId } from "../../../api/transport/transport";
import { waitForTransportDelay } from "../../../api/transport/transportSignals";
import { webAppVersion } from "../../../clientIdentity";
import { applyReviewHistorySyncPage, loadWorkspaceSyncState } from "../../../localDb/cards/workspace";
import {
  applyPracticeHistorySyncPage,
  loadPracticeHistoryCheckpoint,
} from "../../../localDb/reviews/practiceHistory";
import { bindReviewModeSyncAccount, loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { loadStudyState } from "../../../localDb/reviews/studyState";
import { applyProgressCancellations, withCancellationWriter } from "../../../localDb/progress/effectiveHistory";
import type { ProgressHistoryMark } from "../../progress/source/pipelines/summarySource";
import type { SessionInfo, SyncReviewHistoryPullResult } from "../../../types";
import { scheduleDeferredProgressRefresh } from "../../progress/invalidation/deferredProgressRefresh";
import { verifiedSyncAccount } from "../../session/cloud/workspaceSessionCloud";
import { readBrowserGuestVerificationGeneration, requireBrowserGuestVerificationGeneration } from "../../session/guest/browserGuestSession";
import { requireBrowserGuestSyncReady, runWithBrowserGuestWorkLock } from "../../session/guest/browserGuestStorage";
import { announceWorkspaceLocalDataChangeToOtherTabs } from "../engine/otherTabWorkspaceChanges";
import { runWithWorkspaceSyncLock, WorkspaceMaintenancePendingError } from "../engine/workspaceMaintenanceLock";
import { syncIncrementalPageSize } from "./constants";
import { createEmptyRemoteSyncFlags } from "./syncFlags";
import type {
  RemoteSyncFlags,
  WorkspaceRemoteSyncInput,
} from "./types";

async function pullHistoryPage(
  owner: Pick<WorkspaceRemoteSyncInput, "workspaceId" | "userId" | "installationId" | "signal">,
  afterReviewSequenceId: number,
  afterPracticeSequenceId: number,
): Promise<SyncReviewHistoryPullResult> {
  const page = await pullReviewHistorySync(
    owner.workspaceId, owner.userId, owner.installationId, "web", webAppVersion,
    afterReviewSequenceId, afterPracticeSequenceId, syncIncrementalPageSize, owner.signal,
  );
  if (page.reviewEvents.length > syncIncrementalPageSize || (page.practiceAnswers?.length ?? 0) > syncIncrementalPageSize) {
    throw new Error(`History page exceeds the requested limit of ${syncIncrementalPageSize}`);
  }
  return page;
}

type PracticeHistoryTarget = ProgressHistoryMark & Readonly<{ signal: AbortSignal }>;

export async function backfillPracticeHistory(
  session: SessionInfo,
  installationId: string,
  targets: ReadonlyArray<PracticeHistoryTarget>,
  signal: AbortSignal,
): Promise<void> {
  const { userId } = session;
  const syncAccount = verifiedSyncAccount(session);
  const guest = session.browserGuestCapabilities?.isGuest === true;
  const generation = guest ? readBrowserGuestVerificationGeneration(userId) : null;
  const binding = bindSessionIdentitySignal(signal);
  const owner = { userId, installationId, syncAccount, signal: binding.signal };
  function requireCurrentOwner(): void {
    binding.signal.throwIfAborted();
    if (getCachedSessionAccountId() !== syncAccount.canonicalAccountId) {
      throw new SyncCacheOwnerChangedError("The progress account changed. Reload the page.");
    }
    if (guest) requireBrowserGuestVerificationGeneration(userId, generation);
  }

  const changed = new Set<PracticeHistoryTarget>();
  try {
    for (const target of targets) {
      if (target.signal.aborted) continue;
      const { workspaceId, practiceSequenceId } = target;
      const scope = { ...owner, workspaceId, signal: AbortSignal.any([binding.signal, target.signal]) };
      const requireCurrent = (): void => {
        requireCurrentOwner();
        target.signal.throwIfAborted();
      };
      const pull = async (): Promise<void> => {
        await loadCloudSettings(scope);
        requireCurrent();
        if (guest) requireBrowserGuestSyncReady(userId);
        if (syncAccount.canonicalAccountId !== userId) {
          await bindReviewModeSyncAccount(scope, syncAccount, requireCurrent);
        }
        if (target.cancellationSequenceId > 0) {
          let cursor = (await loadStudyState(scope)).cursor;
          let more = cursor < target.cancellationSequenceId;
          while (more) {
            requireCurrent();
            const afterCancellationSequenceId = cursor;
            // The active sync owns hot changes, stack reconciliation and outbox receipts.
            const { study } = await pullSyncChanges(
              workspaceId, installationId, "web", webAppVersion, Number.MAX_SAFE_INTEGER,
              syncIncrementalPageSize, false, scope.signal, userId,
              { version: 1, afterCancellationSequenceId },
            );
            requireCurrent();
            if (!study || (!study.cancellationsHaveMore && study.nextCancellationSequenceId < target.cancellationSequenceId)) {
              throw new Error(`Cancellation history for ${workspaceId} ended before sequence ${target.cancellationSequenceId}`);
            }
            cursor = await withCancellationWriter(scope, () =>
              applyProgressCancellations(scope, afterCancellationSequenceId, study, requireCurrent));
            changed.add(target);
            more = cursor < target.cancellationSequenceId || (study.cancellationsHaveMore && cursor <= study.nextCancellationSequenceId);
          }
        }
        let checkpoint = await loadPracticeHistoryCheckpoint(scope);
        requireCurrent();
        if (practiceSequenceId === 0 && (checkpoint?.lastAppliedPracticeSequenceId ?? 0) === 0) {
          if (checkpoint?.hasHydratedPracticeHistory) return;
          const applied = await applyPracticeHistorySyncPage(scope, checkpoint, {
            practiceAnswers: [], nextPracticeSequenceId: 0, practiceHasMore: false,
          }, requireCurrent);
          if (applied.didChange) changed.add(target);
          return;
        }
        while (!checkpoint?.hasHydratedPracticeHistory || checkpoint.lastAppliedPracticeSequenceId < practiceSequenceId) {
          requireCurrent();
          // Skip the ordinary stream on the wire. Its local cursor belongs to the selected workspace's sync.
          const page = await pullHistoryPage(scope, Number.MAX_SAFE_INTEGER, checkpoint?.lastAppliedPracticeSequenceId ?? 0);
          requireCurrent();
          if (page.practiceAnswers === undefined) {
            throw new Error(`History response for ${workspaceId} omitted the Practice stream`);
          }
          if (!page.practiceHasMore && page.nextPracticeSequenceId < practiceSequenceId) {
            throw new Error(`Practice history for ${workspaceId} ended before the reported sequence ${practiceSequenceId}`);
          }
          const applied = await applyPracticeHistorySyncPage(scope, checkpoint, page, requireCurrent);
          if (applied.didChange) changed.add(target);
          checkpoint = applied.checkpoint;
          if (!checkpoint.hasHydratedPracticeHistory) await waitForTransportDelay(0, scope.signal);
        }
      };
      const coordinatedPull = () => guest
        ? runWithBrowserGuestWorkLock(scope.signal, pull)
        : runWithWorkspaceSyncLock(scope, pull);
      const key = `flashcards-practice-history:${JSON.stringify([userId, installationId, workspaceId])}`;
      try {
        const outcome = typeof navigator.locks?.request === "function"
          ? await navigator.locks.request(key, { signal: scope.signal }, coordinatedPull)
          : await coordinatedPull();
        if (outcome === "contended") {
          throw new WorkspaceMaintenancePendingError(`Workspace maintenance blocked Practice history for ${workspaceId}`);
        }
      } catch (error) {
        if (!target.signal.aborted || error !== target.signal.reason) throw error;
      }
    }
  } finally {
    try {
      if (changed.size > 0 && !binding.signal.aborted) {
        await loadCloudSettings(owner);
        requireCurrentOwner();
        const currentChanges = [...changed].filter((target) => !target.signal.aborted);
        const refresh = {
          didChangeLocalProgress: true, didChangeReviewSchedule: false, didChangeServerProgress: false,
          didChangeCardTags: false, progressOnly: true,
        } as const;
        for (const { workspaceId } of currentChanges) announceWorkspaceLocalDataChangeToOtherTabs(userId, workspaceId, refresh);
        if (currentChanges.length > 0) scheduleDeferredProgressRefresh(refresh);
      }
    } finally {
      binding.dispose();
    }
  }
}

export async function pullReviewHistory(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  function requireCurrentSync(): void {
    input.signal.throwIfAborted();
    input.indexedDbOpenRecoveryState.throwIfFailed();
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  }

  if (input.hasFailed()) return createEmptyRemoteSyncFlags();
  requireCurrentSync();
  const [reviewState, practiceState] = await Promise.all([
    loadWorkspaceSyncState(input.workspaceId),
    loadPracticeHistoryCheckpoint(input),
  ]);
  let afterReviewSequenceId = reviewState?.lastAppliedReviewSequenceId ?? 0;
  let reviewHistoryHydrated = reviewState?.hasHydratedReviewHistory ?? false;
  let practiceCheckpoint = practiceState;
  let didChangeReviews = false;
  let didChangePractice = false;
  let completed = false;

  try {
    while (!input.hasFailed()) {
      requireCurrentSync();
      const page = await pullHistoryPage(input, afterReviewSequenceId, practiceCheckpoint?.lastAppliedPracticeSequenceId ?? 0);
      if (input.hasFailed()) break;
      requireCurrentSync();
      if (page.nextReviewSequenceId < afterReviewSequenceId || (page.hasMore && page.nextReviewSequenceId === afterReviewSequenceId)) {
        throw new Error(`Invalid review history cursor ${page.nextReviewSequenceId} after ${afterReviewSequenceId}`);
      }

      if (page.reviewEvents.length > 0 || !reviewHistoryHydrated || page.nextReviewSequenceId !== afterReviewSequenceId) {
        await applyReviewHistorySyncPage(input.workspaceId, page.reviewEvents, {
          owner: input,
          afterReviewSequenceId,
          lastAppliedReviewSequenceId: page.nextReviewSequenceId,
          markReviewHistoryHydrated: !reviewHistoryHydrated && !page.hasMore,
        });
        if (input.hasFailed()) break;
        requireCurrentSync();
        didChangeReviews ||= page.reviewEvents.length > 0;
        reviewHistoryHydrated ||= !page.hasMore;
        afterReviewSequenceId = page.nextReviewSequenceId;
      } else if (page.practiceAnswers === undefined) {
        // An empty legacy page skips both owner-guarded transactions.
        await loadCloudSettings(input);
        if (input.hasFailed()) break;
        requireCurrentSync();
      }

      if (page.practiceAnswers !== undefined) {
        const applied = await applyPracticeHistorySyncPage(input, practiceCheckpoint, page, requireCurrentSync);
        practiceCheckpoint = applied.checkpoint;
        didChangePractice ||= applied.didChange;
        if (input.hasFailed()) break;
        requireCurrentSync();
      }

      const needsPracticePage = page.practiceAnswers !== undefined && !practiceCheckpoint?.hasHydratedPracticeHistory;
      if (!page.hasMore && !needsPracticePage) {
        completed = true;
        break;
      }
      await waitForTransportDelay(0, input.signal);
    }
  } finally {
    if ((didChangeReviews || didChangePractice) && !input.hasFailed() && !input.signal.aborted) {
      await loadCloudSettings(input);
      requireCurrentSync();
      const refresh = {
        didChangeLocalProgress: true,
        didChangeReviewSchedule: false,
        didChangeServerProgress: true,
        didChangeCardTags: false,
        progressOnly: !didChangeReviews,
      } as const;
      announceWorkspaceLocalDataChangeToOtherTabs(input.userId, input.workspaceId, refresh);
      // On success the sync engine schedules this tab's refresh from the returned flags.
      if (!completed) scheduleDeferredProgressRefresh(refresh);
    }
  }

  return {
    didChangeProgressHistory: didChangeReviews || didChangePractice,
    didChangeReviewSchedule: false,
    didApplyRemoteChanges: false,
  };
}
