import { Hono } from "hono";
import { parseGuestSessionIdempotencyKeyValue } from "../guestAuth/session/idempotencyKey";
import {
  initializeGuestCardAdditionOnboarding,
  parseOfflineCardAdditionOnboarding,
} from "../guestAuth/firstCardAdditionOnboarding";
import { completeGuestUpgradeInBackground, guestTransferPending } from "../guestAuth/background";
import { assertGuestRequestSupportsProduct } from "../guestAuth/webPlatform";
import { authenticateRequest, parseAuthorizationHeader, tryAuthenticateGuestTransfer } from "../auth";
import { HttpError } from "../shared/errors";
import {
  completeGuestUpgrade,
  createGuestSession,
  deleteGuestSession,
  linkGuestAnalyticsIdentity,
  prepareGuestUpgrade,
  type GuestSessionPlatform,
  type GuestUpgradeCompleteCapabilities,
  type GuestUpgradeSelection,
} from "../guestAuth";
import {
  expectBoolean,
  expectNonEmptyString,
  expectRecord,
  parseJsonBody,
} from "../server/requestParsing";
import { createBackendFailureDetails } from "../server/logging";
import {
  addBackendBreadcrumb,
  createBackendObservationScope,
  normalizeCaughtError,
  type BackendObservationScope,
} from "../observability/sentry";
import { reportBackendExceptionOrBreadcrumb } from "../observability/reporting";
import {
  enforceGuestCookieCsrfProtection,
  enforceSessionCsrfProtection,
  extractRequestAuthInputs,
  toAuthRequest,
} from "../auth/requestSecurity";
import { isWorkspaceId } from "../workspaces/identity";
import type { AppEnv } from "../server/app";
import { getAllowedBrowserOrigins } from "../server/browserCors";

type GuestSessionEnvelope = Readonly<{
  guestToken: string;
  userId: string;
  workspaceId: string;
}>;

type GuestUpgradePrepareEnvelope = Readonly<{
  mode: "bound" | "merge_required";
  demoOnlyDestinationWorkspaceId?: string;
}>;

type GuestUpgradeCompleteEnvelope = Readonly<{
  workspace: Readonly<{
    workspaceId: string;
    name: string;
    createdAt: string;
    isSelected: true;
  }>;
  droppedEntities?: Readonly<{
    cardIds: ReadonlyArray<string>;
    deckIds: ReadonlyArray<string>;
    reviewEventIds: ReadonlyArray<string>;
    // Absent when replaying a guest upgrade recorded before media assets merged.
    mediaAssetIds?: ReadonlyArray<string>;
  }>;
}>;

type GuestAuthRoutesOptions = Readonly<{
  authenticateRequestFn?: typeof authenticateRequest;
  createGuestSessionFn?: typeof createGuestSession;
  completeGuestUpgradeFn?: typeof completeGuestUpgrade;
  deleteGuestSessionFn?: typeof deleteGuestSession;
  linkGuestAnalyticsIdentityFn?: typeof linkGuestAnalyticsIdentity;
}>;

type GuestSessionCreateRequest = Readonly<{
  platform: GuestSessionPlatform | null;
  idempotencyKey: string | null;
}>;

function parseGuestSessionPlatformValue(value: unknown): GuestSessionPlatform | null {
  if (value === undefined) {
    // Pre-1.7.0 iOS/Android clients create guest sessions without platform.
    // Keep this unbound legacy path until those mobile versions are no longer supported.
    return null;
  }

  if (typeof value !== "string") {
    throw new HttpError(400, "platform must be ios, android, or web", "GUEST_SESSION_PLATFORM_INVALID");
  }

  // A web guest session is an analytics credential and nothing more: guest sync stays refused for it
  // in routes/sync/guestPlatform.ts, so issuing one never opens cloud sync to a signed-out browser.
  const platform = value.trim();
  if (platform === "ios" || platform === "android" || platform === "web") {
    return platform;
  }

  throw new HttpError(400, "platform must be ios, android, or web", "GUEST_SESSION_PLATFORM_INVALID");
}

