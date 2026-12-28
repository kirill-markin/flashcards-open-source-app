import { authenticateAgentApiKey } from "../agent/apiKeys";
import { authenticateGuestSession } from "../guestAuth/session/index";
import type { GuestSessionPlatform, GuestSessionPurpose } from "../guestAuth/types";
import { HttpError } from "../shared/errors";
import { AuthError } from "./authError";
import { getAuthConfig } from "./config";
import type { AnalyticsConsentChoice } from "./ensureUser";
import {
  verifyIdToken,
  verifyIdTokenForAccountDeletion,
  verifyIdTokenForBrowserProbe,
  verifyIdTokenForGuestTransfer,
  verifyIdTokenForDirectRequest,
  type AuthenticatedUserIdentity,
} from "./idTokenVerification";
import { GuestTransferSessionBusyError } from "./principalSessions";
import { loadCognitoIdentityMapping, type ClientAccountIdentity } from "./userIdentities";

export { AuthError } from "./authError";
export {
  authVerificationRetryAfterSeconds,
  authVerificationTemporarilyUnavailableCode,
  createJwtAuthBoundaryError,
  extractVerifiedIdTokenIdentity,
  isTerminalJwtAuthFailure,
  type AuthenticatedUserIdentity,
} from "./idTokenVerification";

export type AuthTransport = "none" | "bearer" | "session" | "api_key" | "guest";

export type AuthResult = Readonly<{
  userId: string;
  clientAccountIdentity?: ClientAccountIdentity;
  email: string | null;
  cognitoUsername: string | null;
  subjectUserId: string;
  transport: AuthTransport;
  connectionId: string | null;
  selectedWorkspaceId: string | null;
  guestSessionId: string | null;
  guestPlatform: GuestSessionPlatform | null;
  guestSessionPurpose?: GuestSessionPurpose | null;
  guestCredentialSource?: "authorization" | "cookie" | null;
  // Only a guest carries one: a signed-in person's analytics decision is kept on the account and
  // arrives with the rest of the profile instead. The same holds for the switch below.
  guestAnalyticsConsent: AnalyticsConsentChoice | null;
  guestProductAnalyticsEnabled: boolean | null;
}>;

export type AuthRequest = Readonly<{
  authorizationHeader: string | undefined;
  sessionToken: string | undefined;
  guestSessionToken?: string | undefined;
}>;

type ParsedAuthorizationHeader =
  | Readonly<{ scheme: "none" }>
  | Readonly<{ scheme: "bearer"; token: string }>
  | Readonly<{ scheme: "guest"; token: string }>
  | Readonly<{ scheme: "api_key"; token: string }>;

export function parseAuthorizationHeader(authorizationHeader: string | undefined): ParsedAuthorizationHeader {
  if (authorizationHeader === undefined || authorizationHeader === "") {
    return { scheme: "none" };
  }

  if (authorizationHeader.startsWith("Bearer ")) {
    const token = authorizationHeader.slice(7).trim();
    if (token === "") {
      throw new AuthError(401, "Authorization header must include a token");
    }

    return { scheme: "bearer", token };
  }

  if (authorizationHeader.startsWith("ApiKey ")) {
    const token = authorizationHeader.slice(7).trim();
    if (token === "") {
      throw new AuthError(401, "Authorization header must include an API key");
    }

    return { scheme: "api_key", token };
  }

  if (authorizationHeader.startsWith("Guest ")) {
    const token = authorizationHeader.slice(6).trim();
    if (token === "") {
      throw new AuthError(401, "Authorization header must include a guest token");
    }

    return { scheme: "guest", token };
  }

  throw new AuthError(401, "Authorization header must use Bearer, Guest, or ApiKey scheme");
}

type AuthenticationOperationRunner = <Result>(
  operation: () => Promise<Result>,
) => Promise<Result>;

export type AuthenticateRequestDependencies = Readonly<{
  authenticateAgentApiKeyFn: typeof authenticateAgentApiKey;
  authenticateGuestSessionFn: typeof authenticateGuestSession;
  loadCognitoIdentityMappingFn: typeof loadCognitoIdentityMapping;
  verifyIdTokenFn: (token: string) => Promise<AuthenticatedUserIdentity>;
}>;

