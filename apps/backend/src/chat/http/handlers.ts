import { createBrowserGuestChatOperation, reserveNewBrowserGuestTrialOperation, resolveFundedBrowserGuestTrial } from "../../aiUsage/browserGuestTrial/admission";
import { browserGuestAiTrialQuotaCode } from "../../aiUsage/browserGuestTrial/contract";
import { isStandaloneDeployment } from "../../deployment/standalone";
import type { StandaloneChatFunding } from "../deployment";
import type { Handler } from "hono";
import { assertGuestRequestSupportsProduct } from "../../guestAuth/webPlatform";
import { assertAiConsentReceiptActive } from "../../aiConsent";
import { readAiConsentIdHeader } from "../../aiConsent/input";
import type { AppEnv } from "../../server/app";
import {
  type ChatComposerSuggestionsLocale,
  localizeInitialChatComposerSuggestions,
  type ChatComposerSuggestion,
} from "../composerSuggestions";
import { readKnownChatFileExtension } from "../attachmentPolicy";
import { getChatConfig } from "../config";
import {
  loadWorkspaceChatInstructionsForUser,
  parseChatCustomInstructionsBody,
  saveWorkspaceChatInstructionsForUser,
} from "../customInstructions";
import type {
  ChatSessionArchiveResponse,
  ChatSessionRenameResponse,
  ChatSessionsListResponse,
  ChatStopResponse,
} from "../contract";
import { writeCloudWatchRecord } from "../../observability/cloudWatch";
import {
  captureBackendWarningWithFingerprint,
  createBackendObservationScope,
  getBackendSentryConfig,
  getBackendTraceCarrier,
  startBackendSpan,
} from "../../observability/sentry";
import {
  readProductAnalyticsClientDeviceType,
  readProductAnalyticsClientOsName,
  readProductAnalyticsClientPlatform,
} from "../../productAnalytics/catalog";
import {
  aiLimitReachedCode,
  guestAiLimitReachedCode,
  reportDeferredAiUsageAllowanceResolutionFailure,
  type AiUsageAllowance,
} from "../../aiUsage";
import type { AccountKind } from "../../billing/limits";
import { resolveAccountKindForTransport } from "../../billing/snapshot";
import { parseOptionalWorkspaceIdParam, parseWorkspaceIdParam } from "../../server/requestContext";
import {
  expectRecord,
  parseJsonBody,
  parseJsonBodyWithByteLimit,
} from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import {
  chatMaximumStartRunRequestBytes,
  chatRequestTooLargeCode,
  chatRequestTooLargeMessage,
  encodeChatSessionsCursor,
  parseChatFileUploadRequestBody,
  parseChatPageQuery,
  parseChatRequestBody,
  parseChatSessionIdPathParam,
  parseChatSessionsListQuery,
  parseNewChatRequestBody,
  parseOptionalSessionIdQuery,
  parseRenameChatSessionRequestBody,
  parseStopChatRequestBody,
} from "./contract";
import {
  loadAccountBoundChatRequestContext,
  loadSupportedRequestContext,
  readChatGuestCredential,
  type ChatRouteDependencies,
} from "./dependencies";
import {
  assertRunningSnapshotInvariant,
  buildConversationEnvelopeWithActiveRun,
  buildPaginatedConversationEnvelopeWithActiveRun,
  buildStartConversationEnvelope,
} from "./envelopes";
import { mapStoreError } from "./errors";
import { readChatResumeDiagnosticsHeaders } from "./diagnostics";
import type {
  ChatRunStopState,
  PreparedChatRun,
} from "../runs";
import {
  ChatSessionNotFoundError,
  type ChatSessionSnapshot,
} from "../store";
import { readUserOpenAIApiKeyHeader } from "../userOpenAIApiKey";

type ChatNewResponse = Readonly<{
  ok: true;
  sessionId: string;
  composerSuggestions: ReadonlyArray<ChatComposerSuggestion>;
  chatConfig: ReturnType<typeof getChatConfig>;
  customInstructions: string | null;
}>;

function buildChatNewResponse(
  snapshot: ChatSessionSnapshot,
  uiLocale: ChatComposerSuggestionsLocale | undefined,
): ChatNewResponse {
  return {
    ok: true,
    sessionId: snapshot.sessionId,
    composerSuggestions: localizeInitialChatComposerSuggestions(
      snapshot.composerSuggestions,
      uiLocale,
    ),
    chatConfig: getChatConfig(),
    customInstructions: snapshot.customInstructions,
  };
}

