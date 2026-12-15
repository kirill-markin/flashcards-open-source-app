import { pullReviewHistorySync } from "../../../api";
import { waitForTransportDelay } from "../../../api/transport/transportSignals";
import { webAppVersion } from "../../../clientIdentity";
import { applyReviewHistorySyncPage, loadWorkspaceSyncState } from "../../../localDb/cards/workspace";
import {
  applyPracticeHistorySyncPage,
  loadPracticeHistoryCheckpoint,
} from "../../../localDb/reviews/practiceHistory";
import { loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { scheduleDeferredProgressRefresh } from "../../progress/invalidation/deferredProgressRefresh";
import { announceWorkspaceLocalDataChangeToOtherTabs } from "../engine/otherTabWorkspaceChanges";
import { syncIncrementalPageSize } from "./constants";
import { createEmptyRemoteSyncFlags } from "./syncFlags";
import type {
  RemoteSyncFlags,
  WorkspaceRemoteSyncInput,
} from "./types";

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
      const page = await pullReviewHistorySync(
        input.workspaceId,
        input.userId,
        input.installationId,
        "web",
        webAppVersion,
        afterReviewSequenceId,
        practiceCheckpoint?.lastAppliedPracticeSequenceId ?? 0,
        syncIncrementalPageSize,
        input.signal,
      );
      if (input.hasFailed()) break;
      requireCurrentSync();
      if (page.reviewEvents.length > syncIncrementalPageSize || (page.practiceAnswers?.length ?? 0) > syncIncrementalPageSize) {
        throw new Error(`History page exceeds the requested limit of ${syncIncrementalPageSize}`);
      }
      if (page.nextReviewSequenceId < afterReviewSequenceId || (page.hasMore && page.nextReviewSequenceId === afterReviewSequenceId)) {
        throw new Error(`Invalid review history cursor ${page.nextReviewSequenceId} after ${afterReviewSequenceId}`);
      }

      if (page.reviewEvents.length > 0 || !reviewHistoryHydrated || page.nextReviewSequenceId !== afterReviewSequenceId) {
        await applyReviewHistorySyncPage(input.workspaceId, page.reviewEvents, {
          owner: input,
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
        const settings = await loadCloudSettings();
        if (input.hasFailed()) break;
        requireCurrentSync();
        if (settings?.linkedUserId !== input.userId || settings.installationId !== input.installationId) {
          throw new SyncCacheOwnerChangedError("Local sync cache ownership changed. Reload the page.");
        }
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
    if (didChangePractice && !input.hasFailed() && !input.signal.aborted) {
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