function runAuthenticationOperation<Result>(
  operation: () => Promise<Result>,
): Promise<Result> {
  return operation();
}

function runAuthenticationOperationWithAbortSignal<Result>(
  abortSignal: AbortSignal,
  operation: () => Promise<Result>,
): Promise<Result> {
  abortSignal.throwIfAborted();
  return new Promise<Result>((resolve, reject) => {
    let settled = false;
    const settleResult = (value: Result): void => {
      if (settled) return;
      settled = true;
      abortSignal.removeEventListener("abort", handleAbort);
      resolve(value);
    };
    const settleError = (error: unknown): void => {
      if (settled) return;
      settled = true;
      abortSignal.removeEventListener("abort", handleAbort);
      reject(error);
    };
    const handleAbort = (): void => {
      settleError(abortSignal.reason);
    };

    abortSignal.addEventListener("abort", handleAbort, { once: true });
    if (abortSignal.aborted) {
      handleAbort();
      return;
    }

    let operationPromise: Promise<Result>;
    try {
      operationPromise = operation();
    } catch (error) {
      settleError(error);
      return;
    }
    operationPromise.then(
      settleResult,
      settleError,
    );
  });
}

function createAbortAwareAuthenticationOperationRunner(
  abortSignal: AbortSignal,
): AuthenticationOperationRunner {
  return <Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> =>
    runAuthenticationOperationWithAbortSignal(abortSignal, operation);
}

async function authenticateRequestWithDependencies(
  request: AuthRequest,
  runOperation: AuthenticationOperationRunner,
  dependencies: AuthenticateRequestDependencies,
): Promise<AuthResult> {
  const authConfig = getAuthConfig();

  if (authConfig.mode === "none") {
    return {
      userId: "local",
      email: null,
      cognitoUsername: null,
      subjectUserId: "local",
      transport: "none",
      connectionId: null,
      selectedWorkspaceId: null,
      guestSessionId: null,
      guestPlatform: null,
      guestSessionPurpose: null,
      guestCredentialSource: null,
      guestAnalyticsConsent: null,
      guestProductAnalyticsEnabled: null,
    };
  }

  const parsedAuthorization = parseAuthorizationHeader(request.authorizationHeader);
  const sessionToken = request.sessionToken;
  if (authConfig.mode === "guest" && (
    parsedAuthorization.scheme === "bearer"
    || parsedAuthorization.scheme === "api_key"
    || (sessionToken !== undefined && sessionToken !== "")
  )) {
    throw new AuthError(401, "This server accepts only guest sessions. Sign out and continue as a guest.");
  }

  if (parsedAuthorization.scheme === "api_key") {
    const auth = await runOperation(
      () => dependencies.authenticateAgentApiKeyFn(parsedAuthorization.token),
    );
    return {
      userId: auth.userId,
      clientAccountIdentity: auth.clientAccountIdentity,
      email: null,
      cognitoUsername: null,
      subjectUserId: auth.userId,
      transport: "api_key",
      connectionId: auth.connectionId,
      selectedWorkspaceId: auth.selectedWorkspaceId,
      guestSessionId: null,
      guestPlatform: null,
      guestSessionPurpose: null,
      guestCredentialSource: null,
      guestAnalyticsConsent: null,
      guestProductAnalyticsEnabled: null,
    };
  }

  if (parsedAuthorization.scheme === "bearer") {
    const identity = await runOperation(
      () => dependencies.verifyIdTokenFn(parsedAuthorization.token),
    );
    const mapping = await runOperation(
      () => dependencies.loadCognitoIdentityMappingFn(identity.userId),
    );
    return {
      ...identity,
      userId: mapping?.userId ?? identity.userId,
      subjectUserId: identity.userId,
      transport: "bearer",
      connectionId: null,
      selectedWorkspaceId: null,
      guestSessionId: null,
      guestPlatform: null,
      guestSessionPurpose: null,
      guestCredentialSource: null,
      guestAnalyticsConsent: null,
      guestProductAnalyticsEnabled: null,
    };
  }

  if (sessionToken !== undefined && sessionToken !== "") {
    const identity = await runOperation(
      () => dependencies.verifyIdTokenFn(sessionToken),
    );
    const mapping = await runOperation(
      () => dependencies.loadCognitoIdentityMappingFn(identity.userId),
    );
    return {
      ...identity,
      userId: mapping?.userId ?? identity.userId,
      subjectUserId: identity.userId,
      transport: "session",
      connectionId: null,
      selectedWorkspaceId: null,
      guestSessionId: null,
      guestPlatform: null,
      guestSessionPurpose: null,
      guestCredentialSource: null,
      guestAnalyticsConsent: null,
      guestProductAnalyticsEnabled: null,
    };
  }

  const guestToken = parsedAuthorization.scheme === "guest"
    ? parsedAuthorization.token
    : request.guestSessionToken;
  if (guestToken !== undefined) {
    const guestSession = await runOperation(
      () => dependencies.authenticateGuestSessionFn(guestToken),
    );
    const source = parsedAuthorization.scheme === "guest" ? "authorization" : "cookie";
    if ((source === "authorization" && guestSession.purpose === "browser_product")
        || (source === "cookie" && (guestSession.purpose !== "browser_product" || guestSession.platform !== "web"))) {
      throw new HttpError(401, "Guest credential is not valid for this authentication source.", "GUEST_AUTH_INVALID");
    }
    return {
      userId: guestSession.userId,
      email: null,
      cognitoUsername: null,
      subjectUserId: guestSession.userId,
      transport: "guest",
      connectionId: null,
      selectedWorkspaceId: null,
      guestSessionId: guestSession.sessionId,
      guestPlatform: guestSession.platform,
      guestSessionPurpose: guestSession.purpose,
      guestCredentialSource: source,
      guestAnalyticsConsent: guestSession.analyticsConsent,
      guestProductAnalyticsEnabled: guestSession.productAnalyticsEnabled,
    };
  }

  throw new AuthError(401, "Missing authentication token");
}