export function createGetChatHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadAccountBoundChatRequestContext(
      context.req.raw,
      dependencies,
    );
    const explicitWorkspaceId = parseOptionalWorkspaceIdParam(context.req.query("workspaceId") ?? undefined);
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, explicitWorkspaceId);
    const sessionId = parseOptionalSessionIdQuery(context.req.query("sessionId") ?? undefined);
    const pageQuery = parseChatPageQuery(
      context.req.query("limit") ?? undefined,
      context.req.query("before") ?? undefined,
    );
    const resumeDiagnostics = readChatResumeDiagnosticsHeaders(context.req.raw);
    const requestId = context.get("requestId") ?? null;
    const traceContext = getBackendTraceCarrier();

    if (pageQuery !== null) {
      try {
        const result = await dependencies.getRecoveredPaginatedSessionFn(
          requestContext.userId,
          workspaceId,
          sessionId,
          pageQuery.limit,
          pageQuery.beforeCursor,
          readChatGuestCredential(requestContext),
        );
        return context.json(await buildPaginatedConversationEnvelopeWithActiveRun(
          result,
          requestContext.userId,
          workspaceId,
          requestId,
          traceContext,
          dependencies.createChatLiveStreamEnvelopeFn,
          context.req.raw,
          resumeDiagnostics,
        ));
      } catch (error) {
        return mapStoreError(error);
      }
    }

    try {
      const session = await dependencies.getRecoveredChatSessionFn(
        requestContext.userId,
        workspaceId,
        sessionId,
        readChatGuestCredential(requestContext),
      );
      assertRunningSnapshotInvariant(
        context.req.raw,
        resumeDiagnostics,
        requestId,
        session,
        requestContext.userId,
        workspaceId,
      );
      return context.json(await buildConversationEnvelopeWithActiveRun(
        session,
        requestContext.userId,
        workspaceId,
        requestId,
        traceContext,
        dependencies.createChatLiveStreamEnvelopeFn,
        context.req.raw,
        resumeDiagnostics,
      ));
    } catch (error) {
      return mapStoreError(error);
    }
  };
}

/**
 * What resolving the caller's AI allowance produced, kept rather than acted on. A failed resolution is
 * carried instead of thrown because whether it may end this request depends on something only
 * `prepareChatRun` knows: whether this POST is a new turn or a replay of one already persisted.
 */
type AiUsageAllowanceOutcome =
  | Readonly<{ allowance: AiUsageAllowance; error?: undefined }>
  | Readonly<{ allowance?: undefined; error: unknown }>;

async function resolveAiUsageAllowanceOutcome(
  resolveAiUsageAllowanceForEnforcementFn: ChatRouteDependencies["resolveAiUsageAllowanceForEnforcementFn"],
  userId: string,
  accountKind: AccountKind,
  now: Date,
): Promise<AiUsageAllowanceOutcome> {
  try {
    return { allowance: await resolveAiUsageAllowanceForEnforcementFn(userId, accountKind, now) };
  } catch (error) {
    // Reported here rather than where the outcome is read, because one reader discards it: a replay is
    // admitted on the run that already exists, correctly and without an allowance, so this is the only
    // place that records that billing was unreadable for this request whichever way it ends.
    reportDeferredAiUsageAllowanceResolutionFailure(userId, accountKind, error);
    return { error };
  }
}

