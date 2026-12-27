import type { AdminQueryResponse } from "../../backend/src/admin/queryContract";
import {
  chartAnnotationTargetKeys,
  type AdminChartAnnotation,
  type AdminChartAnnotationInput,
} from "../../backend/src/admin/chartAnnotationContract";
import {
  adminFirstLaunchSnapshotNotReadyCode,
  parseAdminFirstLaunchSnapshot,
  type AdminFirstLaunchSnapshot,
} from "../../backend/src/levelOneReports/firstLaunchSnapshot";
import type { AdminAppConfig } from "./config";
import type { FirstLaunchFunnelStepId } from "./reports/firstLaunchFunnel/firstLaunchFunnelAnchor";
import { reviewEventPlatforms, type ReviewEventPlatform } from "../../backend/src/levelOneReports/reportFilters";
export {
  productEventDeviceTypes,
  reviewEventPlatforms,
  type ProductEventDeviceType,
  type ReviewEventPlatform,
} from "../../backend/src/levelOneReports/reportFilters";

type AdminAuthTransport = "session" | "none";

export type AdminSession = Readonly<{
  email: string;
  isAdmin: true;
  authTransport: AdminAuthTransport;
  csrfToken: string | null;
}>;

export type {
  AdminQueryArray,
  AdminQueryObject,
  AdminQueryResponse,
  AdminQueryResultSet,
  AdminQueryRow,
  AdminQueryScalar,
  AdminQueryValue,
} from "../../backend/src/admin/queryContract";

export const reviewEventCohorts = ["returning", "new"] as const;

export type ReviewEventCohort = (typeof reviewEventCohorts)[number];

/**
 * One person the Users filter offers.
 *
 * `userId` carries `actor_id` from `analytics.product_events_resolved`, not a raw `user_id`: the view
 * has already collapsed a guest and the account that guest became into one person. It is therefore
 * not always an account id - a guest who never upgraded stays on the guest user id, and an
 * unresolved row resolves to its own `anonymous_id`. The field keeps its name because the filter
 * popup and the user colour scale are keyed on it.
 */
export type ReviewEventsByDateUser = Readonly<{
  userId: string;
  email: string;
  totalReviewEvents: number;
}>;

/** One community activity row per report date and user. */
export type ReviewEventsByDateCommunityRow = Readonly<{
  date: string;
  userId: string;
  email: string;
  friendInvitationCount: number;
  friendshipCount: number;
}>;

export type ReviewEventsByDateReport = Readonly<{
  generatedAtUtc: string;
  from: string;
  to: string;
  /** Every UTC day of the range, including the ones with no community row. */
  dates: ReadonlyArray<string>;
  communityRows: ReadonlyArray<ReviewEventsByDateCommunityRow>;
}>;

/**
 * One person who installed at least one catalog deck in the report range.
 *
 * `userId` carries the same resolved `actor_id` as `ReviewEventsByDateUser`, so an installer keeps
 * one identity, one filter entry and one colour across every section.
 */
export type CatalogInstallsUser = Readonly<{
  userId: string;
  email: string;
  installCount: number;
}>;

/**
 * One deck in the report. The install event carries `catalog.packages.slug` and nothing else about
 * the deck, so the slug is the whole deck dimension: there is no title and no version number here.
 */
export type CatalogInstallsPackage = Readonly<{
  packageSlug: string;
  installCount: number;
}>;

/**
 * One (UTC date, actor, package slug). `installCount` counts install actions, and `cardCount` sums
 * the cards those installs added.
 */
export type CatalogInstallsRow = Readonly<{
  date: string;
  userId: string;
  email: string;
  platform: ReviewEventPlatform;
  packageSlug: string;
  installCount: number;
  cardCount: number;
}>;

export type CatalogInstallsReport = Readonly<{
  generatedAtUtc: string;
  from: string;
  to: string;
  totalInstalls: number;
  users: ReadonlyArray<CatalogInstallsUser>;
  packages: ReadonlyArray<CatalogInstallsPackage>;
  rows: ReadonlyArray<CatalogInstallsRow>;
}>;

export class AdminApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly requestId: string | null;

  constructor(status: number, message: string, code: string | null, requestId: string | null) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

type AdminSessionState = Readonly<{
  authTransport: AdminAuthTransport;
  csrfToken: string | null;
}>;

const staleSessionCsrfTokenErrorCode = "SESSION_CSRF_TOKEN_INVALID";
const staleSessionCsrfTokenErrorMessage = "Invalid X-CSRF-Token header";

