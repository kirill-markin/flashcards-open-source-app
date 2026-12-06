import type { BrowserGuestTrialContext } from "../../aiUsage/browserGuestTrial/policy";
import { acquireBrowserGuestTrialLifecycleInExecutor } from "../../aiUsage/browserGuestTrial/repository";
import {
  transactionWithWorkspaceScope,
  transactionWithWorkspaceScopeDeadline,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../database";
import { DatabaseCommitOutcomeUnknownError } from "../../database/transient";
import {
  addBackendBreadcrumb,
  createBackendObservationScope,
} from "../../observability/sentry";
import { loadWorkspaceChatInstructionsWithExecutor } from "../../workspaces/chatInstructions";
import { ChatRunRowNotFoundError, ChatSessionNotCurrentError } from "../errors";
import {
  isEligibleChatGuestInExecutor,
  type ChatGuestCredential,
} from "../customInstructions";
import type { StoredOpenAIReplayItem } from "../openai/replayItems";
import { chatSessionHasNonTextUserContentWithExecutor, type ChatSessionRow } from "../store/repository";
import type { ChatSessionRunState } from "../store";
import {
  decideChatCostPolicyWithExecutor,
  getChatRuntimeConfigForCostPolicyMode,
} from "../costPolicy";
import {
  CHAT_MODEL_ID,
  CHAT_MODEL_REASONING_EFFORT,
} from "../config";
import {
  type ChatComposerSuggestionsLocale,
  type ChatComposerSuggestion,
} from "../composerSuggestions";
import {
  buildLocalChatMessages,
  buildUserStoppedAssistantContent,
  ChatSessionConflictError,
  clearActiveChatComposerSuggestionGenerationWithExecutor,
  createFollowUpChatComposerSuggestionGenerationWithExecutor,
  getLatestChatSessionIdWithExecutor,
  insertChatItemWithExecutor,
  listChatMessagesWithExecutor,
  resolveLatestOrCreateChatSessionWithExecutor,
  resolveRequestedOrCreateChatSessionWithExecutor,
  STOPPED_BY_USER_TOOL_OUTPUT,
  updateChatItemWithExecutor,
  updateChatSessionRunStateForActiveRunWithExecutor,
  updateChatSessionRunStateWithExecutor,
  INTERRUPTED_TOOL_CALL_OUTPUT,
} from "../store";
import { finalizePendingToolCallContent } from "../history";
import { FAILED_TOOL_CALL_OUTPUT } from "../store";
import type { ContentPart, UnconvertedContentPart } from "../types";
import {
  CHAT_RUN_INTERRUPTED_ERROR,
  type ChatTerminalError,
  type ChatTerminalErrorCode,
} from "../terminalErrors";
import {
  logOrphanedChatFileUploads,
  recordTurnChatAttachmentsWithExecutor,
  uploadTurnChatAttachments,
  type UploadedChatAttachment,
} from "../../chatFiles";
import { enqueueFailedChatFileCopies } from "../../chatFiles/cleanup";
import type {
  ProductAnalyticsClientReportablePlatform,
  ProductAnalyticsDeviceType,
  ProductAnalyticsOsName,
} from "../../productAnalytics/catalog";
import type { AiChatRunClientDevice } from "../../productAnalytics/serverFacts/reviewAnswers";
import { CHAT_RUN_HEARTBEAT_INTERVAL_MS, isChatRunHeartbeatStale } from "../worker/lease";
import { getChatRunClaimStateWithExecutor } from "./claimFence";
import { transactionWithChatWorkerOwnerScope } from "./ownerScope";
import {
  assertStandaloneChatRunDispatchLeaseWithExecutor,
  enqueueStandaloneChatRunDispatchWithExecutor,
  readStandaloneChatRunFundingWithExecutor,
  setStandaloneChatRunFundingWithExecutor,
  type StandaloneChatRunDispatchLease,
} from "./standaloneDispatch";
import { isStandaloneDeployment } from "../../deployment/standalone";
import { HttpError } from "../../shared/errors";
import { assertStandaloneChatTurnAdmissible, type StandaloneChatFunding } from "../deployment";
import { admitStandaloneGuestChatTurn, requireStandaloneGuestChatAdmission } from "../standaloneAllowance";
import { assertPersonalOpenAIKeyAllowed } from "../openai/client";
import {
  createDiagnostics,
  finalizeCancelledRunWithExecutor,
  finalizeInterruptedRunWithExecutor,
  getStaleChatSessionRunId,
  recoverStaleRunWithExecutor,
} from "./finalization";
import {
  claimChatRunWithExecutor as claimChatRunRowWithExecutor,
  createChatRunStatusUpdateFromRow,
  insertChatRunWithExecutor,
  mapChatRunStatusToSessionRunState,
  requireRunRow,
  selectChatRunBySessionRequestWithExecutor,
  findSessionForUpdateWithExecutor,
  selectChatRunForUpdateWithExecutor,
  selectChatRunWithExecutor,
  selectSessionForUpdateWithExecutor,
  touchClaimedChatRunHeartbeatWithExecutor,
  updateChatRunPolicySnapshotWithExecutor,
  updateClaimedChatRunStatusWithExecutor,
  updateChatRunStatusWithExecutor,
  type ChatRunRow,
} from "./repository";
import type {
  ChatRunClaimToken,
  ChatRunHeartbeatState,
  ChatRunStatus,
  ChatRunStopState,
  ClaimedChatRun,
  PreparedChatRun,
} from "./types";

function readChatRunClientDevice(run: ChatRunRow): AiChatRunClientDevice {
  return {
    platform: run.client_platform,
    osName: run.client_os_name,
    deviceType: run.client_device_type,
  };
}

/**
 * Only the current (latest) chat session accepts new turns; older sessions are read-only.
 * Removing the single call in `prepareChatRun` allows continuing old chats.
 */
async function assertChatSessionAcceptsNewTurnsWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  requestId: string,
): Promise<void> {
  const currentSessionId = await getLatestChatSessionIdWithExecutor(executor, scope);
  if (currentSessionId === sessionId) {
    return;
  }

  addBackendBreadcrumb({
    action: "chat_session_not_current_refused",
    scope: createBackendObservationScope(
      "backend-api",
      null,
      null,
      null,
      scope.userId,
      scope.workspaceId,
      requestId,
      null,
      sessionId,
      null,
      null,
    ),
    details: { currentSessionId },
  });
  throw new ChatSessionNotCurrentError();
}

