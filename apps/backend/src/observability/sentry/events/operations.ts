import type { AgentSqlSurface } from "../../../aiTools/agentSql/shared";
import type { AppleEnvironment } from "../../../billing/apple/contracts";
import type { AppleHistoryImportSummary } from "../../../billing/history/appleImport";
import type { StripeHistoryImportStage } from "../../../billing/history/stripeImport";
import type { EventByAction } from "./common";

export type AdminQueryDetails = Readonly<{
  adminEmail: string;
  statementCount: number;
  durationMs: number;
  success: boolean;
  sqlFingerprint: string;
}>;

/**
 * One record per agent SQL execution, emitted on success and on failure by
 * every surface (`chat-tool`, `chat-sandbox`, `agent-rest`, `mcp`). `succeeded` is the
 * denominator the failure ratio is computed from, and `errorCode` /
 * `dialectReason` are the aggregable causes. `dialectReason` is the first
 * validation-issue code carried by the failure, recorded as an opaque value:
 * the dialect owns that vocabulary and may change it.
 *
 * `resultChars`, `rowsOmitted`, and `rowsTruncated` describe the emitted
 * result: the size the result-size budget measured for the payload the surface
 * really sent, whether that payload is a committed write whose rows the budget
 * dropped, and whether it is a read the budget cut down to the rows that fit.
 * All three are null on failure. `resultChars` is also null on the `chat-tool`
 * and `chat-sandbox` surfaces, which build no agent envelope to measure, and `rowsTruncated` is
 * also null on a mutation and on a batch, neither of which can be truncated,
 * rather than false.
 *
 * `sql` is the statement text, cut at the head when it is longer than the
 * record allows, so `sqlLength` is the length of the whole statement and
 * `sqlFingerprint` is the hash of the whole statement that groups repeats.
 * `errorMessage` is the failure's own message, cut the same way, and null on
 * success. Both are null on the `mcp` surface (`withAgentSqlTelemetry` in
 * `aiTools/agentSql.ts` says why). `rejectedName` is the identifier, function,
 * or keyword the parser extracted for a dialect rejection, never literal text.
 */
export type AgentSqlDetails = Readonly<{
  surface: AgentSqlSurface;
  caller: string | null;
  connectionId: string;
  succeeded: boolean;
  statementType: string | null;
  resource: string | null;
  statementCount: number | null;
  rowOrAffectedCount: number | null;
  resultChars: number | null;
  rowsOmitted: boolean | null;
  rowsTruncated: boolean | null;
  durationMs: number;
  sql: string | null;
  sqlLength: number;
  sqlFingerprint: string;
  errorCode: string | null;
  dialectReason: string | null;
  rejectedName: string | null;
  errorClass: string | null;
  errorMessage: string | null;
}>;

/**
 * One record per authenticated `/mcp` request, emitted whatever the request
 * turned out to be -- a transport response, a transport fault, or the 405 that
 * rejects a non-POST request -- so protocol traffic (`initialize`,
 * `tools/list`), non-SQL tools, and requests that never reach the transport are
 * visible instead of being invisible between the `agent_sql` records. The scope
 * `requestId` is what joins this record to the `agent_sql` records the SQL tools
 * emit underneath it.
 *
 * `protocolVersion` and `jsonRpcMethod` come from the `MCP-Protocol-Version`
 * and `Mcp-Method` request headers, so both are null when the client sends
 * them empty or not at all (`Mcp-Method` is only REQUIRED from MCP revision
 * 2026-07-28). `toolName` is observed in process from the tool handler, so it
 * is present for a tool call regardless of the client's protocol revision, and
 * falls back to the tool the `tools/call` body names and then to the client's
 * unvalidated `Mcp-Name` header when no handler ran. `toolExecuted` separates
 * those cases: true when a handler ran, false when a tool was named but none
 * did -- the SDK validates a call's arguments against the tool's input schema
 * ahead of the handler, so a refused call never reaches it -- and null when the
 * request named no tool. `toolIsError` and `toolErrorCode` are the outcome the
 * handler reported -- whether its result was an error and the `error.code` it
 * sent -- and both are null when no handler ran.
 *
 * `toolCallArguments` is the compact JSON of the validated arguments the
 * handler of the named tool received, cut at a few KB, so a session's tool
 * calls can be read in full; it is null when no handler ran and for `sql_query`
 * and `sql_execute`, whose SQL text never reaches this log group because the
 * group never expires. The request body itself is read only for a `tools/call`
 * tool name, tool results are never recorded, and `responseChars` is a length
 * measured off the response and never any of what it contains.
 */
export type McpRequestDetails = Readonly<{
  protocolVersion: string | null;
  jsonRpcMethod: string | null;
  toolName: string | null;
  toolExecuted: boolean | null;
  toolCallArguments: string | null;
  toolIsError: boolean | null;
  toolErrorCode: string | null;
  caller: string | null;
  connectionId: string;
  statusCode: number;
  durationMs: number;
  responseChars: number | null;
}>;

export type GlobalMetricsSnapshotGeneratedDetails = Readonly<{
  bucketName: string;
  objectKey: string;
  generatedAtUtc: string;
  asOfUtc: string;
  from: string;
  to: string;
  uniqueReviewingUsers: number;
  reviewEvents: number;
}>;

export type GlobalMetricsSnapshotFailureDetails = Readonly<{
  bucketName: string | null;
  objectKey: string | null;
  message: string;
}>;

export type GlobalMetricsSnapshotVersionFailureDetails = Readonly<{
  snapshotVersion: "v2" | "v3";
  sqlState: string | null;
  errorCode: string | null;
}>;

export type CatalogDumpGeneratedDetails = Readonly<{
  bucketName: string;
  objectKey: string;
  sha256: string;
  generatedAt: string;
  byteLength: number;
  /** Admin route that triggered the rebuild, or `null` for a deploy-time seed. */
  triggerRoute: string | null;
}>;

