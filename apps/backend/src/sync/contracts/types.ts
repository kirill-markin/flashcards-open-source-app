import type { StudyPullPage } from "../studyActions/contract";
import type {
  Card,
  ReviewEvent,
} from "../../cards";
import type { Deck } from "../../decks";
import type { MediaAsset } from "../../mediaAssets/types";
import type { WorkspaceSchedulerSettings } from "../../scheduling/workspaceSettings";
import type { PracticeAnswerInput, ReviewDeferralPayload, SyncPushOperation } from "./input";
import type { LegacyEffortLevel } from "./legacyEffort";

export type TimestampValue = Date | string;

export type SyncEntityType = SyncPushOperation["entityType"];
export type HotSyncEntityType = "card" | "deck" | "workspace_scheduler_settings" | "media_asset" | "review_deferral";
export type SyncAction = "upsert" | "append" | "delete_guest_demo";

export type WorkspaceSchedulerSettingsRow = Readonly<{
  fsrs_algorithm: string;
  fsrs_desired_retention: number;
  fsrs_learning_steps_minutes: ReadonlyArray<number>;
  fsrs_relearning_steps_minutes: ReadonlyArray<number>;
  fsrs_maximum_interval_days: number;
  fsrs_enable_fuzz: boolean;
  fsrs_client_updated_at: TimestampValue;
  fsrs_last_modified_by_replica_id: string;
  fsrs_last_operation_id: string;
  fsrs_updated_at: TimestampValue;
}>;

export type AppliedOperationRow = Readonly<{
  operation_id: string;
  operation_type: SyncAction;
  entity_type: SyncEntityType;
  entity_id: string;
  client_updated_at: TimestampValue;
  resulting_hot_change_id: string | number | null;
}>;

export type HotChangeRow = Readonly<{
  change_id: string | number;
  entity_type: HotSyncEntityType;
  entity_id: string;
}>;

export type MaxChangeIdRow = Readonly<{
  max_change_id: string | number | null;
}>;

export type RemoteEmptyRow = Readonly<{
  has_cards: boolean;
  has_decks: boolean;
  has_review_events: boolean;
  has_media_assets: boolean;
}>;

export type ReviewSequenceRow = Readonly<{
  review_sequence: string | number;
}>;

export type ReviewHistoryRow = Readonly<{
  review_event_id: string;
  workspace_id: string;
  replica_id: string;
  client_event_id: string;
  card_id: string;
  rating: number;
  reviewed_at_client: TimestampValue;
  reviewed_at_server: TimestampValue;
  reviewed_time_zone: string | null;
  review_sequence: string | number;
}>;

export type PracticeHistoryRow = Readonly<{
  attempt_id: string;
  workspace_id: string;
  card_id: string;
  session_id: string;
  rating: PracticeAnswerInput["rating"];
  answered_at_client: TimestampValue;
  time_zone: string;
  local_date: string;
  delay_seconds: number;
  shown_early: boolean;
  answered_at_server: TimestampValue;
  practice_sequence: string | number;
}>;

export type BootstrapProjectionRow = Readonly<{
  entity_rank: number;
  entity_type: HotSyncEntityType;
  entity_id: string;
  payload: unknown;
}>;

export type SyncBootstrapCursor = Readonly<{
  bootstrapHotChangeId: number;
  entityRank: number;
  entityId: string;
}>;

export type LegacySyncCardPayload = Card & Readonly<{
  effortLevel: LegacyEffortLevel;
}>;

export type LegacySyncDeckPayload = Omit<Deck, "filterDefinition"> & Readonly<{
  filterDefinition: Deck["filterDefinition"] & Readonly<{
    effortLevels: ReadonlyArray<LegacyEffortLevel>;
  }>;
}>;

export type ReviewDeferralEntry = Readonly<{
  entityType: "review_deferral";
  entityId: string;
  action: "upsert";
  payload: ReviewDeferralPayload;
}>;

export type SyncBootstrapEntry =
  | ReviewDeferralEntry
  | Readonly<{
    entityType: "card";
    entityId: string;
    action: "upsert";
    payload: LegacySyncCardPayload;
  }>
  | Readonly<{
    entityType: "deck";
    entityId: string;
    action: "upsert";
    payload: LegacySyncDeckPayload;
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

export type SyncPushOperationResult = Readonly<{
  operationId: string;
  entityType: SyncEntityType;
  entityId: string;
  status: "applied" | "ignored" | "duplicate" | "rejected";
  resultingHotChangeId: number | null;
  error: string | null;
}>;

export type SyncPushResult = Readonly<{
  operations: ReadonlyArray<SyncPushOperationResult>;
}>;

export type SyncPullResult = Readonly<{
  study?: StudyPullPage;
  changes: ReadonlyArray<Readonly<SyncBootstrapEntry & { changeId: number }>>;
  reviewDeferralsIncluded?: true;
  nextHotChangeId: number;
  observedHotChangeId: number;
  hasMore: boolean;
}>;

export type SyncBootstrapPullResult = Readonly<{
  mode: "pull";
  entries: ReadonlyArray<SyncBootstrapEntry>;
  reviewDeferralsIncluded?: true;
  nextCursor: string | null;
  hasMore: boolean;
  bootstrapHotChangeId: number;
  observedHotChangeId: number;
  remoteIsEmpty: boolean;
}>;

export type SyncBootstrapPushResult = Readonly<{
  mode: "push";
  appliedEntriesCount: number;
  bootstrapHotChangeId: number;
}>;

export type PracticeHistoryAnswer = PracticeAnswerInput & Readonly<{
  workspaceId: string;
  localDate: string;
  answeredAtServer: string;
  practiceSequenceId: number;
}>;

export type PracticeHistoryPage = Readonly<{
  practiceAnswers: ReadonlyArray<PracticeHistoryAnswer>;
  nextPracticeSequenceId: number;
  practiceHasMore: boolean;
}>;

export type SyncReviewHistoryPullResult = Readonly<{
  reviewEvents: ReadonlyArray<ReviewEvent>;
  nextReviewSequenceId: number;
  hasMore: boolean;
}> & (PracticeHistoryPage | { readonly [Key in keyof PracticeHistoryPage]?: never });

export type SyncReviewHistoryImportResult = Readonly<{
  importedCount: number;
  duplicateCount: number;
  nextReviewSequenceId: number;
}>;
