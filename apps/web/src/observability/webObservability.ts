import * as Sentry from "@sentry/react";
import type { Scope } from "@sentry/react";
import type { AnalyticsQueueOperation } from "../analytics/queue";
import { ApiNetworkError } from "../api/transport/errors";
import { isIndexedDbOpenRecoveryError } from "../localDb/core/indexedDbOpenRecovery";
import { isApiDemonstrablyReachable, isBrowserApiNetworkError } from "./apiNetworkErrorPolicy";
import { isWebSentryEnabled } from "./instrument";

export type WebObservationFeature =
  | "app"
  | "auth"
  | "workspace"
  | "sync"
  | "chat"
  | "cards"
  | "review"
  | "feedback"
  | "mobile_app_promo"
  | "progress"
  | "settings"
  | "analytics";

export type WebObservationScope = Readonly<{
  app: "web";
  feature: WebObservationFeature;
  userId: string | null;
  workspaceId: string | null;
  installationId: string | null;
  route: string | null;
  requestId: string | null;
  statusCode: number | null;
  code: string | null;
}>;

export type WebObservabilityUser = Readonly<{
  id: string;
}>;

export type WorkspaceActivationBootstrapPhase =
  | "refresh_before_sync"
  | "deferred_until_verified"
  | "run_sync"
  | "final_refresh"
  | "completed";

export type WorkspaceTransitionBreadcrumbDetails = Readonly<{
  eventName:
    | "auth_reset_cleanup_deferred"
    | "session_bootstrap_redirected"
    | "workspace_activate_bootstrap_started"
    | "workspace_activate_bootstrap_deferred"
    | "workspace_activate_bootstrap_succeeded"
    | "workspace_activate_bootstrap_redirected"
    | "workspace_activate_started"
    | "workspace_activate_cloud_settings_saved"
    | "workspace_activate_published"
    | "workspace_entry_default_persist_failed"
    | "workspace_select_client_started"
    | "workspace_select_client_succeeded"
    | "workspace_create_client_started"
    | "workspace_create_client_succeeded"
    | "workspace_delete_client_started"
    | "workspace_delete_client_succeeded"
    | "workspace_delete_client_preparing_activation"
    | "workspace_delete_client_redirected"
    | "workspace_management_interaction_blocked";
  sessionVerificationState: string | null;
  isSessionVerified: boolean | null;
  cloudState: string | null;
  workspaceId: string | null;
  deletedWorkspaceId: string | null;
  replacementWorkspaceId: string | null;
  selectedWorkspaceId: string | null;
  activeWorkspaceId: string | null;
  availableWorkspaceIds: ReadonlyArray<string>;
  nextWorkspaceIds: ReadonlyArray<string>;
  redirected: boolean;
  errorMessage: string | null;
  bootstrapPhase: WorkspaceActivationBootstrapPhase | null;
  syncRunId: string | null;
}>;

export type ChatControllerDebugBreadcrumbDetails = Readonly<{
  controllerId: string;
  eventName: string;
  workspaceId: string | null;
  currentSessionId: string | null;
  runId: string | null;
  requestVersion: number | null;
  trigger: string | null;
  replaceHistory: boolean | null;
  runState: string | null;
  messageCount: number | null;
  composerSuggestionCount: number | null;
  isRemoteReady: boolean | null;
  isHistoryLoaded: boolean | null;
}>;

export type AuthResetCleanupBreadcrumbDetails = Readonly<{
  eventName: "auth_reset_cleanup_deferred";
  errorMessage: string;
}>;

export type ProgressCacheMissBreadcrumbDetails = Readonly<{
  eventName: "progress_cache_miss";
  section: "summary" | "series" | "review_schedule" | "leaderboard" | "streak_leaderboard";
  reason: "invalid_json" | "invalid_shape" | "scope_mismatch" | "time_zone_mismatch" | "version_mismatch";
  workspaceIds: ReadonlyArray<string>;
}>;

export type ProgressTimezoneFallbackBreadcrumbDetails = Readonly<{
  eventName: "progress_timezone_fallback";
  observedTimeZone: string | null;
  observedOffsetMinutes: number | null;
  fallbackTimeZone: string;
  errorName: string;
}>;

export type LocalBrowserDataCleanupReason =
  | "logout_marker"
  | "account_deleted_marker"
  | "account_deletion_submit"
  | "confirmed_account_switch"
  | "reauth_owner_unknown";

export type LocalBrowserDataCleanupBreadcrumbDetails = Readonly<{
  eventName:
    | "local_browser_data_cleanup_started"
    | "local_browser_data_cleanup_succeeded"
    | "local_browser_data_cleanup_failed";
  reason: LocalBrowserDataCleanupReason;
  indexedDbCleared: boolean;
  localStorageCleared: boolean;
  errorName: string | null;
  errorMessage: string | null;
}>;

