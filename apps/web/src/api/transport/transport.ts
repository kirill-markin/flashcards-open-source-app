import type { CombinedAbortSignal } from "../../abortSignals";
import { readPendingGuestConversion } from "../../appData/session/guest/browserGuestStorage";
import { parseSessionInfoResponse } from "../../apiContracts/account";
import { getAppConfig } from "../../config";
import { loadCloudSettings } from "../../localDb/sync/cloudSettings";
import type { SessionInfo } from "../../types";
import { projectSessionToLocalOwner } from "./sessionIdentity";
import {
  ApiNetworkError,
  AuthRedirectError,
  createApiNetworkError,
} from "./errors";
import {
  parseContractResponse,
  parseJsonPayload,
  readBlobResponse,
  type ParsedResponsePayload,
} from "./response";
import {
  allowAuthRecovery,
  allowAuthRecoveryWithTransientNetworkRetry,
  createSessionRecovery,
  skipAuthRecoveryWithTransientNetworkRetry,
  type AuthRecoveryMode,
  type BrowserGuestVerificationChange,
  type ExpectedAuth,
  type NetworkRetryMode,
  type RequestOptions,
  type SessionRefusalHooks,
} from "./sessionRecovery";
import { readAbortError, waitForTransportDelay } from "./transportSignals";
import { resetLastApiResponseForTests } from "./lastApiResponse";
import { captureApiFetchFailure, startApiFetchAttempt, type ApiFetchDiagnostics } from "./fetchDiagnostics";

type NavigateToUrl = (url: string) => void;
type CheckRequestAbort = (signal: AbortSignal | null) => void;
type NetworkRequestAttempt<Result> = (attemptCount: number) => Promise<Result>;
export type BlobResponsePayload = Readonly<{
  blob: Blob;
  headers: Headers;
  statusCode: number;
}>;

export {
  BrowserGuestSessionInvalidatedError,
} from "./sessionRecovery";
export {
  allowAuthRecovery,
  allowAuthRecoveryWithTransientNetworkRetry,
  skipAuthRecoveryWithTransientNetworkRetry,
};
export type {
  AuthRecoveryMode,
  ExpectedAuth,
  NetworkRetryMode,
  RequestOptions,
};

export const apiNetworkRetryMaximumAttemptCount = 4;
const apiNetworkRetryBaseDelayMs = 250;
const apiNetworkRetryMaximumDelayMs = 2000;
const uuidPathSegmentPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// Static route segments are lowercase kebab-case words, so a long segment with a digit, capital, or
// underscore is an opaque id or token such as a base64url friend-invite secret.
const opaqueTokenPathSegmentPattern = /^(?=.*[0-9A-Z_])[A-Za-z0-9_-]{16,}$/u;

const sessionRecovery = createSessionRecovery(loadSessionInfo);

export function bindSessionIdentitySignal(signal: AbortSignal): CombinedAbortSignal {
  return sessionRecovery.bindSessionIdentitySignal(signal);
}

export function bindIndexedDbOpenRecoverySignal(signal: AbortSignal): () => void {
  return sessionRecovery.bindIndexedDbOpenRecoverySignal(signal);
}

/**
 * Returns `true` when the web API client has already started the auth redirect
 * flow and callers should avoid showing stale in-app error messages.
 */
export function isAuthRedirectError(error: unknown): error is AuthRedirectError {
  return error instanceof AuthRedirectError;
}

/**
 * Installs a navigation delegate for unit tests so auth redirects can be
 * asserted without relying on browser navigation support.
 */
export function setNavigationHandlerForTests(handler: NavigateToUrl | null): void {
  sessionRecovery.setNavigationHandlerForTests(handler);
}

/**
 * Resets the module-scoped auth client state so each test starts with a clean
 * CSRF cache, no active refresh work, and no pending redirect guard.
 */
export function resetApiClientStateForTests(): void {
  sessionRecovery.resetApiClientStateForTests();
  resetLastApiResponseForTests();
}