/**
 * Persists the user turn, creates the assistant placeholder, and enqueues a new run for the target session.
 *
 * The `ai_message_sent` analytics event is deliberately not emitted here. The caller writes it once
 * the worker has been dispatched, so generation never waits on the analytics pool, and a new caller
 * of this function has to call `recordAiMessageSentAnalytics` itself.
 *
 * `assertAiUsageAllowance` is passed in rather than called before this function because the refusal has
 * to sit behind the deduplication: this function is idempotent by `(session, clientRequestId)`, and a
 * replay of a turn that was already persisted is the retry that dispatches its worker, not a next turn.
 * Refusing a replay would leave that turn undispatched and its session `running` until a later recovery.
 * It runs inside the transaction and only on the branch that inserts a new run, so the run that crosses
 * the allowance is still the one that completes.
 *
 * Attachments, inline or staged uploads, become session files on the branch that inserts a new run, after
 * the refusal, so the turn and its run store references and a replay or a refused turn uploads nothing.
 * Copies attempted before a turn rolls back enter the deletion queue after the transaction releases
 * its connection. A commit with an unknown outcome is logged because its rows may exist.
 */
export async function prepareChatRun(
  userId: string,
  workspaceId: string,
  requestedSessionId: string | undefined,
  content: ReadonlyArray<UnconvertedContentPart>,
  requestId: string,
  timezone: string,
  uiLocale: ChatComposerSuggestionsLocale | null,
  initiatingAuthIsSignedIn: boolean,
  clientPlatform: ProductAnalyticsClientReportablePlatform | null,
  clientOsName: ProductAnalyticsOsName | null,
  clientDeviceType: ProductAnalyticsDeviceType | null,
  assertAiUsageAllowance: (executor: DatabaseExecutor, sessionId: string) => Promise<void>,
  aiConsentId?: string | null,
  browserGuestTrial?: BrowserGuestTrialContext,
  guestCredential?: ChatGuestCredential,
  standaloneFunding?: StandaloneChatFunding,
): Promise<PreparedChatRun> {
  const observationScope = createBackendObservationScope(
    "backend-api",
    null,
    null,
    null,
    userId,
    workspaceId,
    requestId,
    null,
    requestedSessionId ?? null,
    null,
    null,
  );
  let uploadedAttachments: ReadonlyArray<UploadedChatAttachment> = [];
  if (isStandaloneDeployment() !== (standaloneFunding !== undefined)) {
    throw new Error("Chat run funding must be explicit in standalone mode");
  }
  const stagedCopyKeys = new Set<string>();
  let readyToCommit = false;
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    if (browserGuestTrial !== undefined) {
      await acquireBrowserGuestTrialLifecycleInExecutor(executor, browserGuestTrial);
    }
    const initiatingGuestSessionId = guestCredential !== undefined
      && await isEligibleChatGuestInExecutor(executor, userId, guestCredential) ? guestCredential.sessionId : null;
    const scope = { userId, workspaceId };
    const session = requestedSessionId === undefined
      ? await resolveLatestOrCreateChatSessionWithExecutor(executor, scope)
      : await resolveRequestedOrCreateChatSessionWithExecutor(executor, scope, requestedSessionId);
    const lockedSession = await selectSessionForUpdateWithExecutor(executor, scope, session.session_id);
    const existingRun = await selectChatRunBySessionRequestWithExecutor(
      executor,
      scope,
      session.session_id,
      requestId,
    );

    if (existingRun !== null) {
      let runState = mapChatRunStatusToSessionRunState(existingRun.status);
      let shouldInvokeWorker = existingRun.status === "queued";
      if (standaloneFunding !== undefined && shouldInvokeWorker
        && lockedSession.active_run_id === existingRun.run_id
        && await recoverStaleRunWithExecutor(executor, scope, lockedSession, "reconnect")) {
        runState = "interrupted";
        shouldInvokeWorker = false;
      }
      if (standaloneFunding !== undefined && shouldInvokeWorker) {
        const originalFunding = await readStandaloneChatRunFundingWithExecutor(executor, existingRun.run_id);
        if (existingRun.started_at !== null || originalFunding === null) {
          throw new HttpError(409, "This AI turn cannot be safely resumed. Stop it and start a new turn.", "CHAT_RUN_CANNOT_RESUME");
        }
        if (originalFunding !== standaloneFunding) {
          throw new HttpError(
            409,
            originalFunding === "user-key"
              ? "This AI turn was sent with your own OpenAI API key. Retry with your key or start a new turn."
              : "This AI turn was sent using the server's OpenAI API key. Retry without your key or start a new turn.",
            "CHAT_RUN_FUNDING_MISMATCH",
          );
        }
        shouldInvokeWorker = originalFunding === "user-key";
        if (shouldInvokeWorker) assertPersonalOpenAIKeyAllowed();
      }
      return {
        sessionId: session.session_id,
        runId: existingRun.run_id,
        clientRequestId: requestId,
        runState,
        deduplicated: true,
        shouldInvokeWorker,
        initiatingAuthIsSignedIn: existingRun.initiating_auth_is_signed_in,
        clientDevice: readChatRunClientDevice(existingRun),
        browserGuestAiTrial: existingRun.browser_guest_ai_trial === true,
      };
    }

    if (standaloneFunding !== undefined) {
      assertStandaloneChatTurnAdmissible(standaloneFunding);
      if (standaloneFunding === "user-key") assertPersonalOpenAIKeyAllowed();
    }
    await assertChatSessionAcceptsNewTurnsWithExecutor(executor, scope, session.session_id, requestId);
    const standaloneSponsoredGuest = standaloneFunding === "operator" && !initiatingAuthIsSignedIn;
    if (!standaloneSponsoredGuest) await assertAiUsageAllowance(executor, session.session_id);

    if (lockedSession.status === "running") {
      const recovered = await recoverStaleRunWithExecutor(executor, scope, lockedSession, "replace");
      if (!recovered) {
        throw new ChatSessionConflictError(session.session_id);
      }
    }

    if (standaloneSponsoredGuest) {
      const admission = requireStandaloneGuestChatAdmission(initiatingGuestSessionId);
      if (content.length === 0 || content.some((part) => part.type !== "text" || part.text.trim() === "")) {
        throw new HttpError(400, "This server funds guest chat for plain text only. Remove the attachments and send a text message.",
          "AI_STANDALONE_GUEST_CHAT_TEXT_ONLY");
      }
      if (await chatSessionHasNonTextUserContentWithExecutor(executor, scope, session.session_id)) {
        throw new HttpError(400, "This conversation contains attachments. Start a new conversation to send a text message.",
          "AI_STANDALONE_GUEST_CHAT_TEXT_ONLY");
      }
      await admitStandaloneGuestChatTurn(executor, admission);
    }

    const uploads = await uploadTurnChatAttachments(session.session_id, userId, content, observationScope, stagedCopyKeys);
    uploadedAttachments = [...uploads.values()];
    const storedContent = await recordTurnChatAttachmentsWithExecutor(
      executor,
      scope,
      session.session_id,
      content,
      uploads,
    );
    await insertChatItemWithExecutor(executor, scope, {
      sessionId: session.session_id,
      role: "user",
      state: "completed",
      content: storedContent,
    });

    const assistantItem = await insertChatItemWithExecutor(executor, scope, {
      sessionId: session.session_id,
      role: "assistant",
      state: "in_progress",
      content: [],
    });

    const insertedRun = await insertChatRunWithExecutor(executor, scope, {
      sessionId: session.session_id,
      assistantItemId: assistantItem.itemId,
      requestId,
      modelId: CHAT_MODEL_ID,
      reasoningEffort: CHAT_MODEL_REASONING_EFFORT,
      timezone,
      uiLocale,
      turnInput: storedContent,
      initiatingAuthIsSignedIn,
      initiatingGuestSessionId,
      browserGuestAiTrial: browserGuestTrial !== undefined,
      clientPlatform,
      clientOsName,
      clientDeviceType,
      aiConsentId: aiConsentId ?? null,
    });
    const costPolicy = await decideChatCostPolicyWithExecutor(executor, scope, timezone);
    const run = await updateChatRunPolicySnapshotWithExecutor(executor, scope, {
      runId: insertedRun.run_id,
      modelId: costPolicy.modelId,
      reasoningEffort: costPolicy.reasoningEffort,
      aiCostMode: costPolicy.mode,
      chatTurnsLast7d: costPolicy.chatTurnsLast7d,
      goodReviewDaysLast7d: costPolicy.goodReviewDaysLast7d,
    });

    await updateChatSessionRunStateWithExecutor(
      executor,
      scope,
      session.session_id,
      "running",
      run.run_id,
      new Date(),
    );
    if (standaloneFunding !== undefined) {
      await setStandaloneChatRunFundingWithExecutor(executor, run.run_id, standaloneFunding);
    }
    if (standaloneFunding === "operator") {
      await enqueueStandaloneChatRunDispatchWithExecutor(executor, scope, {
        runId: run.run_id,
        sessionId: session.session_id,
        chatRequestId: requestId,
      });
    }
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      session.session_id,
      "run_started",
    );

    readyToCommit = true;
    return {
      sessionId: session.session_id,
      runId: run.run_id,
      clientRequestId: requestId,
      runState: mapChatRunStatusToSessionRunState(run.status),
      deduplicated: false,
      shouldInvokeWorker: standaloneFunding !== "operator",
      initiatingAuthIsSignedIn: run.initiating_auth_is_signed_in,
      clientDevice: readChatRunClientDevice(run),
      browserGuestAiTrial: run.browser_guest_ai_trial === true,
    };
  }).catch(async (error: unknown) => {
    const mayHaveCommitted = readyToCommit && error instanceof DatabaseCommitOutcomeUnknownError;
    if (!mayHaveCommitted && stagedCopyKeys.size > 0) {
      try {
        await enqueueFailedChatFileCopies([...stagedCopyKeys], observationScope);
      } catch (cleanupError) {
        logOrphanedChatFileUploads(
          observationScope,
          [...stagedCopyKeys].map((s3Key) => ({ s3Key })),
          "write_failed",
          cleanupError,
        );
      }
    }
    logOrphanedChatFileUploads(
      observationScope,
      uploadedAttachments.filter((attachment) => mayHaveCommitted || !stagedCopyKeys.has(attachment.s3Key)),
      "write_failed",
      error,
    );
    throw error;
  });
}

