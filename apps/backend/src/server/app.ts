import { cors } from "hono/cors";
import { Hono } from "hono";
import type { Context } from "hono";
import { routePath } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  AuthError,
  authVerificationTemporarilyUnavailableCode,
} from "../auth";
import {
  createAgentApiKeyErrorEnvelope,
  isAgentApiKeyAuthorizationHeader,
} from "../agent/envelope";
import {
  createAgentRemediationInstructions,
  GUEST_AGENT_AUTH_UNAVAILABLE,
} from "../aiTools/toolContract/remediationInstructions";
import { getAuthConfig } from "../auth/config";
import {
  createPublicHttpErrorDetails,
  createPublicHttpErrorMessage,
  HttpError,
  type PublicHttpErrorDetails,
} from "../shared/errors";
import { createChatRoutes } from "../routes/chat";
import { createChatLiveRoutes } from "../routes/chatLive";
import { isStandaloneDeployment } from "../deployment/standalone";
import { createAiConsentRoutes } from "../routes/aiConsent";
import { createChatTranscriptionsRoutes } from "../routes/chatTranscriptions";
import { createAgentRoutes } from "../routes/agent";
import { createCardsRoutes } from "../routes/cards";
import { createFeedbackRoutes } from "../routes/feedback";
import { appleNotificationPath, createAppleBillingRoutes } from "../routes/appleBilling";
import { createGoogleBillingRoutes } from "../routes/googleBilling";
import { createStripeBillingRoutes, isStripeWebhookRequest } from "../routes/stripeBilling";
import { createRegionalPricingRoutes, regionalOfferPath } from "../routes/regionalPricing";
import { googleNotificationPath } from "../billing/google/notifications";
import { createGlobalSnapshotRoutes, publicGlobalMetricsPaths } from "../routes/globalSnapshot";
import { createMediaAssetsRoutes } from "../routes/mediaAssets";
import { createProductAnalyticsRoutes } from "../routes/productAnalytics";
import { analyticsVisitorPath, createAnalyticsVisitorRoutes } from "../routes/analyticsVisitor";
import {
  anonymousAnalyticsEventPath,
  createAnonymousAnalyticsRoutes,
  legacyCatalogInstallAnalyticsEventPath,
} from "../routes/anonymousAnalytics";
import { createWorkspacePackageRoutes } from "../routes/workspacePackages";
import { createSyncRoutes } from "../routes/sync/index";
import { createSystemRoutes } from "../routes/system";
import { createAdminRoutes } from "../routes/admin";
import { createCatalogAdminRoutes } from "../routes/catalog/admin";
import { createCatalogAdminImageIngestionRoutes } from "../routes/catalog/adminImageIngestion";
import { createCatalogPublicRoutes } from "../routes/catalog/public";
import { createCatalogInstallRoutes } from "../routes/catalog/install";
import { createBrowserGuestAuthRoutes } from "../guestAuth/browser/routes";
import { createGuestAuthRoutes } from "../routes/guestAuth";
import { agentApiKeyRevokePath, agentApiKeysPath } from "../routes/workspaces/connectionAccess";
import { createWorkspaceRoutes } from "../routes/workspaces/index";
import {
  createAgentConnectionManagementErrorEnvelope,
} from "../agent/setup";
import { logRequestError } from "./logging";
import { getAllowedOrigins } from "./requestContext";
import {
  getConfiguredAnonymousAnalyticsCorsOrigins,
  getConfiguredPublicAuthOrigins,
  getConfiguredPublicCatalogCorsOrigins,
  getConfiguredPublicSiteOrigins,
  validatePublicUrlConfiguration,
} from "../shared/publicUrls";
import {
  captureBackendException,
  continueBackendTrace,
  createBackendObservationScope,
  normalizeCaughtError,
} from "../observability/sentry";
import { hasReportedBackendException } from "../observability/reporting";
import { getHttpErrorResponseHeaders } from "./httpErrorResponseHeaders";
import {
  browserCorsAllowHeaders,
  browserCorsExposeHeaders,
  browserCorsPreflightMaxAgeSeconds,
} from "./browserCors";
import type { AppEnv } from "./appEnv";

export { getHttpErrorResponseHeaders } from "./httpErrorResponseHeaders";
export type { AppEnv } from "./appEnv";

