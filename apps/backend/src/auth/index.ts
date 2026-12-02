import { AsyncLocalStorage } from "node:async_hooks";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import {
  CognitoJwtInvalidClientIdError,
  CognitoJwtInvalidTokenUseError,
  KidNotFoundInJwksError,
  JwtInvalidClaimError,
  JwtInvalidSignatureAlgorithmError,
  JwtInvalidSignatureError,
  JwtParseError,
  JwtWithoutValidKidError,
  WaitPeriodNotYetEndedJwkError,
} from "aws-jwt-verify/error";
import { SimpleFetcher, type Fetcher } from "aws-jwt-verify/https";
import { SimpleJwksCache } from "aws-jwt-verify/jwk";
import type { JwtPayload } from "aws-jwt-verify/jwt-model";
import { authenticateAgentApiKey } from "../agent/apiKeys";
import { getAuthConfig } from "./config";
import { verifyLocalIdToken } from "./localIdentityVerifier";
import { HttpError } from "../shared/errors";
import { authenticateGuestSession } from "../guestAuth/session/index";
import type { AnalyticsConsentChoice } from "./ensureUser";
import type { GuestSessionPlatform, GuestSessionPurpose } from "../guestAuth/types";
import { loadCognitoIdentityMapping, type ClientAccountIdentity } from "./userIdentities";
import { assertVerifiedPrincipalSession, assertVerifiedAccountDeletionSession, type VerifiedPrincipalSessionClaims } from "./principalSessions";

export type AuthTransport = "none" | "bearer" | "session" | "api_key" | "guest";

export const authVerificationTemporarilyUnavailableCode = "AUTH_VERIFICATION_TEMPORARILY_UNAVAILABLE";
export const authVerificationRetryAfterSeconds = 10;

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

type VerifiedIdTokenPayload = Readonly<{
  sub: string;
  email?: unknown;
  "cognito:username"?: unknown;
}>;

export type AuthenticatedUserIdentity = Readonly<{
  userId: string;
  email: string;
  cognitoUsername: string | null;
}>;

export function isTerminalJwtAuthFailure(error: unknown): boolean {
  return error instanceof JwtParseError
    || error instanceof JwtInvalidSignatureError
    || error instanceof JwtInvalidSignatureAlgorithmError
    || error instanceof JwtInvalidClaimError
    || error instanceof CognitoJwtInvalidTokenUseError
    || error instanceof CognitoJwtInvalidClientIdError
    || error instanceof JwtWithoutValidKidError
    || error instanceof KidNotFoundInJwksError;
}

export function createJwtAuthBoundaryError(error: unknown): AuthError | HttpError | null {
  if (isTerminalJwtAuthFailure(error)) {
    const message = error instanceof Error ? error.message : String(error);
    return new AuthError(401, `Invalid token: ${message}`);
  }

  if (error instanceof WaitPeriodNotYetEndedJwkError) {
    return new HttpError(
      503,
      "Authentication verification is temporarily unavailable. Retry shortly.",
      authVerificationTemporarilyUnavailableCode,
    );
  }

  return null;
}

let verifier: ReturnType<typeof CognitoJwtVerifier.create> | undefined;
let directRequestVerifier:
  ReturnType<typeof CognitoJwtVerifier.create> | undefined;
const directAuthenticationAbortSignalStorage =
  new AsyncLocalStorage<AbortSignal>();

class DirectAuthenticationJwksFetcher implements Fetcher {
  readonly #fetcher: Fetcher;

  constructor(fetcher: Fetcher) {
    this.#fetcher = fetcher;
  }

  readonly fetch: Fetcher["fetch"] = (
    uri,
    requestOptions,
    data,
  ) => {
    const abortSignal = directAuthenticationAbortSignalStorage.getStore();
    return this.#fetcher.fetch(
      uri,
      abortSignal === undefined
        ? requestOptions
        : { ...requestOptions, signal: abortSignal },
      data,
    );
  };
}

function getVerifierConfig(): Readonly<{
  userPoolId: string;
  tokenUse: "id";
  clientId: string;
}> {
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  const clientId = process.env.COGNITO_CLIENT_ID;
  if (!userPoolId || !clientId) {
    throw new Error("COGNITO_USER_POOL_ID and COGNITO_CLIENT_ID are required when AUTH_MODE=cognito");
  }

  return {
    userPoolId,
    tokenUse: "id",
    clientId,
  };
}