export type PersistentStorageBreadcrumbDetails = Readonly<{
  eventName: "persistent_storage_checked";
  storagePersisted: boolean | null;
  storageUsage: number | null;
  storageQuota: number | null;
  storageErrorName: string | null;
  storagePersistAttempted: boolean;
  storagePersistGranted: boolean | null;
}>;

export type IndexedDbOperation = "open" | "clear";

export type IndexedDbCursorReadOperation =
  | "review_screen_snapshot"
  | "workspace_tags_summary"
  | "review_due_badge_refresh"
  | "active_card_count_refresh";

export type IndexedDbOperationFailedBreadcrumbDetails = Readonly<{
  eventName: "indexed_db_operation_failed";
  indexedDbOperation: IndexedDbOperation;
  databaseName: string;
  databaseVersion: number;
  indexedDbErrorName: string | null;
  errorMessage: string;
}>;

export type IndexedDbOpenLifecycleBreadcrumbDetails = Readonly<{
  eventName: "indexed_db_open_lifecycle";
  databaseName: string;
  databaseVersion: number;
  indexedDbOldVersion: number;
  indexedDbNewVersion: number;
  indexedDbDatabaseCreated: boolean;
  indexedDbDatabaseUpgraded: boolean;
}>;

export type StaleBundleReloadSkipReason = "storage_unavailable" | "rate_limited" | "storage_write_failed";

export type StaleBundlePreloadErrorBreadcrumbDetails = Readonly<{
  eventName: "stale_bundle_preload_error";
  assetPath: string | null;
  reloadScheduled: boolean;
  reloadSkipReason: StaleBundleReloadSkipReason | null;
}>;

export type StaleBundleReloadRecoveredBreadcrumbDetails = Readonly<{
  eventName: "stale_bundle_reload_recovered";
  reloadAgeMs: number | null;
}>;

export type StaleBundleReloadBreadcrumbDetails =
  | StaleBundlePreloadErrorBreadcrumbDetails
  | StaleBundleReloadRecoveredBreadcrumbDetails;

export type IndexedDbDeleteLifecycleBreadcrumbDetails = Readonly<{
  eventName: "indexed_db_delete_lifecycle";
  databaseName: string;
  databaseVersion: number;
  indexedDbDeleteOutcome: "blocked_timeout" | "delete_error";
  indexedDbErrorName: string | null;
}>;

export type IndexedDbOperationBreadcrumbDetails =
  | IndexedDbOperationFailedBreadcrumbDetails
  | IndexedDbOpenLifecycleBreadcrumbDetails
  | IndexedDbDeleteLifecycleBreadcrumbDetails
  | Readonly<{
    eventName: "indexed_db_cursor_read_recovered";
    operation: IndexedDbCursorReadOperation;
    databaseName: string;
    databaseVersion: number;
  }>;

export type WebBreadcrumbEvent =
  | Readonly<{
    action: "workspace_transition";
    scope: WebObservationScope;
    details: WorkspaceTransitionBreadcrumbDetails;
  }>
  | Readonly<{
    action: "chat_controller_debug";
    scope: WebObservationScope;
    details: ChatControllerDebugBreadcrumbDetails;
  }>
  | Readonly<{
    action: "auth_reset_cleanup_deferred";
    scope: WebObservationScope;
    details: AuthResetCleanupBreadcrumbDetails;
  }>
  | Readonly<{
    action: "progress_cache_miss";
    scope: WebObservationScope;
    details: ProgressCacheMissBreadcrumbDetails;
  }>
  | Readonly<{
    action: "progress_timezone_fallback";
    scope: WebObservationScope;
    details: ProgressTimezoneFallbackBreadcrumbDetails;
  }>
  | Readonly<{
    action: "local_browser_data_cleanup";
    scope: WebObservationScope;
    details: LocalBrowserDataCleanupBreadcrumbDetails;
  }>
  | Readonly<{
    action: "persistent_storage";
    scope: WebObservationScope;
    details: PersistentStorageBreadcrumbDetails;
  }>
  | Readonly<{
    action: "indexed_db_operation";
    scope: WebObservationScope;
    details: IndexedDbOperationBreadcrumbDetails;
  }>
  | Readonly<{
    action: "sync_local_db_missing";
    scope: WebObservationScope;
    details: SyncLocalDbMissingBreadcrumbDetails;
  }>
  | Readonly<{
    action: "sync_local_db_recovery_succeeded";
    scope: WebObservationScope;
    details: SyncLocalDbRecoverySucceededBreadcrumbDetails;
  }>
  | Readonly<{
    action: "sync_hot_bootstrap_tolerated_slow";
    scope: WebObservationScope;
    details: SyncRestoreToleratedSlowBreadcrumbDetails;
  }>
  | Readonly<{
    action: "stale_bundle_reload";
    scope: WebObservationScope;
    details: StaleBundleReloadBreadcrumbDetails;
  }>;