export type ChatRunClaimMode =
  | "queued_or_stale"
  | "standalone_user_key"
  | Readonly<{
    mode: "standalone_dispatch_lease";
    lease: StandaloneChatRunDispatchLease;
  }>;

function requireLeaseForRun(
  lease: StandaloneChatRunDispatchLease,
  userId: string,
  workspaceId: string,
  runId: string,
): void {
  if (lease.runId !== runId || lease.userId !== userId || lease.workspaceId !== workspaceId) {
    throw new Error("Standalone dispatch lease does not match the run it was presented for");
  }
}

/**
 * Claims a queued (or, in `queued_or_stale` mode, stale running) chat run for worker execution and
 * rebuilds the local replay context.
 */
export async function claimChatRun(
  userId: string,
  workspaceId: string,
  runId: string,
  claimMode: ChatRunClaimMode = "queued_or_stale",
): Promise<ClaimedChatRun | null> {
  const lease = typeof claimMode === "object" ? claimMode.lease : null;
  const standalone = claimMode !== "queued_or_stale";
  if (standalone !== isStandaloneDeployment()) {
    throw new Error("Chat worker claim mode does not match the deployment");
  }
  if (lease !== null) requireLeaseForRun(lease, userId, workspaceId, runId);
  return transactionWithChatWorkerOwnerScope(userId, workspaceId, async (executor, scope) => {
    // Account and credential locks precede domain row locks, as in guest conversion.
    const queuedRun = await selectChatRunWithExecutor(executor, scope, runId);
    if (queuedRun === null) return null;
    const guestSessionId = queuedRun.initiating_guest_session_id;
    const guestCanReadInstructions = guestSessionId !== null
      && await isEligibleChatGuestInExecutor(executor, scope.userId, { sessionId: guestSessionId });

    const session = await findSessionForUpdateWithExecutor(executor, scope, queuedRun.session_id);
    if (session?.active_run_id !== runId) return null;

    const run = await selectChatRunForUpdateWithExecutor(executor, scope, runId);
    if (run === null) return null;
    if (lease !== null && !await assertStandaloneChatRunDispatchLeaseWithExecutor(executor, lease)) {
      return null;
    }

    if (run.cancel_requested_at !== null && run.status === "queued") {
      await finalizeCancelledRunWithExecutor(executor, scope, run);
      return null;
    }

    if (run.status === "running") {
      if (standalone) {
        return null;
      }
      const heartbeatAt = run.worker_heartbeat_at === null
        ? null
        : new Date(run.worker_heartbeat_at).getTime();
      if (!isChatRunHeartbeatStale(heartbeatAt, Date.now())) {
        return null;
      }
    } else if (run.status !== "queued") {
      return null;
    }

    if (standalone) {
      const expectedFunding = lease === null ? "user-key" : "operator";
      if (run.started_at !== null
        || await readStandaloneChatRunFundingWithExecutor(executor, run.run_id) !== expectedFunding) {
        return null;
      }
      if (expectedFunding === "user-key" && getStaleChatSessionRunId(session, Date.now()) === run.run_id) {
        await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
        return null;
      }
    }

    const claimedRun = requireRunRow(
      await claimChatRunRowWithExecutor(executor, scope, run.run_id) ?? undefined,
      "claim",
    );
    if (claimedRun.worker_claimed_at === null) {
      throw new Error(`Claimed chat run is missing worker_claimed_at: ${claimedRun.run_id}`);
    }
    const claimToken = claimedRun.worker_claimed_at;
    const claimedAt = new Date(claimToken);

    await updateChatSessionRunStateWithExecutor(
      executor,
      scope,
      session.session_id,
      "running",
      claimedRun.run_id,
      claimedAt,
    );

    const messages = await buildLocalMessagesForClaimedRun(executor, scope, claimedRun.session_id, claimedRun.assistant_item_id);
    const authorizedGuestInstructionsSessionId = guestCanReadInstructions
      && claimedRun.initiating_guest_session_id === guestSessionId ? guestSessionId : null;
    const customInstructions = claimedRun.initiating_auth_is_signed_in || authorizedGuestInstructionsSessionId !== null
      ? await loadWorkspaceChatInstructionsWithExecutor(executor, scope.workspaceId)
      : null;
    // The policy mode is the stable producer/worker contract across rolling
    // deployments. Resolve provider settings at claim time so the current
    // worker can execute runs prepared by the previous API version without
    // admitting retired provider model IDs into the runtime configuration.
    const runtimeConfig = getChatRuntimeConfigForCostPolicyMode(claimedRun.ai_cost_mode);

    return {
      runId: claimedRun.run_id,
      claimToken,
      sessionId: claimedRun.session_id,
      requestId: claimedRun.request_id,
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      timezone: claimedRun.timezone,
      uiLocale: claimedRun.ui_locale,
      modelId: runtimeConfig.modelId,
      reasoningEffort: runtimeConfig.reasoningEffort,
      assistantItemId: claimedRun.assistant_item_id,
      localMessages: messages,
      turnInput: claimedRun.turn_input,
      initiatingAuthIsSignedIn: claimedRun.initiating_auth_is_signed_in,
      browserGuestAiTrial: claimedRun.browser_guest_ai_trial === true,
      aiConsentId: claimedRun.ai_consent_event_id ?? null,
      initiatingGuestSessionId: claimedRun.initiating_guest_session_id,
      authorizedGuestInstructionsSessionId,
      clientPlatform: claimedRun.client_platform,
      clientOsName: claimedRun.client_os_name,
      clientDeviceType: claimedRun.client_device_type,
      customInstructions,
      diagnostics: createDiagnostics(scope, claimedRun, messages, {
        model: runtimeConfig.modelId,
        aiCostMode: claimedRun.ai_cost_mode,
        chatTurnsLast7d: claimedRun.chat_turns_last_7d,
        goodReviewDaysLast7d: claimedRun.good_review_days_last_7d,
      }),
    };
  });
}

