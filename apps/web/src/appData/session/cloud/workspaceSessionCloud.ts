import { getStableInstallationId } from "../../../clientIdentity";
import type { LocalBrowserDataCleanupReason } from "../../../accountDeletion";
import type { CloudSettings, SessionInfo } from "../../../types";
import { hasLinkedAccountContinuity, projectSessionToLocalOwner } from "../../../api/transport/sessionIdentity";
import { SyncCacheOwnerChangedError, type VerifiedSyncAccount } from "../../../localDb/sync/cloudSettings";

export function verifiedSyncAccount(session: SessionInfo): VerifiedSyncAccount {
  const canonicalAccountId = session.canonicalAccountId ?? session.userId;
  if (canonicalAccountId === session.userId) return { canonicalAccountId, linkedAccountIds: [session.userId] };
  if (canonicalAccountId.trim() === "" || session.browserGuestCapabilities?.isGuest === true
    || session.linkedAccountIds === undefined || !hasLinkedAccountContinuity(session, session.userId)) {
    throw new SyncCacheOwnerChangedError("The verified account does not include this browser's sync owner. Reload the page.");
  }
  return { canonicalAccountId, linkedAccountIds: session.linkedAccountIds };
}

type VerifiedCloudSettings = CloudSettings & Readonly<{ syncAccount: VerifiedSyncAccount }>;

export function buildLinkingReadyCloudSettings(
  session: SessionInfo,
  persistedCloudSettings: CloudSettings | null,
): VerifiedCloudSettings {
  const localSession = projectSessionToLocalOwner(session, persistedCloudSettings?.linkedUserId ?? null);
  const sameOwnerSettings = persistedCloudSettings?.linkedUserId === localSession.userId
    ? persistedCloudSettings
    : null;
  return {
    syncAccount: verifiedSyncAccount(localSession),
    installationId: sameOwnerSettings?.installationId ?? getStableInstallationId(),
    cloudState: session.browserGuestCapabilities?.isGuest === true ? "guest" : "linking-ready",
    linkedUserId: localSession.userId,
    linkedWorkspaceId: sameOwnerSettings?.linkedWorkspaceId ?? null,
    linkedEmail: session.profile.email,
    onboardingCompleted: session.selectedWorkspaceId !== null,
    updatedAt: new Date().toISOString(),
  };
}

export function buildLinkedCloudSettings(
  session: SessionInfo,
  workspaceId: string,
  persistedCloudSettings: Pick<CloudSettings, "linkedUserId" | "installationId"> | null,
): VerifiedCloudSettings {
  const localSession = projectSessionToLocalOwner(session, persistedCloudSettings?.linkedUserId ?? null);
  return {
    syncAccount: verifiedSyncAccount(localSession),
    installationId: persistedCloudSettings?.linkedUserId === localSession.userId
      ? persistedCloudSettings.installationId
      : getStableInstallationId(),
    cloudState: session.browserGuestCapabilities?.isGuest === true ? "guest" : "linked",
    linkedUserId: localSession.userId,
    linkedWorkspaceId: workspaceId,
    linkedEmail: session.profile.email,
    onboardingCompleted: true,
    updatedAt: new Date().toISOString(),
  };
}

export function resolveLocalDataCleanupReasonForVerifiedSession(
  persistedCloudSettings: CloudSettings | null,
  currentSession: SessionInfo,
  wasBrowserReauthRequired: boolean,
): LocalBrowserDataCleanupReason | null {
  if (persistedCloudSettings === null) {
    return wasBrowserReauthRequired ? "reauth_owner_unknown" : null;
  }

  const localSession = projectSessionToLocalOwner(currentSession, persistedCloudSettings.linkedUserId);
  if (persistedCloudSettings.linkedUserId === localSession.userId) {
    return null;
  }

  if (persistedCloudSettings.linkedUserId === null) {
    return wasBrowserReauthRequired ? "reauth_owner_unknown" : null;
  }

  if (persistedCloudSettings.cloudState === "guest") {
    throw new Error("Guest ownership must be converted before replacing the local account data.");
  }
  return "confirmed_account_switch";
}

export function shouldClearLocalDataForVerifiedSession(
  persistedCloudSettings: CloudSettings | null,
  currentSession: SessionInfo,
  wasBrowserReauthRequired: boolean,
): boolean {
  return resolveLocalDataCleanupReasonForVerifiedSession(
    persistedCloudSettings,
    currentSession,
    wasBrowserReauthRequired,
  ) !== null;
}
