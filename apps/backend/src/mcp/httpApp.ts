/**
 * The MCP Hono app on mcp.<domain>, served by the Lambda entrypoint
 * (../entrypoints/lambda-mcp.ts) and the self-hosted backend (../entrypoints/standalone.ts).
 *
 * Serves the OAuth Protected Resource Metadata (PRM) document, a Bearer 401
 * challenge, and the Streamable HTTP `/mcp` transport that exposes the tool
 * registry's MCP tools. Every `/mcp` request must carry an OAuth Bearer access token,
 * which resolves to a connection (user + selected workspace) before the MCP
 * server runs.
 *
 * The canonical MCP resource is `https://mcp.<domain>/mcp` (no `/v1` stage
 * prefix), and the authorization server lives on `https://auth.<domain>`.
 *
 * The same API optionally answers on one more public host, `MCP_ALTERNATE_HOST`.
 * The OAuth identifiers are therefore per-host: which host serves a request, and
 * what that means for the tokens it accepts, is `./hosts`. All hosts share the
 * authorization server and implementation metadata.
 *
 * Routes are mounted at both `/` and `/v1`, mirroring the auth app
 * (apps/auth/src/app.ts): custom-domain traffic on `mcp.<domain>` arrives
 * without a stage prefix, while the raw execute-api invoke URL delivers the
 * `/v1` stage name in the request path.
 */
import { type Context, Hono } from "hono";
import type { ApiGatewayRequestContext, ApiGatewayRequestContextV2, LambdaContext } from "hono/aws-lambda";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { MAX_BATCH_SIZE } from "@modelcontextprotocol/sdk/server/requestBody.js";
import {
  CancelledNotificationSchema,
  isJSONRPCNotification,
  isJSONRPCRequest,
  type JSONRPCRequest,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getAuthConfig } from "../auth/config";
import { authenticateMcpBearerToken } from "../auth/mcpTokens";
import { createMcpServer, getMcpServerInfo, type McpRequestTelemetryChannel } from "./server";
import type { McpToolOutcome } from "../observability/sentry/events/operations";
import { classifyAgentRequest } from "../productAnalytics/agentClient";
import { runWithAgentToolCallBatch } from "../productAnalytics/serverFacts/agentToolCalls";
import { handleModernMcpRequest, usesModernMcpTransport, type ModernMcpAdapter } from "./modernTransport";
import { nativeImageUploadAdapter } from "./nativeImageUpload";
import { MAX_MCP_REQUEST_BODY_BYTES } from "./requestLimits";
import {
  inspectMcpRequestBody,
  inspectMcpToolAttempts,
  normalizeMcpTelemetryValue,
  runWithMcpRequestId,
} from "./requestTelemetry";
import { HttpError } from "../shared/errors";
import { logMcpRequestEvent } from "../server/logging";
import { getHttpErrorResponseHeaders } from "../server/httpErrorResponseHeaders";
import { isStandaloneDeployment } from "../deployment/standalone";
import { getPublicAppOriginForGeneratedLinks, parsePublicOrigin } from "../shared/publicUrls";
import { getMcpBaseDomain } from "./config";
import {
  buildMcpProtectedResourceMetadata,
  getAllowedMcpHosts,
  getMcpAuthorizationServerUrl,
  getMcpResourceUrl,
  resolveMcpHost,
} from "./hosts";
import { buildMcpBearerChallenge, extractBearerToken } from "./bearerChallenge";
import {
  captureBackendException,
  createBackendObservationScope,
  normalizeCaughtError,
} from "../observability/sentry";
import { hasReportedBackendException } from "../observability/reporting";
import type { UploadMediaRequestTiming } from "../aiTools/toolRegistry/uploadMedia";
import { directImageIngestionResponseMarginMs } from "../server/mediaRequests/directImageIngestionRequestTiming";

const supportedScopes = ["flashcards"] as const;
const mcpGatewayTimeoutMs = 29_000;

/**
 * Per-request context, mirroring apps/backend/src/server/app.ts: one request id
 * is generated per request and read back by `app.onError`, so every response
 * and every observation of the same request carries the same id.
 */