export type CatalogBrowseIndexGeneratedDetails = Readonly<{
  objectKey: string;
  sha256: string;
  deckCount: number;
  byteLength: number;
  gzipByteLength: number;
}>;

/**
 * One completed media reconcile of the `catalog/media/` prefix of the dump
 * bucket. `desiredObjectCount` is what the public catalog currently exposes;
 * the copy and delete counts are the work that pass had to do, so a steady
 * state reports zero for both.
 */
export type CatalogDumpMediaPublishedDetails = Readonly<{
  bucketName: string;
  desiredObjectCount: number;
  copiedObjectCount: number;
  deletedObjectCount: number;
}>;

export type CatalogDumpFailureDetails = Readonly<{
  bucketName: string | null;
  triggerRoute: string | null;
  message: string;
}>;

export type CatalogDumpRefreshFailureDetails = Readonly<{
  functionName: string | null;
  route: string;
  message: string;
}>;

/**
 * Emitted when `GET /v1/catalog` or `GET /v1/catalog/browse-index` cannot read
 * the pointer naming its current immutable artifact and answers 503. Distinct from
 * `catalog_dump_failed`: that one is the builder failing to publish an
 * artifact, this one is the public route failing to serve the published one.
 */
export type CatalogSnapshotPointerErrorDetails = Readonly<{
  statusCode: number;
  code: string | null;
  storageErrorMessage: string;
}>;

export type CommunityLeaderboardSnapshotGeneratedDetails = Readonly<{
  metricVersion: string;
  generatedAtUtc: string;
  asOfServerHourUtc: string;
  windowCount: number;
}>;

export type CommunityLeaderboardSnapshotFailureDetails = Readonly<{
  metricVersion: string;
  message: string;
}>;

export type StreakLeaderboardSnapshotGeneratedDetails = Readonly<{
  metricVersion: string;
  generatedAtUtc: string;
  asOfUtcDate: string;
  snapshotId: string;
  pagesScanned: number;
  participantsScanned: number;
  entryCount: number;
}>;

export type StreakLeaderboardSnapshotFailureDetails = Readonly<{
  metricVersion: string;
  message: string;
}>;

export type CardAdditionReconciliationCompletedDetails = Readonly<{
  batchSize: number;
  maxBatches: number;
  scannedCount: number;
  recoveredCount: number;
  batchCount: number;
  finished: boolean;
}>;

export type CardAdditionReconciliationFailureDetails = Readonly<{
  batchSize: number | null;
  maxBatches: number | null;
  message: string;
}>;

export type ProgressActiveDaysBackfillCompletedDetails = Readonly<{
  batchSize: number;
  maxPages: number;
  pagesScanned: number;
  usersScanned: number;
  usersMaterialized: number;
  reviewEventsMaterialized: number;
  activeReviewDaysUpserted: number;
  skippedUsers: number;
  errors: number;
  finished: boolean;
}>;

export type ProgressActiveDaysBackfillCandidateFailureDetails = Readonly<{
  userId: string;
  workspaceId: string;
  progressTimeZone: string;
  missingReviewLocalDateCount: number;
  missingActiveReviewDayCount: number;
  errorClass: string;
  errorMessage: string;
}>;

export type ProgressActiveDaysBackfillFailureDetails = Readonly<{
  batchSize: number | null;
  maxPages: number | null;
  message: string;
}>;

/**
 * The one record the web guest reaper emits per run. `candidatesExamined` is the denominator the
 * other counters are read against: `deleted` plus `skipped` plus `failed` equals it, while
 * `interrupted` counts the candidates the run loaded but could not settle before its deadline,
 * including one whose own transaction ran out of time and rolled back. The `skipped*` counters are
 * the reasons, and each skipped guest also carries its own `web_guest_reaper_candidate_skipped`
 * record with its id, because most skips mean the invariant that a web guest workspace stays empty
 * broke somewhere else.
 *
 * `finished` is the saturation signal and the one field to alert on: `false` means the run stopped
 * on `maxPages` or on its deadline with candidates still waiting, so web guest rows are being
 * minted faster than this schedule reaps them and the accumulation the job exists to stop is still
 * running. No count on its own can distinguish that from a run that simply had a busy day, and such
 * a run is a successful invocation with no errors, so neither Lambda alarm sees it.
 * `WebGuestReaperSaturationMetricFilter` feeds `WebGuestReaperSaturatedAlarm` in
 * `infra/aws/lib/scheduled-data-job-monitoring.ts`.
 *
 * `scanFailed` separates the two ways a run can end with `finished: false`. It means the run
 * stopped because a candidate scan threw, so the counters above cover only the pages it got
 * through, and its own `web_guest_reaper_scan_failed` record carries the error. Such a run reports
 * `finished: false` as well, because candidates really were left behind, so it raises the
 * saturation alarm too; it is also an errored invocation, because the entrypoint throws on this
 * flag after emitting this record.
 */
export type WebGuestReaperCompletedDetails = Readonly<{
  batchSize: number;
  maxPages: number;
  inactivityThresholdDays: number;
  inactiveBeforeUtc: string;
  pagesScanned: number;
  candidatesExamined: number;
  deleted: number;
  skipped: number;
  skippedWorkspaceHasContent: number;
  skippedWorkspaceNotSoleOwned: number;
  skippedWorkspaceMissing: number;
  skippedNoLongerCandidate: number;
  interrupted: number;
  failed: number;
  scanFailed: boolean;
  finished: boolean;
}>;

export type WebGuestReaperCandidateSkippedDetails = Readonly<{
  guestUserId: string;
  workspaceId: string | null;
  reason:
    | "workspace_has_content"
    | "workspace_not_sole_owned"
    | "workspace_missing"
    | "no_longer_a_candidate";
  lastActiveAtUtc: string;
}>;

export type WebGuestReaperCandidateFailureDetails = Readonly<{
  guestUserId: string;
  lastActiveAtUtc: string;
  errorClass: string;
  errorMessage: string;
}>;