export function createPostChatHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadAccountBoundChatRequestContext(
      context.req.raw,
      dependencies,
    );
    const userOpenAIApiKey = readUserOpenAIApiKeyHeader(context.req.raw);
    const standaloneFunding: StandaloneChatFunding | undefined = isStandaloneDeployment()
      ? (userOpenAIApiKey === null ? "operator" : "user-key")
      : undefined;
    assertGuestRequestSupportsProduct(requestContext);
    const browserGuestTrial = standaloneFunding === undefined
      ? resolveFundedBrowserGuestTrial(requestContext, userOpenAIApiKey !== null)
      : undefined;
    const aiConsentId = readAiConsentIdHeader(context.req.raw);
    await assertAiConsentReceiptActive(requestContext.userId, aiConsentId);
    const rawBody = await parseJsonBodyWithByteLimit(
      context.req.raw,
      chatMaximumStartRunRequestBytes,
      chatRequestTooLargeMessage,
      chatRequestTooLargeCode,
    );
    const body = parseChatRequestBody(rawBody);
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, body.workspaceId);
    const resumeDiagnostics = readChatResumeDiagnosticsHeaders(context.req.raw);
    const requestId = context.get("requestId") ?? null;
    const traceContext = getBackendTraceCarrier();
    context.header("X-Chat-Request-Id", body.clientRequestId);

    // Resolved before the run transaction opens, because resolving reads the billing tables and can
    // refresh the derived entitlement snapshot in a transaction of its own, which must not run inside the
    // one that persists the turn. Its outcome is captured rather than acted on: a caller the
    // fallback tier caps has no allowance to compare when that read fails, and answering that failure
    // here would break a replay of a turn already persisted - the case a database incident makes likely,
    // because the first POST died of the same thing. Both the refusal and the deferred failure are raised
    // inside the closure below, which `prepareChatRun` reaches only past its deduplication check.
    //
    // One clock for both halves: the tier this resolves and the month the refusal counts must not come
    // from different UTC months when a turn starts on the boundary.
    const aiUsageNow = new Date();
    const standaloneGuest = standaloneFunding !== undefined && requestContext.transport === "guest";
    const aiUsageAllowanceOutcome = standaloneGuest ? null : await resolveAiUsageAllowanceOutcome(
      dependencies.resolveAiUsageAllowanceForEnforcementFn,
      requestContext.userId,
      resolveAccountKindForTransport(requestContext.transport),
      aiUsageNow,
    );

    let preparedRun: PreparedChatRun;
    try {
      preparedRun = await startBackendSpan("chat.prepare_run", "app.chat", () => dependencies.prepareChatRunFn(
        requestContext.userId,
        workspaceId,
        body.sessionId,
        body.content,
        body.clientRequestId,
        body.timezone,
        // Released clients at 1.5.0 and older still omit uiLocale, so keep the
        // null fallback until the minimum supported first-party AI client
        // version is greater than 1.5.0.
        body.uiLocale ?? null,
        requestContext.transport === "bearer" || requestContext.transport === "session",
        readProductAnalyticsClientPlatform(context.get("clientPlatform") ?? null),
        readProductAnalyticsClientOsName(context.get("clientOsName") ?? null),
        readProductAnalyticsClientDeviceType(context.get("clientDeviceType") ?? null),
        async (executor, sessionId) => {
          if (browserGuestTrial !== undefined) {
            await reserveNewBrowserGuestTrialOperation(executor, browserGuestTrial,
              createBrowserGuestChatOperation(sessionId, body.clientRequestId));
            return;
          }
          if (userOpenAIApiKey !== null) {
            return;
          }

          if (aiUsageAllowanceOutcome === null) {
            throw new Error("Standalone guest allowance belongs to chat run admission");
          }
          if (aiUsageAllowanceOutcome.allowance === undefined) {
            throw aiUsageAllowanceOutcome.error;
          }

          await dependencies.assertAiUsageAllowanceNotReachedFn(
            aiUsageAllowanceOutcome.allowance,
            requestContext.userId,
            aiUsageNow,
          );
        },
        aiConsentId,
        browserGuestTrial,
        readChatGuestCredential(requestContext),
        standaloneFunding,
        body.allowNonCurrentSession,
      ));
    } catch (error) {
      const browserGuestQuota = error instanceof HttpError && error.code === browserGuestAiTrialQuotaCode
        ? error.details?.browserGuestAiTrial
        : undefined;
      if (
        browserGuestQuota?.feature === "chat"
        && browserGuestQuota.scope === "shared"
        && browserGuestQuota.resetsAt !== null
      ) {
        const { resetsAt } = browserGuestQuota;
        const action = "browser_guest_chat_shared_daily_limit_reached";
        try {
          const sentryConfig = getBackendSentryConfig(process.env);
          // A first-seen alert only fires once per issue, across environments.
          captureBackendWarningWithFingerprint({
            action,
            message: "The shared daily browser guest chat allowance refused a message.",
            scope: createBackendObservationScope(
              "backend-api", null, context.req.path, context.req.method, null, null, null, null, null, null, null,
            ),
            details: { resetsAt },
          }, [action, resetsAt, ...(sentryConfig.enabled ? [sentryConfig.environment] : [])]);
        } catch {
          // A reporting failure must not replace the quota refusal.
        }
      }

      // Recorded here, outside the run transaction, and before the refusal reaches the client unchanged.
      // The cap raises either code only on a resolved allowance that has a limit, which is what narrows
      // the outcome below; the emission never throws.
      const allowance = aiUsageAllowanceOutcome?.allowance;
      if (
        error instanceof HttpError
        && (error.code === aiLimitReachedCode || error.code === guestAiLimitReachedCode)
        && allowance !== undefined
        && allowance.monthlyMessages !== null
      ) {
        await dependencies.recordAiLimitReachedAnalyticsFn(
          requestContext.userId,
          workspaceId,
          body.sessionId ?? null,
          body.clientRequestId,
          {
            subjectUserId: requestContext.subjectUserId,
            guestSessionId: requestContext.guestSessionId,
          },
          requestContext.guestPlatform,
          {
            tier: allowance.tier,
            accountKind: allowance.accountKind,
            limit: allowance.monthlyMessages,
          },
        );
      }

      return mapStoreError(error);
    }

    if (browserGuestTrial !== undefined && preparedRun.shouldInvokeWorker && preparedRun.browserGuestAiTrial !== true) {
      throw new HttpError(409,
        "This queued AI turn was admitted with your own key. Retry with that key or start a new turn.",
        "BROWSER_GUEST_AI_TRIAL_RUN_NOT_ADMITTED");
    }

    // The turn is committed once prepareChatRunFn returns, so the analytics write belongs here
    // rather than inside it: dispatching the worker first keeps the analytics write off the path
    // to generation, and `finally` still reports the turn the user did send when the dispatch
    // itself fails. The emission never throws. It does still precede this POST response, which is
    // an accepted residual: the container freezes after the response and this runtime has no
    // post-response hook.
    try {
      if (preparedRun.shouldInvokeWorker) {
        await startBackendSpan("chat.worker.invoke", "faas.invoke", () => dependencies.invokeChatWorkerFn({
          runId: preparedRun.runId,
          userId: requestContext.userId,
          workspaceId,
          routeRequestId: requestId,
          chatRequestId: body.clientRequestId,
          sessionId: preparedRun.sessionId,
          initiatingAuthIsSignedIn: preparedRun.initiatingAuthIsSignedIn,
          ...(browserGuestTrial === undefined ? {} : { browserGuestSessionId: browserGuestTrial.guestSessionId }),
          userOpenAIApiKey,
        }));
      }
    } finally {
      await dependencies.recordAiMessageSentAnalyticsFn(
        requestContext.userId,
        workspaceId,
        preparedRun.runId,
        {
          subjectUserId: requestContext.subjectUserId,
          guestSessionId: requestContext.guestSessionId,
        },
        preparedRun.clientDevice,
      );
    }

    // Outside the run transaction and after the dispatch, because a signal that refuses nothing must not
    // hold the session lock, delay generation, or fail the turn: it never rejects. A replay was reported
    // when it was first admitted.
    if (!preparedRun.deduplicated && aiUsageAllowanceOutcome?.allowance !== undefined) {
      await dependencies.reportHeavyAiUsageWeightedTokensFn(
        aiUsageAllowanceOutcome.allowance,
        requestContext.userId,
        aiUsageNow,
      );
    }

    try {
      const session = await dependencies.getRecoveredChatSessionFn(
        requestContext.userId,
        workspaceId,
        preparedRun.sessionId,
        readChatGuestCredential(requestContext),
      );

      return context.json(await buildStartConversationEnvelope({
        preparedRun,
        session,
        userId: requestContext.userId,
        workspaceId,
        requestId,
        traceContext,
        createChatLiveStreamEnvelopeFn: dependencies.createChatLiveStreamEnvelopeFn,
        interruptPreparedChatRunFn: dependencies.interruptPreparedChatRunFn,
        request: context.req.raw,
        diagnostics: resumeDiagnostics,
      }));
    } catch (error) {
      return mapStoreError(error);
    }
  };
}