type McpAppEnv = {
  Bindings: {
    requestContext?: ApiGatewayRequestContext | ApiGatewayRequestContextV2;
    lambdaContext?: LambdaContext;
  };
  Variables: {
    requestId: string;
    mediaRequestTiming: UploadMediaRequestTiming;
  };
};

function getMediaRequestTiming(context: Context<McpAppEnv>, enteredAtMs: number): UploadMediaRequestTiming {
  const gateway = context.env?.requestContext;
  const lambda = context.env?.lambdaContext;
  const ingressAtMs = gateway !== undefined && "requestTimeEpoch" in gateway
    ? gateway.requestTimeEpoch
    : gateway?.timeEpoch;
  const gatewayDeadlineAtMs = typeof ingressAtMs === "number" && Number.isSafeInteger(ingressAtMs) && ingressAtMs > 0
    ? ingressAtMs + mcpGatewayTimeoutMs
    : lambda === undefined ? enteredAtMs + mcpGatewayTimeoutMs : enteredAtMs;
  const getRemainingInvocationTimeMs = lambda === undefined
    ? () => enteredAtMs + mcpGatewayTimeoutMs - Date.now()
    : () => lambda.getRemainingTimeInMillis();
  return {
    deadlineAtMs: Math.min(
      enteredAtMs + mcpGatewayTimeoutMs,
      gatewayDeadlineAtMs,
      enteredAtMs + getRemainingInvocationTimeMs(),
    ) - directImageIngestionResponseMarginMs,
    getRemainingInvocationTimeMs,
  };
}

/**
 * The optional second public MCP host this deployment also answers as, set by
 * the MCP gateway only when both alternate context values are configured
 * (infra/aws/lib/mcp-alternate-host.ts). Unset everywhere else, which leaves the
 * primary host as the only accepted host.
 */
function getAlternateMcpHost(): string | null {
  if (isStandaloneDeployment()) return null;
  const alternateHost = process.env.MCP_ALTERNATE_HOST;
  if (alternateHost === undefined || alternateHost.trim() === "") {
    return null;
  }

  return alternateHost.trim();
}

function getRequestMcpHost(c: Context, baseDomain: string): string {
  return resolveMcpHost(c.req.header("host"), baseDomain, getAlternateMcpHost());
}

function requireMcpAvailable(): void {
  if (isStandaloneDeployment() && getAuthConfig().mode === "guest") {
    throw new HttpError(403, "MCP is unavailable in guest-only mode.", "MCP_UNAVAILABLE");
  }
}

function getWebsiteUrl(baseDomain: string): string {
  const configuredValue = process.env.PUBLIC_SITE_BASE_URL;
  if (configuredValue !== undefined && configuredValue !== "") {
    return parsePublicOrigin(configuredValue, "PUBLIC_SITE_BASE_URL");
  }
  if (isStandaloneDeployment()) {
    return getPublicAppOriginForGeneratedLinks();
  }

  return parsePublicOrigin(`https://${baseDomain}`, "PUBLIC_SITE_BASE_URL");
}

function buildProtectedResourceMetadata(
  mcpHost: string,
  baseDomain: string,
): Record<string, unknown> {
  return buildMcpProtectedResourceMetadata(
    mcpHost,
    getMcpAuthorizationServerUrl(baseDomain),
    supportedScopes,
  );
}

function buildBearerChallenge(c: Context, mcpHost: string): Response {
  const challenge = buildMcpBearerChallenge(mcpHost);
  return c.json(challenge.body, challenge.statusCode, { "WWW-Authenticate": challenge.wwwAuthenticate });
}

/**
 * Character length of the response body, measured without disturbing the
 * response the client receives. Limit the measurement to buffered JSON.
 */
async function measureResponseBodyChars(response: Response): Promise<number | null> {
  if (response.body === null) {
    return 0;
  }

  const contentType = response.headers.get("content-type");
  if (contentType === null || contentType.toLowerCase().includes("application/json") === false) {
    return null;
  }

  return (await response.clone().text()).length;
}

/**
 * `measureResponseBodyChars` with its own failure boundary, and `null` when the
 * branch produced no response at all. A clone or a body read that rejects costs
 * this one field of one record, never the record itself, which is why the
 * emitter below resolves the size here before it decides to emit.
 */