/**
 * Why a run ended early with `scanFailed: true`. It is a warning rather than an exception because
 * the run itself continues to its completion record, which reports what it already deleted; the
 * entrypoint's `web_guest_reaper_failed` exception follows immediately after and is what the Lambda
 * error alarm sees.
 */
export type WebGuestReaperScanFailureDetails = Readonly<{
  pagesScanned: number;
  errorClass: string;
  errorMessage: string;
}>;

export type WebGuestReaperFailureDetails = Readonly<{
  batchSize: number | null;
  maxPages: number | null;
  message: string;
}>;

/**
 * One record per guest browser challenge decision on a new web guest (`guestAuth/browser/challenge.ts`):
 * `required`, `passed`, `failed` and `bypassed` are emitted only when a challenge applied, so an
 * unflagged visitor creates no record. `flags` are the risk flags that fired; the `turnstile*` and
 * `failureReason` fields are null except on `failed`.
 */
export type GuestBrowserChallengeDetails = Readonly<{
  outcome: "required" | "passed" | "failed" | "bypassed";
  flags: ReadonlyArray<string>;
  networkAsn: number | null;
  userAgentChromeMajor: number | null;
  clientHintChromiumMajor: number | null;
  currentChromiumMajor: number | null;
  failureReason: string | null;
  turnstileErrorCodes: ReadonlyArray<string> | null;
  turnstileAction: string | null;
  turnstileHostname: string | null;
}>;

export type TurnstileSiteverifyRetryDetails = Readonly<{
  attempt: number;
  maxAttempts: number;
  httpStatus: number | null;
  errorMessage: string;
}>;

export type GeneratedMediaPromotionBatchDetails = Readonly<{
  maximumJobs: number; claimed: number; applied: number; ambiguous: number;
  failed: number; interrupted: number; leaseLost: number; rescheduled: number;
  results: ReadonlyArray<Readonly<{
    jobId: string; outcome: string; retryCount: number; errorCode: string | null;
  }>>;
}>;

export type MediaBlobCleanupBatchDetails = Readonly<{
  maximumCandidates: number;
  claimed: number;
  deleted: number;
  notFound: number;
  blocked: number;
  stale: number;
  alreadyCompleted: number;
  retryScheduled: number;
  reconciliationRequired: number;
  interrupted: number;
  results: ReadonlyArray<Readonly<{
    sha256: string;
    cleanupGeneration: number;
    outcome: string;
  }>>;
}>;

export type MediaBlobCleanupRetryDetails = Readonly<{
  phase:
    | "claim"
    | "authorize"
    | "renew"
    | "head_object"
    | "list_objects"
    | "delete_object"
    | "complete"
    | "record_failure";
  attempt: number;
  maxAttempts: number;
  sha256: string | null;
  cleanupGeneration: number | null;
  statusCode: number | null;
  errorCode: string | null;
  errorClass: string;
}>;

export type MediaBlobCleanupFailureRecordedDetails = Readonly<{
  phase: "authorize" | "renew" | "head_object" | "delete_object" | "complete";
  disposition: "retry" | "terminal";
  status: "retry_scheduled" | "reconciliation_required" | "completed" | "stale";
  sha256: string;
  cleanupGeneration: number;
  failureCount: number;
  nextAttemptAt: string | null;
  errorCode: string;
  errorClass: string;
}>;

export type MultipartCompletionFailureReportBatchDetails = Readonly<{
  maximumReports: number;
  claimed: number;
  ambiguous: number;
  leaseLost: number;
  reported: number;
  results: ReadonlyArray<Readonly<{
    failureEventId: string;
    outcome: string;
  }>>;
}>;

export type MultipartCompletionReconciliationBatchDetails = Readonly<{
  maximumJobs: number; claimed: number; applied: number; ambiguous: number;
  failed: number; interrupted: number; leaseLost: number; rescheduled: number;
  results: ReadonlyArray<Readonly<{
    attemptToken: string; outcome: string; retryCount: number;
    errorCode: string | null;
  }>>;
  failureReports: MultipartCompletionFailureReportBatchDetails;
}>;

export type MultipartCompletionFailureReportStage =
  | "run_failure_report_batch"
  | "claim_failure_report"
  | "process_failure_report";

export type MultipartCompletionReconciliationStage =
  | "run_reconciliation_batch"
  | "claim_reconciliation_job"
  | "process_reconciliation_job";

export type MultipartCompletionReconciliationFailureDetails =
  MultipartCompletionReconciliationBatchDetails & Readonly<{
    failedStage: MultipartCompletionFailureReportStage
      | MultipartCompletionReconciliationStage
      | "report_batch_completion";
    sqlState: string | null;
    causeErrorCode: string | null;
    causeErrorClass: string;
    causeErrorMessage: string;
  }>;

export type MultipartCompletionReconciliationTerminalFailureDetails =
  Readonly<{
    failureEventId: string;
    attemptToken: string;
    workspaceId: string;
    retryCount: number;
    errorCode: string;
    deliveryAttempt: number;
  }>;

export type DatabaseTransientRetryDetails = Readonly<{
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  sqlState: string | null;
  errorCode: string | null;
  errorClass: string;
  errorMessage: string;
}>;

export type DatabasePoolErrorDetails = Readonly<{
  poolName: string;
  sqlState: string | null;
  errorCode: string | null;
  errorClass: string;
  errorMessage: string;
}>;

export type DatabaseRollbackFailureDetails = Readonly<{
  originalSqlState: string | null;
  originalErrorCode: string | null;
  originalErrorClass: string;
  originalErrorMessage: string;
  rollbackSqlState: string | null;
  rollbackErrorCode: string | null;
  rollbackErrorClass: string;
  rollbackErrorMessage: string;
}>;

export type GlobalMetricsS3RetryDetails = Readonly<{
  operation: "get_object" | "head_object" | "list_objects" | "put_object";
  attempt: number;
  maxAttempts: number;
  bucketName: string;
  objectKey: string;
  statusCode: number | null;
  errorClass: string;
  errorMessage: string;
}>;

