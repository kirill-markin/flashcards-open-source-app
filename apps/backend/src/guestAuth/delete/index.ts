import { randomUUID } from "node:crypto";
import { anonymizeBillingForDeletedPersonInExecutor } from "../../billing/identity";
import { anonymizeProductAnalyticsInExecutor } from "../../productAnalytics/accountDeletion";
import {
  applyUserDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../../database";
import { HttpError } from "../../shared/errors";
import { hasCognitoIdentityMappingForUserInExecutor } from "../../auth/userIdentities";
import { loadWorkspaceManagementRowInExecutor } from "../../workspaces/queries";
import {
  assertWorkspaceIsSoleMember,
  assertWorkspaceOwner,
} from "../../workspaces/shared";
import {
  deleteUserSettingsInExecutor,
  deleteGuestWorkspaceIfOwnedBySoleMemberInExecutor,
  loadGuestSessionWithUserSettingsLockInExecutor,
  loadGuestWorkspaceIdInExecutor,
  revokeGuestSessionInExecutor,
} from "../store/index";

async function assertGuestWorkspaceCleanupAllowedInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  guestWorkspaceId: string,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUserId });
  const managedWorkspace = await loadWorkspaceManagementRowInExecutor(
    executor,
    guestUserId,
    guestWorkspaceId,
  );
  assertWorkspaceOwner(managedWorkspace.role);
  assertWorkspaceIsSoleMember(managedWorkspace.member_count);
}

export async function cleanupGuestSessionSourceInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  guestSessionId: string,
  guestWorkspaceId: string,
): Promise<void> {
  const deletedWorkspace = await deleteGuestWorkspaceIfOwnedBySoleMemberInExecutor(
    executor,
    guestUserId,
    guestWorkspaceId,
  );
  if (!deletedWorkspace) {
    await assertGuestWorkspaceCleanupAllowedInExecutor(executor, guestUserId, guestWorkspaceId);
    throw new Error(`Guest workspace cleanup delete did not remove workspace ${guestWorkspaceId}`);
  }

  await revokeGuestSessionInExecutor(executor, guestUserId, guestSessionId);
  await deleteUserSettingsInExecutor(executor, guestUserId);
}

/**
 * Deletes one live guest session and its server-owned source rows.
 *
 * This operation is intentionally not idempotent. Callers must provide a live
 * non-revoked guest token, and later attempts fail with `GUEST_AUTH_INVALID`.
 */
export async function deleteGuestSessionInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
): Promise<void> {
  const guestSession = await loadGuestSessionWithUserSettingsLockInExecutor(executor, guestToken);
  if (await hasCognitoIdentityMappingForUserInExecutor(executor, guestSession.userId)) {
    throw new HttpError(
      409,
      "Guest session is already linked to a signed-in account. Use /me/delete from that account instead.",
      "GUEST_SESSION_DELETE_LINKED_ACCOUNT",
    );
  }
  const guestWorkspaceId = await loadGuestWorkspaceIdInExecutor(executor, guestSession.userId);
  await cleanupGuestSessionSourceInExecutor(
    executor,
    guestSession.userId,
    guestSession.sessionId,
    guestWorkspaceId,
  );
  // Upgrades share source cleanup but keep the buyer and the analytics link.
  const pseudonym = randomUUID();
  const personUserIds = await anonymizeProductAnalyticsInExecutor(executor, guestSession.userId, pseudonym);
  await anonymizeBillingForDeletedPersonInExecutor(executor, personUserIds, pseudonym);
}