export type ApiContractFailureDetails = Readonly<{
  endpoint: string;
  fieldPath: string;
  expected: string;
  sourceAction: string | null;
}>;

export type ChatLiveContractFailureDetails = Readonly<{
  eventType: string | null;
  sessionId: string;
  runId: string;
  resumeAttemptId: number | null;
}>;

export type WorkspaceActivationFailureDetails = Readonly<{
  operation:
    | "workspace_activate_bootstrap_failed"
    | "workspace_entry_default_persist_failed"
    | "workspace_select_client_failed"
    | "workspace_create_client_failed"
    | "workspace_delete_client_failed";
  workspaceId: string | null;
  bootstrapPhase: WorkspaceActivationBootstrapPhase | null;
  syncRunId: string | null;
}>;

export type SessionBootstrapFailureDetails = Readonly<{
  operation: "session_bootstrap_failed";
  verificationState: string | null;
}>;

export type SessionAccountSwitchFailureDetails = Readonly<{
  operation: "session_account_switch_failed";
  verificationState: string | null;
}>;

export type ChatSnapshotFailureDetails = Readonly<{
  sessionId: string | null;
  workspaceId: string | null;
  trigger: string;
  resumeAttemptId: number | null;
}>;

export type ChatRunRequestFailureDetails = Readonly<{
  operation:
    | "chat_remote_session_failed"
    | "chat_start_run_failed"
    | "chat_fresh_session_failed"
    | "chat_stop_run_failed";
  sessionId: string | null;
  workspaceId: string | null;
}>;

export type ChatAttachmentUploadFailureDetails = Readonly<{
  sessionId: string;
  workspaceId: string;
  phase: "request_target" | "put_to_s3";
  uploadId: string | null;
  s3ErrorCode: string | null;
  sizeBytes: number | null;
  endpoint?: string;
  fieldPath?: string;
  expected?: string;
}>;

export type ChatLiveStreamFailureDetails = Readonly<{
  sessionId: string;
  runId: string;
  resumeAttemptId: number | null;
}>;

export type SyncFailureDetails = Readonly<{
  operation: "sync_workspace_refresh";
  workspaceId: string;
}>;

export type ProgressServerLoadFailureDetails = Readonly<{
  operation:
    | "progress_summary_server_load"
    | "progress_series_server_load"
    | "progress_review_schedule_server_load"
    | "progress_leaderboard_server_load"
    | "progress_streak_leaderboard_server_load";
  workspaceId: string | null;
}>;

export type AuthResetCleanupFailureDetails = Readonly<{
  operation: "auth_reset_cleanup_failed";
}>;

export type IndexedDbOpenRecoveryFailureDetails = Readonly<{
  recoveryOwner: "app_error_dialog_provider";
}>;

// `operation` is the analytics queue's own union rather than a copy of it: the copy this replaces
// had already drifted a value behind the queue, and a copy can only ever drift again.
export type AnalyticsQueueFailureDetails = Readonly<{
  operation: AnalyticsQueueOperation;
  indexedDbErrorName: string | null;
}>;

export type WebAppOperation =
  | "entitlement_cache"
  | "paywall_state_sync"
  | "session_resume"
  | "account_deletion_submit"
  | "access_permission_request"
  | "agent_connections_load"
  | "agent_connection_create"
  | "agent_connection_copy_key"
  | "agent_connection_revoke"
  | "account_preferences_refresh"
  | "account_preferences_update"
  | "community_profile_refresh"
  | "community_profile_update"
  | "card_form_load"
  | "card_image_authoring"
  | "card_image_upload_retry"
  | "card_save"
  | "card_delete"
  | "cards_list_load"
  | "cards_page_load"
  | "review_data_load"
  | "review_due_badge_refresh"
  | "active_card_count_refresh"
  | "review_submit"
  | "review_rollback_lookup"
  | "review_replenish"
  | "review_queue_refresh"
  | "review_card_image_authoring"
  | "review_card_image_upload_retry"
  | "review_card_save"
  | "review_card_delete"
  | "review_schedule_preview"
  | "review_prompt_activity_load"
  | "review_prompt_state_load"
  | "review_prompt_state_save"
  | "progress_summary_local_load"
  | "progress_series_local_load"
  | "progress_review_schedule_local_load"
  | "progress_leaderboard_local_load"
  | "feedback_state_load"
  | "feedback_prompt_event"
  | "feedback_submit"
  | "mobile_app_promo_state_load"
  | "mobile_app_promo_status_load"
  | "mobile_app_promo_state_save"
  | "mobile_app_promo_claim"
  | "mobile_app_promo_claim_release"
  | "friend_invitation_accept"
  | "friend_invitation_copy"
  | "friend_invitation_create"
  | "friend_invitation_preview"
  | "friend_invitation_share"
  | "ai_usage_load"
  | "chat_attachment_prepare"
  | "chat_custom_instructions_load"
  | "chat_custom_instructions_save"
  | "chat_dictation_start"
  | "chat_dictation_transcribe"
  | "chat_history_archive"
  | "chat_history_list"
  | "chat_history_rename"
  | "chat_send_prepare"
  | "chat_tool_call_copy"
  | "deck_list_load"
  | "deck_detail_load"
  | "deck_save"
  | "deck_delete"
  | "tags_load"
  | "tag_detail_load"
  | "card_maintenance_preview"
  | "card_maintenance_execute"
  | "library_counts_load"
  | "workspace_overview_load"
  | "workspace_rename"
  | "workspace_delete_preview_load"
  | "workspace_delete_preview_retry"
  | "workspace_settings_load"
  | "workspace_reset_preview_load"
  | "workspace_reset_execute"
  | "workspace_export"
  | "workspace_import"
  | "catalog_import"
  | "media_upload_transfers"
  | "demo_card_seed"
  | "refresh_local_metadata";