export type AgentSqlFailureLogRetryDetails = Readonly<{
  operation: "create_log_stream" | "put_log_events";
  attempt: number;
  maxAttempts: number;
  logGroupName: string;
  logStreamName: string;
  statusCode: number | null;
  errorClass: string;
  errorMessage: string;
}>;

/** Never the SQL or its error message: this record lands in a never-expiring log group. */
export type AgentSqlFailureLogWriteFailureDetails = Readonly<{
  surface: AgentSqlSurface;
  sqlFingerprint: string;
}>;

export type CatalogDumpS3RetryDetails = Readonly<{
  /**
   * The retry helper is shared by the artifact write, the pointer read, and the
   * media reconcile that publishes catalog blobs to the same bucket.
   */
  operation:
    | "get_object"
    | "put_object"
    | "list_objects"
    | "copy_object"
    | "delete_object";
  attempt: number;
  maxAttempts: number;
  bucketName: string;
  objectKey: string;
  statusCode: number | null;
  errorClass: string;
  errorMessage: string;
}>;

export type MediaAssetStorageRetryDetails = Readonly<{
  operation:
    | "create_presigned_upload"
    | "create_presigned_download"
    | "create_multipart_upload"
    | "create_presigned_part_upload"
    | "complete_multipart_upload"
    | "abort_multipart_upload"
    | "list_multipart_upload_parts"
    | "head_object"
    | "get_object"
    | "copy_object"
    | "put_object";
  attempt: number;
  maxAttempts: number;
  workspaceId: string | null;
  mediaAssetId: string | null;
  statusCode: number | null;
  errorClass: string;
}>;

export type MediaAssetStorageTerminalDetails = Readonly<{
  operation: MediaAssetStorageRetryDetails["operation"];
  workspaceId: string;
  mediaAssetId: string;
  statusCode: number | null;
  errorClass: string;
  awsRequestId: string | null;
  awsExtendedRequestId: string | null;
}>;

export type FeedbackEmailRetryDetails = Readonly<{
  feedbackSubmissionId: string;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorClass: string;
  errorMessage: string;
  statusCode: number | null;
  responseBody: string | null;
}>;

export type FeedbackEmailFailureDetails = Readonly<{
  feedbackSubmissionId: string;
  errorClass: string;
  errorMessage: string;
}>;

// errorClass and errorMessage describe the database failure the analytics writer wrapped, not the
// wrapper: its own message is a fixed public string that would name every refused write the same.
// eventName is the first event of the batch that was refused, and eventCount is how many events went
// down with it, because the writer stores a batch or nothing. A producer that chunks an unbounded
// number of facts raises this for the chunk that was refused, so the count is what that chunk lost
// rather than everything the producer emitted; what the producer then did with the chunks it had not
// reached yet is reported separately below.
export type ProductAnalyticsServerEventWriteFailureDetails = Readonly<{
  eventName: string;
  eventCount: number;
  sqlState: string | null;
  errorClass: string;
  errorMessage: string;
}>;

// Raised when a chunking producer stopped a drain with chunks left that it chose not to attempt. It
// is a separate action from the write failure above because it means something the failure does not:
// those events were never handed to the writer at all, so no
// product_analytics_server_event_write_failed row accounts for them.
//
// The three counts partition everything the drain held, so a reader can see how much survived and
// how much did not without reconstructing it from chunk sizes.
//
// One type for every chunking producer, because the shape describes the drain protocol rather than
// the fact being drained: the same two stop rules, the same three counts that have to partition the
// drain. The action already says which producer aborted, so the details do not repeat it, and two
// field-for-field identical types would only be two comment blocks to keep in step as more producers
// land on the same protocol.
export type ProductAnalyticsDrainAbortedDetails = Readonly<{
  // Which stop rule fired, because the two ask for opposite responses. "writer_refused" means the
  // analytics writer turned a chunk down, so it is degraded or down and the failure below is the
  // thing to read. "budget_exhausted" means every chunk it was handed was stored and the request ran
  // out of the post-commit analytics clock, so analytics is healthy and the answer is a smaller
  // transaction or a queue, not a writer fix. That clock is one budget shared by every stage wired to
  // it - today the content writes drain, the review answers drain and the guest upgrade's
  // completion event - so the drain reporting the stop is not always the drain that spent it: a stage
  // that ran earlier on the same request may have.
  reason: "writer_refused" | "budget_exhausted";
  // Stored by the chunks that succeeded before the stop. Already committed and not at risk.
  storedEventCount: number;
  // The refused chunk itself, reported with its error by the write failure above. Always zero on a
  // "budget_exhausted" stop, which has no failed chunk and therefore no paired write failure: the
  // scope's identity fields there name the first fact the drain did not reach instead.
  failedEventCount: number;
  // Never attempted. The drain stopped instead of paying the analytics timeouts once per remaining
  // chunk, because that cost lands after the product transaction committed and can push the request
  // past the API Gateway integration timeout.
  skippedEventCount: number;
}>;

// A drain resolved facts that belong to an installation which declared itself automation, so it
// reported none of them. Nothing failed and nothing is missing: the marker says the actor is not a
// person (db/migrations/0141_sync_installation_automation_marker.sql), so those events were never
// owed. The record exists because a drain that legitimately emits nothing is otherwise
// indistinguishable from a producer that stopped working. One type for both producers, because the
// action already says which fact was suppressed.
export type ProductAnalyticsAutomationSuppressionDetails = Readonly<{
  // What the drain held, and how much of it this rule dropped. Equal counts mean the drain emitted
  // nothing at all.
  factCount: number;
  suppressedFactCount: number;
}>;

