import { sanitizeSentryEventForPrivacy } from "../../../observability/instrument";
import type { WorkspaceSchedulerSettings } from "../../../types";
import { announceReviewDeferralsToOtherTabs, notifyReviewDeferralChanges } from "../engine/otherTabWorkspaceChanges";
import type {
  HotSyncEntry,
  ReviewModeSyncIssue,
  WorkspaceRemoteSyncInput,
} from "./types";

export const reviewModeSyncUnavailable: ReviewModeSyncIssue = {
  kind: "unsupported",
  reason: "unsupported",
  message: "This server does not support Review Later and Practice sync. Pending changes are saved on this device.",
};

export function matchesReviewModeSyncIssue(left: ReviewModeSyncIssue, right: ReviewModeSyncIssue): boolean {
  // A saved Practice diagnostic can replay the rejection already reported by a push.
  return left.kind === right.kind && left.studyRejection === right.studyRejection && (left.reason === right.reason
    || ((left.reason === "saved" || right.reason === "saved") && left.message === right.message));
}

export function reviewModeErrorDetail(message: string): string {
  const sanitized = sanitizeSentryEventForPrivacy({ type: undefined, message });
  return (sanitized.message ?? "").slice(0, 512);
}

export function reportReviewModeSyncIssue(
  input: WorkspaceRemoteSyncInput,
  issue: ReviewModeSyncIssue,
  ...related: ReadonlyArray<ReviewModeSyncIssue>
): void {
  if (input.hasFailed()) return;
  input.signal.throwIfAborted();
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  function reportDetail(issue: ReviewModeSyncIssue): ReviewModeSyncIssue {
    const detail = { ...issue, message: reviewModeErrorDetail(issue.message) };
    console.warn("Review mode sync failed", { workspaceId: input.workspaceId, syncRunId: input.syncRunId, ...detail });
    return detail;
  }
  const [first, ...others] = [issue, ...related].map(reportDetail);
  input.onReviewModeSyncUnavailable?.(first, ...others);
}

export function publishReviewDeferralChanges(
  input: WorkspaceRemoteSyncInput,
  cardIds: ReadonlyArray<string>,
): void {
  if (cardIds.length === 0 || input.hasFailed()) return;
  input.requireWorkspaceSyncNotDiscarded(input.workspaceId);
  announceReviewDeferralsToOtherTabs(input.userId, input.workspaceId, cardIds);
  notifyReviewDeferralChanges(input.userId, input.workspaceId, cardIds);
}

function findLastWorkspaceSettingsEntry(
  entries: ReadonlyArray<HotSyncEntry>,
): WorkspaceSchedulerSettings | null {
  let lastSettings: WorkspaceSchedulerSettings | null = null;

  for (const entry of entries) {
    if (entry.entityType === "workspace_scheduler_settings") {
      lastSettings = entry.payload;
    }
  }

  return lastSettings;
}

export function publishWorkspaceSettingsFromEntries(
  input: WorkspaceRemoteSyncInput,
  entries: ReadonlyArray<HotSyncEntry>,
): void {
  const lastSettings = findLastWorkspaceSettingsEntry(entries);
  if (lastSettings !== null) {
    input.publishWorkspaceSettings(input.workspaceId, lastSettings);
  }
}