async function buildLocalMessagesForClaimedRun(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  assistantItemId: string,
): Promise<ClaimedChatRun["localMessages"]> {
  const messages = await listChatMessagesWithExecutor(executor, scope, sessionId);

  return buildLocalChatMessages(
    messages.filter((message) => message.itemId !== assistantItemId),
  );
}

export function assertClaimedRunStillActive(
  run: ChatRunRow,
  session: ChatSessionRow,
  claimToken: ChatRunClaimToken,
  operation: string,
): void {
  if (
    run.status !== "running"
    || run.worker_claimed_at !== claimToken
    || session.status !== "running"
    || session.session_id !== run.session_id
    || session.active_run_id !== run.run_id
  ) {
    throw new ChatRunRowNotFoundError(operation);
  }
}

// A heartbeat stuck on a lock wait or a dead pooled connection fails at this bound, early enough for a
// later tick's heartbeat to land before the last landed one goes stale.
const CHAT_RUN_HEARTBEAT_DATABASE_TIMEOUT_MS = 2 * CHAT_RUN_HEARTBEAT_INTERVAL_MS;

/**
 * Refreshes worker ownership for a claimed run and reports whether cancellation
 * or ownership loss occurred.
 * The worker that loses ownership must stop mutating state immediately and must
 * not persist a terminal state, because another worker may already own the run.
 */