function authenticateWithIdTokenVerifier(request: AuthRequest, verifyIdTokenFn: typeof verifyIdToken): Promise<AuthResult> {
  return authenticateRequestWithDependencies(request, runAuthenticationOperation, {
    authenticateAgentApiKeyFn: authenticateAgentApiKey,
    authenticateGuestSessionFn: authenticateGuestSession,
    loadCognitoIdentityMappingFn: loadCognitoIdentityMapping,
    verifyIdTokenFn,
  });
}

export function authenticateRequest(request: AuthRequest): Promise<AuthResult> {
  return authenticateWithIdTokenVerifier(request, verifyIdToken);
}

export async function tryAuthenticateGuestTransfer(request: AuthRequest): Promise<AuthResult | null> {
  try {
    return await authenticateWithIdTokenVerifier(request, verifyIdTokenForGuestTransfer);
  } catch (error) {
    if (error instanceof GuestTransferSessionBusyError) return null;
    throw error;
  }
}

export function authenticateBrowserGuestProbe(request: AuthRequest): Promise<AuthResult> {
  return authenticateWithIdTokenVerifier(request, verifyIdTokenForBrowserProbe);
}

/** Reserved for POST /me/delete: a deleted JWT may retry cleanup, never enter a product route. */
export function authenticateAccountDeletionRequest(request: AuthRequest): Promise<AuthResult> {
  return authenticateWithIdTokenVerifier(request, verifyIdTokenForAccountDeletion);
}

export function authenticateRequestWithAbortSignalAndDependencies(
  request: AuthRequest,
  abortSignal: AbortSignal,
  dependencies: AuthenticateRequestDependencies,
): Promise<AuthResult> {
  abortSignal.throwIfAborted();
  return authenticateRequestWithDependencies(
    request,
    createAbortAwareAuthenticationOperationRunner(abortSignal),
    dependencies,
  );
}

export function authenticateRequestWithAbortSignal(
  request: AuthRequest,
  abortSignal: AbortSignal,
): Promise<AuthResult> {
  return authenticateRequestWithAbortSignalAndDependencies(
    request,
    abortSignal,
    {
      authenticateAgentApiKeyFn: authenticateAgentApiKey,
      authenticateGuestSessionFn: authenticateGuestSession,
      loadCognitoIdentityMappingFn: loadCognitoIdentityMapping,
      verifyIdTokenFn: (token) =>
        verifyIdTokenForDirectRequest(token, abortSignal),
    },
  );
}