export type WebAppOperationFailureDetails = Readonly<{
  operation: WebAppOperation;
  entityId: string | null;
}>;

export type WebExceptionEvent =
  | Readonly<{
    action: "api_contract_failed";
    error: Error;
    scope: WebObservationScope;
    details: ApiContractFailureDetails;
  }>
  | Readonly<{
    action: "chat_live_contract_failed";
    error: Error;
    scope: WebObservationScope;
    details: ChatLiveContractFailureDetails;
  }>
  | Readonly<{
    action: "workspace_activation_failed";
    error: Error;
    scope: WebObservationScope;
    details: WorkspaceActivationFailureDetails;
  }>
  | Readonly<{
    action: "session_bootstrap_failed";
    error: Error;
    scope: WebObservationScope;
    details: SessionBootstrapFailureDetails;
  }>
  | Readonly<{
    action: "session_account_switch_failed";
    error: Error;
    scope: WebObservationScope;
    details: SessionAccountSwitchFailureDetails;
  }>
  | Readonly<{
    action: "chat_snapshot_failed";
    error: Error;
    scope: WebObservationScope;
    details: ChatSnapshotFailureDetails;
  }>
  | Readonly<{
    action: "chat_run_request_failed";
    error: Error;
    scope: WebObservationScope;
    details: ChatRunRequestFailureDetails;
  }>
  | Readonly<{
    action: "chat_attachment_upload_failed";
    error: Error;
    scope: WebObservationScope;
    details: ChatAttachmentUploadFailureDetails;
  }>
  | Readonly<{
    action: "chat_live_stream_failed";
    error: Error;
    scope: WebObservationScope;
    details: ChatLiveStreamFailureDetails;
  }>
  | Readonly<{
    action: "sync_failed";
    error: Error;
    scope: WebObservationScope;
    details: SyncFailureDetails;
  }>
  | Readonly<{
    action: "progress_server_load_failed";
    error: Error;
    scope: WebObservationScope;
    details: ProgressServerLoadFailureDetails;
  }>
  | Readonly<{
    action: "auth_reset_cleanup_failed";
    error: Error;
    scope: WebObservationScope;
    details: AuthResetCleanupFailureDetails;
  }>
  | Readonly<{
    action: "indexed_db_open_recovery_failed";
    error: Error;
    scope: WebObservationScope;
    details: IndexedDbOpenRecoveryFailureDetails;
  }>
  | Readonly<{
    action: "app_operation_failed";
    error: Error;
    scope: WebObservationScope;
    details: WebAppOperationFailureDetails;
  }>
  | Readonly<{
    action: "analytics_queue_failed";
    error: Error;
    scope: WebObservationScope;
    details: AnalyticsQueueFailureDetails;
  }>;

export type ApiContractWarningDetails = Readonly<{
  endpoint: string;
  fieldPath: string;
  expected: string;
  observed: string | null;
}>;

export type WorkspaceStateWarningDetails = Readonly<{
  workspaceId: string | null;
  selectedWorkspaceId: string | null;
  activeWorkspaceId: string | null;
}>;

export type SyncRestoreLocalBootstrapState =
  | "no_sync_state_no_cards"
  | "no_sync_state_with_cards"
  | "unhydrated_sync_state"
  | "unhydrated_with_cards";

