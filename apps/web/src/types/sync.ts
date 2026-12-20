import type { StudyPullPage, StudyPushOperation } from "./studyActions";
import type { EntitlementSnapshot } from "./entitlement";
import type { MediaAsset, MediaAssetSnapshotPayload } from "./mediaAssets";
import type { Card, CardMetadata, CardStatus, Deck, FsrsCardState, ReviewEvent, ReviewRating, WorkspaceSchedulerSettings } from "./study";

export type SyncEntityType = SyncPushOperation["entityType"];
export type SyncAction = "upsert" | "append" | "delete_guest_demo";
export type LegacyEffortLevel = "fast" | "medium" | "long";

export type LegacyDeckFilterDefinition = Readonly<{
  version: 2;
  effortLevels: ReadonlyArray<LegacyEffortLevel>;
  tags: ReadonlyArray<string>;
}>;

type CardUpsertPayload = Readonly<{
  cardId: string;
  frontText: string;
  backText: string;
  cardType?: string;
  metadata?: CardMetadata;
  status?: CardStatus;
  tags: ReadonlyArray<string>;
  effortLevel: LegacyEffortLevel;
  dueAt: string | null;
  createdAt: string;
  reps: number;
  lapses: number;
  fsrsCardState: FsrsCardState;
  fsrsStepIndex: number | null;
  fsrsStability: number | null;
  fsrsDifficulty: number | null;
  fsrsLastReviewedAt: string | null;
  fsrsScheduledDays: number | null;
  deletedAt: string | null;
}>;

export type CardUpsertOperation = Readonly<{
  operationId: string;
  entityType: "card";
  entityId: string;
  action: "upsert";
  clientUpdatedAt: string;
}> & (
  | Readonly<{ statusOnly?: never; contentOnly?: true; payload: CardUpsertPayload }>
  | Readonly<{ statusOnly: true; contentOnly?: never; payload: CardUpsertPayload & Readonly<{ status: CardStatus }> }>
);

export type ReviewDeferralPayload = Readonly<{
  deferralId: string;
  workspaceId: string;
  cardId: string;
  deferredUntil: string | null;
  fsrsLastReviewedAt: string | null;
  maintenanceRevision: number;
  clientUpdatedAt: string;
  lastModifiedByReplicaId: string;
  lastOperationId: string;
  updatedAt: string;
  deletedAt: string | null;
}>;

export type SyncPushOperation =
  | StudyPushOperation
  | CardUpsertOperation
  | Readonly<{
    operationId: string;
    entityType: "review_deferral";
    entityId: string;
    action: "upsert";
    clientUpdatedAt: string;
    payload: Readonly<{
      cardId: string;
      deferredUntil: string;
      fsrsLastReviewedAt: string | null;
      maintenanceRevision: number;
    }>;
  }>
  | Readonly<{
    operationId: string;
    entityType: "practice_answer";
    entityId: string;
    action: "append";
    clientUpdatedAt: string;
    payload: Readonly<{
      attemptId: string;
      cardId: string;
      sessionId: string;
      rating: ReviewRating;
      answeredAtClient: string;
      timeZone: string;
      delaySeconds: number;
      shownEarly: boolean;
    }>;
  }>
  | Readonly<{
    operationId: string;
    entityType: "card";
    entityId: string;
    action: "delete_guest_demo";
    clientUpdatedAt: string;
    payload: Readonly<{
      expectedLastOperationId: string;
      expectedClientUpdatedAt: string;
    }>;
  }>
  | Readonly<{
    operationId: string;
    entityType: "deck";
    entityId: string;
    action: "upsert";
    clientUpdatedAt: string;
    payload: Readonly<{
      deckId: string;
      name: string;
      filterDefinition: LegacyDeckFilterDefinition;
      createdAt: string;
      deletedAt: string | null;
    }>;
  }>
  | Readonly<{
    operationId: string;
    entityType: "workspace_scheduler_settings";
    entityId: string;
    action: "upsert";
    clientUpdatedAt: string;
    payload: Readonly<{
      algorithm: "fsrs-6";
      desiredRetention: number;
      learningStepsMinutes: ReadonlyArray<number>;
      relearningStepsMinutes: ReadonlyArray<number>;
      maximumIntervalDays: number;
      enableFuzz: boolean;
    }>;
  }>
  | Readonly<{
    operationId: string;
    entityType: "media_asset";
    entityId: string;
    action: "upsert";
    clientUpdatedAt: string;
    payload: MediaAssetSnapshotPayload;
  }>
  | Readonly<{
    operationId: string;
    entityType: "review_event";
    entityId: string;
    action: "append";
    clientUpdatedAt: string;
    payload: Readonly<{
      reviewEventId: string;
      cardId: string;
      clientEventId: string;
      rating: ReviewRating;
      reviewedAtClient: string;
      reviewedTimeZone?: string;
    }>;
  }>;