let adminSessionState: AdminSessionState | undefined;
let adminSessionRecoveryPromise: Promise<AdminSession> | undefined;
let adminSessionCsrfRecoveryPromise: Promise<void> | undefined;

// The most report queries the whole admin app keeps in flight. Each one occupies a backend Lambda
// instance, and that Lambda's reserved concurrency (`backendHandlerReservedConcurrency` in
// `infra/aws/lib/lambda-database-capacity.ts`) is shared with app users; a page that fires every
// report at once exhausts it, and API Gateway answers the throttled overflow with 500s.
const maxConcurrentAdminQueries = 4;

let activeAdminQueryCount: number = 0;
const waitingAdminQueryStarts: Array<() => void> = [];

async function readApiError(response: Response): Promise<AdminApiError> {
  let message = `Request failed with status ${response.status}`;
  let code: string | null = null;
  let requestId: string | null = null;

  try {
    const payload = await response.json() as Partial<{ error: string; code: string | null; requestId: string }>;
    if (typeof payload.error === "string" && payload.error.trim() !== "") {
      message = payload.error;
    }

    code = typeof payload.code === "string" && payload.code.trim() !== ""
      ? payload.code
      : null;
    requestId = typeof payload.requestId === "string" && payload.requestId.trim() !== ""
      ? payload.requestId
      : null;
  } catch {
    // Keep the status-derived message when the response body is not JSON.
  }

  return new AdminApiError(response.status, message, code, requestId);
}

function isRecoverableAdminCsrfPayload(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value === staleSessionCsrfTokenErrorMessage;
  }

  const objectValue = value as Record<string, unknown>;
  return objectValue.code === staleSessionCsrfTokenErrorCode
    || objectValue.error === staleSessionCsrfTokenErrorMessage;
}

async function readAdminJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function isRecoverableAdminCsrfResponse(response: Response): Promise<boolean> {
  if (response.status !== 403) {
    return false;
  }

  return isRecoverableAdminCsrfPayload(await readAdminJsonResponse(response.clone()));
}

function resetAdminSessionState(): void {
  adminSessionState = undefined;
}

function setAdminSessionState(session: AdminSession): void {
  adminSessionState = {
    authTransport: session.authTransport,
    csrfToken: session.csrfToken,
  };
}

function isUnsafeMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function getMethod(init: RequestInit): string {
  return typeof init.method === "string" && init.method !== "" ? init.method.toUpperCase() : "GET";
}

function createHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers);

  if (init.body !== undefined && !headers.has("Content-Type") && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  if (isUnsafeMethod(getMethod(init))) {
    if (adminSessionState === undefined) {
      throw new Error("Admin session must be loaded before sending mutating requests.");
    }

    if (adminSessionState.authTransport === "session") {
      const csrfToken = adminSessionState.csrfToken;
      if (csrfToken === null || csrfToken === "") {
        throw new Error("CSRF token is not loaded for this admin session.");
      }

      headers.set("X-CSRF-Token", csrfToken);
    }
  }

  return headers;
}

async function performAdminFetch(
  config: AdminAppConfig,
  pathname: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await fetch(`${config.apiBaseUrl}${pathname}`, {
      ...init,
      credentials: "include",
      headers: createHeaders(init),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`The admin API is unavailable. Try again. (${pathname}; ${message})`);
  }
}

async function parseAdminSessionResponse(response: Response): Promise<AdminSession> {
  if (!response.ok) {
    throw await readApiError(response);
  }

  const session = await response.json() as AdminSession;
  setAdminSessionState(session);
  return session;
}