const globalSnapshotCorsAllowHeaders = [
  "content-type",
  "authorization",
  "sentry-trace",
  "baggage",
] as const;
const publicCatalogCorsAllowHeaders = [
  "content-type",
  "sentry-trace",
  "baggage",
  "x-client-platform",
  "x-client-version",
] as const;
const publicCatalogCorsExposeHeaders = [
  "cache-control",
  "content-length",
  "content-type",
  "x-request-id",
  "retry-after",
] as const;
const localPublicCatalogOrigins = [
  "http://localhost:3000",
] as const;
const localAnonymousAnalyticsOrigins = [
  "http://localhost:3000",
  "http://localhost:8081",
  "http://localhost:4321",
] as const;

export function getRouteMountPaths(basePath: string): ReadonlyArray<string> {
  if (basePath === "") {
    return ["/", "/v1"];
  }

  return [basePath];
}

export function createPublicHttpErrorBody(error: HttpError, requestId: string): Readonly<{
  error: string;
  requestId: string;
  code: string | null;
  details?: PublicHttpErrorDetails;
}> {
  const publicDetails = createPublicHttpErrorDetails(error.details);
  return {
    error: createPublicHttpErrorMessage(error),
    requestId,
    code: error.code,
    ...(publicDetails === null ? {} : { details: publicDetails }),
  };
}

function isAgentConnectionManagementPath(pathname: string): boolean {
  return pathname.endsWith("/agent-api-keys") || pathname.includes("/agent-api-keys/");
}

export function createAgentInstructions(
  code: string | null,
  statusCode: number,
  requestUrl: string,
): string {
  return createAgentRemediationInstructions(code, statusCode, { surface: "rest", requestUrl });
}

function applyHttpErrorResponseHeaders(
  context: Context<AppEnv>,
  error: HttpError,
): void {
  for (const [name, value] of getHttpErrorResponseHeaders(error)) {
    context.header(name, value);
  }
}

function createAgentConnectionManagementInstructions(code: string | null, statusCode: number): string {
  switch (code) {
    case "AUTH_UNAUTHORIZED":
      return "Sign in with a human browser or mobile session, then retry the connection management request.";
    case "AGENT_API_KEY_HUMAN_SESSION_REQUIRED":
      return "Manage long-lived bot connections from a human browser or mobile session, not from an ApiKey-authenticated bot.";
    case "AGENT_API_KEY_NOT_FOUND":
      return "Reload the connection list with GET /v1/agent-api-keys, then retry revoke with a current connectionId.";
    case "AGENT_API_KEY_ID_REQUIRED":
    case "AGENT_API_KEY_ID_INVALID":
      return "Provide a non-empty connectionId in the request URL, then retry the request.";
  }

  if (statusCode >= 500) {
    return "Retry the same request once. If it fails again, treat it as a server-side error and use requestId when debugging.";
  }

  if (statusCode >= 400) {
    return "Fix the request using the reported error details, then retry the same request.";
  }

  return "Refresh the settings screen and try again.";
}

function shouldCaptureRequestFailureException(error: unknown): boolean {
  if (error instanceof AuthError) {
    return false;
  }

  if (error instanceof HttpError) {
    if (error.code === authVerificationTemporarilyUnavailableCode) {
      return false;
    }

    if (error.code === "CHAT_LIVE_RESUME_CONTRACT_VIOLATION") {
      return false;
    }

    return error.statusCode >= 500;
  }

  return true;
}

function isPublicCatalogPath(path: string): boolean {
  if (/^\/(?:v1\/)?catalog\/package-versions\/[^/]+\/install-context\/?$/u.test(path)) {
    return false;
  }

  return path === "/catalog"
    || path.startsWith("/catalog/")
    || path === "/v1/catalog"
    || path.startsWith("/v1/catalog/");
}

// The root mount's catch-all must let the versioned mount handle its public preflights.
const publicGlobalMetricsRequestPaths: ReadonlySet<string> = new Set(
  publicGlobalMetricsPaths.flatMap((path) => [path, `/v1${path}`]),
);

// Both mounts of the credential-free collector, on both base paths the API is served under. The
// paths come from the route module so this predicate cannot name a path the collector does not
// answer, or miss one it does.
const anonymousAnalyticsPaths: ReadonlySet<string> = new Set(
  [anonymousAnalyticsEventPath, legacyCatalogInstallAnalyticsEventPath].flatMap(
    (path) => [path, `/v1${path}`],
  ),
);