async function resolveResponseBodyChars(response: Response | null): Promise<number | null> {
  if (response === null) {
    return null;
  }

  try {
    return await measureResponseBodyChars(response);
  } catch {
    return null;
  }
}

/**
 * The authenticated connection (user + selected workspace) a `/mcp` request
 * runs under, resolved from the request's OAuth Bearer token.
 */
type McpBearerAuthenticator = typeof authenticateMcpBearerToken;
type AuthenticatedMcpConnection = Awaited<ReturnType<McpBearerAuthenticator>>;

type McpRequestRecordInput = Readonly<{
  request: Request;
  connection: AuthenticatedMcpConnection;
  requestId: string;
  startedAtMs: number;
  statusCode: number;
  response: Response | null;
  agentToolCallId: string | null;
  toolCalls: ReadonlyArray<McpToolOutcome>;
  unexecutedToolCount: number;
  toolName: string | null;
  toolExecuted: boolean | null;
  toolCallArguments: string | null;
  toolIsError: boolean | null;
  toolErrorCode: string | null;
}>;

/**
 * Emits the one `mcp_request` record of an authenticated `/mcp` request. Every
 * branch of the route below that answers an authenticated client calls this
 * exactly once -- the transport response, the transport fault, and the non-POST
 * rejection alike -- so the record count is the authenticated request count.
 * The unauthenticated branches (no token, rejected token, auth-layer failure)
 * emit nothing: they have no connection, and this record is about traffic that
 * reached the resource.
 *
 * Reading the response body and writing the record are purely observational, so
 * both are fenced, in two phases that keep the invariant above unconditional.
 * Phase one resolves the field values: every step that can fail -- today only
 * the response body measurement -- carries its own boundary and degrades to
 * `null`, so a value we could not resolve costs its field and not the record.
 * Phase two is the emit, and nothing awaited, optional, or computed for a field
 * sits inside it: once phase one has run, the record is written. Its fence
 * exists only so writing the record can neither fail a request that was already
 * answered, nor escape into a caller's catch and produce a second record for
 * one request.
 */
async function emitMcpRequestRecord(input: McpRequestRecordInput): Promise<void> {
  // Phase one: resolve the field values. The duration is taken before the body
  // is measured, so it stays the time spent serving the request rather than the
  // time spent observing it.
  const durationMs = Date.now() - input.startedAtMs;
  const responseChars = await resolveResponseBodyChars(input.response);
  const record = {
    requestId: input.requestId,
    httpMethod: input.request.method,
    userId: input.connection.userId,
    workspaceId: input.connection.selectedWorkspaceId,
    connectionId: input.connection.connectionId,
    caller: normalizeMcpTelemetryValue(input.request.headers.get("user-agent")),
    protocolVersion: normalizeMcpTelemetryValue(
      input.request.headers.get("mcp-protocol-version"),
    ),
    jsonRpcMethod: normalizeMcpTelemetryValue(input.request.headers.get("mcp-method")),
    agentToolCallId: input.agentToolCallId,
    toolCalls: input.toolCalls,
    unexecutedToolCount: input.unexecutedToolCount,
    toolName: input.toolName,
    toolExecuted: input.toolExecuted,
    toolCallArguments: input.toolCallArguments,
    toolIsError: input.toolIsError,
    toolErrorCode: input.toolErrorCode,
    statusCode: input.statusCode,
    durationMs,
    responseChars,
  };

  // Phase two: emit the resolved record.
  try {
    logMcpRequestEvent(record);
  } catch {
    // Observability must not change the response the client receives.
  }
}

// The legacy SDK registers all request IDs before dispatch. It suppresses a cancelled
// handler's reply but still waits for it to finish the JSON response.
function omitCancelledLegacyRequests(body: unknown): unknown {
  if (!Array.isArray(body) || body.length > MAX_BATCH_SIZE) return body;

  const cancelled = new Map<RequestId, JSONRPCRequest | undefined>();
  for (const message of body) {
    if (message?.method !== "notifications/cancelled" || !isJSONRPCNotification(message)) continue;
    const parsed = CancelledNotificationSchema.safeParse(message);
    // The SDK ignores cancellation of 0 and "".
    if (parsed.success && parsed.data.params.requestId) cancelled.set(parsed.data.params.requestId, undefined);
  }
  if (cancelled.size === 0) return body;

  // Unknown methods reply immediately, and a reused ID still gets a sibling's reply.
  for (const message of body) {
    if (!cancelled.has(message?.id) || !isJSONRPCRequest(message)) continue;
    if (cancelled.get(message.id) !== undefined || !["ping", "tools/list", "tools/call"].includes(message.method)) {
      cancelled.delete(message.id);
    } else {
      cancelled.set(message.id, message);
    }
  }
  const omitted = new Set(cancelled.values());
  return body.filter((message) => !omitted.has(message));
}