/** Signs one attachment upload that a later `POST /chat` names in an `upload` part; see `chatFiles/uploads.ts`. */
export function createPostChatFileUploadHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadAccountBoundChatRequestContext(
      context.req.raw,
      dependencies,
    );
    const body = parseChatFileUploadRequestBody(await parseJsonBody(context.req.raw));

    const scope = createBackendObservationScope(
      "backend-api",
      context.get("requestId") ?? null,
      "/chat/files/uploads",
      "POST",
      null,
      null,
      null,
      null,
      null,
      null,
      readProductAnalyticsClientPlatform(context.get("clientPlatform") ?? null),
    );
    const details = {
      sizeBytes: body.sizeBytes,
      fileExtension: readKnownChatFileExtension(body.fileName),
    };
    try {
      const upload = await dependencies.createChatFileUploadFn(
        requestContext.userId,
        body.fileName,
        body.mediaType,
        body.sizeBytes,
      );
      writeCloudWatchRecord({
        action: "chat_file_upload_target",
        scope,
        details: { ...details, outcome: "signed" },
      }, "breadcrumb");
      return context.json(upload);
    } catch (error) {
      writeCloudWatchRecord({
        action: "chat_file_upload_target",
        scope,
        details: { ...details, outcome: "failed", errorCode: error instanceof HttpError ? error.code : null },
      }, "breadcrumb");
      throw error;
    }
  };
}