export function getCachedSessionAccountId(): string | null {
  return sessionRecovery.getCachedSessionAccountId();
}

export function getCachedSessionAuthKind(): ExpectedAuth["kind"] | null {
  return sessionRecovery.getCachedSessionAuthKind();
}

function withExpectedIdentity(path: string, accountId: string | null, auth: ExpectedAuth | undefined): string {
  const query = new URLSearchParams();
  if (accountId !== null) query.set("expectedAccountId", accountId);
  if (auth !== undefined) query.set("expectedAuthKind", auth.kind);
  return query.size === 0 ? path : `${path}${path.includes("?") ? "&" : "?"}${query.toString()}`;
}

export function getCachedSessionCsrfToken(): string | null {
  return sessionRecovery.getCachedSessionCsrfToken();
}

export function recoverRegisteredCredentialForProbe(): Promise<void> {
  return sessionRecovery.recoverRegisteredCredentialForProbe();
}

export function primeGuestSession(userId: string, csrfToken: string): void {
  sessionRecovery.primeGuestSession(userId, csrfToken);
}

export function pauseBrowserGuestSession(): void {
  sessionRecovery.pauseBrowserGuestSession();
}

export function isBrowserGuestSessionVerified(userId: string, workspaceId: string): boolean {
  return sessionRecovery.isBrowserGuestSessionVerified(userId, workspaceId);
}

export function isRegisteredBrowserSessionVerified(userId: string): boolean {
  return sessionRecovery.isRegisteredBrowserSessionVerified(userId);
}

export function subscribeToBrowserGuestVerification(listener: (change: BrowserGuestVerificationChange) => void): () => void {
  return sessionRecovery.subscribeToBrowserGuestVerification(listener);
}

export function loadVerifiedBrowserGuestSession(userId: string, workspaceId: string): Promise<SessionInfo> {
  return sessionRecovery.loadVerifiedBrowserGuestSession(userId, workspaceId);
}

export function loadVerifiedRegisteredBrowserSession(): Promise<SessionInfo> {
  return sessionRecovery.loadVerifiedRegisteredBrowserSession();
}

export function resumeVerifiedBrowserSession(session: SessionInfo): SessionInfo {
  sessionRecovery.resumeVerifiedBrowserSession(session);
  return session;
}

export function readBrowserGuestVerificationGeneration(userId: string): number | null {
  return sessionRecovery.readBrowserGuestVerificationGeneration(userId);
}

export function primeSessionCsrfToken(csrfToken: string): void {
  sessionRecovery.primeSessionCsrfToken(csrfToken);
}

function getMethod(init: RequestInit): string {
  return typeof init.method === "string" && init.method !== "" ? init.method.toUpperCase() : "GET";
}

function buildRequestEndpoint(pathname: string, init: RequestInit): string {
  const pathOnly = pathname.split("?", 1)[0] ?? pathname;
  return `${getMethod(init)} ${pathOnly}`;
}

/** Turns one path segment into its route-template placeholder, so ids and secrets never reach Sentry. */
function sanitizeRequestPathSegment(segment: string): string {
  if (uuidPathSegmentPattern.test(segment)) {
    return "{uuid}";
  }

  return segment.includes("%") || opaqueTokenPathSegmentPattern.test(segment) ? "{id}" : segment;
}

function sanitizeRequestPath(pathname: string): string {
  const pathOnly = pathname.split("?", 1)[0] ?? pathname;
  return pathOnly.split("/").map(sanitizeRequestPathSegment).join("/");
}

function buildSanitizedRequestEndpoint(pathname: string, init: RequestInit): string {
  return `${getMethod(init)} ${sanitizeRequestPath(pathname)}`;
}

function createBaseHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers);

  if (init.body !== undefined && !headers.has("Content-Type") && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  return headers;
}

function createHeaders(init: RequestInit): Headers {
  return sessionRecovery.createSessionHeaders(createBaseHeaders(init), getMethod(init));
}

