import { Hono } from "hono";
import {
  createAgentConnectionCreateEnvelope,
  createAgentConnectionListEnvelope,
  createAgentConnectionRevokeEnvelope,
  createAgentWorkspaceReadyEnvelope,
  createAgentWorkspacesEnvelope,
  shouldUseAgentSetupEnvelope,
} from "../../agent/setup";
import {
  type AgentApiKeyConnection,
  createAgentApiKeyForUser,
  listAgentApiKeyConnectionsPageForUser,
  normalizeAgentApiKeyLabel,
  revokeAgentApiKeyConnectionForUser,
} from "../../agent/apiKeys";
import {
  listAuthorizedUserWorkspacesPageForSelectedWorkspace,
  listUserWorkspacesPageForSelectedWorkspace,
  renameWorkspaceForUser,
  selectWorkspaceForApiKeyConnection,
  selectWorkspaceForUser,
  type AuthorizedWorkspaceSummaryPage,
  type DeleteWorkspaceResult,
  type WorkspaceDeletePreview,
  type ResetWorkspaceProgressResult,
  type WorkspaceResetProgressPreview,
  type WorkspaceSummary,
} from "../../workspaces";
import {
  createWorkspaceForApiKeyConnectionWithObservationScope,
  createWorkspaceForUserWithObservationScope,
} from "../../workspaces/create";
import {
  deleteWorkspaceForUserWithObservationScope,
  loadWorkspaceDeletePreviewForUserWithObservationScope,
  loadWorkspaceResetProgressPreviewForUserWithObservationScope,
  resetWorkspaceProgressForUserWithObservationScope,
} from "../../workspaces/management";
import {
  recordAgentConnectionCreatedAnalytics,
  recordStudyProgressResetAnalytics,
  recordWorkspaceDeletedAnalytics,
} from "../../productAnalytics/serverFacts/decisionFacts";
import { HttpError } from "../../shared/errors";
import {
  loadRequestContextFromRequest,
  parseWorkspaceIdParam,
  requireAgentConnectionId,
  type RequestContext,
} from "../../server/requestContext";
import {
  expectNonEmptyString,
  expectRecord,
  parseJsonBody,
} from "../../server/requestParsing";
import { createBackendFailureDetails } from "../../server/logging";
import { withTransientDatabaseRetry } from "../../database/transient";
import {
  addBackendBreadcrumb,
  normalizeCaughtError,
} from "../../observability/sentry";
import { reportBackendExceptionOrBreadcrumb } from "../../observability/reporting";
import type { AppEnv } from "../../server/app";
import { createCardMaintenanceRoutes } from "./cardMaintenance";
import {
  agentApiKeyRevokePath,
  agentApiKeysPath,
  parseConnectionId,
  requireHumanManagedConnectionAccess,
} from "./connectionAccess";
import { parseCursorQueryParams } from "./cursor";
import { createWorkspaceRouteScope, getRequestContextUserId } from "./observation";

type WorkspaceRoutesOptions = Readonly<{
  allowedOrigins: ReadonlyArray<string>;
  loadRequestContextFromRequestFn?: typeof loadRequestContextFromRequest;
  createWorkspaceForApiKeyConnectionWithObservationScopeFn?: typeof createWorkspaceForApiKeyConnectionWithObservationScope;
  createWorkspaceForUserWithObservationScopeFn?: typeof createWorkspaceForUserWithObservationScope;
  withTransientDatabaseRetryFn?: typeof withTransientDatabaseRetry;
}>;

type WorkspacesPageResponse = AuthorizedWorkspaceSummaryPage;

type WorkspaceDeleteResponse = DeleteWorkspaceResult;

type WorkspaceResetProgressPreviewResponse = WorkspaceResetProgressPreview;

type WorkspaceResetProgressResponse = ResetWorkspaceProgressResult;

type AgentApiKeyConnectionsPageResponse = Readonly<{
  connections: ReadonlyArray<AgentApiKeyConnection>;
  nextCursor: string | null;
  instructions: string;
}>;

type AgentApiKeyCreateResponse = Readonly<{
  ok: true;
  apiKey: string;
  connection: AgentApiKeyConnection;
  instructions: string;
}>;

