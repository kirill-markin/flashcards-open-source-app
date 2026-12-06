import type {
  ChatBreadcrumbEvent,
  ChatExceptionEvent,
  ChatWarningEvent,
} from "./chat";
import type {
  CommonBreadcrumbEvent,
  CommonExceptionEvent,
} from "./common";
import type {
  OperationsBreadcrumbEvent,
  OperationsExceptionEvent,
  OperationsWarningEvent,
} from "./operations";
import type {
  ProductBreadcrumbEvent,
  ProductExceptionEvent,
  ProductWarningEvent,
} from "./product";

export type {
  BackendFailureDetails,
  BackendValidationIssueDetail,
} from "../../failureDetails";
export type {
  BackendDatabaseDetails,
  BackendErrorLogDetails,
  BackendObservationScope,
  BackendService,
  BackendSyncConflictDetails,
  BackendTraceCarrier,
  EmptyDetails,
  RequestErrorDetails,
} from "./common";
export type {
  AccountDeleteDetails,
  CardsQueryDetails,
  FeedbackPromptEventDetails,
  FeedbackStateDetails,
  FeedbackSubmissionDetails,
  GuestMergeDropReviewEventMissingTargetCardDetails,
  GuestMergeDropThirdWorkspaceConflictDetails,
  GuestUpgradeCompleteDetails,
  GuestUpgradeCompleteSuspiciousDetails,
  LeaderboardProfileDetails,
  MediaAssetRouteDetails,
  MultipartCompletionRenewalRejectedDetails,
  MultipartCompletionResolutionRetryDetails,
  ProductAnalyticsContractViolationDetails,
  ProductAnalyticsIngestDetails,
  ProgressLeaderboardDetails,
  ProgressReviewScheduleDetails,
  ProgressSeriesDetails,
  ProgressSummaryDetails,
  ResetInvalidFsrsStateDetails,
  StreakLeaderboardDetails,
  SyncBootstrapDetails,
  SyncPullDetails,
  SyncPullEntitlementDatabaseDetails,
  SyncPullEntitlementDetails,
  SyncPushDetails,
  SyncReviewHistoryImportDetails,
  SyncReviewHistoryPullDetails,
  WorkspaceDeleteDetails,
  WorkspaceDeletePreviewDetails,
  WorkspaceIdDetails,
  WorkspacePackageExportDetails,
  WorkspacePackageExportPreviewDetails,
  WorkspacePackageImportDetails,
  WorkspacePackageImportPreviewDetails,
  WorkspaceResetProgressDetails,
  WorkspaceResetProgressPreviewDetails,
  WorkspacesListDetails,
  WorkspaceTagsListDetails,
  WorkspaceTransactionDetails,
} from "./product";
export type {
  AiUsageAllowanceResolutionDeferralDetails,
  AiUsageAllowanceResolutionFailureDetails,
  AiUsageEventWriteFailureDetails,
  AiUsageHeavyWeightedTokensDetails,
  AiUsageMeteringDetails,
  AiUsageWeightedTokensReadFailureDetails,
  ChatComposerSuggestionsResponseDetails,
  ChatLiveAttachDetails,
  ChatLiveBootstrapFailureDetails,
  ChatLiveLifecycleDetails,
  ChatLiveRequestDetails,
  ChatLiveStreamCrashDetails,
  ChatTranscriptionFailureDetails,
  ChatWorkerDispatchFailureDetails,
  ChatWorkerFailureDetails,
  ChatWorkerLifecycleDetails,
  ChatWorkerTerminalStateDetails,
  GeneratedCardImageProviderDetails,
  McpWorkspaceSelectionEnrichmentFailureDetails,
} from "./chat";
export type {
  AdminQueryDetails,
  AgentSqlDetails,
  CardAdditionReconciliationCompletedDetails,
  CardAdditionReconciliationFailureDetails,
  CatalogDeckInstalledAnalyticsSkippedDetails,
  CatalogDeckInstalledDeviceUnresolvedDetails,
  CatalogDumpFailureDetails,
  CatalogDumpGeneratedDetails,
  CatalogDumpMediaPublishedDetails,
  CatalogDumpRefreshFailureDetails,
  CatalogDumpS3RetryDetails,
  CatalogSnapshotPointerErrorDetails,
  CommunityLeaderboardSnapshotFailureDetails,
  CommunityLeaderboardSnapshotGeneratedDetails,
  DatabasePoolErrorDetails,
  DatabaseRollbackFailureDetails,
  DatabaseTransientRetryDetails,
  EntitlementChangedAnalyticsSkippedDetails,
  FeedbackEmailFailureDetails,
  FeedbackEmailRetryDetails,
  FriendshipCreatedAnalyticsSkippedDetails,
  GeneratedMediaPromotionBatchDetails,
  GeoLiteCountryDatabaseLoadedDetails,
  GlobalMetricsS3RetryDetails,
  GlobalMetricsSnapshotFailureDetails,
  GlobalMetricsSnapshotGeneratedDetails,
  GuestUpgradeAnalyticsSkippedDetails,
  McpRequestDetails,
  MediaAssetStorageRetryDetails,
  MediaAssetStorageTerminalDetails,
  MediaBlobCleanupBatchDetails,
  MediaBlobCleanupFailureRecordedDetails,
  MediaBlobCleanupRetryDetails,
  MigrationFailureDetails,
  MultipartCompletionFailureReportBatchDetails,
  MultipartCompletionFailureReportStage,
  MultipartCompletionReconciliationBatchDetails,
  MultipartCompletionReconciliationFailureDetails,
  MultipartCompletionReconciliationStage,
  MultipartCompletionReconciliationTerminalFailureDetails,
  ProductAnalyticsDrainAbortedDetails,
  ProductAnalyticsIdentityLinkWriteFailureDetails,
  ProductAnalyticsReviewAnsweredPlatformResolutionFailureDetails,
  ProductAnalyticsReviewAnsweredPlatformResolutionIncompleteDetails,
  ProductAnalyticsServerEventWriteFailureDetails,
  ProgressActiveDaysBackfillCandidateFailureDetails,
  ProgressActiveDaysBackfillCompletedDetails,
  ProgressActiveDaysBackfillFailureDetails,
  StreakLeaderboardSnapshotFailureDetails,
  StreakLeaderboardSnapshotGeneratedDetails,
  SyntheticActorDetectorCompletedDetails,
  SyntheticActorDetectorLargeRunDetails,
  SyntheticActorExcludedDetails,
  WebGuestReaperCandidateFailureDetails,
  WebGuestReaperCandidateSkippedDetails,
  WebGuestReaperCompletedDetails,
  WebGuestReaperFailureDetails,
  WebGuestReaperScanFailureDetails,
} from "./operations";

export type BackendBreadcrumbEvent =
  | CommonBreadcrumbEvent
  | ProductBreadcrumbEvent
  | ChatBreadcrumbEvent
  | OperationsBreadcrumbEvent;

export type BackendWarningEvent =
  | ProductWarningEvent
  | ChatWarningEvent
  | OperationsWarningEvent;

export type BackendExceptionEvent =
  | CommonExceptionEvent
  | ProductExceptionEvent
  | ChatExceptionEvent
  | OperationsExceptionEvent;

export type BackendLogEvent = BackendBreadcrumbEvent | BackendWarningEvent | BackendExceptionEvent;