export type SyncPushResult = Readonly<{
  operations: ReadonlyArray<Readonly<{
    operationId: string;
    entityType: SyncEntityType;
    entityId: string;
    status: "applied" | "ignored" | "duplicate" | "rejected";
    resultingHotChangeId: number | null;
    error: string | null;
  }>>;
}>;

export type SyncBootstrapEntry =
  | Readonly<{
    entityType: "review_deferral";
    entityId: string;
    action: "upsert";
    payload: ReviewDeferralPayload;
  }>
  | Readonly<{
    entityType: "card";
    entityId: string;
    action: "upsert";
    payload: Card;
  }>
  | Readonly<{
    entityType: "deck";
    entityId: string;
    action: "upsert";
    payload: Deck;
  }>
  | Readonly<{
    entityType: "workspace_scheduler_settings";
    entityId: string;
    action: "upsert";
    payload: WorkspaceSchedulerSettings;
  }>
  | Readonly<{
    entityType: "media_asset";
    entityId: string;
    action: "upsert";
    payload: MediaAsset;
  }>;

export type SyncChange = SyncBootstrapEntry & Readonly<{
  changeId: number;
}>;

export type SyncBootstrapPullResult = Readonly<{
  mode: "pull";
  reviewDeferralsIncluded?: boolean;
  entries: ReadonlyArray<SyncBootstrapEntry>;
  nextCursor: string | null;
  hasMore: boolean;
  bootstrapHotChangeId: number;
  observedHotChangeId?: number;
  remoteIsEmpty: boolean;
}>;

export type SyncBootstrapPushResult = Readonly<{
  mode: "push";
  appliedEntriesCount: number;
  bootstrapHotChangeId: number;
}>;

export type SyncPullResult = Readonly<{
  study?: StudyPullPage;
  entitlement?: EntitlementSnapshot;
  reviewDeferralsIncluded?: boolean;
  changes: ReadonlyArray<SyncChange>;
  nextHotChangeId: number;
  observedHotChangeId?: number;
  hasMore: boolean;
}>;

export type SyncPracticeHistoryAnswer = Readonly<{
  attemptId: string;
  workspaceId: string;
  cardId: string;
  sessionId: string;
  rating: ReviewRating;
  answeredAtClient: string;
  timeZone: string;
  localDate: string;
  delaySeconds: number;
  shownEarly: boolean;
  answeredAtServer: string;
  practiceSequenceId: number;
}>;

export type SyncPracticeHistoryPage = Readonly<{
  practiceAnswers: ReadonlyArray<SyncPracticeHistoryAnswer>;
  nextPracticeSequenceId: number;
  practiceHasMore: boolean;
}>;

export type SyncReviewHistoryPullResult = Readonly<{
  reviewEvents: ReadonlyArray<ReviewEvent>;
  nextReviewSequenceId: number;
  hasMore: boolean;
}> & (SyncPracticeHistoryPage | Readonly<{
  practiceAnswers?: never;
  nextPracticeSequenceId?: never;
  practiceHasMore?: never;
}>);

export type SyncReviewHistoryImportResult = Readonly<{
  importedCount: number;
  duplicateCount: number;
  nextReviewSequenceId: number;
}>;