// Raised when a drain could not read the replicas its reviews were recorded against, so it could not
// resolve the platform or the source of each review. Nothing was dropped: the review_answered rows
// are still emitted and still stored, they just carry a null platform and no source, and an
// append-only table cannot be corrected of that afterwards. This and the incomplete read below are
// the only signals that a per-platform or per-source breakdown is quietly going blank while the rows
// themselves keep arriving.
//
// Deliberately not the write failure above: no event was refused here, so no event count describes
// what happened. The two numbers that do are the shape of the one lookup that failed -
// replicaIdCount is how many distinct replicas it asked for, answerCount how many reviews were
// waiting on the answer - because losing one replica for one review reads very differently from
// losing a whole-history import's.
export type ProductAnalyticsReviewAnsweredPlatformResolutionFailureDetails = Readonly<{
  replicaIdCount: number;
  answerCount: number;
  sqlState: string | null;
  errorClass: string;
  errorMessage: string;
}>;

// Raised when that same read succeeded but came back without every replica it asked about. Split
// from the failure above because Postgres saw nothing wrong - there is no error to carry and nothing
// to retry - while the outcome for the answers it did not resolve is identical, stored with a null
// platform on a table that cannot be corrected of it.
//
// One action for the whole shortfall rather than one for the zero-row read and another beside it,
// because both answer the single question worth asking of this read: did it see every replica it
// asked for? matchedReplicaCount against replicaIdCount is what separates them, so "0 of 4" and
// "3 of 4" are read off one record instead of two actions an operator has to know the names of.
// A partial read is no more ordinary than an empty one: content.review_events.replica_id still
// references sync.workspace_replicas (0037_workspace_delete_schema_cleanup.sql), so a replica row
// cannot simply be gone while the review naming it exists, and the row that did not come back is a
// row this scoped read no longer reaches.
export type ProductAnalyticsReviewAnsweredPlatformResolutionIncompleteDetails = Readonly<{
  // Distinct replicas the read asked about, never zero where this is reported.
  replicaIdCount: number;
  // Rows it came back with, always fewer than replicaIdCount here because replica_id is the primary
  // key of sync.workspace_replicas and the ids asked for are deduplicated.
  matchedReplicaCount: number;
  // Reviews the drain was reporting when the read came back short. Only those recorded against a
  // missing replica lose their platform, so this bounds the loss rather than counting it, and it is
  // what separates the single answer of a submitReview from a whole-history import's.
  answerCount: number;
}>;

// The same two records for the content writes producer, which resolves the same replicas through
// the same scoped read; the review-answered pair above states why they are two actions and what each
// number is for. Both counts are narrower here, because that producer reads back only the replicas
// its own transaction did not name: replicaIdCount is the replicas left to read rather than every
// replica of the drain, and writeCount the cards and decks waiting on them - what separates one
// card written in the app from a 5,000-card workspace-package import.
export type ProductAnalyticsContentWritePlatformResolutionFailureDetails = Readonly<{
  replicaIdCount: number;
  // Nothing was resolved, so every write waiting on the read is stored with a null platform: here
  // the count is exactly what this failure left with no platform.
  writeCount: number;
  sqlState: string | null;
  errorClass: string;
  errorMessage: string;
}>;

export type ProductAnalyticsContentWritePlatformResolutionIncompleteDetails = Readonly<{
  replicaIdCount: number;
  matchedReplicaCount: number;
  // Only the writes behind the replicaIdCount - matchedReplicaCount rows that did not come back
  // lose their platform, the rest resolve normally, so this bounds the loss rather than counting it -
  // as answerCount does on the review-answered record above.
  writeCount: number;
}>;

// A deliberate skip, not a dropped write: the upgrade committed and its guest_upgrade_completed event
// was never attempted, because the request had no post-commit analytics clock left for another
// operation. Reported under its own action so it never looks like
// product_analytics_server_event_write_failed, which means the opposite - a write that was attempted
// and rejected.
//
// The completion event is the only one of the upgrade's two analytics writes this can name. The
// identity link is deliberately exempt from that budget and always attempted, because losing it
// leaves that guest's whole pre-upgrade history resolving to the guest id instead of the account and
// the merge path never retries it, while losing the event costs one row of a conversion metric. A
// link that was attempted and rejected raises product_analytics_identity_link_write_failed instead.
// auth.guest_upgrade_history reconstructs either write afterwards on the merge path;
// docs/analytics-db-access.md documents that route.
export type GuestUpgradeAnalyticsSkippedDetails = Readonly<{
  // Only ever the shared post-commit budget. The event is a single statement, so nothing else can
  // stop it before it is attempted.
  reason: "post_commit_budget_exhausted";
}>;

export type ProductAnalyticsIdentityLinkWriteFailureDetails = Readonly<{
  source: string;
  sqlState: string | null;
  errorClass: string;
  errorMessage: string;
}>;

// A deliberate skip, not a dropped write: the install committed and no catalog_deck_installed row
// was attempted, because the package slug the event has to carry could not be read. It is reported
// under its own action so it never looks like product_analytics_server_event_write_failed, which
// means the opposite - a row that was attempted and rejected.
export type CatalogDeckInstalledAnalyticsSkippedDetails = Readonly<{
  packageId: string;
  installId: string;
  reason: "catalog_package_row_missing" | "catalog_package_slug_read_failed";
  errorClass: string | null;
  errorMessage: string | null;
}>;

// The install's catalog_deck_installed row was still emitted, with no device on it, because the
// replica the install was written as could not be read back after commit.
export type CatalogDeckInstalledDeviceUnresolvedDetails = Readonly<{
  installId: string;
  replicaId: string;
  reason: "workspace_replica_row_missing" | "workspace_replica_read_failed";
  errorClass: string | null;
  errorMessage: string | null;
}>;

// A deliberate skip, not a dropped write: the acceptance committed and neither friendship_created
// row was attempted, because the directed community.friendships row both events are derived from
// could not be read. Reported under its own action so it never looks like
// product_analytics_server_event_write_failed, which means the opposite - a row that was attempted
// and rejected. friendship_row_read_failed is the savepoint-guarded read failing; the error fields
// are null for friendship_row_missing, where the read succeeded and returned nothing.
export type FriendshipCreatedAnalyticsSkippedDetails = Readonly<{
  reason: "friendship_row_missing" | "friendship_row_read_failed";
  sqlState: string | null;
  errorClass: string | null;
  errorMessage: string | null;
}>;

