import { bootstrapPullSyncState } from "../../../api";
import { webAppVersion } from "../../../clientIdentity";
import {
  applyHotSyncPage,
  hasReviewDeferralSnapshot,
  loadReviewDeferralSnapshot,
} from "../../../localDb/cards/workspace";
import { loadStudyState } from "../../../localDb/reviews/studyState";
import { StudySyncChangedError } from "../../../localDb/sync/studySync";
import { syncBootstrapPageSize } from "./constants";
import { publishReviewDeferralChanges } from "./hotSyncEntries";
import type { WorkspaceRemoteSyncInput } from "./types";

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