async function refreshBrowserSession(config: AdminAppConfig): Promise<boolean> {
  let response: Response;

  try {
    response = await fetch(`${config.authBaseUrl}/api/refresh-session`, {
      method: "POST",
      credentials: "include",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`The auth service is unavailable. Try again. (/api/refresh-session; ${message})`);
  }

  if (response.ok) {
    return true;
  }

  if (response.status === 401) {
    resetAdminSessionState();
    return false;
  }

  throw await readApiError(response);
}

async function loadAdminSessionWithoutRecovery(config: AdminAppConfig): Promise<AdminSession> {
  const response = await performAdminFetch(config, "/admin/session", {
    method: "GET",
  });

  return parseAdminSessionResponse(response);
}

async function recoverAdminSession(config: AdminAppConfig): Promise<AdminSession> {
  const activeRecoveryPromise = adminSessionRecoveryPromise;
  if (activeRecoveryPromise !== undefined) {
    return activeRecoveryPromise;
  }

  const recoveryPromise = (async (): Promise<AdminSession> => {
    const refreshed = await refreshBrowserSession(config);
    if (refreshed === false) {
      throw new AdminApiError(401, "Authentication failed. Sign in again.", null, null);
    }

    return loadAdminSessionWithoutRecovery(config);
  })();

  adminSessionRecoveryPromise = recoveryPromise.finally(() => {
    adminSessionRecoveryPromise = undefined;
  });

  return adminSessionRecoveryPromise;
}

async function recoverAdminSessionCsrf(config: AdminAppConfig): Promise<void> {
  const activeRecoveryPromise = adminSessionCsrfRecoveryPromise;
  if (activeRecoveryPromise !== undefined) {
    return activeRecoveryPromise;
  }

  const recoveryPromise = (async (): Promise<void> => {
    await fetchAdminSession(config);
  })();

  adminSessionCsrfRecoveryPromise = recoveryPromise.finally(() => {
    adminSessionCsrfRecoveryPromise = undefined;
  });

  return adminSessionCsrfRecoveryPromise;
}

async function ensureAdminSessionLoaded(config: AdminAppConfig, signal?: AbortSignal): Promise<void> {
  if (adminSessionState !== undefined) {
    return;
  }

  await fetchAdminSession(config, signal);
}

export async function fetchAdminSession(config: AdminAppConfig, signal?: AbortSignal): Promise<AdminSession> {
  resetAdminSessionState();
  const response = await performAdminFetch(config, "/admin/session", {
    method: "GET",
    signal,
  });

  if (response.status === 401) {
    return recoverAdminSession(config);
  }

  return parseAdminSessionResponse(response);
}

function createAdminQueryAbortError(): DOMException {
  return new DOMException("The admin report query was cancelled.", "AbortError");
}

async function acquireAdminQuerySlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw createAdminQueryAbortError();
  }

  if (activeAdminQueryCount < maxConcurrentAdminQueries) {
    activeAdminQueryCount += 1;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const startAdminQuery = (): void => {
      signal.removeEventListener("abort", leaveAdminQueryQueue);
      resolve();
    };
    const leaveAdminQueryQueue = (): void => {
      waitingAdminQueryStarts.splice(waitingAdminQueryStarts.indexOf(startAdminQuery), 1);
      reject(createAdminQueryAbortError());
    };

    signal.addEventListener("abort", leaveAdminQueryQueue, { once: true });
    waitingAdminQueryStarts.push(startAdminQuery);
  });
}

function releaseAdminQuerySlot(): void {
  const startNextAdminQuery = waitingAdminQueryStarts.shift();
  if (startNextAdminQuery === undefined) {
    activeAdminQueryCount -= 1;
    return;
  }

  // The slot passes straight to the oldest waiter, so a newer caller cannot overtake it.
  startNextAdminQuery();
}

export async function runAdminQuery(
  config: AdminAppConfig,
  sql: string,
  signal: AbortSignal,
  minimumFunnelStep?: FirstLaunchFunnelStepId,
): Promise<AdminQueryResponse & Readonly<{ funnelGeneratedAtUtc?: string }>> {
  await acquireAdminQuerySlot(signal);
  try {
    signal.throwIfAborted();
    await ensureAdminSessionLoaded(config);
    const response = await fetchWithAdminRecovery(config, "POST", signal, () =>
      dispatchAdminQuery(config, sql, signal, minimumFunnelStep));
    if (response.status === 204) {
      throw new AdminApiError(204, "Admin report query cancelled.", "ADMIN_QUERY_CANCELLED", response.headers.get("X-Request-Id"));
    }
    if (!response.ok) throw await readApiError(response);
    const report = await readAdminResponseJson(response, "The Admin report query response is not valid JSON.", signal);
    signal.throwIfAborted();
    return report as AdminQueryResponse;
  } catch (error) {
    if (signal.aborted) throw createAdminQueryAbortError();
    throw error;
  } finally {
    releaseAdminQuerySlot();
  }
}

const adminQueryPath = "/admin/reports/query";
const cancelRetryDelaysMs = [750, 3_500];
// Keep two batches for at most three 5s attempts plus the retry delays.
const maxPendingCancellations = 2 * maxConcurrentAdminQueries;
const cancellationLifetimeMs = 20_000;
type PendingCancellation = {
  config: AdminAppConfig;
  attempt: number;
  expiryTimer: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
};
const cancellations = new Map<string, PendingCancellation>();
let sendingCancellations = false;