export type SyncBootstrapTimingDetails = Readonly<{
  bootstrapPullDurationMs: number;
  applyHotPagesDurationMs: number;
  finalRefreshDurationMs: number;
  persistentStorageDurationMs: number;
  bootstrapPageDurationMs: ReadonlyArray<number>;
}>;

export type SyncRestoreWarningDetails = SyncBootstrapTimingDetails & Readonly<{
  eventName: "sync_hot_bootstrap_slow";
  syncRunId: string;
  workspaceId: string;
  installationId: string;
  durationMs: number;
  pageSize: number;
  pageCount: number;
  entriesCount: number;
  localCardCountBefore: number;
  localCardCountAfter: number;
  localBootstrapState: SyncRestoreLocalBootstrapState;
  lastAppliedHotChangeIdBefore: number | null;
  nextHotChangeId: number | null;
  remoteIsEmpty: boolean | null;
}>;

// Bootstraps slow enough to be interesting (>= the breadcrumb floor) but below
// the volume-aware warning threshold are a tolerated, expected condition, so they
// are emitted as a silent breadcrumb for debugging context. Warning and tolerated
// breadcrumb observations are mutually exclusive.
export type SyncRestoreToleratedSlowBreadcrumbDetails = SyncBootstrapTimingDetails & Readonly<{
  eventName: "sync_hot_bootstrap_tolerated_slow";
  syncRunId: string;
  workspaceId: string;
  installationId: string;
  durationMs: number;
  pageSize: number;
  pageCount: number;
  entriesCount: number;
  localCardCountBefore: number;
  localCardCountAfter: number;
  localBootstrapState: SyncRestoreLocalBootstrapState;
  lastAppliedHotChangeIdBefore: number | null;
  nextHotChangeId: number | null;
  remoteIsEmpty: boolean | null;
}>;

// Local IndexedDB is a best-effort cache the browser may evict at any time, so
// detecting it missing and re-hydrating from the backend (the source of truth) is
// expected, self-healing behavior — not an error. These details are therefore
// carried as a silent breadcrumb (see WebBreadcrumbEvent), never a warning. Only
// sync_local_db_recovery_failed escalates to a warning.
export type SyncLocalDbMissingBreadcrumbDetails = Readonly<{
  eventName: "sync_local_db_missing";
  syncRunId: string;
  workspaceId: string;
  installationId: string;
  localBootstrapState: SyncRestoreLocalBootstrapState;
  localCardCountBefore: number;
  previousHydratedAt: string;
  previousWebAppVersion: string;
  previousLastAppliedHotChangeId: number;
  previousLocalCardCount: number;
  previousPersistentStorageCheckedAt: string | null;
  previousPersistentStoragePersisted: boolean | null;
  previousPersistentStorageUsage: number | null;
  previousPersistentStorageQuota: number | null;
  previousPersistentStorageErrorName: string | null;
  previousPersistentStoragePersistAttempted: boolean | null;
  previousPersistentStoragePersistGranted: boolean | null;
  currentWebAppVersion: string;
  storagePersisted: boolean | null;
  storageUsage: number | null;
  storageQuota: number | null;
  storageErrorName: string | null;
  storagePersistAttempted: boolean;
  storagePersistGranted: boolean | null;
  indexedDbOpenObservedAt: string | null;
  indexedDbOpenOldVersion: number | null;
  indexedDbOpenNewVersion: number | null;
  indexedDbDatabaseCreated: boolean | null;
  indexedDbDatabaseUpgraded: boolean | null;
}>;

// Successful self-healing recovery — emitted as a silent breadcrumb, not a warning
// (see SyncLocalDbMissingBreadcrumbDetails for the rationale).
export type SyncLocalDbRecoverySucceededBreadcrumbDetails = SyncBootstrapTimingDetails & Readonly<{
  eventName: "sync_local_db_recovery_succeeded";
  syncRunId: string;
  workspaceId: string;
  installationId: string;
  localBootstrapState: SyncRestoreLocalBootstrapState;
  localCardCountBefore: number;
  localCardCountAfter: number;
  previousHydratedAt: string;
  previousWebAppVersion: string;
  previousLastAppliedHotChangeId: number;
  previousLocalCardCount: number;
  previousPersistentStorageCheckedAt: string | null;
  previousPersistentStoragePersisted: boolean | null;
  previousPersistentStorageUsage: number | null;
  previousPersistentStorageQuota: number | null;
  previousPersistentStorageErrorName: string | null;
  previousPersistentStoragePersistAttempted: boolean | null;
  previousPersistentStoragePersistGranted: boolean | null;
  currentWebAppVersion: string;
  durationMs: number;
  pageSize: number;
  pageCount: number;
  entriesCount: number;
  lastAppliedHotChangeIdBefore: number | null;
  nextHotChangeId: number | null;
  remoteIsEmpty: boolean | null;
  storagePersistedBefore: boolean | null;
  storageUsageBefore: number | null;
  storageQuotaBefore: number | null;
  storageErrorNameBefore: string | null;
  storagePersistAttemptedBefore: boolean;
  storagePersistGrantedBefore: boolean | null;
  storagePersistedAfter: boolean | null;
  storageUsageAfter: number | null;
  storageQuotaAfter: number | null;
  storageErrorNameAfter: string | null;
  storagePersistAttemptedAfter: boolean;
  storagePersistGrantedAfter: boolean | null;
  indexedDbOpenObservedAt: string | null;
  indexedDbOpenOldVersion: number | null;
  indexedDbOpenNewVersion: number | null;
  indexedDbDatabaseCreated: boolean | null;
  indexedDbDatabaseUpgraded: boolean | null;
}>;