function isAnonymousAnalyticsPath(path: string): boolean {
  return anonymousAnalyticsPaths.has(path);
}

// Both mounts of the visitor identity route, on both base paths the API is served under, named the
// way the anonymous collector names its own.
const analyticsVisitorPaths: ReadonlySet<string> = new Set(
  [analyticsVisitorPath, `/v1${analyticsVisitorPath}`],
);

function isAnalyticsVisitorPath(path: string): boolean {
  return analyticsVisitorPaths.has(path);
}

function isRegionalOfferPath(path: string): boolean {
  return [regionalOfferPath, `/v1${regionalOfferPath}`].some(
    (candidate) => path === candidate || path === `${candidate}/`,
  );
}

function getPublicCatalogCorsOrigin(origin: string): string | null {
  if (origin === "") {
    return null;
  }

  const allowedOrigins = [
    ...getConfiguredPublicCatalogCorsOrigins(),
    ...localPublicCatalogOrigins,
  ];
  return allowedOrigins.includes(origin) ? origin : null;
}

function getAnonymousAnalyticsCorsOrigin(
  origin: string,
  allowedOrigins: ReadonlyArray<string>,
): string | null {
  if (origin === "") {
    return null;
  }

  return allowedOrigins.includes(origin) ? origin : null;
}

