import type { Context } from "aws-lambda";
import { googleReconciliationEventSchema, reconcileGoogleSubscriptions } from "../billing/google/reconcile";
import { guestTransferEventSchema, type GuestTransferEvent } from "../guestAuth/background/event";
import { runWithApiGatewayCountry } from "../geolocation/requestCountry";
import type { APIGatewayProxyResult, LambdaEvent } from "hono/aws-lambda";
import {
  addBackendBreadcrumb,
  captureBackendException,
  createBackendObservationScope,
  initializeBackendSentry,
  normalizeCaughtError,
  wrapBackendHandler,
} from "../observability/sentry";
import {
  createAgentApiKeyErrorEnvelope,
  isAgentApiKeyAuthorizationHeader,
} from "../agent/envelope";
import {
  createCredentialedBrowserCorsResponseHeaders,
  getAllowedBrowserOrigins,
} from "../server/browserCors";
import {
  isDirectImageIngestionTarget,
  isMultipartCompletionPostTarget,
  readApiGatewayRequestTarget,
} from "../server/mediaRequests/directImageIngestionRouting";
import {
  createMultipartCompletionRequestTiming,
  readMultipartCompletionIngressAtMs,
  runWithMultipartCompletionRequestTiming,
  type MultipartCompletionRequestTiming,
} from "../server/mediaRequests/multipartCompletionRequestTiming";

initializeBackendSentry("backend-api");

type BackendApiHandler = (
  event: LambdaEvent,
  context: Context,
) => Promise<APIGatewayProxyResult>;

type BackendApiRuntime = Readonly<{
  handleRequest: BackendApiHandler;
}>;

type BackendApiRequestContext = Readonly<{
  requestId: string | null;
  route: string | null;
  method: string | null;
}>;

let backendApiRuntimePromise: Promise<BackendApiRuntime> | null = null;

async function createBackendApiRuntime(): Promise<BackendApiRuntime> {
  const [
    { handle },
    { createApp },
  ] = await Promise.all([
    import("hono/aws-lambda"),
    import("../server/app"),
  ]);
  const app = createApp("");
  return {
    handleRequest: handle(app),
  };
}

function getBackendApiRuntime(): Promise<BackendApiRuntime> {
  if (backendApiRuntimePromise === null) {
    backendApiRuntimePromise = createBackendApiRuntime();
  }

  return backendApiRuntimePromise;
}

function getBackendApiRequestContext(event: LambdaEvent, context: Context): BackendApiRequestContext {
  const lambdaRequestId = context.awsRequestId ?? null;
  if ("rawPath" in event) {
    return {
      requestId: event.requestContext.requestId ?? lambdaRequestId,
      route: event.rawPath,
      method: event.requestContext.http.method,
    };
  }

  if ("httpMethod" in event) {
    const requestId = "requestId" in event.requestContext
      ? event.requestContext.requestId
      : lambdaRequestId;
    return {
      requestId,
      route: event.path,
      method: event.httpMethod,
    };
  }

  return {
    requestId: lambdaRequestId,
    route: event.path,
    method: event.method,
  };
}

function requirePublicApiBaseUrl(): string {
  const publicApiBaseUrl = process.env.PUBLIC_API_BASE_URL?.trim();
  if (publicApiBaseUrl === undefined || publicApiBaseUrl === "") {
    throw new Error(
      "PUBLIC_API_BASE_URL is required for shared direct image ingestion guard API-key error envelopes.",
    );
  }
  return publicApiBaseUrl;
}

