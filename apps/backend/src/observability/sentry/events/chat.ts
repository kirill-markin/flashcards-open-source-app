import type { EventByAction } from "./common";

export type ChatLiveRequestDetails = Readonly<{
  statusCode: number;
  path: string;
  sessionId: string | null;
  runId: string | null;
  afterCursor: string | null;
  hasToken: boolean;
  hasWorkspaceId: boolean;
  origin: string | null;
  authScheme: string;
  clientRequestId: string | null;
  resumeAttemptId: string | null;
  clientPlatform: string | null;
  clientVersion: string | null;
  code: string | null;
  message: string | null;
}>;

export type ChatLiveAttachDetails = Readonly<{
  statusCode: number;
  path: string;
  sessionId: string;
  runId: string;
  afterCursor: number | null;
  hasToken: boolean;
  hasWorkspaceId: boolean;
  origin: string | null;
  authScheme: string;
  clientRequestId: string | null;
  resumeAttemptId: string | null;
  clientPlatform: string | null;
  clientVersion: string | null;
}>;

export type ChatLiveStreamCrashDetails = Readonly<{
  statusCode: number;
  path: string;
  sessionId: string;
  runId: string;
  afterCursor: number | null;
  hasToken: boolean;
  hasWorkspaceId: boolean;
  origin: string | null;
  authScheme: string;
  clientRequestId: string | null;
  resumeAttemptId: string | null;
  clientPlatform: string | null;
  clientVersion: string | null;
}>;

export type ChatLiveBootstrapFailureDetails = Readonly<{
  statusCode: number;
  path: string;
  sessionId: string | null;
  runId: string | null;
  afterCursor: string | null;
  hasToken: boolean;
  hasWorkspaceId: boolean;
  origin: string | null;
  authScheme: string;
  clientRequestId: string | null;
  resumeAttemptId: string | null;
  clientPlatform: string | null;
  clientVersion: string | null;
  code: string;
  message: string;
}>;

export type ChatLiveLifecycleDetails = Readonly<{
  afterCursor: number | null;
  clientRequestId: string | null;
  resumeAttemptId: string | null;
  liveAttachClientId: string | null;
  clientPlatform: string | null;
  clientVersion: string | null;
  connectionDurationMs: number | null;
  terminationReason: string | null;
  closeReason: string | null;
  errorClass: string | null;
  errorMessage: string | null;
  errorStack: string | null;
  sourceFile: string | null;
  sourceLine: number | null;
  sourceColumn: number | null;
}>;

export type ChatWorkerLifecycleDetails = Readonly<{
  lambdaRequestId: string | null;
  abortReason: string | null;
  signalAborted: boolean;
  cancellationRequested: boolean;
  ownershipLost: boolean;
  runStatus: string | null;
  sessionState: string | null;
  providerErrorClass: string | null;
  providerErrorMessage: null;
  providerErrorStatus?: number | null;
  providerErrorCode?: string | null;
  providerErrorType: string | null;
  providerErrorParam: string | null;
  providerErrorCategory?: string | null;
  providerRequestId: string | null;
  // Shape of the provider event stream that produced a terminal failure. Counts,
  // lengths and enum-like strings only, so a truncated stream stays diagnosable
  // without ever carrying provider text, prompt text or attachment content.
  streamCallIndex?: number | null;
  streamResponseId?: string | null;
  streamEventCount?: number | null;
  streamLastEventType?: string | null;
  streamSawIncompleteEvent?: boolean | null;
  streamSawFailedEvent?: boolean | null;
  streamedTextLength?: number | null;
  // What the run was doing when an abort was requested, so a stall names the hung step.
  executionPhase?: string | null;
  toolName?: string | null;
  heartbeatAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  outcome: string | null;
}>;

/** Names which OpenAI key the run used, because whether a terminal failure pages depends on it. */
export type ChatWorkerTerminalStateDetails = ChatWorkerLifecycleDetails & Readonly<{
  userSuppliedKey: boolean;
}>;

export type ChatWorkerProviderCallRetriedDetails = Readonly<{
  callIndex: number;
  userSuppliedKey: boolean;
  providerErrorCode: string | null;
  providerErrorType: string | null;
  providerRequestId: string | null;
  retryDelayMs: number;
}>;

