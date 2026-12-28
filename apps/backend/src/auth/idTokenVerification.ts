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
import { HttpError } from "../shared/errors";
import { AuthError } from "./authError";
import { getAuthConfig } from "./config";
import { verifyLocalIdToken } from "./localIdentityVerifier";
import {
  assertVerifiedAccountDeletionSession,
  assertVerifiedBrowserProbeSession,
  assertVerifiedGuestTransferSession,
  assertVerifiedPrincipalSession,
  type VerifiedPrincipalSessionClaims,
} from "./principalSessions";

export const authVerificationTemporarilyUnavailableCode = "AUTH_VERIFICATION_TEMPORARILY_UNAVAILABLE";
export const authVerificationRetryAfterSeconds = 10;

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
    return extractVerifiedIdTokenIdentity(payload);
  } catch (err) {
    const boundaryError = createJwtAuthBoundaryError(err);
    if (boundaryError !== null) {
      throw boundaryError;
    }

    throw err;
  }
}

export async function verifyIdToken(token: string): Promise<AuthenticatedUserIdentity> {
  return verifyIdTokenWithVerifier(token, getVerifier(), assertVerifiedPrincipalSession);
}

export function verifyIdTokenForGuestTransfer(token: string): Promise<AuthenticatedUserIdentity> {
  return verifyIdTokenWithVerifier(token, getVerifier(), assertVerifiedGuestTransferSession);
}

export function verifyIdTokenForBrowserProbe(token: string): Promise<AuthenticatedUserIdentity> {
  return verifyIdTokenWithVerifier(token, getVerifier(), assertVerifiedBrowserProbeSession);
}

export async function verifyIdTokenForDirectRequest(
  token: string,
  abortSignal: AbortSignal,
): Promise<AuthenticatedUserIdentity> {
  return directAuthenticationAbortSignalStorage.run(
    abortSignal,
    () => verifyIdTokenWithVerifier(token, getDirectRequestVerifier(), assertVerifiedPrincipalSession),
  );
}

export function verifyIdTokenForAccountDeletion(token: string): Promise<AuthenticatedUserIdentity> {
  return verifyIdTokenWithVerifier(token, getVerifier(), assertVerifiedAccountDeletionSession);
}