export function createPostChatNewHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadAccountBoundChatRequestContext(
      context.req.raw,
      dependencies,
    );
    const body = parseNewChatRequestBody(await parseJsonBody(context.req.raw));
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, body.workspaceId);

    const guestCredential = readChatGuestCredential(requestContext);
    const respondWithSession = (snapshot: ChatSessionSnapshot): Response => context.json(
      buildChatNewResponse(snapshot, body.uiLocale),
    );

    // Preferred modern flow: clients send an explicit client-generated
    // sessionId. First-party AI clients newer than 1.5.0 already follow that flow.
    // When an explicit id is present, this route is idempotent: create exactly
    // that session if it does not exist yet, otherwise return the existing
    // session unchanged. The omitted-sessionId path below stays temporarily
    // for released clients at 1.5.0 and older and should be removed in a future
    // legacy chat cleanup.
    if (body.sessionId !== undefined) {
      let existingSessionId: string | null;
      try {
        existingSessionId = await dependencies.getChatSessionIdFn(
          requestContext.userId,
          workspaceId,
          body.sessionId,
        );
      } catch (error) {
        return mapStoreError(error);
      }

      if (existingSessionId === null) {
        try {
          const createdSessionId = await dependencies.createFreshChatSessionFn(
            requestContext.userId,
            workspaceId,
            body.sessionId,
            body.uiLocale ?? null,
          );
          const createdSnapshot = await dependencies.getRecoveredChatSessionSnapshotFn(
            requestContext.userId,
            workspaceId,
            createdSessionId,
            guestCredential,
          );

          return respondWithSession(createdSnapshot);
        } catch (error) {
          return mapStoreError(error);
        }
      }

      try {
        const existingSnapshot = await dependencies.getRecoveredChatSessionSnapshotFn(
          requestContext.userId,
          workspaceId,
          existingSessionId,
          guestCredential,
        );

        return respondWithSession(existingSnapshot);
      } catch (error) {
        return mapStoreError(error);
      }
    }

    let snapshot: ChatSessionSnapshot;
    try {
      snapshot = await dependencies.getRecoveredChatSessionSnapshotFn(
        requestContext.userId,
        workspaceId,
        body.sessionId,
        guestCredential,
      );
    } catch (error) {
      return mapStoreError(error);
    }

    if (snapshot.messages.length === 0 && snapshot.runState === "idle") {
      return respondWithSession(snapshot);
    }

    let newSnapshot: ChatSessionSnapshot;
    try {
      const newSessionId = await dependencies.rolloverToFreshChatSessionFn(
        requestContext.userId,
        workspaceId,
        snapshot.sessionId,
        body.uiLocale ?? null,
      );
      newSnapshot = await dependencies.getRecoveredChatSessionSnapshotFn(
        requestContext.userId,
        workspaceId,
        newSessionId,
        guestCredential,
      );
    } catch (error) {
      return mapStoreError(error);
    }

    return respondWithSession(newSnapshot);
  };
}