export async function touchClaimedChatRunHeartbeat(
  userId: string,
  workspaceId: string,
  runId: string,
  claimToken: ChatRunClaimToken,
  heartbeatAt: Date,
): Promise<ChatRunHeartbeatState> {
  const touchedRun = await transactionWithWorkspaceScopeDeadline(
    { userId, workspaceId },
    heartbeatAt.getTime() + CHAT_RUN_HEARTBEAT_DATABASE_TIMEOUT_MS,
    async (executor) => touchClaimedChatRunHeartbeatWithExecutor(
      executor,
      { userId, workspaceId },
      runId,
      claimToken,
      heartbeatAt,
    ),
  );
  if (touchedRun === null) {
    return {
      cancellationRequested: false,
      ownershipLost: true,
    };
  }

  return {
    cancellationRequested: touchedRun.cancel_requested_at !== null,
    ownershipLost: false,
  };
}

export async function reconcileInactiveClaimedChatRun(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    claimToken: ChatRunClaimToken;
    databaseDeadlineAtMs: number;
  }>,
): Promise<"user_cancelled" | "ownership_lost"> {
  const state = await transactionWithWorkspaceScopeDeadline(
    { userId, workspaceId },
    params.databaseDeadlineAtMs,
    async (executor) => getChatRunClaimStateWithExecutor(
      executor,
      { userId, workspaceId, ...params },
    ),
  );
  return state === "cancellation_requested" ? "user_cancelled" : "ownership_lost";
}