function createFetchApiNetworkError(
  pathname: string,
  init: RequestInit,
  error: unknown,
  attemptCount: number,
  fetchDiagnostics: ApiFetchDiagnostics,
): ApiNetworkError {
  return createApiNetworkError({
    statusCode: 0,
    requestId: null,
    responseBodyKind: "empty",
    endpoint: buildSanitizedRequestEndpoint(pathname, init),
    error,
    attemptCount,
    source: "fetch",
    fetchDiagnostics,
  });
}

function hasRemainingNetworkRetryAttempt(attemptCount: number): boolean {
  return attemptCount < apiNetworkRetryMaximumAttemptCount;
}

export function createApiNetworkRetryDelayMs(attemptCount: number): number {
  const exponentialDelayMs = apiNetworkRetryBaseDelayMs * (2 ** (attemptCount - 1));
  const cappedDelayMs = Math.min(exponentialDelayMs, apiNetworkRetryMaximumDelayMs);
  return Math.floor(Math.random() * cappedDelayMs);
}

function waitForApiNetworkRetry(
  attemptCount: number,
  signal: AbortSignal | null,
): Promise<void> {
  return waitForTransportDelay(createApiNetworkRetryDelayMs(attemptCount), signal);
}

function warnApiTransportRetry(error: ApiNetworkError): void {
  console.warn("API transport retry", {
    endpoint: error.endpoint,
    attemptCount: error.attemptCount,
    maximumAttemptCount: apiNetworkRetryMaximumAttemptCount,
    nextAttemptCount: error.attemptCount + 1,
    source: error.source,
    statusCode: error.statusCode,
    requestId: error.requestId,
    originalErrorName: error.originalErrorName,
    originalErrorMessage: error.originalErrorMessage,
  });
}

async function performFetch(
  pathname: string,
  init: RequestInit,
  credentials: RequestCredentials,
  attemptCount: number,
  checkRequestAbort: CheckRequestAbort,
  onDispatch?: (attempt: number) => void,
): Promise<Response> {
  const config = getAppConfig();
  const headers = createHeaders(init);
  const attempt = startApiFetchAttempt(config.apiBaseUrl, headers, credentials);
  const url = `${config.apiBaseUrl}${pathname}`;
  const request = { ...init, credentials, headers };
  checkRequestAbort(init.signal ?? null);
  onDispatch?.(attemptCount);
  try {
    return await fetch(url, request);
  } catch (error) {
    checkRequestAbort(init.signal ?? null);
    throw createFetchApiNetworkError(pathname, init, error, attemptCount, captureApiFetchFailure(attempt));
  }
}

async function performCredentialFreeFetch(
  pathname: string,
  init: RequestInit,
  attemptCount: number,
): Promise<Response> {
  const config = getAppConfig();
  const headers = createBaseHeaders(init);
  const attempt = startApiFetchAttempt(config.apiBaseUrl, headers, "omit");

  try {
    // "omit" rather than a session cookie the route would ignore: a request that carries no
    // credential at all is what makes the identity it is attributed to obvious.
    return await fetch(`${config.apiBaseUrl}${pathname}`, {
      ...init,
      credentials: "omit",
      headers,
    });
  } catch (error) {
    sessionRecovery.throwIfRequestAborted(init.signal ?? null);
    throw createFetchApiNetworkError(pathname, init, error, attemptCount, captureApiFetchFailure(attempt));
  }
}

/**
 * Sends browser cookies and explicit caller-supplied CSRF, without auth recovery.
 *
 * The analytics visitor route needs exactly that. Its whole effect is a first-party cookie it sets
 * and clears, so the request cannot omit credentials the way the collector does, and it is
 * origin-restricted rather than authenticated (docs/analytics-visitor-identity.md) — while an unsafe
 * method on the authenticated pipeline demands a loaded session CSRF token, which a signed-out
 * visitor answering the consent banner has none of.
 */
