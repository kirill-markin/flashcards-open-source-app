import type { BrowserGuestTrialContext } from "../../aiUsage/browserGuestTrial/policy";
import { acquireBrowserGuestTrialLifecycleInExecutor } from "../../aiUsage/browserGuestTrial/repository";
import {
  logOrphanedChatFileUploads,
  recordTurnChatAttachmentsWithExecutor,
  uploadTurnChatAttachments,
  type UploadedChatAttachment,
} from "../../chatFiles";
import { enqueueFailedChatFileCopies } from "../../chatFiles/cleanup";
import {
  transactionWithWorkspaceScope,
  type DatabaseExecutor,
  type WorkspaceDatabaseScope,
} from "../../database";
import { DatabaseCommitOutcomeUnknownError } from "../../database/transient";
import { isStandaloneDeployment } from "../../deployment/standalone";
import {
  addBackendBreadcrumb,
  createBackendObservationScope,
} from "../../observability/sentry";
import type {
  ProductAnalyticsClientReportablePlatform,
  ProductAnalyticsDeviceType,
  ProductAnalyticsOsName,
} from "../../productAnalytics/catalog";
import { HttpError } from "../../shared/errors";
import type { ChatComposerSuggestionsLocale } from "../composerSuggestions";
import { CHAT_MODEL_ID, CHAT_MODEL_REASONING_EFFORT } from "../config";
import { decideChatCostPolicyWithExecutor } from "../costPolicy";
import { isEligibleChatGuestInExecutor, type ChatGuestCredential } from "../customInstructions";
import { assertStandaloneChatTurnAdmissible, type StandaloneChatFunding } from "../deployment";
import { ChatSessionNotCurrentError } from "../errors";
import { assertPersonalOpenAIKeyAllowed } from "../openai/client";
import { admitStandaloneGuestChatTurn, requireStandaloneGuestChatAdmission } from "../standaloneAllowance";
import {
  ChatSessionConflictError,
  clearActiveChatComposerSuggestionGenerationWithExecutor,
  getLatestChatSessionIdWithExecutor,
  insertChatItemWithExecutor,
  lockHistoryChatSessionWithExecutor,
  resolveLatestOrCreateChatSessionWithExecutor,
  resolveRequestedOrCreateChatSessionWithExecutor,
  updateChatSessionRunStateWithExecutor,
} from "../store";
import { chatSessionHasNonTextUserContentWithExecutor } from "../store/repository";
import type { UnconvertedContentPart } from "../types";
import { recoverStaleRunWithExecutor } from "./finalization";
import {
  insertChatRunWithExecutor,
  mapChatRunStatusToSessionRunState,
  readChatRunClientDevice,
  selectChatRunBySessionRequestWithExecutor,
  selectSessionForUpdateWithExecutor,
  updateChatRunPolicySnapshotWithExecutor,
} from "./repository";
import {
  enqueueStandaloneChatRunDispatchWithExecutor,
  readStandaloneChatRunFundingWithExecutor,
  setStandaloneChatRunFundingWithExecutor,
} from "./standaloneDispatch";
import type { PreparedChatRun } from "./types";

async function assertCurrentChatSessionWithExecutor(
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
  allowNonCurrentSession?: boolean,
): Promise<PreparedChatRun> {
  if (allowNonCurrentSession === true && requestedSessionId === undefined) {
    throw new Error("Preparing a non-current chat run requires an explicit session ID");
  }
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
      : allowNonCurrentSession === true
        ? await lockHistoryChatSessionWithExecutor(executor, scope, requestedSessionId)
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
    if (allowNonCurrentSession !== true) {
      await assertCurrentChatSessionWithExecutor(executor, scope, session.session_id, requestId);
    }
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