// A deliberate skip, not a dropped write: the person's entitlement moved, the refreshed snapshot row
// committed, and no entitlement_changed row was attempted because the state they moved *from* cannot
// be named. billing.entitlement_snapshots stores tier and status as text and the cache heals by
// comparison, so a value outside the tier catalogue or the resolved status vocabulary is a row written
// by another generation of that code. Reported under its own action so it never looks like
// product_analytics_server_event_write_failed, which means the opposite - a row that was attempted and
// rejected. The fact is unrecoverable: the row is refreshed by the same resolution, so no later sync
// pull sees that change again.
export type EntitlementChangedAnalyticsSkippedDetails = Readonly<{
  reason: "unreadable_cached_entitlement";
  cachedTier: string;
  cachedStatus: string;
  resolvedTier: string;
  resolvedStatus: string;
}>;

/**
 * One record per actor the synthetic-actor detector inserted into `analytics.excluded_actors`. It
 * is the audit trail the automatic insertion is allowed to happen without human confirmation
 * because of, so it names the `rule` that matched and carries what the selecting query measured
 * rather than a claim. For `no_replica_no_app_opened`: `reviewAnsweredEvents` is what puts the actor
 * in the population the rule was validated on, `appOpenedEvents` is the count over the actor's whole
 * resolved history, and `clientInstallationReplicas` is the count over every id that actor's events
 * name.
 *
 * `actorId` is the analytics actor id, which is both the id inserted and the id the admin surfaces
 * match on. The person's other ids are read for the signals only and are never excluded.
 */
export type SyntheticActorExcludedDetails = Readonly<{
  rule: "no_replica_no_app_opened";
  actorId: string;
  analyticsEvents: number;
  reviewAnsweredEvents: number;
  appOpenedEvents: number;
  clientInstallationReplicas: number;
  workspaceReplicas: number;
  firstEventAtUtc: string;
  lastEventAtUtc: string;
}>;

export type SyntheticActorDetectorCompletedDetails = Readonly<{
  candidateActors: number;
  inserted: number;
  alreadyRecorded: number;
  largeRunThreshold: number;
  largeRun: boolean;
}>;

/**
 * The safety net on automatic insertion: a run large enough that it is worth a human reading the
 * table before the exclusions reach a report. It is a warning rather than an exception because the
 * run itself succeeded and the insertions stand; the correction is a recorded restore.
 */
export type SyntheticActorDetectorLargeRunDetails = Readonly<{
  candidateActors: number;
  inserted: number;
  threshold: number;
}>;

export type BillingHistoryAppleEnvironmentFailureDetails = Readonly<{
  environment: AppleEnvironment;
  failureCode: string;
}>;

export type StoreAnalyticsImportCompletedDetails = Readonly<{
  succeeded: 0 | 1;
}>;

export type StoreAnalyticsAppleRetryDetails = Readonly<{
  label: string;
  attempt: number;
  status: number | null;
}>;

/** One record per run of the store analytics import; `rowsInserted` is keyed by table name. */
export type StoreAnalyticsAppleImportCompletedDetails = Readonly<{
  reportRequests: number;
  reports: number;
  instancesListed: number;
  instancesAlreadyImported: number;
  instancesWithoutSegments: number;
  instancesImported: number;
  instancesFailed: number;
  instancesRemaining: number;
  segmentsImported: number;
  rowsInserted: Readonly<Record<string, number>>;
  rowsSkippedAsSuperseded: number;
}>;

export type StoreAnalyticsAppleInstanceFailureDetails = Readonly<{
  reportName: string;
  instanceId: string;
  granularity: string;
  processingDate: string;
  message: string;
}>;

/**
 * One record per run of the Google Play import; `rowsInserted` is keyed by table name.
 * `listingSkippedForDeadline` is true when the App Store import used the whole budget (or the run
 * lost its lock) first, so the bucket was not listed and every count is zero rather than measured.
 */
export type StoreAnalyticsPlayImportCompletedDetails = Readonly<{
  listingSkippedForDeadline: boolean;
  salesInventoryComplete: boolean;
  objectsListed: number;
  objectsNotCsv: number;
  filesAlreadyImported: number;
  filesImported: number;
  filesReplacingEarlierGeneration: number;
  filesFailed: number;
  filesRemaining: number;
  rowsInserted: Readonly<Record<string, number>>;
}>;

export type StoreAnalyticsPlayFileFailureDetails = Readonly<{
  objectName: string;
  generation: string;
  message: string;
}>;

export type GoogleHistoryImportCompletedDetails = Readonly<{
  ordersHandled: number;
  subscriptionsObserved: number;
  unfinishedSources: number;
  failedSources: number;
  tokenLookupsUnavailable: number;
}>;

export type GoogleHistorySourceFailureDetails = Readonly<{
  source: "google_orders" | "google_subscriptions" | "unclassified_rtdn_tokens";
  environment: "production" | "sandbox" | null;
  code: string;
  httpStatus: number | null;
  // Schema paths of an invalid Play response, never its values.
  invalidFields: ReadonlyArray<string> | null;
}>;

/**
 * How long ago the GeoLite Country object a container just loaded was written to S3, in whole
 * hours. It is the only place that age becomes a metric: the bucket's lifecycle expiry
 * (infra/aws/lib/geolite-country.ts) deletes the object once refreshes stop landing, after which
 * every country lookup worldwide throws at once, and without this record the approach to that
 * deletion is invisible. `GeoLiteCountryDatabaseStaleAlarm` in infra/aws/lib/monitoring.ts reads it.
 * The ASN object's `geolite_asn_database_loaded` record carries the same detail for
 * `GeoLiteAsnDatabaseStaleAlarm`.
 */
export type GeoLiteCountryDatabaseLoadedDetails = Readonly<{
  publishedAgeHours: number;
}>;

export type MigrationFailureDetails = Readonly<{
  migrationSurface: "lambda";
  operation: "run_migrations";
  message: string;
}>;