async function performBrowserCookieFetch(
  pathname: string,
  init: RequestInit,
  attemptCount: number,
): Promise<Response> {
  const config = getAppConfig();
  const headers = createBaseHeaders(init);
  const attempt = startApiFetchAttempt(config.apiBaseUrl, headers, "include");

  try {
    return await fetch(`${config.apiBaseUrl}${pathname}`, {
      ...init,
      credentials: "include",
      headers,
    });
  } catch (error) {
    sessionRecovery.throwIfRequestAborted(init.signal ?? null);
    throw createFetchApiNetworkError(pathname, init, error, attemptCount, captureApiFetchFailure(attempt));
  }
}

async function performWithNetworkRetry<Result>(
  endpoint: string,
  init: RequestInit,
  options: RequestOptions,
  checkRequestAbort: CheckRequestAbort,
  performAttempt: NetworkRequestAttempt<Result>,
): Promise<Result> {
  let attemptCount = 1;

  while (true) {
    checkRequestAbort(init.signal ?? null);
    try {
      const result = await performAttempt(attemptCount);
      checkRequestAbort(init.signal ?? null);
      return result;
    } catch (error) {
      checkRequestAbort(init.signal ?? null);
      if (
        error instanceof ApiNetworkError === false
        || error.endpoint !== endpoint
        || error.attemptCount !== attemptCount
        || init.signal?.aborted === true
        || options.networkRetryMode === "none"
        || hasRemainingNetworkRetryAttempt(attemptCount) === false
      ) {
        throw error;
      }

      warnApiTransportRetry(error);
      await waitForApiNetworkRetry(attemptCount, init.signal ?? null);
      attemptCount += 1;
    }
  }
}

async function requestResponse(
  pathname: string,
  init: RequestInit,
  options: RequestOptions,
  attemptCount: number,
  sessionRefusalHooks?: SessionRefusalHooks & Readonly<{ onDispatch: (attempt: number) => void }>,
): Promise<Response> {
  const requestSignal = init.signal ?? null;
  return sessionRecovery.requestResponse(
    getMethod(init),
    buildSanitizedRequestEndpoint(pathname, init),
    requestSignal,
    options,
    attemptCount,
    (): Promise<Response> => performFetch(
      pathname, init, "include", attemptCount, sessionRecovery.throwIfRequestAborted, sessionRefusalHooks?.onDispatch,
    ),
    sessionRefusalHooks,
  );
}

export async function requestJson(
  path: string,
  init: RequestInit,
  options: RequestOptions,
  expectedAccountId?: string | null,
  sessionRefusal?: Readonly<{
    recordRefusal: () => Promise<void>;
    prepareRetryBody: () => Promise<BodyInit>;
    onDispatch: (attempt: number) => void;
  }>,
): Promise<ParsedResponsePayload> {
  const pathname = withExpectedIdentity(path, expectedAccountId ?? null, options.expectedAuth);
  const { requestInit, dispose: disposeRequestSignal } = sessionRecovery.attachRecoverySignal({ ...init });
  const sessionRefusalHooks = sessionRefusal === undefined ? undefined : {
    onDispatch: sessionRefusal.onDispatch,
    recordRefusal: sessionRefusal.recordRefusal,
    prepareRetry: async () => { requestInit.body = await sessionRefusal.prepareRetryBody(); },
  };
  try {
    const endpoint = buildSanitizedRequestEndpoint(pathname, requestInit);
    return await performWithNetworkRetry(endpoint, requestInit, options, sessionRecovery.throwIfRequestAborted, async (attemptCount: number) => {
      const response = await requestResponse(pathname, requestInit, options, attemptCount, sessionRefusalHooks);
      return parseJsonPayload(
        response,
        buildRequestEndpoint(pathname, requestInit),
        {
          attemptCount,
          endpoint,
        },
      );
    });
  } finally {
    disposeRequestSignal();
  }
}

function checkAccountCleanupAbort(signal: AbortSignal | null): void {
  if (signal?.aborted === true) {
    throw readAbortError(signal);
  }
}

