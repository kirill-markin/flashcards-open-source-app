import { publishEntitlementSnapshot, readEntitlementIdentityGeneration } from "../../../premium/entitlementStore";
import { ApiError, pullSyncChanges } from "../../../api";
import { webAppVersion } from "../../../clientIdentity";
import {
  applyHotSyncPage,
  loadLastAppliedHotChangeId,
} from "../../../localDb/cards/workspace";
import { withCancellationWriter } from "../../../localDb/progress/effectiveHistory";
import { StudySyncChangedError } from "../../../localDb/sync/studySync";
import { loadStudyState } from "../../../localDb/reviews/studyState";
import { rebootstrapHotState, recoverAcknowledgedHotWrites } from "./bootstrapHotState";
import { syncIncrementalPageSize } from "./constants";
import {
  publishReviewDeferralChanges,
  publishWorkspaceSettingsFromEntries,
  reportReviewModeSyncIssue,
  reviewModeSyncUnavailable,
} from "./hotSyncEntries";
import { ensureReviewDeferralSnapshot } from "./reviewDeferralSnapshot";
import type {
  RemoteSyncFlags,
  WorkspaceRemoteSyncInput,
} from "./types";

export async function pullHotChanges(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  return withCancellationWriter(input, () => pullHotPages(input));
}

async function pullHotPages(input: WorkspaceRemoteSyncInput): Promise<RemoteSyncFlags> {
  const entitlementGeneration = readEntitlementIdentityGeneration();
  let afterHotChangeId = await loadLastAppliedHotChangeId(input.workspaceId);
  if (input.hasFailed()) {
    return {
      didChangeProgressHistory: false,
      didChangeReviewSchedule: false,
      didApplyRemoteChanges: false,
    };
  }
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  let didChangeProgressHistory = false;
  let didChangeReviewSchedule = false;
  let didApplyRemoteChanges = false;
  let didAttemptRebootstrap = false;
  let checkedDeferralSnapshot = false;
  let retriedConcurrentSync = false;

  while (true) {
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges,
      };
    }
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    const state = await loadStudyState(input);
    if (state.needsBootstrap) {
      if (didAttemptRebootstrap) throw new Error(`Study recovery incomplete for workspace ${input.workspaceId}`);
      didAttemptRebootstrap = true;
      const recovery = await rebootstrapHotState(input);
      didChangeReviewSchedule ||= recovery.didChangeReviewSchedule;
      didApplyRemoteChanges ||= recovery.didApplyRemoteChanges;
      afterHotChangeId = await loadLastAppliedHotChangeId(input.workspaceId);
      continue;
    }
    const requestedAt = Date.now();
    let pullResult: Awaited<ReturnType<typeof pullSyncChanges>>;
    try {
      pullResult = await pullSyncChanges(
        input.workspaceId,
        input.installationId,
        "web",
        webAppVersion,
        afterHotChangeId,
        syncIncrementalPageSize,
        true,
        input.signal,
        input.userId,
        { version: 1, afterCancellationSequenceId: state.cursor },
      );
    } catch (error) {
      if (didAttemptRebootstrap || !(error instanceof ApiError)
        || error.statusCode !== 409 || error.code !== "SYNC_BOOTSTRAP_REQUIRED") throw error;

      input.signal.throwIfAborted();
      if (input.hasFailed()) throw error;
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
      didAttemptRebootstrap = true;
      const recovery = await rebootstrapHotState(input);
      didChangeReviewSchedule ||= recovery.didChangeReviewSchedule;
      didApplyRemoteChanges ||= recovery.didApplyRemoteChanges;
      if (!input.hasFailed()) {
        afterHotChangeId = await loadLastAppliedHotChangeId(input.workspaceId);
      }
      continue;
    }
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges,
      };
    }
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);

    if (pullResult.study === undefined && (state.supported || state.stack.length > 0 || state.generation > 0)) {
      throw new Error(`Missing study sync response for workspace ${input.workspaceId} at cursor ${state.cursor}`);
    }
    if (input.signal.aborted === false) {
      publishEntitlementSnapshot(input.userId, pullResult.entitlement, entitlementGeneration);
    }

    if (pullResult.reviewDeferralsIncluded === true && !checkedDeferralSnapshot) {
      const deferrals = await ensureReviewDeferralSnapshot(input);
      checkedDeferralSnapshot = true;
      if (deferrals === "unsupported") reportReviewModeSyncIssue(input, reviewModeSyncUnavailable);
      // Re-read from the original cursor to include any writes made during the paged snapshot.
      if (deferrals === "hydrated") continue;
      input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    }

    const appliedPage = await applyHotSyncPage(input.workspaceId, pullResult.changes, {
      owner: input,
      study: pullResult.study && {
        page: pullResult.study, generation: state.generation, requestedAt,
        final: !pullResult.hasMore && !pullResult.study.cancellationsHaveMore,
      },
      lastAppliedHotChangeId: pullResult.nextHotChangeId,
      observedHotChangeId: pullResult.observedHotChangeId,
      markHotStateHydrated: false,
      reviewDeferralSnapshot: pullResult.reviewDeferralsIncluded === true ? undefined : "unsupported",
      ...(didAttemptRebootstrap ? { expiredCursorRecovery: "resume" } : {}),
    }).catch(async (error: unknown) => {
      if (!(error instanceof StudySyncChangedError)) throw error;
      // Without Web Locks a different tab can drain entire cancellation pages during this request.
      const current = await loadStudyState(input);
      if (current.cursor <= state.cursor) {
        if (retriedConcurrentSync) throw error;
        retriedConcurrentSync = true;
      }
      return null;
    });
    if (appliedPage === null) {
      afterHotChangeId = await loadLastAppliedHotChangeId(input.workspaceId);
      continue;
    }
    didChangeReviewSchedule ||= appliedPage.didChangeReviewSchedule;
    didApplyRemoteChanges ||= appliedPage.didApplyRemoteChanges || appliedPage.didChangeStudy;
    didChangeProgressHistory ||= appliedPage.didChangeStudy || (pullResult.study?.cancellations.length ?? 0) > 0;
    if (input.hasFailed()) {
      return {
        didChangeProgressHistory: false,
        didChangeReviewSchedule,
        didApplyRemoteChanges,
      };
    }
    input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
    publishWorkspaceSettingsFromEntries(input, appliedPage.appliedEntries);
    publishReviewDeferralChanges(input, appliedPage.changedDeferralCardIds);
    if (pullResult.reviewDeferralsIncluded !== true) {
      checkedDeferralSnapshot = false;
      if (!pullResult.hasMore) reportReviewModeSyncIssue(input, reviewModeSyncUnavailable);
    }
    const committedChanges = didAttemptRebootstrap
      ? { didApplyRemoteChanges: appliedPage.didApplyRemoteChanges, didChangeReviewSchedule: appliedPage.didChangeReviewSchedule }
      : appliedPage.cardStatusChanges;
    if (committedChanges.didApplyRemoteChanges || committedChanges.didChangeReviewSchedule) {
      await input.publishCommittedHotChanges(input.workspaceId, committedChanges);
    }

    afterHotChangeId = pullResult.nextHotChangeId;

    if (!pullResult.hasMore && !pullResult.study?.cancellationsHaveMore) {
      const recovered = await recoverAcknowledgedHotWrites(input);
      didChangeReviewSchedule ||= recovered.didChangeReviewSchedule;
      didApplyRemoteChanges ||= recovered.didApplyRemoteChanges;
      break;
    }
  }

  return {
    didChangeProgressHistory,
    didChangeReviewSchedule,
    didApplyRemoteChanges,
  };
}
