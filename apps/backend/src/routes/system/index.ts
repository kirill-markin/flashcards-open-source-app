import { Hono } from "hono";
import { loadBrowserGuestAiTrialStatus } from "../../aiUsage/browserGuestTrial/repository";
import { createAgentDiscoveryEnvelope } from "../../agent/discovery";
import { getBrowserGuestCapabilities } from "../../guestAuth/webPlatform";
import { loadAiUsageStatus } from "../../aiUsage";
import {
  createAgentAccountEnvelope,
  loadAgentWorkspaceReplicaIdForSetup,
  shouldUseAgentSetupEnvelope,
} from "../../agent/setup";
import { unsafeQuery } from "../../database/unsafe";
import { updateGuestSessionAnalyticsPreferences } from "../../guestAuth/store/session";
import { createSourceDiscoveryResponse } from "../../shared/sourceDiscovery";
import { reviewPromptConfig } from "../../reviewPrompts/reviewPromptConfig";
import { getSessionCsrfToken } from "../../auth/requestSecurity";
import { getClientAccountIdentity, loadRequestContextFromRequest } from "../../server/requestContext";
import type { AppEnv } from "../../server/app";
import {
  registerAccountPreferencesRoutes,
  updateAccountPreferences,
} from "./account/accountPreferences";
import { registerAccountDeletionRoute } from "./account/accountDeletion";
import { registerAiUsageRoute } from "./aiUsage";
import { registerPaywallRoutes } from "./paywall";
import {
  ensurePublicProfileForUser,
  registerCommunityProfileRoutes,
  updateLeaderboardParticipation,
} from "./community/communityProfile";
import {
  acceptFriendInvitation,
  createFriendInvitation,
  previewFriendInvitation,
  registerFriendInvitationRoutes,
} from "./community/friendInvitations";
import {
  loadLeaderboardProfile,
  loadProgressLeaderboard,
  loadStreakLeaderboard,
  loadUserProgressReviewSchedule,
  loadUserProgressSeries,
  loadUserProgressSummary,
  registerProgressRoutes,
} from "./progress/progress";
import {
  loadReviewPlatformSummary,
  registerMobileReviewStatusRoutes,
} from "./mobileReviewStatus";
import type { SystemRoutesOptions } from "./types";