export async function requestAccountCleanup(
  path: "/feedback/prompt-events" | `/me/mobile-app-promo-claim/${string}/release`,
  accountId: string,
  auth: ExpectedAuth,
  body: string | undefined,
): Promise<void> {
  const { signal, dispose } = sessionRecovery.bindAccountCleanupSignal(accountId, auth);
  const pathname = withExpectedIdentity(path, accountId, auth);
  const init: RequestInit = { method: "POST", body, signal, keepalive: true };
  const endpoint = buildSanitizedRequestEndpoint(pathname, init);
  try {
    await performWithNetworkRetry(
      endpoint,
      init,
      skipAuthRecoveryWithTransientNetworkRetry,
      checkAccountCleanupAbort,
      async (attemptCount): Promise<void> => {
        const response = await performFetch(pathname, init, "include", attemptCount, checkAccountCleanupAbort);
        await parseJsonPayload(response, buildRequestEndpoint(pathname, init), { attemptCount, endpoint });
      },
    );
  } finally {
    dispose();
  }
}

/**
 * Loads public JSON without sending browser credentials. Public API routes use
 * credential-free CORS and intentionally do not participate in auth recovery.
 */
export async function requestPublicJson(pathname: string): Promise<ParsedResponsePayload> {
  const { requestInit, dispose: disposeRequestSignal } = sessionRecovery.attachRecoverySignal({ method: "GET" });
  try {
    const options = skipAuthRecoveryWithTransientNetworkRetry;
    const endpoint = buildSanitizedRequestEndpoint(pathname, requestInit);
    return await performWithNetworkRetry(endpoint, requestInit, options, sessionRecovery.throwIfRequestAborted, async (attemptCount: number) => {
      const response = await performFetch(pathname, requestInit, "omit", attemptCount, sessionRecovery.throwIfRequestAborted);
      return parseJsonPayload(
        response,
        buildRequestEndpoint(pathname, requestInit),
        {
          attemptCount,
          endpoint,
        },
      );
    });
  } finally {
    disposeRequestSignal();
  }
}

/**
 * Sends one request that carries no credential at all: no session cookie, no CSRF token, no bearer.
 *
 * It is what the credential-free analytics collector needs, which is origin-restricted rather than
 * authenticated (docs/anonymous-client-analytics.md). It is the same shared pipeline as every other
 * call — same base URL, same network retry, same error parsing — rather than a second mechanism
 * beside it, and unlike `requestPublicJson` it is not limited to `GET`.
 */
export async function requestCredentialFreeJson(
  pathname: string,
  init: RequestInit,
  options: RequestOptions,
): Promise<ParsedResponsePayload> {
  const { requestInit, dispose: disposeRequestSignal } = sessionRecovery.attachRecoverySignal(init);
  try {
    const endpoint = buildSanitizedRequestEndpoint(pathname, requestInit);
    return await performWithNetworkRetry(endpoint, requestInit, options, sessionRecovery.throwIfRequestAborted, async (attemptCount: number) => {
      const response = await performCredentialFreeFetch(pathname, requestInit, attemptCount);
      return parseJsonPayload(
        response,
        buildRequestEndpoint(pathname, requestInit),
        {
          attemptCount,
          endpoint,
        },
      );
    });
  } finally {
    disposeRequestSignal();
  }
}

export type BrowserCookieRequestPath = "/analytics/visitor" | "/guest-auth/browser/session" | "/guest-auth/browser/session/forget" | "/guest-auth/browser/upgrade/prepare" | "/guest-auth/browser/upgrade/complete";