export type ChatWorkerProviderAttemptDetails = Readonly<{
  modelId: string;
  callIndex: number;
  overflowReplayIndex: 0 | 1;
  responseIndex: number;
  attempt: number;
  elapsedMs: number;
  requestElapsedMs: number;
  streamCollectionElapsedMsIncludingCallbacks: number | null;
  providerStatus: "incomplete" | null;
  outcome: "completed" | "incomplete" | "cancelled" | "failed";
}>;

/** A run heartbeat that threw; enough of them in a row and the run is repaired as interrupted. */
export type ChatWorkerHeartbeatFailedDetails = Readonly<{
  lambdaRequestId: string | null;
  errorClass: string;
  errorMessage: string;
  sqlState: string | null;
  elapsedMs: number;
  timerLagMs: number;
}>;

/** A heartbeat tick that wrote nothing because the previous heartbeat was still pending. */
export type ChatWorkerHeartbeatSkippedDetails = Readonly<{
  lambdaRequestId: string | null;
  pendingMs: number;
}>;

/** A heartbeat timer that fired this late means the event loop was blocked for that long. */
export type ChatWorkerHeartbeatTimerLaggedDetails = Readonly<{
  lambdaRequestId: string | null;
  timerLagMs: number;
  executionPhase: string;
  toolName: string | null;
}>;

export type ChatWorkerDispatchFailureDetails = Readonly<{
  message: string;
}>;

export type ChatWorkerFailureDetails = Readonly<{
  lambdaRequestId: string | null;
  routeRequestId: string | null;
  chatRequestId: string | null;
  runId: string;
  sessionId: string | null;
  userId: string;
  workspaceId: string;
  statusCode: number | null;
  code: string | null;
  message: string;
}>;

export type ChatTranscriptionFailureDetails = Readonly<{
  requestId: string;
  sessionId: string;
  source: "android" | "ios" | "web";
  provider: "openai";
  userSuppliedKey: boolean;
  fileSize: number;
  fileExtension: string | null;
  mediaType: string;
  upstreamStatus: number | null;
  upstreamRequestId: string | null;
  errorClass: string;
  errorMessage: string;
}>;

/** A new turn refused because its session is not the current one; the scope carries the refused session id. */
export type ChatSessionNotCurrentDetails = Readonly<{
  currentSessionId: string | null;
}>;

/**
 * Earlier turns' reasoning and compaction items one run left out of its replay, because the other OpenAI key
 * produced them.
 */
export type ChatReplayEncryptedItemsDroppedDetails = Readonly<{
  droppedReasoningItems: number;
  droppedCompactionItems: number;
  userSuppliedKey: boolean;
}>;

/** One stored message or run input whose inline attachments became session files. */
export type ChatFileLegacyAttachmentsConvertedDetails = Readonly<{
  source: "chat_item" | "run_turn_input";
  itemId: string | null;
  convertedPartCount: number;
}>;

/** A stored inline attachment today's chat attachment policy rejects, kept as a file because it was accepted when stored. */
export type ChatFileLegacyAttachmentKeptAsFileDetails = Readonly<{
  partType: "image" | "file";
  mediaType: string;
  sizeBytes: number;
}>;

/**
 * Stored chat file objects that no `ai.chat_files` row names, because what had to follow their upload did not happen.
 * `sandbox_unconfirmed` names every write slot of a chat sandbox attempt whose uploads no accepted answer
 * confirmed, so some of its keys may hold no object. `path_taken` names files derived from an attachment
 * whose paths another file of the session already had, and `session_file_limit` ones that would have taken
 * the session past its /files limit.
 */
export type ChatFileUploadOrphanedDetails = Readonly<{
  s3Keys: ReadonlyArray<string>;
  reason: "upload_failed" | "write_failed" | "already_converted" | "sandbox_unconfirmed" | "path_taken"
    | "session_file_limit";
  errorClass: string | null;
  errorMessage: string | null;
}>;

/**
 * One chat sandbox call that prepared the derived files of an attachment, never their content.
 * `superseded` means the attachment was gone or already prepared once the result was recorded;
 * `derivativesError` is what the attachment line shows the model for a failed one. `transient` means a
 * failure the file did not cause, and `thrown` that the call or its record step threw, such as on an
 * abort; either leaves the attachment unprepared, and `errorClass` names the error thrown.
 */