export function createPostChatStopHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadSupportedRequestContext(
      context.req.raw,
      dependencies,
    );
    const body = parseStopChatRequestBody(await parseJsonBody(context.req.raw));
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, body.workspaceId);

    let sessionId: string | null;
    try {
      sessionId = await dependencies.getChatSessionIdFn(
        requestContext.userId,
        workspaceId,
        body.sessionId,
      );
    } catch (error) {
      return mapStoreError(error);
    }

    if (sessionId === null) {
      return mapStoreError(new ChatSessionNotFoundError(body.sessionId));
    }

    const stopState: ChatRunStopState = await dependencies.requestChatRunCancellationFn(
      requestContext.userId,
      workspaceId,
      sessionId,
      body.runId ?? null,
    );

    return context.json({
      sessionId: stopState.sessionId,
      // First-party AI clients newer than 1.5.0 no longer depend on these
      // duplicate legacy stop-response fields. Keep returning them temporarily
      // for released clients at 1.5.0 and older and remove them in a future
      // legacy chat cleanup.
      conversationScopeId: stopState.sessionId,
      runId: stopState.runId,
      stopped: stopState.stopped,
      stillRunning: stopState.stillRunning,
    } satisfies ChatStopResponse);
  };
}

export function createGetChatSessionsHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadSupportedRequestContext(
      context.req.raw,
      dependencies,
    );
    const explicitWorkspaceId = parseOptionalWorkspaceIdParam(context.req.query("workspaceId") ?? undefined);
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, explicitWorkspaceId);
    const listQuery = parseChatSessionsListQuery(
      context.req.query("limit") ?? undefined,
      context.req.query("cursor") ?? undefined,
      context.req.query("q") ?? undefined,
    );

    const page = await dependencies.listChatSessionHistoryFn(
      requestContext.userId,
      workspaceId,
      listQuery.limit,
      listQuery.cursor,
      listQuery.searchText,
    );

    return context.json({
      sessions: page.sessions,
      nextCursor: page.nextCursor === null ? null : encodeChatSessionsCursor(page.nextCursor),
    } satisfies ChatSessionsListResponse);
  };
}

export function createPostChatSessionRenameHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadSupportedRequestContext(
      context.req.raw,
      dependencies,
    );
    const sessionId = parseChatSessionIdPathParam(context.req.param("sessionId"));
    const body = parseRenameChatSessionRequestBody(await parseJsonBody(context.req.raw));
    const explicitWorkspaceId = parseOptionalWorkspaceIdParam(context.req.query("workspaceId") ?? undefined);
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, explicitWorkspaceId);

    try {
      const summary = await dependencies.renameChatSessionFn(
        requestContext.userId,
        workspaceId,
        sessionId,
        body.title,
      );
      return context.json(summary satisfies ChatSessionRenameResponse);
    } catch (error) {
      return mapStoreError(error);
    }
  };
}

export function createPostChatSessionArchiveHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadSupportedRequestContext(
      context.req.raw,
      dependencies,
    );
    const sessionId = parseChatSessionIdPathParam(context.req.param("sessionId"));
    const explicitWorkspaceId = parseOptionalWorkspaceIdParam(context.req.query("workspaceId") ?? undefined);
    const workspaceId = await dependencies.resolveAccessibleChatWorkspaceIdFn(requestContext, explicitWorkspaceId);

    try {
      const archivedSession = await dependencies.archiveChatSessionFn(
        requestContext.userId,
        workspaceId,
        sessionId,
      );
      return context.json(archivedSession satisfies ChatSessionArchiveResponse);
    } catch (error) {
      return mapStoreError(error);
    }
  };
}

export function createGetWorkspaceChatInstructionsHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadAccountBoundChatRequestContext(context.req.raw, dependencies);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    return context.json(await loadWorkspaceChatInstructionsForUser(
      requestContext.userId, workspaceId, readChatGuestCredential(requestContext),
    ));
  };
}

// Online-only, with no outbox or synced entity: the chat needs the network anyway, and a new synced
// entity_type would break shipped clients that pull it.
export function createPostWorkspaceChatInstructionsHandler(dependencies: ChatRouteDependencies): Handler<AppEnv> {
  return async (context) => {
    const requestContext = await loadAccountBoundChatRequestContext(context.req.raw, dependencies);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const customInstructions = parseChatCustomInstructionsBody(expectRecord(await parseJsonBody(context.req.raw)));
    return context.json(await saveWorkspaceChatInstructionsForUser(
      requestContext.userId,
      workspaceId,
      customInstructions,
      readChatGuestCredential(requestContext),
    ));
  };
}