export type SyncLocalDbRecoveryFailurePhase =
  | "pre_bootstrap_storage_read"
  | "bootstrap_pull"
  | "apply_hot_page"
  | "final_refresh"
  | "local_card_count_after"
  | "validate_bootstrap_result"
  | "persistent_storage"
  | "restore_history_store"
  | "slow_bootstrap_observation";

export type SyncLocalDbRecoveryFailedWarningDetails = SyncBootstrapTimingDetails & Readonly<{
  eventName: "sync_local_db_recovery_failed";
  syncRunId: string;
  workspaceId: string;
  installationId: string;
  failurePhase: SyncLocalDbRecoveryFailurePhase;
  errorName: string;
  localBootstrapState: SyncRestoreLocalBootstrapState;
  localCardCountBefore: number;
  localCardCountAfter: number | null;
  previousHydratedAt: string;
  previousWebAppVersion: string;
  previousLastAppliedHotChangeId: number;
  previousLocalCardCount: number;
  previousPersistentStorageCheckedAt: string | null;
  previousPersistentStoragePersisted: boolean | null;
  previousPersistentStorageUsage: number | null;
  previousPersistentStorageQuota: number | null;
  previousPersistentStorageErrorName: string | null;
  previousPersistentStoragePersistAttempted: boolean | null;
  previousPersistentStoragePersistGranted: boolean | null;
  currentWebAppVersion: string;
  durationMs: number;
  pageSize: number;
  pageCount: number;
  entriesCount: number;
  lastAppliedHotChangeIdBefore: number | null;
  nextHotChangeId: number | null;
  remoteIsEmpty: boolean | null;
  storagePersistedBefore: boolean | null;
  storageUsageBefore: number | null;
  storageQuotaBefore: number | null;
  storageErrorNameBefore: string | null;
  storagePersistAttemptedBefore: boolean | null;
  storagePersistGrantedBefore: boolean | null;
  storagePersistedAfter: boolean | null;
  storageUsageAfter: number | null;
  storageQuotaAfter: number | null;
  storageErrorNameAfter: string | null;
  storagePersistAttemptedAfter: boolean | null;
  storagePersistGrantedAfter: boolean | null;
  indexedDbOpenObservedAt: string | null;
  indexedDbOpenOldVersion: number | null;
  indexedDbOpenNewVersion: number | null;
  indexedDbDatabaseCreated: boolean | null;
  indexedDbDatabaseUpgraded: boolean | null;
}>;

export type ProgressTimezoneInvalidWarningDetails = Readonly<{
  eventName: "progress_timezone_invalid";
  observedTimeZone: string | null;
  observedOffsetMinutes: number | null;
  fallbackTimeZone: string;
  errorName: string;
}>;

// Losses the server cannot see, and which `analytics_events_dropped` cannot report when delivery is
// the thing that is broken. Per-event rejections are deliberately absent: the ingest endpoint already
// captures contract violations with cross-client grouping.
export type AnalyticsDeliveryWarningDetails = Readonly<{
  eventName:
    | "analytics_queue_overflow"
    | "analytics_queue_ttl_expired"
    | "analytics_queue_discarded_on_reset"
    | "analytics_batch_invalid"
    | "analytics_delivery_unavailable"
    | "analytics_guest_identity_link_failed"
    | "analytics_queue_read_unavailable"
    | "analytics_queue_storage_unavailable";
  count: number | null;
  statusCode: number | null;
}>;