export type ChatFileDerivativesPreparedDetails = Readonly<{
  fileId: string;
  mediaType: string;
  sizeBytes: number;
  outcome: "prepared" | "failed" | "superseded" | "transient" | "thrown";
  derivedFileCount: number;
  derivedBytes: number;
  durationMs: number;
  sandboxRequestId: string | null;
  sandboxErrorType: string | null;
  derivativesError: string | null;
  errorClass: string | null;
}>;

/** One `view_file` tool call: the path and page, never the image or page shown. */
export type ChatViewFileDetails = Readonly<{
  toolCallId: string;
  path: string | null;
  page: number | null;
  mediaType: string | null;
  durationMs: number;
  sandboxRequestId: string | null;
  errorClass: string | null;
}>;

type ChatFileObjectDeleteFailureDetails = Readonly<{
  s3Key: string;
  errorCode: string;
}>;

/** One batch of released chat file objects; a failed key keeps its tombstone for the next batch. */
export type ChatFileCleanupBatchDetails = Readonly<{
  tombstones: number;
  deleted: number;
  failures: ReadonlyArray<ChatFileObjectDeleteFailureDetails>;
}>;

export type ChatFileCleanupRetryDetails = Readonly<{
  attempt: number;
  maxAttempts: number;
  failures: ReadonlyArray<ChatFileObjectDeleteFailureDetails>;
}>;

/**
 * One `bash` tool call run in the chat sandbox: the command, but never its output or a file's content.
 * `command` is null when the arguments were invalid, and `exitCode`, the byte counts and the SQL and
 * media call counts are null when the sandbox did not answer with a response.
 */
export type ChatSandboxCommandDetails = Readonly<{
  toolCallId: string;
  command: string | null;
  exitCode: number | null;
  durationMs: number;
  stdoutBytes: number | null;
  stderrBytes: number | null;
  outputTruncated: boolean;
  filesWritten: number;
  filesDeleted: number;
  sqlCallCount: number | null;
  sqlExecuteCallCount: number | null;
  mediaGetCount: number | null;
  mediaPutCount: number | null;
  sandboxRequestId: string | null;
  errorClass: string | null;
}>;

/**
 * One SQL call a `bash` command's code sent through the chat sandbox's SQL bridge: the statement, cut to
 * its head when longer than a record holds, and its outcome, but never the rows it read or returned.
 */
export type ChatSandboxSqlDetails = Readonly<{
  kind: "query" | "execute" | "batchStatus";
  explicitWorkspaceId: string | null;
  sql: string;
  sqlChars: number;
  succeeded: boolean;
  statementType: string | null;
  statementCount: number | null;
  rowOrAffectedCount: number | null;
  durationMs: number;
  errorCode: string | null;
  dialectReason: string | null;
  errorClass: string | null;
}>;

/** One image a `bash` command's code copied into /work (`get`) or uploaded as a new managed image (`put`). */
export type ChatSandboxMediaDetails = Readonly<{
  kind: "get" | "put";
  mediaAssetId: string;
  mimeType: string;
  sizeBytes: number;
}>;

/** A chat sandbox invoke that Lambda throttled or that got no answer, about to be retried. */
export type ChatSandboxInvokeRetriedDetails = Readonly<{
  attempt: number;
  retryDelayMs: number;
  errorClass: string;
}>;

/**
 * The shape of a follow-up composer suggestions response that yielded no suggestions, without any of
 * its text.
 */
export type ChatComposerSuggestionsResponseDetails = Readonly<{
  responseStatus: string | null;
  incompleteReason: string | null;
  messageItemCount: number;
  partTypes: ReadonlyArray<string>;
  textPartLengths: ReadonlyArray<number>;
}>;

/**
 * One metered AI provider call, named by what it would be priced against. The person and the request
 * travel on the scope rather than here, so a query can group these by surface and model without
 * reading anyone's ids.
 */
export type AiUsageMeteringDetails = Readonly<{
  surface: string;
  provider: string;
  modelId: string;
  tierAtCall: string;
}>;

export type AiUsageEventWriteFailureDetails = AiUsageMeteringDetails & Readonly<{
  errorClass: string;
  errorMessage: string;
}>;