function createMountedApp(
  basePath: string,
  allowedOrigins: Array<string>,
  browserGuestSessionCreationPath: string,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>({ strict: false }).basePath(basePath);
  const routeBasePath = basePath === "/" ? "" : basePath;
  const agentRoutePrefix = `${routeBasePath}/agent/`;
  const agentKeyManagementRoutes = [
    `${routeBasePath}${agentApiKeysPath}`,
    `${routeBasePath}${agentApiKeyRevokePath}`,
  ];
  const anonymousAnalyticsAllowedOrigins = [
    ...getConfiguredAnonymousAnalyticsCorsOrigins(),
    ...localAnonymousAnalyticsOrigins,
  ];
  const regionalOfferAllowedOrigins = [
    ...getConfiguredPublicCatalogCorsOrigins(),
    ...localAnonymousAnalyticsOrigins,
  ];
  const regionalOfferCorsMiddleware = cors({
    origin: (origin) => getAnonymousAnalyticsCorsOrigin(origin, regionalOfferAllowedOrigins),
    allowMethods: ["GET", "OPTIONS"],
    allowHeaders: ["content-type", "sentry-trace", "baggage"],
    exposeHeaders: ["cache-control", "content-type", "x-request-id", "retry-after"],
    maxAge: browserCorsPreflightMaxAgeSeconds,
  });
  const publicCatalogCorsMiddleware = cors({
    origin: (origin) => getPublicCatalogCorsOrigin(origin),
    allowMethods: ["GET", "OPTIONS"],
    allowHeaders: [...publicCatalogCorsAllowHeaders],
    exposeHeaders: [...publicCatalogCorsExposeHeaders],
    maxAge: browserCorsPreflightMaxAgeSeconds,
  });
  const anonymousAnalyticsCorsMiddleware = cors({
    origin: (origin) => getAnonymousAnalyticsCorsOrigin(
      origin,
      anonymousAnalyticsAllowedOrigins,
    ),
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["content-type", "sentry-trace", "baggage"],
    exposeHeaders: ["content-type", "x-request-id", "retry-after"],
    maxAge: browserCorsPreflightMaxAgeSeconds,
  });
  // The marketing site reaches this one credentialed route and nothing else. The shared list stays
  // as it is: it governs every other browser route, and the site has no business on those. The route
  // guard in ../routes/analyticsVisitor.ts is built with this same list, so the refusal and the
  // response headers cannot disagree.
  //
  // Being on the list is necessary and not sufficient. `enforceAllowedBrowserOrigin` refuses a
  // request the browser marked `Sec-Fetch-Site: cross-site` before it consults any allowlist
  // (../auth/requestSecurity.ts), so the site obtains an identity only through the API host that
  // shares its registrable domain — `api.nibomo.com` for a site on `nibomo.com`. The same call to
  // the legacy API host is cross-site and still answers 403, allowlisted or not.
  const analyticsVisitorAllowedOrigins = [
    ...allowedOrigins,
    ...getConfiguredPublicSiteOrigins(),
  ];
  const analyticsVisitorCorsMiddleware = cors({
    origin: analyticsVisitorAllowedOrigins,
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: [...browserCorsAllowHeaders],
    exposeHeaders: [...browserCorsExposeHeaders],
    credentials: true,
    maxAge: browserCorsPreflightMaxAgeSeconds,
  });
  const browserCorsMiddleware = cors({
    origin: allowedOrigins,
    allowMethods: ["GET", "POST", "PATCH", "PUT", "OPTIONS"],
    allowHeaders: [...browserCorsAllowHeaders],
    exposeHeaders: [...browserCorsExposeHeaders],
    credentials: true,
    maxAge: browserCorsPreflightMaxAgeSeconds,
  });
  app.use("*", async (context, next) => {
    const requestId = crypto.randomUUID();
    context.set("requestId", requestId);
    context.set("clientAppVersion", context.req.header("x-client-version") ?? null);
    context.set("clientPlatform", context.req.header("x-client-platform") ?? null);
    context.set("clientOsName", context.req.header("x-client-os-name") ?? null);
    context.set("clientDeviceType", context.req.header("x-client-device-type") ?? null);
    context.header("X-Request-Id", requestId);
    await next();
  });
  app.use("*", async (context, next) => {
    const sentryTrace = context.req.header("sentry-trace") || null;
    const baggage = context.req.header("baggage") || null;
    const traceCarrier = sentryTrace === null && baggage === null
      ? null
      : { sentryTrace, baggage };
    await continueBackendTrace(traceCarrier, async () => {
      await next();
    });
  });
  app.use("*", async (context, next) => {
    if (isRegionalOfferPath(context.req.path)) {
      context.header("Cache-Control", "no-store");
      context.header("CDN-Cache-Control", "no-store");
      return regionalOfferCorsMiddleware(context, next);
    }

    if (isPublicCatalogPath(context.req.path)) {
      return publicCatalogCorsMiddleware(context, next);
    }

    if (isAnonymousAnalyticsPath(context.req.path)) {
      return anonymousAnalyticsCorsMiddleware(context, next);
    }

    await next();
  });
  for (const path of publicGlobalMetricsPaths) {
    app.use(path, cors({
      origin: "*",
      allowMethods: ["GET", "OPTIONS"],
      allowHeaders: [...globalSnapshotCorsAllowHeaders],
      exposeHeaders: ["retry-after"],
      maxAge: browserCorsPreflightMaxAgeSeconds,
    }));
  }
  app.use("*", async (context, next) => {
    if (
      isPublicCatalogPath(context.req.path)
      || isRegionalOfferPath(context.req.path)
      || isAnonymousAnalyticsPath(context.req.path)
      || (context.req.method === "OPTIONS" && publicGlobalMetricsRequestPaths.has(context.req.path))
      || (context.req.method === "POST"
        && [appleNotificationPath, `/v1${appleNotificationPath}`].includes(context.req.path))
      || (context.req.method === "POST"
        && [googleNotificationPath, `/v1${googleNotificationPath}`].includes(context.req.path))
      || isStripeWebhookRequest(context.req.method, context.req.path)
    ) {
      await next();
      return;
    }

    if (isAnalyticsVisitorPath(context.req.path)) {
      return analyticsVisitorCorsMiddleware(context, next);
    }

    return browserCorsMiddleware(context, next);
  });

  app.onError((error, context) => {
    if (isRegionalOfferPath(context.req.path)) {
      context.header("Cache-Control", "no-store");
      context.header("CDN-Cache-Control", "no-store");
    }
    const requestId = context.get("requestId");
    logRequestError(requestId, context.req.path, context.req.method, error);
    const normalizedError = normalizeCaughtError(error);
    if (
      hasReportedBackendException(normalizedError) === false
      && shouldCaptureRequestFailureException(error)
    ) {
      captureBackendException({
        action: "request_failed",
        error: normalizedError,
        scope: createBackendObservationScope(
          "backend-api",
          requestId,
          context.req.path,
          context.req.method,
          null,
          null,
          null,
          null,
          null,
          context.get("clientAppVersion"),
          context.get("clientPlatform"),
        ),
        details: {
          statusCode: error instanceof HttpError ? error.statusCode : 500,
          code: error instanceof HttpError ? error.code : "INTERNAL_ERROR",
          message: error instanceof Error ? error.message : String(error),
          validationIssues: error instanceof HttpError
            ? (error.details?.validationIssues ?? []).map((issue) => ({
              path: issue.path,
              code: issue.code,
            }))
            : [],
        },
      });
    }
    const apiKeyRequest = isAgentApiKeyAuthorizationHeader(
      context.req.header("authorization"),
    );
    const agentConnectionManagementRequest = isAgentConnectionManagementPath(context.req.path);
    const guestAgentRequest = (apiKeyRequest || agentConnectionManagementRequest || context.req.path.startsWith(agentRoutePrefix))
      && getAuthConfig().mode === "guest";
    const publicCatalogRequest = isPublicCatalogPath(context.req.path) || isRegionalOfferPath(context.req.path);

    if (error instanceof AuthError) {
      context.status(error.statusCode as ContentfulStatusCode);
      if (publicCatalogRequest) {
        return context.json({
          error: "Authentication failed. Sign in again.",
          requestId,
          code: "AUTH_UNAUTHORIZED",
        });
      }
      const publicMessage = guestAgentRequest ? GUEST_AGENT_AUTH_UNAVAILABLE : "Authentication failed. Sign in again.";
      // Keep `apiKeyRequest` ahead of `agentConnectionManagementRequest`, here and in the two
      // error paths below. An `ApiKey` caller on /v1/agent-api-keys is answered by
      // createAgentApiKeyErrorEnvelope; testing the path first would answer it with
      // createAgentConnectionManagementErrorEnvelope's shape instead, dropping `data`, `docs` and
      // `error.details` from what released `ApiKey` clients already receive. Why the split is by
      // caller rather than by route:
      // apps/backend/src/aiTools/toolContract/remediationInstructions.ts
      if (apiKeyRequest) {
        return context.json(
          createAgentApiKeyErrorEnvelope(
            context.req.url,
            "AUTH_UNAUTHORIZED",
            publicMessage,
            error.statusCode,
            requestId,
            undefined,
          ),
        );
      }
      if (agentConnectionManagementRequest) {
        return context.json(
          createAgentConnectionManagementErrorEnvelope(
            "AUTH_UNAUTHORIZED",
            publicMessage,
            guestAgentRequest ? "Continue as a guest in the app."
              : createAgentConnectionManagementInstructions("AUTH_UNAUTHORIZED", error.statusCode),
            requestId,
          ),
        );
      }
      return context.json({
        error: publicMessage,
        requestId,
        code: "AUTH_UNAUTHORIZED",
      });
    }

    if (error instanceof HttpError) {
      context.status(error.statusCode as ContentfulStatusCode);
      applyHttpErrorResponseHeaders(context, error);
      if (publicCatalogRequest) {
        return context.json(createPublicHttpErrorBody(error, requestId));
      }
      const guestAgentAuthFailure = guestAgentRequest
        && (error.code === "AGENT_API_KEY_REQUIRED"
          || error.code === "AGENT_API_KEY_HUMAN_SESSION_REQUIRED"
          || (error.code === "ACCOUNT_SIGN_IN_REQUIRED" && agentKeyManagementRoutes.includes(routePath(context))));
      const publicMessage = guestAgentAuthFailure ? GUEST_AGENT_AUTH_UNAVAILABLE : createPublicHttpErrorMessage(error);
      // Ordering constraint as in the AuthError path above: `apiKeyRequest` first.
      if (apiKeyRequest) {
        return context.json(
          createAgentApiKeyErrorEnvelope(
            context.req.url,
            error.code ?? "REQUEST_FAILED",
            publicMessage,
            error.statusCode,
            requestId,
            createPublicHttpErrorDetails(error.details) ?? undefined,
          ),
        );
      }
      if (agentConnectionManagementRequest) {
        return context.json(
          createAgentConnectionManagementErrorEnvelope(
            error.code ?? "REQUEST_FAILED",
            publicMessage,
            guestAgentAuthFailure ? "Continue as a guest in the app."
              : createAgentConnectionManagementInstructions(error.code, error.statusCode),
            requestId,
          ),
        );
      }
      return context.json({ ...createPublicHttpErrorBody(error, requestId), error: publicMessage });
    }

    context.status(500);
    if (publicCatalogRequest) {
      return context.json({
        error: "Request failed. Try again.",
        requestId,
        code: "INTERNAL_ERROR",
      });
    }
    // Ordering constraint as in the AuthError path above: `apiKeyRequest` first.
    if (apiKeyRequest) {
      return context.json(
        createAgentApiKeyErrorEnvelope(
          context.req.url,
          "INTERNAL_ERROR",
          "Request failed. Try again.",
          500,
          requestId,
          undefined,
        ),
      );
    }
    if (agentConnectionManagementRequest) {
      return context.json(
        createAgentConnectionManagementErrorEnvelope(
          "INTERNAL_ERROR",
          "Request failed. Try again.",
          createAgentConnectionManagementInstructions("INTERNAL_ERROR", 500),
          requestId,
        ),
      );
    }
    return context.json({
      error: "Request failed. Try again.",
      requestId,
      code: "INTERNAL_ERROR",
    });
  });

  app.route("/", createSystemRoutes({ allowedOrigins }));
  app.route("/", createAgentRoutes({ allowedOrigins }));
  app.route("/", createWorkspaceRoutes({ allowedOrigins }));
  app.route("/", createAdminRoutes({ allowedOrigins }));
  app.route("/", createCatalogAdminRoutes({ allowedOrigins }));
  app.route("/", createCatalogAdminImageIngestionRoutes({ allowedOrigins }));
  app.route("/", createCatalogPublicRoutes({}));
  app.route("/", createCatalogInstallRoutes({ allowedOrigins }));
  app.route("/", createCardsRoutes({ allowedOrigins }));
  app.route("/", createFeedbackRoutes({ allowedOrigins }));
  app.route("/", createAppleBillingRoutes({ allowedOrigins }));
  app.route("/", createGoogleBillingRoutes({ allowedOrigins }));
  app.route("/", createStripeBillingRoutes({ allowedOrigins }));
  app.route("/", createRegionalPricingRoutes());
  app.route("/", createWorkspacePackageRoutes({ allowedOrigins }));
  app.route("/", createMediaAssetsRoutes({ allowedOrigins }));
  app.route("/", createProductAnalyticsRoutes({ allowedOrigins }));
  app.route("/", createAnalyticsVisitorRoutes({
    allowedOrigins: analyticsVisitorAllowedOrigins,
  }));
  app.route("/", createAnonymousAnalyticsRoutes({
    allowedOrigins: anonymousAnalyticsAllowedOrigins,
    authOrigins: getConfiguredPublicAuthOrigins(),
  }));
  app.route("/", createGlobalSnapshotRoutes({}));
  app.route("/", createGuestAuthRoutes());
  app.route("/", createBrowserGuestAuthRoutes({
    allowedOrigins,
    sessionCreationPath: browserGuestSessionCreationPath,
  }));
  app.route("/", createAiConsentRoutes({ allowedOrigins }));
  app.route("/", createChatTranscriptionsRoutes({ allowedOrigins }));
  // AWS serves the live stream from its own Lambda function URL.
  if (isStandaloneDeployment()) {
    app.route("/", createChatLiveRoutes());
  }
  app.route("/", createChatRoutes({ allowedOrigins }));
  app.route("/", createSyncRoutes({ allowedOrigins }));

  return app;
}

/**
 * Constructs the backend app and validates auth config eagerly so local
 * startup and Lambda cold start both fail closed before serving requests.
 */
export function createApp(basePath: string): Hono<AppEnv> {
  getAuthConfig();
  validatePublicUrlConfiguration();
  const allowedOrigins = getAllowedOrigins();
  const browserGuestSessionCreationPath = `${basePath}/guest-auth/browser/session`;
  const routeMountPaths = getRouteMountPaths(basePath);
  if (routeMountPaths.length === 1) {
    return createMountedApp(routeMountPaths[0], allowedOrigins, browserGuestSessionCreationPath);
  }

  const app = new Hono<AppEnv>({ strict: false });
  for (const routeMountPath of routeMountPaths) {
    app.route("/", createMountedApp(routeMountPath, allowedOrigins, browserGuestSessionCreationPath));
  }

  return app;
}