export type WebWarningEvent =
  | Readonly<{
    action: "api_contract_warning";
    scope: WebObservationScope;
    details: ApiContractWarningDetails;
  }>
  | Readonly<{
    action: "workspace_state_inconsistency";
    scope: WebObservationScope;
    details: WorkspaceStateWarningDetails;
  }>
  | Readonly<{
    action: "sync_restore_slow";
    scope: WebObservationScope;
    details: SyncRestoreWarningDetails;
  }>
  | Readonly<{
    action: "sync_local_db_recovery_failed";
    scope: WebObservationScope;
    details: SyncLocalDbRecoveryFailedWarningDetails;
  }>
  | Readonly<{
    action: "progress_timezone_invalid";
    scope: WebObservationScope;
    details: ProgressTimezoneInvalidWarningDetails;
  }>
  | Readonly<{
    action: "analytics_delivery_degraded";
    scope: WebObservationScope;
    details: AnalyticsDeliveryWarningDetails;
  }>;

type SentryContextValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<string>
  | ReadonlyArray<number>;

type SentryContext = Readonly<{
  readonly [key: string]: SentryContextValue;
}>;

type ErrorMetadata = Readonly<{
  name: string;
  endpoint: string | null;
  requestId: string | null;
  statusCode: number | null;
  code: string | null;
  bodyKind: string | null;
  networkAttemptCount: number | null;
  networkErrorName: string | null;
  networkSource: ApiNetworkError["source"] | null;
  indexedDbOperation: string | null;
  databaseName: string | null;
  databaseVersion: number | null;
  indexedDbErrorName: string | null;
  syncRunId: string | null;
}>;

type ErrorMetadataValue = string | number | null;
type ErrorMetadataObject = Readonly<{
  readonly [key: string]: ErrorMetadataValue;
}>;

export function normalizeCaughtError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(`Caught non-Error value of type ${typeof error}`);
}

export function setWebObservabilityUser(user: WebObservabilityUser | null): void {
  if (isWebSentryEnabled === false) {
    return;
  }

  if (user === null || user.id.trim() === "") {
    Sentry.setUser(null);
    return;
  }

  Sentry.setUser({ id: user.id });
}

export function addWebBreadcrumb(event: WebBreadcrumbEvent): void {
  if (isWebSentryEnabled === false) {
    return;
  }

  Sentry.addBreadcrumb({
    category: `web.${event.action}`,
    level: "info",
    // Breadcrumb messages stay authored as `web.<event>` so Sentry keeps a
    // stable, greppable telemetry vocabulary.
    message: `web.${event.details.eventName}`,
    data: {
      ...scopeToContext(event.scope),
      ...detailsToContext(event.details),
    },
  });
}

export function captureWebWarning(event: WebWarningEvent): void {
  if (isWebSentryEnabled === false) {
    return;
  }

  Sentry.withScope((scope: Scope): void => {
    applyObservationScope(scope, event.scope, event.action);
    scope.setLevel("warning");
    scope.setContext("web.warning", detailsToContext(event.details));

    if (event.action === "analytics_delivery_degraded") {
      scope.setTag("web.warning_kind", event.details.eventName);
      if (event.details.eventName !== "analytics_queue_discarded_on_reset") {
        scope.setFingerprint(["{{ default }}", event.action, event.details.eventName]);
        Sentry.captureMessage(`web.${event.action}.${event.details.eventName}`);
        return;
      }
    }

    Sentry.captureMessage(`web.${event.action}`);
  });
}

// Sanitized endpoints whose network failure this page session already reported; periodic callers retry
// the same endpoint on every interval, and one event per endpoint is enough to open its issue.
const reportedApiNetworkFailureEndpoints = new Set<string>();

export function captureWebException(event: WebExceptionEvent): void {
  if (isBrowserApiNetworkError(event.error)) {
    if (isApiDemonstrablyReachable() === false || reportedApiNetworkFailureEndpoints.has(event.error.endpoint)) {
      return;
    }

    reportedApiNetworkFailureEndpoints.add(event.error.endpoint);
  }

  if (isWebSentryEnabled === false) {
    return;
  }

  Sentry.withScope((scope: Scope): void => {
    applyObservationScope(scope, event.scope, event.action);
    if (isBrowserApiNetworkError(event.error)) {
      scope.setLevel("warning");
    }

    scope.setFingerprint(buildWebExceptionFingerprint(event));
    scope.setContext("web.exception", detailsToContext(event.details));
    scope.setContext("web.error", errorMetadataToContext(readErrorMetadata(event.error)));
    if (event.error instanceof ApiNetworkError && event.error.fetchDiagnostics !== null) {
      scope.setContext("web.network", event.error.fetchDiagnostics);
    }
    Sentry.captureException(event.error);
  });
}