/**
 * An allowance that could not be resolved, where the fallback tier could not have refused the call.
 * The fact is attributed to `fallbackTier` instead, which is what this has to make visible: the tier on
 * those rows is a guess rather than a reading of the billing tables.
 */
export type AiUsageAllowanceResolutionFailureDetails = Readonly<{
  accountKind: string;
  fallbackTier: string;
  errorClass: string;
  errorMessage: string;
}>;

/**
 * An allowance that could not be resolved for a caller the fallback tier caps, on a surface that captured
 * the failure instead of answering it. There is no fallback to name: the caller's turn either fails
 * closed on it or, on an idempotent replay, is admitted because it was already admitted once. Reported
 * at the capture site, so the record exists whichever of the two happens.
 */
export type AiUsageAllowanceResolutionDeferralDetails = Readonly<{
  accountKind: string;
  errorClass: string;
  errorMessage: string;
}>;

/**
 * A chat turn admitted for a person whose platform-key weighted tokens this month are at or above the
 * heavy-spend threshold. The person travels on the scope; nothing was refused. The amount keys avoid
 * "token" because both the telemetry sanitizer and Sentry's server-side scrubbing redact such keys.
 */
export type AiUsageHeavyWeightedTokensDetails = Readonly<{
  tier: string;
  accountKind: string;
  usedWeightedUsage: number;
  thresholdWeightedUsage: number;
}>;

/**
 * The heavy-spend read that failed for an admitted chat turn. The turn went on: the report refuses
 * nothing, so its failure must not fail the request either.
 */
export type AiUsageWeightedTokensReadFailureDetails = Readonly<{
  tier: string;
  accountKind: string;
  errorClass: string;
  errorMessage: string;
}>;

export type GeneratedCardImageProviderDetails = Readonly<{
  model: string;
  size: string;
  quality: string;
  outputFormat: string;
  promptLength: number;
  attempt: number;
  maximumAttempts: number;
  retryDelayMs: number | null;
  durationMs: number;
  requestTimeoutMs: number;
  retrySkippedForBudget: boolean;
  providerStatus: number | null;
  providerRequestId: string | null;
  providerErrorType: string | null;
  providerErrorCode: string | null;
  providerErrorParam: string | null;
  providerModerationStage: string | null;
  providerModerationCategories: ReadonlyArray<string>;
  errorClass: string | null;
}>;

export type GeneratedCardImageProviderOutcomeUnknownDetails = Readonly<{
  identityKind: "chat_run" | "request_content";
  runId: string | null;
  operationKey: string | null;
  operationId: string;
  mediaAssetId: string;
}>;

export type McpWorkspaceSelectionEnrichmentFailureDetails = Readonly<{
  code: "WORKSPACE_SELECTION_REQUIRED";
  enrichmentPath: "mcp_workspace_selection_details";
  toolName: string;
  errorClass: string;
  errorMessage: string;
}>;