export function createSystemRoutes(options: SystemRoutesOptions): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const loadRequestContextFromRequestFn = options.loadRequestContextFromRequestFn ?? loadRequestContextFromRequest;
  const loadUserProgressReviewScheduleFn = options.loadUserProgressReviewScheduleFn ?? loadUserProgressReviewSchedule;
  const loadUserProgressSeriesFn = options.loadUserProgressSeriesFn ?? loadUserProgressSeries;
  const loadUserProgressSummaryFn = options.loadUserProgressSummaryFn ?? loadUserProgressSummary;
  const loadLeaderboardProfileFn = options.loadLeaderboardProfileFn ?? loadLeaderboardProfile;
  const loadProgressLeaderboardFn = options.loadProgressLeaderboardFn ?? loadProgressLeaderboard;
  const loadStreakLeaderboardFn = options.loadStreakLeaderboardFn ?? loadStreakLeaderboard;
  const loadReviewPlatformSummaryFn = options.loadReviewPlatformSummaryFn ?? loadReviewPlatformSummary;
  const loadAiUsageStatusFn = options.loadAiUsageStatusFn ?? loadAiUsageStatus;
  const updateAccountPreferencesFn = options.updateAccountPreferencesFn ?? updateAccountPreferences;
  const updateGuestSessionAnalyticsPreferencesFn = options.updateGuestSessionAnalyticsPreferencesFn
    ?? updateGuestSessionAnalyticsPreferences;
  const ensurePublicProfileForUserFn = options.ensurePublicProfileForUserFn ?? ensurePublicProfileForUser;
  const updateLeaderboardParticipationFn = options.updateLeaderboardParticipationFn ?? updateLeaderboardParticipation;
  const createFriendInvitationFn = options.createFriendInvitationFn ?? createFriendInvitation;
  const previewFriendInvitationFn = options.previewFriendInvitationFn ?? previewFriendInvitation;
  const acceptFriendInvitationFn = options.acceptFriendInvitationFn ?? acceptFriendInvitation;

  app.get("/", async (context) => context.json(createAgentDiscoveryEnvelope(context.req.url)));
  app.get("/agent", async (context) => context.json(createAgentDiscoveryEnvelope(context.req.url)));
  app.get("/openapi.json", async (context) => context.json(createSourceDiscoveryResponse(context.req.url)));
  app.get("/swagger.json", async (context) => context.json(createSourceDiscoveryResponse(context.req.url)));

  app.get("/health", async (context) => {
    const result = await unsafeQuery<Readonly<{ now: Date | string }>>("SELECT now() AS now", []);
    return context.json({
      status: "ok",
      service: "flashcards-open-source-app-backend",
      cloudContractVersion: 1,
      dbTime: result.rows[0]?.now ?? null,
    });
  });

  app.get("/me", async (context) => {
    const { requestAuthInputs, requestContext } = await loadRequestContextFromRequestFn(
      context.req.raw,
      options.allowedOrigins,
    );
    if (shouldUseAgentSetupEnvelope(requestContext.transport)) {
      const agentWorkspaceReplicaId = await loadAgentWorkspaceReplicaIdForSetup(requestContext);
      return context.json(createAgentAccountEnvelope(context.req.url, requestContext, agentWorkspaceReplicaId));
    }

    const identity = getClientAccountIdentity(requestContext);
    return context.json({
      userId: identity.originalClientUserId,
      canonicalAccountId: identity.canonicalAccountId,
      linkedAccountIds: identity.linkedAccountIds,
      selectedWorkspaceId: requestContext.selectedWorkspaceId,
      authTransport: requestContext.transport,
      browserGuestCapabilities: getBrowserGuestCapabilities(requestContext),
      csrfToken: requestContext.transport === "session" && requestAuthInputs.sessionToken !== undefined
        ? await getSessionCsrfToken(requestAuthInputs.sessionToken)
        : requestContext.guestCredentialSource === "cookie" && requestAuthInputs.guestSessionToken !== undefined
          ? await getSessionCsrfToken(requestAuthInputs.guestSessionToken)
          : null,
      profile: {
        email: requestContext.email,
        locale: requestContext.locale,
        createdAt: requestContext.userSettingsCreatedAt,
      },
      preferences: requestContext.preferences,
      reviewPrompts: reviewPromptConfig,
    });
  });

  registerAccountPreferencesRoutes(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
    updateAccountPreferencesFn,
    updateGuestSessionAnalyticsPreferencesFn,
  });
  registerPaywallRoutes(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
  });
  registerAiUsageRoute(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
    loadAiUsageStatusFn,
    loadBrowserGuestAiTrialStatusFn: options.loadBrowserGuestAiTrialStatusFn ?? loadBrowserGuestAiTrialStatus,
  });
  registerCommunityProfileRoutes(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
    ensurePublicProfileForUserFn,
    updateLeaderboardParticipationFn,
  });
  registerFriendInvitationRoutes(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
    createFriendInvitationFn,
    previewFriendInvitationFn,
    acceptFriendInvitationFn,
  });
  registerProgressRoutes(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
    loadUserProgressReviewScheduleFn,
    loadUserProgressSeriesFn,
    loadUserProgressSummaryFn,
    loadLeaderboardProfileFn,
    loadProgressLeaderboardFn,
    loadStreakLeaderboardFn,
  });
  registerMobileReviewStatusRoutes(app, {
    allowedOrigins: options.allowedOrigins,
    loadRequestContextFromRequestFn,
    loadReviewPlatformSummaryFn,
  });
  registerAccountDeletionRoute(app, {
    allowedOrigins: options.allowedOrigins,
  });

  return app;
}
