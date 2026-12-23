import type {
  SyncBootstrapEntry,
  SyncChange,
  WorkspaceSchedulerSettings,
} from "../../../types";
import type { CardStatusChanges } from "../../../localDb/cards/workspace/cardStatusSync";
import type { StudyFailure } from "../../../localDb/sync/studySync";
import type { SyncCacheOwner } from "../../../localDb/sync/cloudSettings";
import type { IndexedDbOpenRecoveryState } from "../../../appError/AppErrorContext";

export type HotSyncEntry = SyncBootstrapEntry | SyncChange;

export type RemoteSyncFlags = Readonly<{
  didChangeProgressHistory: boolean;
  didChangeReviewSchedule: boolean;
  didApplyRemoteChanges: boolean;
}>;

export type ReviewModeSyncIssue = (StudyFailure & Readonly<{ kind: "study"; reason: "rejected" }>) | Readonly<{
  kind: "review_deferral" | "practice_answer" | "unsupported";
  reason: "saved" | "rejected" | "missing_receipt" | "invalid_input" | "unsupported";
  message: string;
  studyRejection?: never;
}>;

export type WorkspaceRemoteSyncInput = SyncCacheOwner & Readonly<{
  workspaceId: string;
  syncRunId: string;
  signal: AbortSignal;
  hasFailed: () => boolean;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  // True when this workspace is the only one the account owns, which is the user-scoped
  // signal for a brand-new user. Resolved by the sync engine from the account's workspace
  // list, because remote sync itself only ever sees one workspace.
  isOnlyWorkspaceForUser: boolean;
  requireWorkspaceSyncNotDiscarded: (workspaceId: string) => void;
  publishWorkspaceSettings: (workspaceId: string, settings: WorkspaceSchedulerSettings) => void;
  publishCommittedHotChanges: (workspaceId: string, changes: CardStatusChanges) => Promise<void>;
  onReviewModeSyncUnavailable?: (issue: ReviewModeSyncIssue, ...related: ReadonlyArray<ReviewModeSyncIssue>) => void;
  onCardAdditionAcknowledged?: (createdAt: string) => void;
  refreshWorkspaceView: (workspaceId: string) => Promise<void>;
}>;