export type ChatBreadcrumbEvent =
  | EventByAction<"chat_file_upload_target", Readonly<{
    sizeBytes: number;
    fileExtension: string | null;
    outcome: "signed" | "failed";
    errorCode?: string | null;
  }>>
  | EventByAction<"chat_file_upload_handoff_image_budget_rejected", Readonly<{
    imageSizeBytes: ReadonlyArray<number>;
  }>>
  | EventByAction<"chat_file_upload_handoff_failed", Readonly<{
    sizeBytes: number;
    fileExtension: string | null;
    errorClass: string;
  }>>
  | EventByAction<"chat_live_attach_start", ChatLiveAttachDetails>
  | EventByAction<"chat_live_request_error", ChatLiveRequestDetails>
  | EventByAction<"chat_live_client_disconnected", ChatLiveLifecycleDetails>
  | EventByAction<"chat_live_stream_closed", ChatLiveLifecycleDetails>
  | EventByAction<"chat_worker_skip", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_worker_claimed", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_worker_finish", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_worker_abort_requested", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_worker_provider_call_started", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_worker_provider_call_aborted", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_worker_provider_attempt_finished", ChatWorkerProviderAttemptDetails>
  | EventByAction<"chat_worker_terminal_state_persisted", ChatWorkerTerminalStateDetails>
  | EventByAction<"chat_worker_composer_suggestions_failed", ChatWorkerLifecycleDetails>
  | EventByAction<"chat_transcription_invalid_audio", ChatTranscriptionFailureDetails>
  | EventByAction<"chat_transcription_failed", ChatTranscriptionFailureDetails>
  | EventByAction<"chat_session_not_current_refused", ChatSessionNotCurrentDetails>
  // The run row and the chat carry only the generic interruption, so this record names the cause.
  | EventByAction<"chat_run_interrupted_live_stream_unavailable", Readonly<{
    path: string;
    method: string;
    statusCode: number;
    code: string | null;
  }>>
  | EventByAction<"chat_replay_encrypted_items_dropped", ChatReplayEncryptedItemsDroppedDetails>
  | EventByAction<"chat_file_legacy_attachments_converted", ChatFileLegacyAttachmentsConvertedDetails>
  | EventByAction<"chat_file_legacy_attachment_kept_as_file", ChatFileLegacyAttachmentKeptAsFileDetails>
  | EventByAction<"chat_file_cleanup_batch_completed", ChatFileCleanupBatchDetails>
  | EventByAction<"chat_sandbox_command", ChatSandboxCommandDetails>
  | EventByAction<"chat_sandbox_sql", ChatSandboxSqlDetails>
  | EventByAction<"chat_sandbox_media", ChatSandboxMediaDetails>
  | EventByAction<"chat_file_derivatives_prepared", ChatFileDerivativesPreparedDetails>
  | EventByAction<"chat_view_file", ChatViewFileDetails>
  | EventByAction<"chat_composer_suggestions_declined", ChatComposerSuggestionsResponseDetails>
  | EventByAction<"chat_composer_suggestions_unparseable", ChatComposerSuggestionsResponseDetails>
  | EventByAction<"generated_card_image_provider_complete", GeneratedCardImageProviderDetails>;