const backendApiBootstrapHandler: BackendApiHandler = async (event, context) => {
  const requestContext = getBackendApiRequestContext(event, context);
  const observationScope = createBackendObservationScope(
    "backend-api",
    requestContext.requestId,
    requestContext.route,
    requestContext.method,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  if (isDirectImageIngestionTarget(readApiGatewayRequestTarget(event))) {
    const requestId = requestContext.requestId ?? context.awsRequestId;
    const requestHeaders = Object.entries(event.headers ?? {});
    const readRequestHeader = (headerName: string): string | null =>
      requestHeaders.find(
        ([name, value]) =>
          name.toLowerCase() === headerName && typeof value === "string",
      )?.[1] ?? null;
    const code = "DIRECT_IMAGE_INGESTION_ROUTE_UNAVAILABLE";
    const message =
      "Direct image ingestion is available only through its bounded API route.";
    const body = isAgentApiKeyAuthorizationHeader(
      readRequestHeader("authorization"),
    )
      ? createAgentApiKeyErrorEnvelope(
        requirePublicApiBaseUrl(),
        code,
        message,
        404,
        requestId,
        undefined,
      )
      : {
        error: message,
        requestId,
        code,
      };
    return {
      statusCode: 404,
      isBase64Encoded: false,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "x-request-id": requestId,
        ...createCredentialedBrowserCorsResponseHeaders(
          readRequestHeader("origin"),
          getAllowedBrowserOrigins(),
        ),
      },
      body: JSON.stringify(body),
    };
  }
  const handleRequest = async (): Promise<APIGatewayProxyResult> => {
    let runtime: BackendApiRuntime | null = null;
    try {
      runtime = await getBackendApiRuntime();
      const activeRuntime = runtime;
      return await runWithApiGatewayCountry(event, () => activeRuntime.handleRequest(event, context));
    } catch (error) {
      if (runtime === null) {
        const normalizedError = normalizeCaughtError(error);
        captureBackendException({
          action: "request_failed",
          error: normalizedError,
          scope: observationScope,
          details: {
            statusCode: 500,
            code: "INTERNAL_ERROR",
            message: normalizedError.message,
            validationIssues: [],
          },
        });
      }
      throw error;
    }
  };

  const requestTarget = readApiGatewayRequestTarget(event);
  if (!isMultipartCompletionPostTarget(requestTarget)) {
    return handleRequest();
  }

  const ingressAtMs = readMultipartCompletionIngressAtMs(event);
  const timing: MultipartCompletionRequestTiming | null =
    ingressAtMs === null
      ? null
      : createMultipartCompletionRequestTiming(
        ingressAtMs,
        Date.now(),
        context.getRemainingTimeInMillis(),
      );
  return runWithMultipartCompletionRequestTiming(timing, handleRequest);
};

export const handler = wrapBackendHandler(async (
  event: LambdaEvent | GuestTransferEvent | Readonly<{ source: string; task: string; version: number }>, context: Context,
): Promise<APIGatewayProxyResult> => {
  // Internal events cannot be reached by putting their fields in an API Gateway body.
  if ("source" in event) {
    const transfer = guestTransferEventSchema.safeParse(event);
    if (transfer.success) {
      const { runGuestTransfer } = await import("../guestAuth/background/worker");
      await runGuestTransfer(transfer.data.jobId).catch(() => {
        throw new Error("Guest transfer worker could not claim or record its attempt.");
      });
      return { statusCode: 204, body: "", isBase64Encoded: false, headers: {} };
    }
    const internal = googleReconciliationEventSchema.safeParse(event);
    if (!internal.success) throw new Error("Invalid internal backend invocation.");
    // Database/SDK exceptions can contain purchase tokens, so only the outcome leaves this boundary.
    // The run does not fail the invocation: GoogleSubscriptionReconciliationFailedAlarm pages instead.
    const succeeded = await reconcileGoogleSubscriptions(() => context.getRemainingTimeInMillis())
      .then((): 1 => 1, (): 0 => 0);
    addBackendBreadcrumb({
      action: "google_reconciliation_run",
      scope: createBackendObservationScope(
        "backend-api", context.awsRequestId, null, null, null, null, null, null, null, null, null,
      ),
      details: { succeeded },
    });
    return { statusCode: 204, body: "", isBase64Encoded: false, headers: {} };
  }
  return backendApiBootstrapHandler(event, context);
});