/**
 * Finalizes a claimed run as completed and clears the session's active-run pointer.
 */
export async function completeClaimedChatRun(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    assistantItemId: string;
    assistantContent: ReadonlyArray<ContentPart>;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
    composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
  }>,
  claimToken: ChatRunClaimToken,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const session = await selectSessionForUpdateWithExecutor(executor, scope, params.sessionId);
    const run = requireRunRow(
      await selectChatRunForUpdateWithExecutor(executor, scope, params.runId) ?? undefined,
      "complete",
    );
    assertClaimedRunStillActive(run, session, claimToken, "complete");

    await updateChatItemWithExecutor(executor, scope, {
      itemId: params.assistantItemId,
      content: params.assistantContent,
      state: "completed",
      assistantOpenAIItems: params.assistantOpenAIItems,
    });

    requireRunRow(
      await updateClaimedChatRunStatusWithExecutor(
        executor,
        scope,
        claimToken,
        createChatRunStatusUpdateFromRow(run, {
          status: "completed",
          finishedAt: new Date(),
          lastErrorMessage: null,
        }),
      ) ?? undefined,
      "complete",
    );

    await updateChatSessionRunStateWithExecutor(executor, scope, params.sessionId, "idle", null, null);
    await createFollowUpChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      params.sessionId,
      params.assistantItemId,
      params.composerSuggestions,
    );
  });
}

/**
 * Persists the terminal assistant state for a failed or interrupted run and finalizes the run status.
 */
export async function persistClaimedChatRunTerminalError(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    assistantItemId: string;
    assistantContent: ReadonlyArray<ContentPart>;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
    errorMessage: string;
    errorCode: ChatTerminalErrorCode | null;
    sessionState: ChatSessionRunState;
  }>,
  claimToken: ChatRunClaimToken,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const session = await selectSessionForUpdateWithExecutor(executor, scope, params.sessionId);
    const run = requireRunRow(
      await selectChatRunForUpdateWithExecutor(executor, scope, params.runId) ?? undefined,
      "fail",
    );
    assertClaimedRunStillActive(run, session, claimToken, "fail");
    const finalizedAssistantContent = finalizePendingToolCallContent(
      params.assistantContent,
      "incomplete",
      params.sessionState === "interrupted"
        ? INTERRUPTED_TOOL_CALL_OUTPUT
        : FAILED_TOOL_CALL_OUTPUT,
    );

    if (finalizedAssistantContent.length === 0) {
      await updateChatItemWithExecutor(executor, scope, {
        itemId: params.assistantItemId,
        content: [{ type: "text", text: params.errorMessage }],
        state: "error",
        assistantOpenAIItems: params.assistantOpenAIItems,
        errorCode: params.errorCode,
      });
    } else {
      await updateChatItemWithExecutor(executor, scope, {
        itemId: params.assistantItemId,
        content: finalizedAssistantContent,
        state: "completed",
        assistantOpenAIItems: params.assistantOpenAIItems,
      });
      await insertChatItemWithExecutor(executor, scope, {
        sessionId: params.sessionId,
        role: "assistant",
        state: "error",
        content: [{ type: "text", text: params.errorMessage }],
        errorCode: params.errorCode,
      });
    }

    requireRunRow(
      await updateClaimedChatRunStatusWithExecutor(
        executor,
        scope,
        claimToken,
        createChatRunStatusUpdateFromRow(run, {
          status: params.sessionState === "interrupted" ? "interrupted" : "failed",
          finishedAt: new Date(),
          lastErrorMessage: params.errorMessage,
        }),
      ) ?? undefined,
      "fail",
    );

    await updateChatSessionRunStateWithExecutor(
      executor,
      scope,
      params.sessionId,
      params.sessionState,
      null,
      null,
    );
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      params.sessionId,
      params.sessionState === "interrupted" ? "run_interrupted" : "run_failed",
    );
  });
}