export function buildWebExceptionFingerprint(event: WebExceptionEvent): Array<string> {
  if (isIndexedDbOpenRecoveryError(event.error)) {
    return [event.error.indexedDbErrorName === "VersionError"
      ? "web.indexeddb.open.version_error"
      : "web.indexeddb.open.unknown_error"];
  }

  if (isBrowserApiNetworkError(event.error)) {
    return ["api_network_failed", event.error.endpoint];
  }

  if (event.action === "app_operation_failed") {
    return ["{{ default }}", event.action, event.details.operation];
  }

  // Queue failures are reported once per operation (`analytics/observation.ts`) precisely so the
  // distinct ones survive that cap; grouping them all under the action would throw that away, and an
  // owner claim that fails — which shuts the flush gate for the whole session — would be hidden
  // behind whichever operation happened to be seen first.
  if (event.action === "analytics_queue_failed") {
    return ["{{ default }}", event.action, event.details.operation];
  }

  return ["{{ default }}", event.action];
}

function isErrorMetadataObject(value: unknown): value is ErrorMetadataObject {
  return typeof value === "object"
    && value !== null
    && Array.isArray(value) === false;
}

function readStringMetadata(value: ErrorMetadataObject, key: string): string | null {
  const metadataValue = value[key];
  return typeof metadataValue === "string" && metadataValue.trim() !== "" ? metadataValue : null;
}

function readNumberMetadata(value: ErrorMetadataObject, key: string): number | null {
  const metadataValue = value[key];
  return typeof metadataValue === "number" && Number.isFinite(metadataValue) ? metadataValue : null;
}

function readErrorMetadata(error: Error): ErrorMetadata {
  if (isErrorMetadataObject(error) === false) {
    return {
      name: "Error",
      endpoint: null,
      requestId: null,
      statusCode: null,
      code: null,
      bodyKind: null,
      networkAttemptCount: null,
      networkErrorName: null,
      networkSource: null,
      indexedDbOperation: null,
      databaseName: null,
      databaseVersion: null,
      indexedDbErrorName: null,
      syncRunId: null,
    };
  }

  return {
    name: error.name.trim() === "" ? "Error" : error.name,
    endpoint: readStringMetadata(error, "endpoint"),
    requestId: readStringMetadata(error, "requestId"),
    statusCode: readNumberMetadata(error, "statusCode"),
    code: readStringMetadata(error, "code"),
    bodyKind: readStringMetadata(error, "responseBodyKind"),
    networkAttemptCount: readNumberMetadata(error, "attemptCount"),
    networkErrorName: readStringMetadata(error, "originalErrorName"),
    networkSource: error instanceof ApiNetworkError ? error.source : null,
    indexedDbOperation: readStringMetadata(error, "indexedDbOperation"),
    databaseName: readStringMetadata(error, "databaseName"),
    databaseVersion: readNumberMetadata(error, "databaseVersion"),
    indexedDbErrorName: readStringMetadata(error, "indexedDbErrorName"),
    syncRunId: readStringMetadata(error, "syncRunId"),
  };
}

function errorMetadataToContext(metadata: ErrorMetadata): SentryContext {
  return {
    name: metadata.name,
    endpoint: metadata.endpoint,
    requestId: metadata.requestId,
    statusCode: metadata.statusCode,
    code: metadata.code,
    bodyKind: metadata.bodyKind,
    networkAttemptCount: metadata.networkAttemptCount,
    networkErrorName: metadata.networkErrorName,
    networkSource: metadata.networkSource,
    indexedDbOperation: metadata.indexedDbOperation,
    databaseName: metadata.databaseName,
    databaseVersion: metadata.databaseVersion,
    indexedDbErrorName: metadata.indexedDbErrorName,
    syncRunId: metadata.syncRunId,
  };
}

function applyObservationScope(scope: Scope, observationScope: WebObservationScope, action: string): void {
  scope.setTag("app", observationScope.app);
  scope.setTag("feature", observationScope.feature);
  scope.setTag("web.action", action);
  if (observationScope.userId !== null) {
    scope.setUser({ id: observationScope.userId });
  }
  if (observationScope.workspaceId !== null) {
    scope.setTag("workspace_id", observationScope.workspaceId);
  }
  if (observationScope.requestId !== null) {
    scope.setTag("request_id", observationScope.requestId);
  }
  if (observationScope.statusCode !== null) {
    scope.setTag("status_code", String(observationScope.statusCode));
  }
  if (observationScope.code !== null) {
    scope.setTag("code", observationScope.code);
  }

  scope.setContext("web.scope", scopeToContext(observationScope));
}

function scopeToContext(scope: WebObservationScope): SentryContext {
  return {
    app: scope.app,
    feature: scope.feature,
    userId: scope.userId,
    workspaceId: scope.workspaceId,
    installationId: scope.installationId,
    route: scope.route,
    requestId: scope.requestId,
    statusCode: scope.statusCode,
    code: scope.code,
  };
}

function detailsToContext(details: WebBreadcrumbEvent["details"] | WebWarningEvent["details"] | WebExceptionEvent["details"]): SentryContext {
  return details as SentryContext;
}