export type OperationsBreadcrumbEvent =
  | EventByAction<"admin_query", AdminQueryDetails>
  | EventByAction<"agent_sql", AgentSqlDetails>
  | EventByAction<"mcp_request", McpRequestDetails>
  | EventByAction<"global_metrics_snapshot_generated", GlobalMetricsSnapshotGeneratedDetails>
  | EventByAction<"level_one_dashboard_snapshot_generated", Readonly<{
    objectKey: string; generatedAtUtc: string; from: string; to: string;
  }>>
  | EventByAction<"level_one_dashboard_snapshot_write_conflict" | "admin_first_launch_snapshot_write_conflict", Readonly<{
    bucketName: string; objectKey: string; attempt: number;
  }>>
  | EventByAction<"global_metrics_snapshot_version_failed", GlobalMetricsSnapshotVersionFailureDetails>
  | EventByAction<"catalog_dump_generated", CatalogDumpGeneratedDetails>
  | EventByAction<"catalog_browse_index_generated", CatalogBrowseIndexGeneratedDetails>
  | EventByAction<"catalog_dump_media_published", CatalogDumpMediaPublishedDetails>
  | EventByAction<"community_leaderboard_snapshot_generated", CommunityLeaderboardSnapshotGeneratedDetails>
  | EventByAction<"streak_leaderboard_snapshot_generated", StreakLeaderboardSnapshotGeneratedDetails>
  | EventByAction<"progress_active_days_backfill_completed", ProgressActiveDaysBackfillCompletedDetails>
  | EventByAction<"card_addition_reconciliation_completed", CardAdditionReconciliationCompletedDetails>
  | EventByAction<"web_guest_reaper_completed", WebGuestReaperCompletedDetails>
  | EventByAction<"guest_browser_challenge", GuestBrowserChallengeDetails>
  | EventByAction<"country_retention_completed", Readonly<{ deleted: number; cutoff: string; finished: boolean }>>
  | EventByAction<"daily_visitor_hash_salt_expiry_completed", Readonly<{ deleted: number }>>
  | EventByAction<"synthetic_actor_excluded", SyntheticActorExcludedDetails>
  | EventByAction<"synthetic_actor_detector_completed", SyntheticActorDetectorCompletedDetails>
  | EventByAction<"billing_history_apple_environment_failed", BillingHistoryAppleEnvironmentFailureDetails>
  | EventByAction<"billing_history_apple_import_completed", AppleHistoryImportSummary>
  | EventByAction<"store_analytics_import_completed", StoreAnalyticsImportCompletedDetails>
  | EventByAction<"store_analytics_apple_retry", StoreAnalyticsAppleRetryDetails>
  | EventByAction<"store_analytics_apple_import_completed", StoreAnalyticsAppleImportCompletedDetails>
  | EventByAction<"store_analytics_play_retry", StoreAnalyticsAppleRetryDetails>
  | EventByAction<"store_analytics_play_import_completed", StoreAnalyticsPlayImportCompletedDetails>
  | EventByAction<"google_history_retry", StoreAnalyticsAppleRetryDetails>
  | EventByAction<"google_history_import_completed", GoogleHistoryImportCompletedDetails>
  | EventByAction<"google_history_source_failed", GoogleHistorySourceFailureDetails>
  | EventByAction<"google_reconciliation_run", Readonly<{ succeeded: 0 | 1 }>>
  | EventByAction<"generated_media_promotion_batch_completed", GeneratedMediaPromotionBatchDetails>
  | EventByAction<"geolite_country_database_loaded", GeoLiteCountryDatabaseLoadedDetails>
  | EventByAction<"geolite_asn_database_loaded", GeoLiteCountryDatabaseLoadedDetails>
  | EventByAction<"media_blob_cleanup_batch_completed", MediaBlobCleanupBatchDetails>
  | EventByAction<"media_blob_cleanup_retry", MediaBlobCleanupRetryDetails>
  | EventByAction<"media_blob_cleanup_failure_recorded", MediaBlobCleanupFailureRecordedDetails>
  | EventByAction<"multipart_completion_reconciliation_batch_completed", MultipartCompletionReconciliationBatchDetails>
  | EventByAction<"multipart_completion_reconciliation_job_terminally_failed", MultipartCompletionReconciliationTerminalFailureDetails>
  | EventByAction<"database_transient_retry", DatabaseTransientRetryDetails>
  | EventByAction<"agent_sql_failure_log_retry", AgentSqlFailureLogRetryDetails>
  | EventByAction<"global_metrics_s3_retry", GlobalMetricsS3RetryDetails>
  | EventByAction<"catalog_dump_s3_retry", CatalogDumpS3RetryDetails>
  | EventByAction<"media_asset_storage_retry", MediaAssetStorageRetryDetails>
  | EventByAction<"media_asset_storage_terminal", MediaAssetStorageTerminalDetails>
  | EventByAction<
    "product_analytics_content_write_automation_suppressed",
    ProductAnalyticsAutomationSuppressionDetails
  >
  | EventByAction<
    "product_analytics_review_answered_automation_suppressed",
    ProductAnalyticsAutomationSuppressionDetails
  >;