async function parseGuestSessionCreateRequest(request: Request): Promise<GuestSessionCreateRequest> {
  const rawBody = await request.text();
  if (rawBody.trim() === "") {
    // Pre-1.7.0 iOS/Android clients create guest sessions with an empty body.
    // Keep this unbound legacy path until those mobile versions are no longer supported.
    return { platform: null, idempotencyKey: null };
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody) as unknown;
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }

  const body = expectRecord(parsedBody);
  return {
    platform: parseGuestSessionPlatformValue(body.platform),
    idempotencyKey: parseGuestSessionIdempotencyKeyValue(body.idempotencyKey),
  };
}

function parseGuestUpgradeSelection(value: unknown): GuestUpgradeSelection {
  const body = expectRecord(value);
  const type = expectNonEmptyString(body.type, "selection.type");
  if (type === "create_new") {
    return {
      type: "create_new",
      ...(body.name === undefined ? {} : { name: expectNonEmptyString(body.name, "selection.name") }),
    };
  }

  if (type === "existing") {
    return {
      type: "existing",
      workspaceId: expectNonEmptyString(body.workspaceId, "selection.workspaceId"),
      ...(body.discardDemoOnly === undefined ? {}
        : { discardDemoOnly: expectBoolean(body.discardDemoOnly, "selection.discardDemoOnly") }),
    };
  }

  throw new HttpError(400, "selection.type is invalid", "GUEST_UPGRADE_SELECTION_INVALID");
}

function parseGuestUpgradeCompleteCapabilities(
  body: Readonly<Record<string, unknown>>,
): GuestUpgradeCompleteCapabilities {
  const hasGuestDrainCapability = body.guestWorkspaceSyncedAndOutboxDrained !== undefined;
  const hasDroppedEntitiesCapability = body.supportsDroppedEntities !== undefined;
  const guestWorkspaceSyncedAndOutboxDrained = !hasGuestDrainCapability
    ? false
    : expectBoolean(
      body.guestWorkspaceSyncedAndOutboxDrained,
      "guestWorkspaceSyncedAndOutboxDrained",
    );

  if (!hasDroppedEntitiesCapability) {
    return {
      guestWorkspaceSyncedAndOutboxDrained,
      requiresGuestWorkspaceSyncedAndOutboxDrained: hasGuestDrainCapability,
      supportsDroppedEntities: false,
    };
  }

  return {
    guestWorkspaceSyncedAndOutboxDrained,
    requiresGuestWorkspaceSyncedAndOutboxDrained: true,
    supportsDroppedEntities: expectBoolean(body.supportsDroppedEntities, "supportsDroppedEntities"),
  };
}

function expectGuestAuthorizationToken(authorizationHeader: string | undefined): string {
  if (authorizationHeader === undefined || !authorizationHeader.startsWith("Guest ")) {
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }

  const guestToken = authorizationHeader.slice(6).trim();
  if (guestToken === "") {
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }

  return guestToken;
}

function createGuestUpgradeScope(
  requestId: string,
  route: string,
  method: string,
  userId: string,
  clientAppVersion: string | null,
  clientPlatform: string | null,
): BackendObservationScope {
  return createBackendObservationScope(
    "backend-api",
    requestId,
    route,
    method,
    userId,
    null,
    null,
    null,
    null,
    clientAppVersion,
    clientPlatform,
  );
}