async function handleMcpTransportRequest(
  request: Request,
  connection: AuthenticatedMcpConnection,
  baseDomain: string,
  requestId: string,
  startedAtMs: number,
  mediaRequestTiming: UploadMediaRequestTiming,
  adapter: ModernMcpAdapter | undefined,
): Promise<Response> {
  const caller = normalizeMcpTelemetryValue(request.headers.get("user-agent"));
  const parsedBody = await inspectMcpRequestBody(request);
  const attempts = inspectMcpToolAttempts(parsedBody);
  const headerToolName = parsedBody === undefined || attempts.count > 0
    ? normalizeMcpTelemetryValue(request.headers.get("mcp-name"))
    : null;
  const pending: Array<Promise<unknown>> = [];
  const toolOutcomes: Array<McpToolOutcome> = [];
  let toolCallArguments: string | null = null;
  const telemetry: McpRequestTelemetryChannel = {
    caller,
    identity: caller === "nibomo-mcp-smoke/1"
      ? undefined
      : classifyAgentRequest(request.headers, connection.registeredClient),
    recordInvokedTool: (_toolName, args, completion) => {
      pending.push(completion);
      if (attempts.count === 1) toolCallArguments = args;
    },
    recordToolOutcome: (outcome) => { toolOutcomes.push(outcome); },
  };
  const emitRequestRecord = (statusCode: number, response: Response | null): Promise<void> => {
    const multiple = attempts.count > 1 || pending.length > 1;
    const single = multiple ? undefined : toolOutcomes[0];
    const toolName = multiple ? null : single?.toolName ?? attempts.name ?? headerToolName;
    const observedTool = attempts.count > 0 || toolName !== null || pending.length > 0;
    return emitMcpRequestRecord({
      request,
      connection,
      requestId,
      startedAtMs,
      statusCode,
      response,
      agentToolCallId: single?.agentToolCallId ?? null,
      toolCalls: multiple ? toolOutcomes : [],
      unexecutedToolCount: Math.max(0, attempts.count - pending.length),
      toolName,
      toolExecuted: observedTool ? pending.length > 0 : null,
      toolCallArguments: multiple ? null : toolCallArguments,
      toolIsError: single?.toolIsError ?? null,
      toolErrorCode: single?.toolErrorCode ?? null,
    });
  };

  try {
    const websiteUrl = getWebsiteUrl(baseDomain);
    const iconOrigin = isStandaloneDeployment() ? getPublicAppOriginForGeneratedLinks() : websiteUrl;
    const iconUrl = `${iconOrigin}/icon.svg`;
    const mediaRequest = { ...mediaRequestTiming, signal: request.signal };
    const dispatch = async (): Promise<Response> => {
      if (usesModernMcpTransport(request, parsedBody)) {
        return handleModernMcpRequest(
          request,
          parsedBody,
          getAllowedMcpHosts(baseDomain, getAlternateMcpHost()),
          getMcpServerInfo(websiteUrl, iconUrl),
          connection,
          telemetry,
          mediaRequest,
          adapter,
          (error) => reportMcpRequestFailure(error, requestId, request.method, 500),
        );
      }

      const server = createMcpServer(connection, websiteUrl, iconUrl, telemetry, mediaRequest);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: MAX_MCP_REQUEST_BODY_BYTES,
        enableDnsRebindingProtection: true,
        allowedHosts: [...getAllowedMcpHosts(baseDomain, getAlternateMcpHost())],
      });
      try {
        await server.connect(transport);
        return await transport.handleRequest(request, { parsedBody: omitCancelledLegacyRequests(parsedBody) });
      } finally {
        await transport.close();
        await server.close();
      }
    };
    const response = await runWithMcpRequestId(requestId, () =>
      runWithAgentToolCallBatch(mediaRequestTiming.deadlineAtMs, async () => {
        try {
          return await dispatch();
        } finally {
          // A disconnect or reused JSON-RPC id can end the transport before a sibling handler.
          await Promise.allSettled(pending);
        }
      }));
    // The transport builds its own Response rather than one built through the
    // Hono context, so the middleware's request id is carried over onto it.
    response.headers.set("X-Request-Id", requestId);
    await emitRequestRecord(response.status, response);

    return response;
  } catch (error) {
    // A transport-layer fault produces no response here; app.onError below turns
    // it into the client-facing status this records.
    await emitRequestRecord(error instanceof HttpError ? error.statusCode : 500, null);

    throw error;
  }
}