export type OperationsWarningEvent =
  | (EventByAction<"global_snapshot_error", Readonly<{
    statusCode: number;
    code: string | null;
    storageErrorMessage: string;
  }>> & Readonly<{ message: string }>)
  | (EventByAction<"catalog_snapshot_pointer_error", CatalogSnapshotPointerErrorDetails>
    & Readonly<{ message: string }>)
  | (EventByAction<"catalog_browse_index_pointer_error", CatalogSnapshotPointerErrorDetails>
    & Readonly<{ message: string }>)
  | EventByAction<"unsafe_transaction_rollback_failed", DatabaseRollbackFailureDetails>
  | EventByAction<"database_pool_error", DatabasePoolErrorDetails>
  | EventByAction<"feedback_notification_email_retry", FeedbackEmailRetryDetails>
  | EventByAction<"feedback_notification_email_failed", FeedbackEmailFailureDetails>
  | EventByAction<"reporting_read_only_transaction_rollback_failed", DatabaseRollbackFailureDetails>
  | EventByAction<"product_analytics_server_event_write_failed", ProductAnalyticsServerEventWriteFailureDetails>
  | EventByAction<"product_analytics_content_write_drain_aborted", ProductAnalyticsDrainAbortedDetails>
  | EventByAction<"product_analytics_review_answered_drain_aborted", ProductAnalyticsDrainAbortedDetails>
  | EventByAction<
    "product_analytics_review_answered_platform_resolution_failed",
    ProductAnalyticsReviewAnsweredPlatformResolutionFailureDetails
  >
  | EventByAction<
    "product_analytics_review_answered_platform_resolution_incomplete",
    ProductAnalyticsReviewAnsweredPlatformResolutionIncompleteDetails
  >
  | EventByAction<
    "product_analytics_content_write_platform_resolution_failed",
    ProductAnalyticsContentWritePlatformResolutionFailureDetails
  >
  | EventByAction<
    "product_analytics_content_write_platform_resolution_incomplete",
    ProductAnalyticsContentWritePlatformResolutionIncompleteDetails
  >
  | EventByAction<"product_analytics_identity_link_write_failed", ProductAnalyticsIdentityLinkWriteFailureDetails>
  | EventByAction<"guest_upgrade_analytics_skipped", GuestUpgradeAnalyticsSkippedDetails>
  | EventByAction<"turnstile_siteverify_retry", TurnstileSiteverifyRetryDetails>
  | (EventByAction<"guest_browser_challenge_network_asn_lookup_failed", Readonly<{
    errorMessage: string;
  }>> & Readonly<{ message: string }>)
  | EventByAction<"catalog_deck_installed_analytics_skipped", CatalogDeckInstalledAnalyticsSkippedDetails>
  | EventByAction<"catalog_deck_installed_device_unresolved", CatalogDeckInstalledDeviceUnresolvedDetails>
  | EventByAction<"friendship_created_analytics_skipped", FriendshipCreatedAnalyticsSkippedDetails>
  | EventByAction<"entitlement_changed_analytics_skipped", EntitlementChangedAnalyticsSkippedDetails>
  | (EventByAction<
    "progress_active_days_backfill_candidate_failed",
    ProgressActiveDaysBackfillCandidateFailureDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "web_guest_reaper_candidate_skipped",
    WebGuestReaperCandidateSkippedDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "web_guest_reaper_candidate_failed",
    WebGuestReaperCandidateFailureDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "web_guest_reaper_scan_failed",
    WebGuestReaperScanFailureDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "synthetic_actor_detector_large_run",
    SyntheticActorDetectorLargeRunDetails
  > & Readonly<{ message: string }>);

export type OperationsExceptionEvent =
  | (EventByAction<"card_addition_reconciliation_failed", CardAdditionReconciliationFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"country_retention_failed", Readonly<{ message: string }>> & Readonly<{ error: Error }>)
  | (EventByAction<"daily_visitor_hash_salt_expiry_failed", Readonly<{ message: string }>> & Readonly<{ error: Error }>)
  | (EventByAction<"synthetic_actor_detector_failed", Readonly<{ message: string }>> & Readonly<{ error: Error }>)
  | (EventByAction<"probable_android_burst_refresh_failed", Readonly<{ message: string }>> & Readonly<{ error: Error }>)
  | (EventByAction<"current_chromium_refresh_failed", Readonly<{ message: string }>> & Readonly<{ error: Error }>)
  | (EventByAction<"probable_scraper_fleet_refresh_failed", Readonly<{ message: string }>> & Readonly<{ error: Error }>)
  | (EventByAction<
    "store_analytics_import_failed",
    Readonly<{ source: "app_store" | "google_play" | "google_history" | "stripe_history" | "apple_history" | "google_token_discovery" | null; message: string }>
  > & Readonly<{ error: Error }>)
  | (EventByAction<
    "stripe_history_import_failed",
    Readonly<{ environment: "production" | "sandbox";
      source?: "stripe_subscriptions" | "stripe_invoices" | "stripe_payments" | "stripe_refunds";
      failureCode?: string; runId?: string; stage?: StripeHistoryImportStage; validationCause?: string | null }>
  > & Readonly<{ error: Error }>)
  | (EventByAction<"store_analytics_apple_instance_failed", StoreAnalyticsAppleInstanceFailureDetails>
    & Readonly<{ error: Error }>)
  | (EventByAction<"store_analytics_play_file_failed", StoreAnalyticsPlayFileFailureDetails>
    & Readonly<{ error: Error }>)
  | (EventByAction<"global_metrics_snapshot_failed", GlobalMetricsSnapshotFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"catalog_dump_failed", CatalogDumpFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"catalog_dump_refresh_failed", CatalogDumpRefreshFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"community_leaderboard_snapshot_failed", CommunityLeaderboardSnapshotFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"streak_leaderboard_snapshot_failed", StreakLeaderboardSnapshotFailureDetails> & Readonly<{
    error: Error;
  }>)
  | (EventByAction<"progress_active_days_backfill_failed", ProgressActiveDaysBackfillFailureDetails> & Readonly<{
    error: Error;
  }>)
  | (EventByAction<"web_guest_reaper_failed", WebGuestReaperFailureDetails> & Readonly<{
    error: Error;
  }>)
  | (EventByAction<"generated_media_promotion_batch_failed", GeneratedMediaPromotionBatchDetails> & Readonly<{
    error: Error;
  }>)
  | (EventByAction<"media_blob_cleanup_batch_failed", MediaBlobCleanupBatchDetails> & Readonly<{
    error: Error;
  }>)
  | (EventByAction<"multipart_completion_reconciliation_batch_failed", MultipartCompletionReconciliationFailureDetails> & Readonly<{
    error: Error;
  }>)
  | (EventByAction<"migration_failed", MigrationFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"agent_sql_failure_log_write_failed", AgentSqlFailureLogWriteFailureDetails>
    & Readonly<{ error: Error }>);