/**
 * Persists the stopped assistant state for a user-cancelled run and finalizes the run status.
 */
export async function persistClaimedChatRunCancelled(
  userId: string,
  workspaceId: string,
  params: Readonly<{
    runId: string;
    sessionId: string;
    assistantItemId: string;
    assistantContent: ReadonlyArray<ContentPart>;
    assistantOpenAIItems?: ReadonlyArray<StoredOpenAIReplayItem>;
  }>,
  claimToken: ChatRunClaimToken,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const session = await selectSessionForUpdateWithExecutor(executor, scope, params.sessionId);
    const run = requireRunRow(
      await selectChatRunForUpdateWithExecutor(executor, scope, params.runId) ?? undefined,
      "cancel",
    );
    assertClaimedRunStillActive(run, session, claimToken, "cancel");

    await updateChatItemWithExecutor(executor, scope, {
      itemId: params.assistantItemId,
      content: buildUserStoppedAssistantContent(params.assistantContent),
      state: "cancelled",
      assistantOpenAIItems: params.assistantOpenAIItems,
    });

    requireRunRow(
      await updateClaimedChatRunStatusWithExecutor(
        executor,
        scope,
        claimToken,
        createChatRunStatusUpdateFromRow(run, {
          status: "cancelled",
          cancelRequestedAt: run.cancel_requested_at === null ? new Date() : undefined,
          finishedAt: new Date(),
          lastErrorMessage: STOPPED_BY_USER_TOOL_OUTPUT,
        }),
      ) ?? undefined,
      "cancel",
    );

    await updateChatSessionRunStateWithExecutor(executor, scope, params.sessionId, "idle", null, null);
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      params.sessionId,
      "run_cancelled",
    );
  });
}

async function lockSessionThenRunWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  runId: string,
): Promise<ChatRunRow | null> {
  const observedRun = await selectChatRunWithExecutor(executor, scope, runId);
  if (observedRun === null) return null;
  const session = await findSessionForUpdateWithExecutor(executor, scope, observedRun.session_id);
  return session === null ? null : selectChatRunForUpdateWithExecutor(executor, scope, runId);
}

/**
 * Marks a queued run as interrupted when worker dispatch fails before any worker can claim it. The
 * dispatch error stays in the caller's exception capture, never in the chat or on the run row.
 */
export async function markQueuedChatRunDispatchFailed(
  userId: string,
  workspaceId: string,
  runId: string,
): Promise<void> {
  return transactionWithChatWorkerOwnerScope(userId, workspaceId, async (executor, scope) => {
    const run = await lockSessionThenRunWithExecutor(executor, scope, runId);
    if (run === null || run.status !== "queued") {
      return;
    }

    await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
  });
}

/**
 * Interrupts a standalone run whose dispatch recovery found abandoned: still `queued` after its bounded
 * delivery attempts, or `running` with a stale heartbeat. The second case may have reached the provider
 * or a tool, so it ends as `interrupted` (the user can retry) and is never executed again. A run whose
 * heartbeat is fresh again, or that already ended, is left alone.
 */
export async function interruptAbandonedStandaloneChatRun(
  lease: StandaloneChatRunDispatchLease,
): Promise<Readonly<{ leaseHeld: boolean; foundStatus: ChatRunStatus | null; interrupted: boolean }>> {
  return transactionWithChatWorkerOwnerScope(lease.userId, lease.workspaceId, async (executor, scope) => {
    const run = await lockSessionThenRunWithExecutor(executor, scope, lease.runId);
    if (run === null || !await assertStandaloneChatRunDispatchLeaseWithExecutor(executor, lease)) {
      return { leaseHeld: false, foundStatus: null, interrupted: false };
    }
    if (run.status === "running") {
      const heartbeatAt = run.worker_heartbeat_at === null ? null : new Date(run.worker_heartbeat_at).getTime();
      if (!isChatRunHeartbeatStale(heartbeatAt, Date.now())) {
        return { leaseHeld: true, foundStatus: run.status, interrupted: false };
      }
    } else if (run.status !== "queued") {
      return { leaseHeld: true, foundStatus: run.status, interrupted: false };
    }

    await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
    return { leaseHeld: true, foundStatus: run.status, interrupted: true };
  });
}

/**
 * Fails a queued run the worker could not prepare for its claim, so the turn ends with `terminalError`
 * instead of staying queued until stale-run recovery interrupts it. Returns the failed run's stored
 * device, or null when it failed nothing; a run that is no longer queued belongs to whoever moved it on
 * and is left as it is.
 */