export type ChatWarningEvent =
  | (EventByAction<"browser_guest_chat_shared_daily_limit_reached", Readonly<{ resetsAt: string }>> & Readonly<{
    message: string;
  }>)
  | (EventByAction<"chat_live_backlog_failed", ChatLiveLifecycleDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_live_write_failed", ChatLiveLifecycleDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_worker_terminal_state_persisted", ChatWorkerTerminalStateDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_worker_tool_enabled_model_call_limit_reached", Readonly<{
    modelId: string;
    toolEnabledModelCallLimit: number;
    userSuppliedKey: boolean;
  }>> & Readonly<{ message: string }>)
  | (EventByAction<"chat_worker_composer_suggestions_failed", ChatWorkerLifecycleDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_worker_provider_call_retried", ChatWorkerProviderCallRetriedDetails & Readonly<{
    attempt: number;
    failureStage: "request_creation" | "stream_read";
    providerErrorClass: string;
    streamedTextLength: number;
  }>> & Readonly<{
    message: string;
  }>)
  | (EventByAction<"chat_transcription_provider_call_retried", ChatWorkerProviderCallRetriedDetails> & Readonly<{
    message: string;
  }>)
  | (EventByAction<"chat_composer_suggestions_provider_call_retried", ChatWorkerProviderCallRetriedDetails> & Readonly<{
    message: string;
  }>)
  | (EventByAction<"chat_file_upload_orphaned", ChatFileUploadOrphanedDetails> & Readonly<{ message: string }>)
  | EventByAction<"chat_web_search_failed", Readonly<{
    tool: string;
    providerStatus: number | null;
    providerErrorCode: string | null;
    providerErrorType: string | null;
    providerRequestId: string | null;
  }>>
  | EventByAction<"chat_web_image_download_retry", Readonly<{
    imageHost: string;
    reason: string;
    errorMessage: string;
  }>>
  | EventByAction<"chat_web_image_staging_failed", Readonly<{
    operationId: string;
    candidateIndex: number;
    imageHost: string | null;
    reason: string;
    errorClass: string;
    errorMessage: string;
  }>>
  | (EventByAction<"chat_file_cleanup_retry", ChatFileCleanupRetryDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_sandbox_invoke_retried", ChatSandboxInvokeRetriedDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_file_derivatives_prepared", ChatFileDerivativesPreparedDetails> & Readonly<{
    message: string;
  }>)
  | (EventByAction<"chat_worker_heartbeat_failed", ChatWorkerHeartbeatFailedDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_worker_heartbeat_skipped", ChatWorkerHeartbeatSkippedDetails> & Readonly<{ message: string }>)
  | (EventByAction<"chat_worker_heartbeat_timer_lagged", ChatWorkerHeartbeatTimerLaggedDetails> & Readonly<{
    message: string;
  }>)
  | (EventByAction<"chat_transcription_failed", ChatTranscriptionFailureDetails> & Readonly<{ message: string }>)
  // A provider that answered without any usage numbers. The fact row is still appended with null
  // counters, so this warning is what makes an unpriceable call countable instead of invisible.
  | (EventByAction<"ai_usage_counters_missing", AiUsageMeteringDetails> & Readonly<{ message: string }>)
  // A provider that reported counters carrying nothing the weighted total weighs. The call is metered
  // and priceable, and it adds zero to the weighted total, so this is what keeps a surface from quietly
  // dropping out of the heavy-spend warning after a model change.
  | (EventByAction<"ai_usage_counters_unweighted", AiUsageMeteringDetails> & Readonly<{ message: string }>)
  // A billing read that failed where the fallback tier refuses nothing. The call proceeds on that tier
  // rather than failing a caller the fallback could never have refused.
  | (EventByAction<
    "ai_usage_allowance_resolution_failed",
    AiUsageAllowanceResolutionFailureDetails
  > & Readonly<{ message: string }>)
  // A billing read that failed for a caller the fallback tier caps, on a surface that had to hold the
  // failure until it knew whether the request was a new turn or a replay of one already accepted.
  | (EventByAction<
    "ai_usage_allowance_resolution_deferred",
    AiUsageAllowanceResolutionDeferralDetails
  > & Readonly<{ message: string }>)
  // Heavy platform-key spend this month on an admitted chat turn. Weighted tokens are never refused, so
  // this is the only signal that one person's spend is unusually high.
  | (EventByAction<
    "ai_usage_weighted_tokens_heavy",
    AiUsageHeavyWeightedTokensDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "ai_usage_weighted_tokens_read_failed",
    AiUsageWeightedTokensReadFailureDetails
  > & Readonly<{ message: string }>)
  // A provider call that was paid for and whose fact could not be stored. Reported rather than thrown,
  // because the money is already spent and failing the caller's request would not recover the row.
  | (EventByAction<"ai_usage_event_write_failed", AiUsageEventWriteFailureDetails> & Readonly<{
    message: string;
  }>)
  | (EventByAction<
    "generated_card_image_provider_retry",
    GeneratedCardImageProviderDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "generated_card_image_provider_failed",
    GeneratedCardImageProviderDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "generated_card_image_provider_outcome_unknown",
    GeneratedCardImageProviderOutcomeUnknownDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<
    "mcp_workspace_selection_enrichment_failed",
    McpWorkspaceSelectionEnrichmentFailureDetails
  > & Readonly<{ message: string }>)
  | (EventByAction<"chat_resume_contract_violation", Readonly<{
    path: string;
    method: string;
    resumeAttemptId: string | null;
    clientPlatform: string | null;
    clientVersion: string | null;
    violationReason: string;
    resolvedLiveCursor: string | null;
    snapshotRunState: string | null;
    latestAssistantItemId: string | null;
    latestAssistantItemOrder: number | null;
    latestAssistantState: string | null;
    inProgressAssistantItemId: string | null;
    inProgressAssistantItemOrder: number | null;
    terminationReason: string | null;
  }>> & Readonly<{ message: string }>);

export type ChatExceptionEvent =
  | (EventByAction<"chat_worker_dispatch_failed", ChatWorkerDispatchFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_worker_failed", ChatWorkerFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_live_bootstrap_failed", ChatLiveBootstrapFailureDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_live_request_error", ChatLiveRequestDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_live_stream_crashed", ChatLiveStreamCrashDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_live_poll_failed", ChatLiveLifecycleDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_file_cleanup_batch_failed", ChatFileCleanupBatchDetails> & Readonly<{ error: Error }>)
  | (EventByAction<"chat_worker_terminal_state_persisted", ChatWorkerTerminalStateDetails> & Readonly<{ error: Error }>);