function removeCancellation(queryId: string): void {
  const entry = cancellations.get(queryId);
  if (entry === undefined) return;
  clearTimeout(entry.retryTimer);
  clearTimeout(entry.expiryTimer);
  cancellations.delete(queryId);
}

async function sendCancellations(): Promise<void> {
  if (sendingCancellations) return;
  const ready = [...cancellations].reverse()
    .filter(([, entry]) => entry.retryTimer === undefined)
    .sort(([, a], [, b]) => a.attempt - b.attempt);
  const config = ready[0]?.[1].config;
  if (config === undefined) return;
  const batch = ready.filter(([, entry]) => entry.config.apiBaseUrl === config.apiBaseUrl)
    .slice(0, maxConcurrentAdminQueries);
  sendingCancellations = true;
  try {
    // Shared session recovery can outlive this batch and must remain usable by other requests.
    const signal = AbortSignal.timeout(5_000);
    const timeout = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    await Promise.race([ensureAdminSessionLoaded(config, signal), timeout]);
    const queryIds = batch.map(([id]) => id).filter((id) => cancellations.has(id));
    if (queryIds.length === 0) return;
    const response = await Promise.race([fetchAuthenticatedAdmin(config, `${adminQueryPath}/cancel`, {
      method: "POST",
      body: JSON.stringify({ queryIds }),
      signal,
    }), timeout]);
    if (response.status === 404 || response.status === 405) {
      // An older backend still runs the original request to completion.
      for (const [id] of batch) removeCancellation(id);
      return;
    }
    if (!response.ok) throw await readApiError(response);
  } catch (error) {
    console.warn("Admin report cancellation failed.", error);
  } finally {
    sendingCancellations = false;
    // A cold start or database retry can outlast the server's short probe window.
    for (const [id, entry] of batch) {
      if (!cancellations.has(id)) continue;
      const delay = cancelRetryDelaysMs[entry.attempt];
      if (delay === undefined) {
        removeCancellation(id);
        continue;
      }
      entry.attempt += 1;
      entry.retryTimer = setTimeout(() => {
        entry.retryTimer = undefined;
        void sendCancellations();
      }, delay);
    }
    void sendCancellations();
  }
}

async function dispatchAdminQuery(
  config: AdminAppConfig,
  sql: string,
  signal: AbortSignal,
  minimumFunnelStep: FirstLaunchFunnelStepId | undefined,
): Promise<Response> {
  const queryId = crypto.randomUUID();
  const cancel = (): void => {
    if (cancellations.size >= maxPendingCancellations) {
      const oldest = cancellations.keys().next();
      if (!oldest.done) removeCancellation(oldest.value);
    }
    cancellations.set(queryId, {
      config,
      attempt: 0,
      expiryTimer: setTimeout(() => removeCancellation(queryId), cancellationLifetimeMs),
    });
    queueMicrotask(() => { void sendCancellations(); });
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    // Keep the slot until the actual response even when the cancel endpoint is unavailable.
    const response = await performAdminFetch(config, adminQueryPath, {
      method: "POST",
      body: JSON.stringify({ sql, queryId, minimumFunnelStep }),
    });
    // Gateway errors and lost responses can leave the Lambda running past the browser request.
    if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 408)) {
      removeCancellation(queryId);
    }
    return response;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function readAdminResponseJson(response: Response, errorMessage: string, signal?: AbortSignal): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    signal?.throwIfAborted();
    throw new AdminApiError(response.status, errorMessage, null, response.headers.get("X-Request-Id"));
  }
}

export async function fetchAdminFirstLaunchSnapshot(
  config: AdminAppConfig,
  signal: AbortSignal,
): Promise<AdminFirstLaunchSnapshot | null> {
  const response = await fetchAuthenticatedAdmin(config, "/admin/reports/first-launch-snapshot", {
    method: "GET",
    cache: "no-store",
    signal,
  });
  if (response.ok) {
    const payload = await readAdminResponseJson(response, "The First launch snapshot response is not valid JSON.", signal);
    return parseAdminFirstLaunchSnapshot(payload);
  }

  const error = await readApiError(response);
  if (error.status === 404 && (error.code === null || error.code === adminFirstLaunchSnapshotNotReadyCode)) {
    return null;
  }
  throw error;
}

const chartAnnotationsPath = "/admin/chart-annotations";
const utcAnnotationTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