type WorkspaceCreateRouteState = Readonly<{
  requestContext: RequestContext;
  workspace: WorkspaceSummary;
}>;

export function createWorkspaceRoutes(options: WorkspaceRoutesOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const loadRequestContextFromRequestFn = options.loadRequestContextFromRequestFn ?? loadRequestContextFromRequest;
  const createWorkspaceForApiKeyConnectionWithObservationScopeFn = options.createWorkspaceForApiKeyConnectionWithObservationScopeFn
    ?? createWorkspaceForApiKeyConnectionWithObservationScope;
  const createWorkspaceForUserWithObservationScopeFn = options.createWorkspaceForUserWithObservationScopeFn
    ?? createWorkspaceForUserWithObservationScope;
  const withTransientDatabaseRetryFn = options.withTransientDatabaseRetryFn ?? withTransientDatabaseRetry;

  app.route("/", createCardMaintenanceRoutes(options.allowedOrigins, loadRequestContextFromRequestFn));

  app.get("/workspaces", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    const requestId = context.get("requestId");
    const pageInput = parseCursorQueryParams(context.req.raw);

    try {
      const result = shouldUseAgentSetupEnvelope(requestContext.transport)
        ? {
          kind: "agent" as const,
          page: await listUserWorkspacesPageForSelectedWorkspace(
            requestContext.userId, requestContext.selectedWorkspaceId, pageInput,
          ),
        }
        : {
          kind: "human" as const,
          page: await listAuthorizedUserWorkspacesPageForSelectedWorkspace(
            requestContext.userId, requestContext.selectedWorkspaceId, pageInput,
          ),
        };
      const workspacesPage = result.page;
      addBackendBreadcrumb({
        action: "workspaces_list",
        scope: createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, null, context.get("clientAppVersion"), context.get("clientPlatform")),
        details: {
          statusCode: 200,
          selectedWorkspaceId: requestContext.selectedWorkspaceId,
          workspacesCount: workspacesPage.workspaces.length,
          limit: pageInput.limit,
          hasNextCursor: workspacesPage.nextCursor !== null,
        },
      });
      if (result.kind === "agent") {
        return context.json(createAgentWorkspacesEnvelope(
          context.req.url,
          result.page.workspaces,
          result.page.nextCursor,
        ));
      }
      return context.json({
        workspaces: result.page.workspaces,
        nextCursor: result.page.nextCursor,
      } satisfies WorkspacesPageResponse);
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, null, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        selectedWorkspaceId: requestContext.selectedWorkspaceId,
        workspacesCount: null,
        limit: pageInput.limit,
        hasNextCursor: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspaces_list_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspaces_list_error", scope, details },
      );
      throw error;
    }
  });

  app.post("/workspaces", async (context) => {
    const requestId = context.get("requestId");
    let requestContext: RequestContext | null = null;
    let body: Record<string, unknown> | null = null;

    async function loadBody(): Promise<Record<string, unknown>> {
      if (body === null) {
        body = expectRecord(await parseJsonBody(context.req.raw));
      }

      return body;
    }

    try {
      const routeState = await withTransientDatabaseRetryFn(
        async (): Promise<WorkspaceCreateRouteState> => {
          const loadedContext = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
          const currentRequestContext = loadedContext.requestContext;
          requestContext = currentRequestContext;
          const loadedBody = await loadBody();
          const workspaceName = expectNonEmptyString(loadedBody.name, "name");
          const scope = createWorkspaceRouteScope(
            requestId,
            context.req.path,
            context.req.method,
            currentRequestContext.userId,
            null,
            context.get("clientAppVersion"),
            context.get("clientPlatform"),
          );
          const workspace = shouldUseAgentSetupEnvelope(currentRequestContext.transport)
            ? await createWorkspaceForApiKeyConnectionWithObservationScopeFn(
              currentRequestContext.userId,
              requireAgentConnectionId(currentRequestContext),
              { name: workspaceName, cause: "explicit" },
              scope,
            )
            : await createWorkspaceForUserWithObservationScopeFn(currentRequestContext.userId, workspaceName, scope);

          return {
            requestContext: currentRequestContext,
            workspace,
          };
        },
        () => createWorkspaceRouteScope(
          requestId,
          context.req.path,
          context.req.method,
          getRequestContextUserId(requestContext),
          null,
          context.get("clientAppVersion"),
          context.get("clientPlatform"),
        ),
      );
      addBackendBreadcrumb({
        action: "workspace_create",
        scope: createWorkspaceRouteScope(
          requestId,
          context.req.path,
          context.req.method,
          routeState.requestContext.userId,
          routeState.workspace.workspaceId,
          context.get("clientAppVersion"),
          context.get("clientPlatform"),
        ),
        details: {
          statusCode: 201,
        },
      });
      if (shouldUseAgentSetupEnvelope(routeState.requestContext.transport)) {
        return context.json(createAgentWorkspaceReadyEnvelope(context.req.url, routeState.workspace), 201);
      }
      return context.json({ workspace: routeState.workspace }, 201);
    } catch (error) {
      const scope = createWorkspaceRouteScope(
        requestId,
        context.req.path,
        context.req.method,
        getRequestContextUserId(requestContext),
        null,
        context.get("clientAppVersion"),
        context.get("clientPlatform"),
      );
      const details = {
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_create_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_create_error", scope, details },
      );
      throw error;
    }
  });

  app.post("/workspaces/:workspaceId/select", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const requestId = context.get("requestId");

    try {
      const workspace = shouldUseAgentSetupEnvelope(requestContext.transport)
        ? await selectWorkspaceForApiKeyConnection(
          requestContext.userId,
          requireAgentConnectionId(requestContext),
          workspaceId,
        )
        : await selectWorkspaceForUser(requestContext.userId, workspaceId);
      addBackendBreadcrumb({
        action: "workspace_select",
        scope: createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform")),
        details: {
          statusCode: 200,
        },
      });
      if (shouldUseAgentSetupEnvelope(requestContext.transport)) {
        return context.json(createAgentWorkspaceReadyEnvelope(context.req.url, workspace));
      }
      return context.json({ workspace });
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_select_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_select_error", scope, details },
      );
      throw error;
    }
  });

  app.post("/workspaces/:workspaceId/rename", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const requestId = context.get("requestId");
    const body = expectRecord(await parseJsonBody(context.req.raw));

    try {
      const workspaceName = expectNonEmptyString(body.name, "name");
      const workspace = await renameWorkspaceForUser(
        requestContext.userId,
        workspaceId,
        workspaceName,
        requestContext.selectedWorkspaceId,
      );
      addBackendBreadcrumb({
        action: "workspace_rename",
        scope: createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform")),
        details: {
          statusCode: 200,
        },
      });
      return context.json({ workspace });
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_rename_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_rename_error", scope, details },
      );
      throw error;
    }
  });

  app.get("/workspaces/:workspaceId/delete-preview", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const requestId = context.get("requestId");

    try {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const preview = await loadWorkspaceDeletePreviewForUserWithObservationScope(
        requestContext.userId,
        workspaceId,
        scope,
      );
      addBackendBreadcrumb({
        action: "workspace_delete_preview",
        scope,
        details: {
          statusCode: 200,
          cardsCount: preview.activeCardCount,
        },
      });
      return context.json(preview satisfies WorkspaceDeletePreview);
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        cardsCount: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_delete_preview_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_delete_preview_error", scope, details },
      );
      throw error;
    }
  });

  app.post("/workspaces/:workspaceId/delete", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const requestId = context.get("requestId");
    const body = expectRecord(await parseJsonBody(context.req.raw));

    if (typeof body.confirmationText !== "string") {
      throw new HttpError(
        400,
        "confirmationText must be a string",
        "WORKSPACE_DELETE_CONFIRMATION_INVALID",
      );
    }

    try {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const response = await deleteWorkspaceForUserWithObservationScope(
        requestContext.userId,
        workspaceId,
        body.confirmationText,
        scope,
      );
      addBackendBreadcrumb({
        action: "workspace_delete",
        scope,
        details: {
          statusCode: 200,
          deletedCardsCount: response.deletedCardsCount,
          nextWorkspaceId: response.workspace.workspaceId,
        },
      });
      // After the deleting transaction committed, so this reports a workspace the database really
      // dropped. The cards and decks it took with it report nothing of their own: a cascade is not
      // a per-entity deletion and counting it as one would drown the deliberate deletes.
      await recordWorkspaceDeletedAnalytics(requestContext.userId, workspaceId);
      return context.json(response satisfies WorkspaceDeleteResponse);
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        deletedCardsCount: null,
        nextWorkspaceId: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_delete_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_delete_error", scope, details },
      );
      throw error;
    }
  });

  app.get("/workspaces/:workspaceId/reset-progress-preview", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const requestId = context.get("requestId");

    try {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const preview = await loadWorkspaceResetProgressPreviewForUserWithObservationScope(
        requestContext.userId,
        workspaceId,
        scope,
      );
      addBackendBreadcrumb({
        action: "workspace_reset_progress_preview",
        scope,
        details: {
          statusCode: 200,
          cardsCount: preview.cardsToResetCount,
        },
      });
      return context.json(preview satisfies WorkspaceResetProgressPreviewResponse);
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        cardsCount: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_reset_progress_preview_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_reset_progress_preview_error", scope, details },
      );
      throw error;
    }
  });

  app.post("/workspaces/:workspaceId/reset-progress", async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const workspaceId = parseWorkspaceIdParam(context.req.param("workspaceId"));
    const requestId = context.get("requestId");
    const body = expectRecord(await parseJsonBody(context.req.raw));

    if (typeof body.confirmationText !== "string") {
      throw new HttpError(
        400,
        "confirmationText must be a string",
        "WORKSPACE_RESET_PROGRESS_CONFIRMATION_INVALID",
      );
    }

    try {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const response = await resetWorkspaceProgressForUserWithObservationScope(
        requestContext.userId,
        workspaceId,
        body.confirmationText,
        scope,
      );
      addBackendBreadcrumb({
        action: "workspace_reset_progress",
        scope,
        details: {
          statusCode: 200,
          cardsResetCount: response.cardsResetCount,
        },
      });
      // Only a reset that changed cards is a reset. A confirmed reset of a workspace with nothing
      // scheduled returns 0 here without writing anything, so reporting it would count
      // confirmations rather than resets.
      if (response.cardsResetCount > 0) {
        await recordStudyProgressResetAnalytics(requestContext.userId, workspaceId);
      }
      return context.json(response satisfies WorkspaceResetProgressResponse);
    } catch (error) {
      const scope = createWorkspaceRouteScope(requestId, context.req.path, context.req.method, requestContext.userId, workspaceId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        cardsResetCount: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "workspace_reset_progress_error", error: normalizeCaughtError(error), scope, details },
        { action: "workspace_reset_progress_error", scope, details },
      );
      throw error;
    }
  });

  app.get(agentApiKeysPath, async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const pageInput = parseCursorQueryParams(context.req.raw);
    const connectionsPage = await listAgentApiKeyConnectionsPageForUser(requestContext.userId, pageInput);
    return context.json({
      ...createAgentConnectionListEnvelope(connectionsPage.connections),
      nextCursor: connectionsPage.nextCursor,
    } satisfies AgentApiKeyConnectionsPageResponse);
  });

  app.post(agentApiKeysPath, async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const body = expectRecord(await parseJsonBody(context.req.raw));
    if (typeof body.label !== "string") {
      throw new HttpError(400, "label must be a string", "AGENT_API_KEY_LABEL_INVALID");
    }

    const { apiKey, connection } = await createAgentApiKeyForUser(
      requestContext.userId,
      normalizeAgentApiKeyLabel(body.label),
    );
    // After the auth.agent_api_keys row committed, so this reports a connection the person can
    // actually use. The label is theirs and never travels with the event.
    await recordAgentConnectionCreatedAnalytics(requestContext.userId, connection.connectionId);
    return context.json(
      createAgentConnectionCreateEnvelope(apiKey, connection) satisfies AgentApiKeyCreateResponse,
      201,
    );
  });

  app.post(agentApiKeyRevokePath, async (context) => {
    const { requestContext } = await loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    requireHumanManagedConnectionAccess(requestContext.transport);
    const connectionId = parseConnectionId(context.req.param("connectionId"));
    const connection = await revokeAgentApiKeyConnectionForUser(requestContext.userId, connectionId);
    return context.json(createAgentConnectionRevokeEnvelope(connection));
  });

  return app;
}