export function createGuestAuthRoutes(options: GuestAuthRoutesOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const authenticateRequestFn = options.authenticateRequestFn ?? authenticateRequest;
  const createGuestSessionFn = options.createGuestSessionFn ?? createGuestSession;
  const completeGuestUpgradeFn = options.completeGuestUpgradeFn ?? completeGuestUpgrade;
  const deleteGuestSessionFn = options.deleteGuestSessionFn ?? deleteGuestSession;
  const linkGuestAnalyticsIdentityFn = options.linkGuestAnalyticsIdentityFn ?? linkGuestAnalyticsIdentity;

  app.post("/guest-auth/session", async (context) => {
    const createRequest = await parseGuestSessionCreateRequest(context.req.raw);
    const session = await createGuestSessionFn(createRequest.platform, createRequest.idempotencyKey);
    return context.json({
      guestToken: session.guestToken,
      userId: session.userId,
      workspaceId: session.workspaceId,
    } satisfies GuestSessionEnvelope);
  });

  // Compare client creation times strictly after firstCardAdditionOnboardingResetAt, the original
  // cutoff returned as a microsecond-precision UTC timestamp or null here, in /me and in
  // /me/preferences. Only the server-authored cutoff is capped at adoption time.
  // Retry the same payload on BUSY. On CLOCK_SKEW, keep the original reset for a later retry
  // when it is within the accepted window.
  app.post("/guest-auth/first-card-addition-onboarding", async (context) => {
    context.header("Cache-Control", "no-store");
    const request = context.req.raw;
    const requestAuthInputs = extractRequestAuthInputs(request);
    const auth = await authenticateRequestFn(toAuthRequest(requestAuthInputs));
    if (auth.transport === "none") {
      throw new HttpError(401, "Authentication failed. Sign in again.", "AUTH_UNAUTHORIZED");
    }
    if (auth.transport !== "guest" || auth.guestSessionId === null) {
      throw new HttpError(403, "Use a guest session to initialize first card addition onboarding.",
        "GUEST_CARD_ADDITION_ONBOARDING_GUEST_AUTH_REQUIRED");
    }
    assertGuestRequestSupportsProduct(auth);
    if (auth.guestCredentialSource === "cookie") {
      await enforceGuestCookieCsrfProtection(request.method, requestAuthInputs, getAllowedBrowserOrigins());
    }
    const authorization = parseAuthorizationHeader(requestAuthInputs.authorizationHeader);
    const guestToken = authorization.scheme === "guest" ? authorization.token : requestAuthInputs.guestSessionToken;
    if (guestToken === undefined) {
      throw new HttpError(401, "An active, unbound guest session is required.", "GUEST_AUTH_INVALID");
    }
    const input = parseOfflineCardAdditionOnboarding(await parseJsonBody(request));
    const onboarding = await initializeGuestCardAdditionOnboarding(auth.userId, auth.guestSessionId, guestToken, input);
    return context.json(onboarding);
  });

  // Claims a guest identity's analytics history for the account that just signed in on this browser
  // or install. The guest token travels in the body, like the upgrade routes, because the request is
  // authenticated as the account rather than as the guest.
  //
  // A `web` guest platform is accepted on purpose. The default-deny gate in
  // server/requestContext.ts reads the credential on the request, which here is the account's, and a
  // web guest is exactly what this route exists to claim.
  //
  // Like the upgrade routes, this one never loads a request context, so the 410 ACCOUNT_DELETED gate
  // that requestContext.ts applies elsewhere is not reached here. The Cognito subject is therefore
  // passed to the writer, which takes the identity lifecycle lock and asserts the subject is not
  // deleted inside its own transaction.
  app.post("/guest-auth/identity/link", async (context) => {
    const auth = await authenticateRequestFn(toAuthRequest(extractRequestAuthInputs(context.req.raw)));
    if (auth.transport !== "bearer" && auth.transport !== "session") {
      throw new HttpError(
        403,
        "Sign in before linking this guest identity.",
        "GUEST_IDENTITY_LINK_HUMAN_AUTH_REQUIRED",
      );
    }

    const body = expectRecord(await parseJsonBody(context.req.raw));
    const guestToken = expectNonEmptyString(body.guestToken, "guestToken");
    // Only the Cognito subject is passed on. The account user id behind it is resolved inside the
    // writer's transaction under the identity lifecycle lock, exactly as the upgrade routes resolve
    // their target, because auth.userId falls back to the raw subject when no mapping exists yet.
    await linkGuestAnalyticsIdentityFn(guestToken, auth.subjectUserId);
    return context.json({ ok: true } as const);
  });

  app.post("/guest-auth/session/delete", async (context) => {
    const requestAuthInputs = extractRequestAuthInputs(context.req.raw);
    const auth = await authenticateRequestFn(toAuthRequest(requestAuthInputs));
    if (auth.transport !== "guest") {
      throw new HttpError(
        403,
        "Delete guest session requires Guest authentication.",
        "GUEST_SESSION_DELETE_GUEST_AUTH_REQUIRED",
      );
    }

    const guestToken = expectGuestAuthorizationToken(requestAuthInputs.authorizationHeader);
    await deleteGuestSessionFn(guestToken);
    return context.json({ ok: true } as const);
  });

  app.post("/guest-auth/upgrade/prepare", async (context) => {
    const auth = await authenticateRequestFn(toAuthRequest(extractRequestAuthInputs(context.req.raw)));
    if (auth.transport !== "bearer" && auth.transport !== "session") {
      throw new HttpError(403, "Sign in before upgrading this guest session.", "GUEST_UPGRADE_HUMAN_AUTH_REQUIRED");
    }

    const body = expectRecord(await parseJsonBody(context.req.raw));
    const guestToken = expectNonEmptyString(body.guestToken, "guestToken");
    const result = await prepareGuestUpgrade(guestToken, auth.subjectUserId, auth.email);
    return context.json({
      ...result,
    } satisfies GuestUpgradePrepareEnvelope);
  });

  app.post("/guest-auth/upgrade/complete", async (context) => {
    const inputs = extractRequestAuthInputs(context.req.raw);
    const body = expectRecord(await parseJsonBody(context.req.raw));
    const supportsBackgroundTransfer = body.supportsBackgroundTransfer !== undefined
      && expectBoolean(body.supportsBackgroundTransfer, "supportsBackgroundTransfer");
    const authenticate = supportsBackgroundTransfer ? tryAuthenticateGuestTransfer : authenticateRequestFn;
    const auth = await authenticate(toAuthRequest(inputs));
    if (auth !== null && auth.transport !== "bearer" && auth.transport !== "session") {
      throw new HttpError(403, "Sign in before upgrading this guest session.", "GUEST_UPGRADE_HUMAN_AUTH_REQUIRED");
    }

    const requestId = context.get("requestId");
    const guestToken = expectNonEmptyString(body.guestToken, "guestToken");
    const selection = parseGuestUpgradeSelection(body.selection);
    const capabilities = parseGuestUpgradeCompleteCapabilities(body);
    if (supportsBackgroundTransfer && inputs.sessionToken !== undefined
        && parseAuthorizationHeader(inputs.authorizationHeader).scheme !== "bearer") {
      await enforceSessionCsrfProtection(context.req.method, inputs, getAllowedBrowserOrigins());
    }

    if (auth === null) return context.json(guestTransferPending, 202);
    const requestDetails = {
      selectionType: selection.type,
      guestWorkspaceSyncedAndOutboxDrained: capabilities.guestWorkspaceSyncedAndOutboxDrained,
      requiresGuestWorkspaceSyncedAndOutboxDrained: capabilities.requiresGuestWorkspaceSyncedAndOutboxDrained,
      supportsDroppedEntities: capabilities.supportsDroppedEntities,
      targetSubjectUserId: auth.subjectUserId,
    };
    try {
      const result = supportsBackgroundTransfer
        ? await completeGuestUpgradeInBackground(guestToken, auth.subjectUserId, selection, capabilities, "native")
        : await completeGuestUpgradeFn(guestToken, auth.subjectUserId, selection, capabilities);
      const completion = "status" in result ? null : result;
      addBackendBreadcrumb({
        action: "guest_upgrade_complete",
        scope: createGuestUpgradeScope(requestId, context.req.path, context.req.method, completion?.targetUserId ?? auth.userId, context.get("clientAppVersion"), context.get("clientPlatform")),
        details: {
          ...requestDetails,
          statusCode: completion === null ? 202 : 200,
          guestSessionId: completion?.guestSessionId ?? null,
          targetUserId: completion?.targetUserId ?? auth.userId,
          targetWorkspaceId: completion?.targetWorkspaceId ?? null,
          completionKind: completion?.outcome ?? "pending",
        },
      });
      if ("status" in result) return context.json(result, 202);

      const response: GuestUpgradeCompleteEnvelope = result.droppedEntities === undefined
        ? {
          workspace: result.workspace,
        }
        : {
          workspace: result.workspace,
          droppedEntities: result.droppedEntities,
        };
      return context.json(response);
    } catch (error) {
      const scope = createGuestUpgradeScope(requestId, context.req.path, context.req.method, auth.userId, context.get("clientAppVersion"), context.get("clientPlatform"));
      const details = {
        ...requestDetails,
        requestedExistingWorkspaceId: selection.type === "existing" && isWorkspaceId(selection.workspaceId)
          ? selection.workspaceId
          : null,
        guestSessionId: null,
        targetUserId: auth.userId,
        targetWorkspaceId: null,
        completionKind: null,
        ...createBackendFailureDetails(error),
      };
      reportBackendExceptionOrBreadcrumb(
        error,
        { action: "guest_upgrade_complete_error", error: normalizeCaughtError(error), scope, details },
        { action: "guest_upgrade_complete_error", scope, details },
      );
      throw error;
    }
  });

  return app;
}