function isUtcAnnotationTimestamp(value: unknown): value is string {
  return typeof value === "string" && utcAnnotationTimestampPattern.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

function isAbsoluteHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#]/iu.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isAdminChartAnnotation(value: unknown): value is AdminChartAnnotation {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && record.id !== ""
    && isUtcAnnotationTimestamp(record.at) && isUtcAnnotationTimestamp(record.createdAt)
    && isUtcAnnotationTimestamp(record.updatedAt)
    && typeof record.shortText === "string" && typeof record.longText === "string"
    && typeof record.createdBy === "string" && typeof record.updatedBy === "string"
    && (record.sourceUrl === null || isAbsoluteHttpUrl(record.sourceUrl))
    && Array.isArray(record.targetKeys) && record.targetKeys.length > 0
    && record.targetKeys.every((key: unknown) => chartAnnotationTargetKeys.some((target) => target === key));
}

export async function fetchAdminChartAnnotations(
  config: AdminAppConfig,
  signal: AbortSignal,
): Promise<ReadonlyArray<AdminChartAnnotation>> {
  const response = await fetchAuthenticatedAdmin(config, chartAnnotationsPath, { method: "GET", cache: "no-store", signal });
  if (!response.ok) throw await readApiError(response);
  const payload = await readAdminResponseJson(response, "The chart annotation list is not valid JSON.", signal);
  const annotations = typeof payload === "object" && payload !== null && "annotations" in payload ? payload.annotations : null;
  if (!Array.isArray(annotations) || !annotations.every(isAdminChartAnnotation)) {
    throw new AdminApiError(response.status, "The chart annotation list contains invalid data.", null, response.headers.get("X-Request-Id"));
  }
  return annotations;
}

async function writeAdminChartAnnotation(
  config: AdminAppConfig,
  path: string,
  method: "POST" | "PUT",
  input: AdminChartAnnotationInput,
): Promise<AdminChartAnnotation> {
  await ensureAdminSessionLoaded(config);
  const response = await fetchAuthenticatedAdmin(config, path, { method, body: JSON.stringify(input) });
  if (!response.ok) throw await readApiError(response);
  const annotation = await readAdminResponseJson(response, "The saved chart annotation is not valid JSON.");
  if (!isAdminChartAnnotation(annotation)) {
    throw new AdminApiError(response.status, "The saved chart annotation contains invalid data. Reload the page before trying again.", null, response.headers.get("X-Request-Id"));
  }
  return annotation;
}

export function createAdminChartAnnotation(config: AdminAppConfig, input: AdminChartAnnotationInput): Promise<AdminChartAnnotation> {
  return writeAdminChartAnnotation(config, chartAnnotationsPath, "POST", input);
}

export function updateAdminChartAnnotation(
  config: AdminAppConfig,
  id: string,
  input: AdminChartAnnotationInput,
): Promise<AdminChartAnnotation> {
  return writeAdminChartAnnotation(config, `${chartAnnotationsPath}/${encodeURIComponent(id)}`, "PUT", input);
}

export async function deleteAdminChartAnnotation(config: AdminAppConfig, id: string): Promise<void> {
  await ensureAdminSessionLoaded(config);
  const response = await fetchAuthenticatedAdmin(config, `${chartAnnotationsPath}/${encodeURIComponent(id)}/delete`, { method: "POST" });
  if (!response.ok) throw await readApiError(response);
}

async function fetchAuthenticatedAdmin(
  config: AdminAppConfig,
  pathname: string,
  requestInit: RequestInit,
): Promise<Response> {
  return fetchWithAdminRecovery(config, getMethod(requestInit), requestInit.signal, () =>
    performAdminFetch(config, pathname, requestInit));
}

async function fetchWithAdminRecovery(
  config: AdminAppConfig,
  method: string,
  signal: AbortSignal | null | undefined,
  dispatch: () => Promise<Response>,
): Promise<Response> {
  let didRecoverSession = false;
  let didRecoverSessionCsrf = false;
  while (true) {
    signal?.throwIfAborted();
    const response = await dispatch();
    signal?.throwIfAborted();
    if (response.status === 401 && !didRecoverSession) {
      didRecoverSession = true;
      await recoverAdminSession(config);
      continue;
    }
    if (!didRecoverSessionCsrf && isUnsafeMethod(method) && await isRecoverableAdminCsrfResponse(response)) {
      didRecoverSessionCsrf = true;
      await recoverAdminSessionCsrf(config);
      continue;
    }
    return response;
  }
}