type IdTokenVerifier = Readonly<{ verify: (token: string) => Promise<JwtPayload & Readonly<{ sub: string }>> }>;

// Local verification reads no network, so the direct-request path needs no abort-aware fetcher.
const localVerifier: IdTokenVerifier = { verify: verifyLocalIdToken };

function getVerifier(): IdTokenVerifier {
  if (getAuthConfig().mode === "local") return localVerifier;
  if (verifier) return verifier;

  verifier = CognitoJwtVerifier.create(getVerifierConfig());

  return verifier;
}

function getDirectRequestVerifier(): IdTokenVerifier {
  if (getAuthConfig().mode === "local") return localVerifier;
  if (directRequestVerifier) return directRequestVerifier;

  directRequestVerifier = CognitoJwtVerifier.create(
    getVerifierConfig(),
    {
      jwksCache: new SimpleJwksCache({
        fetcher: new DirectAuthenticationJwksFetcher(new SimpleFetcher()),
      }),
    },
  );
  return directRequestVerifier;
}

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

export function extractVerifiedIdTokenIdentity(payload: VerifiedIdTokenPayload): AuthenticatedUserIdentity {
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  if (email === "") {
    throw new Error("Cognito ID token is missing email claim");
  }

  const cognitoUsername = typeof payload["cognito:username"] === "string"
    ? payload["cognito:username"].trim()
    : "";

  return {
    userId: payload.sub,
    email,
    cognitoUsername: cognitoUsername === "" ? null : cognitoUsername,
  };
}

async function verifyIdTokenWithVerifier(
  token: string,
  tokenVerifier: IdTokenVerifier,
  checkSession: (payload: VerifiedPrincipalSessionClaims) => Promise<void>,
): Promise<AuthenticatedUserIdentity> {
  try {
    const payload = await tokenVerifier.verify(token);
    await checkSession(payload);
    return extractVerifiedIdTokenIdentity(payload as VerifiedIdTokenPayload);
  } catch (err) {
    const boundaryError = createJwtAuthBoundaryError(err);
    if (boundaryError !== null) {
      throw boundaryError;
    }

    throw err;
  }
}

async function verifyIdToken(token: string): Promise<AuthenticatedUserIdentity> {
  return verifyIdTokenWithVerifier(token, getVerifier(), assertVerifiedPrincipalSession);
}

async function verifyIdTokenForDirectRequest(
  token: string,
  abortSignal: AbortSignal,
): Promise<AuthenticatedUserIdentity> {
  return directAuthenticationAbortSignalStorage.run(
    abortSignal,
    () => verifyIdTokenWithVerifier(token, getDirectRequestVerifier(), assertVerifiedPrincipalSession),
  );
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

/**
 * Authenticates one request using the validated backend auth config rather
 * than raw env defaults. App startup must already have rejected missing or
 * unsafe auth configuration before any request reaches this function.
 */
export async function authenticateRequest(request: AuthRequest): Promise<AuthResult> {
  return authenticateRequestWithDependencies(
    request,
    runAuthenticationOperation,
    {
      authenticateAgentApiKeyFn: authenticateAgentApiKey,
      authenticateGuestSessionFn: authenticateGuestSession,
      loadCognitoIdentityMappingFn: loadCognitoIdentityMapping,
      verifyIdTokenFn: verifyIdToken,
    },
  );
}

/** Reserved for POST /me/delete: a deleted JWT may retry cleanup, never enter a product route. */
export async function authenticateAccountDeletionRequest(request: AuthRequest): Promise<AuthResult> {
  return authenticateRequestWithDependencies(request, runAuthenticationOperation, {
    authenticateAgentApiKeyFn: authenticateAgentApiKey,
    authenticateGuestSessionFn: authenticateGuestSession,
    loadCognitoIdentityMappingFn: loadCognitoIdentityMapping,
    verifyIdTokenFn: (token) => verifyIdTokenWithVerifier(token, getVerifier(), assertVerifiedAccountDeletionSession),
  });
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

export class AuthError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}
