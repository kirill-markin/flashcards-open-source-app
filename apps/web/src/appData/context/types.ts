import type { StudyCommit, StudyTap, StudyUndo } from "../../localDb/reviews/studyActions";
import type { ReactNode } from "react";
import type {
  AccountPreferences,
  Card,
  CloudSettings,
  CreateCardInput,
  CreateDeckInput,
  Deck,
  ResetWorkspaceProgressResponse,
  ReviewFilter,
  SessionInfo,
  UpdateCardInput,
  UpdateDeckInput,
  WorkspaceResetProgressPreview,
  WorkspaceSchedulerSettings,
  WorkspaceSummary,
} from "../../types";
import type { SyncCacheOwner } from "../../localDb/sync/cloudSettings";
import type { GuestDemoCapture } from "../session/guest/demoCardCleanup";
import type { DeferredProgressRefresh } from "../progress/invalidation/deferredProgressRefresh";
import type { ReviewModeSyncIssue } from "../sync/remote/types";
import type { SessionVerificationState } from "../session/workspaceSessionTypes";

export type SessionLoadState = "loading" | "ready" | "redirecting" | "selecting_workspace" | "error" | "guest_recovery" | "guest_conversion" | "deleted" | "storage_unavailable";

/** A review saved on this device. Rating consumers patch memory from it instead of rescanning the workspace. */
export type LocalReview = Readonly<{
  workspaceId: string;
  reviewedCard: Card;
  dueCountDelta?: number;
  reviewDeferredUntilMillis?: number | null;
  localReviewSequence: number;
}>;

/** `reviewScheduleVersion` moves once per local review; `localReadVersion` does not move for reviews. */
export type LocalReviewSchedule = Readonly<{
  reviewScheduleVersion: number;
  lastLocalReview: LocalReview | null;
}>;

export type AppDataContextValue = Readonly<{
  firstReviewOnboardingCompleted: boolean | null;
  firstCardAdditionOnboardingCompleted: boolean | null;
  reconcileCardAdditionOnboarding: (owner: SyncCacheOwner) => void;
  setFirstCardAdditionOnboardingCompleted: (completed: boolean) => Promise<void>;
  setFirstReviewOnboardingCompleted: (completed: boolean) => Promise<void>;
  sessionLoadState: SessionLoadState;
  sessionVerificationState: SessionVerificationState;
  isSessionVerified: boolean;
  sessionErrorMessage: string;
  sessionTechnicalError: Error | null;
  session: SessionInfo | null;
  activeWorkspace: WorkspaceSummary | null;
  availableWorkspaces: ReadonlyArray<WorkspaceSummary>;
  isChoosingWorkspace: boolean;
  workspaceSettings: WorkspaceSchedulerSettings | null;
  cloudSettings: CloudSettings | null;
  localReadVersion: number;
  /** Moves together with `localReadVersion` when a sync, here or in another tab, applied remote changes or another tab wrote locally. */
  syncAppliedRemoteChangesVersion: number;
  reviewScheduleVersion: number;
  lastLocalReview: LocalReview | null;
  localCardCount: number;
  isSyncing: boolean;
  selectedReviewFilter: ReviewFilter;
  errorMessage: string;
  reviewModeSyncIssues: ReadonlyArray<ReviewModeSyncIssue>;
  markReviewModeSyncIssuesDisplayed: () => void;
  technicalError: Error | null;
  setErrorMessage: (message: string) => void;
  setAccountPreferences: (userId: string, preferences: Partial<AccountPreferences>) => void;
  refreshAccountPreferences: () => Promise<AccountPreferences>;
  refreshConnectedAccount: () => Promise<void>;
  initialize: () => Promise<void>;
  chooseWorkspace: (workspaceId: string) => Promise<void>;
  createWorkspace: (name: string) => Promise<WorkspaceSummary | null>;
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>;
  deleteWorkspace: (workspaceId: string, confirmationText: string) => Promise<void>;
  loadWorkspaceResetProgressPreview: (workspaceId: string) => Promise<WorkspaceResetProgressPreview>;
  resetWorkspaceProgress: (workspaceId: string, confirmationText: string) => Promise<ResetWorkspaceProgressResponse>;
  runSync: (signal?: AbortSignal) => Promise<void>;
  scheduleReviewSync: (progress: DeferredProgressRefresh | null) => void;
  requireActiveWorkspaceSync: (workspaceId: string, presentSyncFailure: () => boolean) => Promise<void>;
  drainGuestWorkspace: () => Promise<void>;
  runMediaUploadTransfers: () => void;
  refreshLocalData: () => Promise<void>;
  runWithCardMaintenanceSync: <T>(workspaceId: string, action: (sync: () => Promise<void>) => Promise<T>) => Promise<T>;
  getCardById: (cardId: string) => Promise<Card>;
  getDeckById: (deckId: string) => Promise<Deck>;
  createCardItem: (input: CreateCardInput) => Promise<Card>;
  createDeckItem: (input: CreateDeckInput) => Promise<Deck>;
  updateCardItem: (cardId: string, input: UpdateCardInput) => Promise<Card>;
  updateDeckItem: (deckId: string, input: UpdateDeckInput) => Promise<Deck>;
  deleteCardItem: (cardId: string) => Promise<Card>;
  cleanUpMergedGuestDemoCards: (workspaceId: string, capture: GuestDemoCapture) => Promise<void>;
  deleteDeckItem: (deckId: string) => Promise<Deck>;
  selectReviewFilter: (reviewFilter: ReviewFilter) => void;
  openReview: (reviewFilter: ReviewFilter) => void;
  submitStudyItem: (tap: StudyTap | StudyUndo) => Promise<StudyCommit>;
}>;

export type Props = Readonly<{
  children: ReactNode;
}>;