/** One request on `performBrowserCookieFetch`, through the shared pipeline every other call uses. */
export async function requestBrowserCookieJson(
  pathname: BrowserCookieRequestPath,
  init: RequestInit,
  options: RequestOptions,
): Promise<ParsedResponsePayload> {
  const { requestInit, dispose: disposeRequestSignal } = sessionRecovery.attachRecoverySignal(init);
  try {
    const endpoint = buildSanitizedRequestEndpoint(pathname, requestInit);
    return await performWithNetworkRetry(endpoint, requestInit, options, sessionRecovery.throwIfRequestAborted, async (attemptCount: number) => {
      const response = await performBrowserCookieFetch(pathname, requestInit, attemptCount);
      return parseJsonPayload(
        response,
        buildRequestEndpoint(pathname, requestInit),
        {
          attemptCount,
          endpoint,
        },
      );
    });
  } finally {
    disposeRequestSignal();
  }
}

export async function requestBlob(
  pathname: string,
  init: RequestInit,
  options: RequestOptions,
): Promise<BlobResponsePayload> {
  const { requestInit, dispose: disposeRequestSignal } = sessionRecovery.attachRecoverySignal(init);
  try {
    const endpoint = buildRequestEndpoint(pathname, requestInit);
    const sanitizedEndpoint = buildSanitizedRequestEndpoint(pathname, requestInit);
    return await performWithNetworkRetry(sanitizedEndpoint, requestInit, options, sessionRecovery.throwIfRequestAborted, async (attemptCount: number) => {
      const response = await requestResponse(pathname, requestInit, options, attemptCount);
      if (!response.ok) {
        await parseJsonPayload(response, endpoint, {
          attemptCount,
          endpoint: sanitizedEndpoint,
        });
        throw new Error(`Non-OK blob response for ${endpoint} did not raise an API error`);
      }

      return {
        blob: await readBlobResponse(response, {
          attemptCount,
          endpoint: sanitizedEndpoint,
        }),
        headers: response.headers,
        statusCode: response.status,
      };
    });
  } finally {
    disposeRequestSignal();
  }
}

/**
 * Loads the authenticated browser session from `/me` and refreshes the cached
 * CSRF token when the backend authenticates the request via shared cookies.
 */
export async function getSession(): Promise<SessionInfo> {
  return sessionRecovery.getSession();
}

export async function getOptionalSession(): Promise<SessionInfo | null> {
  return sessionRecovery.getOptionalSession();
}

/**
 * Revalidates the current browser session without resetting the surrounding
 * UI state. Callers should use this on tab resume before background sync.
 */
export async function revalidateSession(): Promise<SessionInfo> {
  return sessionRecovery.revalidateSession();
}

/**
 * Reads the current owner's account data without adopting a session or initiating auth recovery.
 */
export async function readAccountSession(userId: string, signal: AbortSignal): Promise<SessionInfo> {
  const binding = bindSessionIdentitySignal(signal);
  try {
    binding.signal.throwIfAborted();
    const account = await loadSessionInfo(skipAuthRecoveryWithTransientNetworkRetry, binding.signal);
    binding.signal.throwIfAborted();
    if (account.userId !== userId) {
      throw new Error("The signed-in account changed during the account read.");
    }
    return account;
  } finally {
    binding.dispose();
  }
}

/**
 * Loads `/me` through the normal request pipeline so the API layer can recover
 * from one expired session token without forcing a full page reload.
 */
async function loadSessionInfo(
  options: RequestOptions,
  signal: AbortSignal | null,
): Promise<SessionInfo> {
  const pending = readPendingGuestConversion();
  if (pending?.phase === "draining" || pending?.phase === "awaiting_auth") throw new Error("Prepare the saved guest conversion before loading /me.");
  const session = parseContractResponse(await requestJson("/me", {
    method: "GET",
    ...(signal === null ? {} : { signal }),
  }, options), "GET /me", parseSessionInfoResponse);
  if (session.canonicalAccountId === undefined || (session.linkedAccountIds?.length ?? 0) < 2) {
    return session;
  }

  const persistedCloudSettings = await loadCloudSettings();
  sessionRecovery.throwIfRequestAborted(signal);
  return projectSessionToLocalOwner(session, persistedCloudSettings?.linkedUserId ?? null);
}