function buildMcpRoutes(
  app: Hono<McpAppEnv>,
  authenticateMcpBearerToken: McpBearerAuthenticator,
  adapter: ModernMcpAdapter | undefined,
): Hono<McpAppEnv> {
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/.well-known/openai-apps-challenge", (c) => {
    // This public ownership proof belongs only to the Nibomo submission, never to self-hosters.
    const verificationHost = "mcp.nibomo.com";
    const requestHost = c.req.header("host")?.toLowerCase();
    const allowedHosts = getAllowedMcpHosts(getMcpBaseDomain(), getAlternateMcpHost());
    if (requestHost !== verificationHost || !allowedHosts.includes(verificationHost)) {
      return c.notFound();
    }
    return c.text("y6BqD7-KrszllIQHROBAyp4dNbif44LcpJWK21K4agw");
  });
  app.get("/robots.txt", (c) =>
    c.body("User-agent: *\nDisallow:\n", 200, {
      "Content-Type": "text/plain; charset=utf-8",
    }),
  );

  // Serve PRM at both the RFC 9728 path-aware location (`/mcp` suffix, used by
  // spec-current clients) and the legacy path-less location (older clients).
  // Both return the same document, whose `resource` names the configured host
  // the request arrived on: https://mcp.<domain>/mcp on the primary host, and
  // the alternate host's own identifier there.
  const protectedResourceMetadata = (c: Context) => {
    requireMcpAvailable();
    const baseDomain = getMcpBaseDomain();
    return c.json(buildProtectedResourceMetadata(getRequestMcpHost(c, baseDomain), baseDomain));
  };

  app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceMetadata);
  app.get("/.well-known/oauth-protected-resource", protectedResourceMetadata);

  app.all("/mcp", async (c) => {
    requireMcpAvailable();
    const baseDomain = getMcpBaseDomain();
    // Both the challenge and the expected token audience are the host this
    // request arrived on, so an OAuth token is accepted only on the host whose
    // resource identifier it carries.
    const mcpHost = getRequestMcpHost(c, baseDomain);
    const authorization = c.req.header("authorization");
    const token = authorization === undefined ? null : extractBearerToken(authorization);
    // The dispatcher answers most of these itself; see lambda-mcp-dispatcher.ts.
    if (token === null) {
      return buildBearerChallenge(c, mcpHost);
    }

    let connection: AuthenticatedMcpConnection;
    try {
      connection = await authenticateMcpBearerToken(token, getMcpResourceUrl(mcpHost));
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 401) {
        return buildBearerChallenge(c, mcpHost);
      }

      throw error;
    }

    const requestId = c.get("requestId");
    // One clock for both branches below, started where the request is known to
    // be authenticated, so `durationMs` measures the same thing on every record.
    const startedAtMs = Date.now();

    // Stateless JSON mode only services request/response POSTs. A GET would make
    // the transport open a never-ending SSE stream that the buffered Lambda then
    // closes empty, and DELETE has no session to terminate, so reject non-POST
    // methods cleanly instead of routing them into the transport.
    if (c.req.method !== "POST") {
      const response = c.json(
        {
          error: "method_not_allowed",
          error_description: "The MCP resource only accepts POST in stateless JSON mode.",
        },
        405,
        { Allow: "POST" },
      );
      // MCP revisions 2025-03-26 through 2025-11-25 let a client open the
      // standalone notification stream with `GET /mcp`, so a client that keeps
      // attempting it and accepting the rejection is ordinary authenticated
      // traffic here, and exactly the client-compatibility signal this record
      // exists to surface. Emitted from the route because the transport helper
      // never sees these requests, and awaited before returning so one
      // authenticated request still means exactly one record.
      await emitMcpRequestRecord({
        request: c.req.raw,
        connection,
        requestId,
        startedAtMs,
        statusCode: 405,
        response,
        agentToolCallId: null,
        toolCalls: [],
        unexecutedToolCount: 0,
        toolName: null,
        toolExecuted: null,
        toolCallArguments: null,
        toolIsError: null,
        toolErrorCode: null,
      });

      return response;
    }

    return handleMcpTransportRequest(
      c.req.raw,
      connection,
      baseDomain,
      requestId,
      startedAtMs,
      c.get("mediaRequestTiming"),
      adapter,
    );
  });

  return app;
}