export async function failQueuedChatRun(
  userId: string,
  workspaceId: string,
  runId: string,
  terminalError: ChatTerminalError,
  dispatchLease?: StandaloneChatRunDispatchLease,
): Promise<AiChatRunClientDevice | null> {
  return transactionWithChatWorkerOwnerScope(userId, workspaceId, async (executor, scope) => {
    if (dispatchLease !== undefined && dispatchLease.runId !== runId) return null;
    const run = await lockSessionThenRunWithExecutor(executor, scope, runId);
    if (run === null || run.status !== "queued") return null;
    if (dispatchLease !== undefined && !await assertStandaloneChatRunDispatchLeaseWithExecutor(executor, dispatchLease)) {
      return null;
    }

    await updateChatItemWithExecutor(executor, scope, {
      itemId: run.assistant_item_id,
      content: [{ type: "text", text: terminalError.message }],
      state: "error",
      errorCode: terminalError.code,
    });
    await updateChatRunStatusWithExecutor(
      executor,
      scope,
      createChatRunStatusUpdateFromRow(run, {
        status: "failed",
        finishedAt: new Date(),
        lastErrorMessage: terminalError.message,
      }),
    );
    const sessionUpdated = await updateChatSessionRunStateForActiveRunWithExecutor(
      executor,
      scope,
      run.session_id,
      "idle",
      null,
      null,
      run.run_id,
    );
    if (sessionUpdated) {
      await clearActiveChatComposerSuggestionGenerationWithExecutor(
        executor,
        scope,
        run.session_id,
        "run_failed",
      );
    }
    return readChatRunClientDevice(run);
  });
}

/**
 * Interrupts a queued or running chat run when the API cannot provide an attachable live stream. The
 * reason stays in the caller's log, never in the chat or on the run row.
 */
export async function interruptPreparedChatRun(
  userId: string,
  workspaceId: string,
  runId: string,
): Promise<void> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) => {
    const scope = { userId, workspaceId };
    const run = await lockSessionThenRunWithExecutor(executor, scope, runId);
    if (run === null) {
      return;
    }

    if (run.status !== "queued" && run.status !== "running") {
      return;
    }

    await finalizeInterruptedRunWithExecutor(executor, scope, run, CHAT_RUN_INTERRUPTED_ERROR);
  });
}

/**
 * Requests cancellation for the active run of a session and returns whether the run stopped immediately.
 */
function createInactiveChatRunStopState(sessionId: string): ChatRunStopState {
  return {
    sessionId,
    stopped: false,
    stillRunning: false,
    runId: null,
  };
}

function createExpectedRunMismatchStopState(session: ChatSessionRow): ChatRunStopState {
  if (session.active_run_id !== null && session.status === "running") {
    return {
      sessionId: session.session_id,
      stopped: false,
      stillRunning: true,
      runId: session.active_run_id,
    };
  }

  return createInactiveChatRunStopState(session.session_id);
}

export async function requestChatRunCancellationWithExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  expectedRunId: string | null,
): Promise<ChatRunStopState> {
  const session = await selectSessionForUpdateWithExecutor(executor, scope, sessionId);
  if (session.active_run_id === null || session.status !== "running") {
    return createInactiveChatRunStopState(sessionId);
  }

  if (expectedRunId !== null && session.active_run_id !== expectedRunId) {
    return createExpectedRunMismatchStopState(session);
  }

  const run = await selectChatRunForUpdateWithExecutor(executor, scope, session.active_run_id);
  if (run === null) {
    await updateChatSessionRunStateWithExecutor(executor, scope, sessionId, "interrupted", null, null);
    await clearActiveChatComposerSuggestionGenerationWithExecutor(
      executor,
      scope,
      sessionId,
      "run_interrupted",
    );
    return {
      sessionId,
      stopped: true,
      stillRunning: false,
      runId: session.active_run_id,
    };
  }

  if (run.status === "queued") {
    await finalizeCancelledRunWithExecutor(executor, scope, run);
    return {
      sessionId,
      stopped: true,
      stillRunning: false,
      runId: run.run_id,
    };
  }

  if (run.status !== "running") {
    return {
      sessionId,
      stopped: false,
      stillRunning: false,
      runId: run.run_id,
    };
  }

  await updateChatRunStatusWithExecutor(
    executor,
    scope,
    createChatRunStatusUpdateFromRow(run, {
      status: "running",
      cancelRequestedAt: new Date(),
      finishedAt: null,
      lastErrorMessage: null,
    }),
  );

  return {
    sessionId,
    stopped: true,
    stillRunning: true,
    runId: run.run_id,
  };
}

export async function requestChatRunCancellation(
  userId: string,
  workspaceId: string,
  sessionId: string,
  expectedRunId: string | null,
): Promise<ChatRunStopState> {
  return transactionWithWorkspaceScope({ userId, workspaceId }, async (executor) =>
    requestChatRunCancellationWithExecutor(
      executor,
      { userId, workspaceId },
      sessionId,
      expectedRunId,
    ));
}