function reportMcpRequestFailure(error: unknown, requestId: string, method: string, statusCode: number): void {
  if (statusCode < 500) return;

  const normalizedError = normalizeCaughtError(error);
  if (hasReportedBackendException(normalizedError)) return;

  captureBackendException({
    action: "request_failed",
    error: normalizedError,
    scope: createBackendObservationScope(
      "backend-api",
      requestId,
      "mcp",
      method,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ),
    details: {
      statusCode,
      code: error instanceof HttpError ? (error.code ?? "INTERNAL_ERROR") : "INTERNAL_ERROR",
      message: normalizedError.message,
      validationIssues: [],
    },
  });
}

export function createMcpApp(adapter?: ModernMcpAdapter): Hono<McpAppEnv> {
  return createMcpAppWithAuthenticator(authenticateMcpBearerToken, adapter ?? nativeImageUploadAdapter);
}

export function createMcpAppWithAuthenticator(
  authenticate: McpBearerAuthenticator,
  adapter: ModernMcpAdapter | undefined,
): Hono<McpAppEnv> {
  const app = new Hono<McpAppEnv>();
  // Mirrors the HTTP surface (apps/backend/src/server/app.ts): the request id is
  // generated and put on the response before any handler runs, so it survives
  // onto the error responses `app.onError` builds below and not only onto the
  // successful transport response.
  app.use("*", async (context, next) => {
    context.set("mediaRequestTiming", getMediaRequestTiming(context, Date.now()));
    const requestId = crypto.randomUUID();
    context.set("requestId", requestId);
    context.header("X-Request-Id", requestId);
    await next();
  });
  // Mount at `/` (custom domain root) and `/v1` (execute-api stage path).
  app.route("/", buildMcpRoutes(new Hono<McpAppEnv>(), authenticate, adapter));
  app.route("/", buildMcpRoutes(new Hono<McpAppEnv>().basePath("/v1"), authenticate, adapter));

  // Mirror the HTTP agent surface (apps/backend/src/server/app.ts `app.onError`):
  // errors that escape the tool try/catch -- transport-layer faults
  // (`server.connect`, `transport.handleRequest`, `transport.close`) and any
  // non-401 error rethrown from the `/mcp` auth catch -- are captured to Sentry,
  // dedup-guarded, instead of falling through to Hono's default unreported 500.
  // An HttpError preserves its real statusCode/code and the same Retry-After
  // header the HTTP surface emits (getHttpErrorResponseHeaders), so a transient
  // 503 SERVICE_UNAVAILABLE from the auth-layer DB boundary surfaces as a
  // retryable signal rather than an opaque 500, and a future 4xx HttpError keeps
  // its real status. Any non-HttpError/unknown failure collapses to a generic
  // sanitized 500 (no driver/stack internals). The 401 Bearer challenge and
  // tool-layer error handling are unchanged.
  app.onError((error, context) => {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;
    reportMcpRequestFailure(error, context.get("requestId"), context.req.method, statusCode);

    if (error instanceof HttpError) {
      context.status(error.statusCode as ContentfulStatusCode);
      for (const [name, value] of getHttpErrorResponseHeaders(error)) {
        context.header(name, value);
      }
      return context.json({ error: error.message, code: error.code ?? "INTERNAL_ERROR" });
    }

    return context.json({ error: "Internal Server Error", code: "INTERNAL_ERROR" }, 500);
  });

  return app;
}
