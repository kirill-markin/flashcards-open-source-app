import {
  applyUserDatabaseScopeInExecutor,
  applyWorkspaceDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../../database";
import {
  bindCognitoIdentityMappingInExecutor,
  hasCognitoIdentityMappingForUserInExecutor,
  loadCognitoIdentityMappingInExecutor,
  lockCognitoIdentityLifecycleInExecutor,
  lockAccountLifecyclesInExecutor,
  resolveCanonicalAccountIdInExecutor,
} from "../../auth/userIdentities";
import { assertSubjectIsNotDeletedInExecutor } from "../../auth/deletedSubjects";
import { reviewDeferralBasisSql } from "../../cards/reviewDeferralsSql";
import { transferAiUsageToUpgradedAccountInExecutor } from "../../aiUsage/identity";
import { transferGuestAiConsentInExecutor } from "../../aiConsent";
import { transferPaywallStateToUpgradedAccountInExecutor } from "../../paywallState";
import { transferBillingToUpgradedAccountInExecutor } from "../../billing/identity";
import { HttpError } from "../../shared/errors";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import {
  captureBackendWarning,
  createBackendObservationScope,
} from "../../observability/sentry";
import {
  AUTO_CREATED_WORKSPACE_NAME,
  createWorkspaceInExecutor,
} from "../../workspaces";
import {
  lockUserSettingsForWorkspaceLifecycleInExecutor,
  UserSettingsRowNotFoundError,
} from "../../workspaces/state";
import {
  lockWorkspaceAccessLifecycleInExecutor,
  lockWorkspaceMembershipLifecyclesInExecutor,
} from "../../workspaces/accessLocks";
import { loadWorkspaceChatInstructionsWithExecutor } from "../../workspaces/chatInstructions";
import { normalizeWorkspaceId } from "../../workspaces/identity";
import { loadWorkspaceManagementRowInExecutor } from "../../workspaces/queries";
import { cleanupGuestSessionSourceInExecutor } from "../delete/index";
import { discardGuestDemoOnlyInExecutor, mergeGuestWorkspaceIntoTargetInExecutor } from "../merge/index";
import {
  carryGuestAccentColorsToAccountInExecutor,
  carryGuestAnalyticsConsentToAccountInExecutor,
  carryGuestCardAdditionOnboardingToAccountInExecutor,
  carryGuestFirstReviewOnboardingToAccountInExecutor,
  carryGuestProductAnalyticsEnabledToAccountInExecutor,
  carryGuestSuggestionsToAccountInExecutor,
  carryGuestThemeToAccountInExecutor,
  loadGuestOwnedWorkspaceIdsInExecutor,
  loadGuestSessionRecordInExecutor,
  lockGuestSessionForUpgradeInExecutor,
  loadGuestSessionWithUserSettingsLockInExecutor,
  loadGuestUpgradeReplayByGuestTokenInExecutor,
  loadGuestUpgradeReplayInExecutor,
  loadGuestWorkspaceIdInExecutor,
  loadGuestDemoOnlyCardInExecutor,
  loadDemoOnlyDestinationWorkspaceIdInExecutor,
  loadWorkspaceNameInExecutor,
  loadWorkspaceSummaryInExecutor,
  recordGuestUpgradeHistoryInExecutor,
  requireMappedReplicaId,
  selectWorkspaceForUserInExecutor,
  transferGuestFeedbackInExecutor,
  transferGuestPublicProfileInExecutor,
  transferGuestOwnedWorkspacesInExecutor,
  tryLockGuestAccountWriterFenceInExecutor,
  type GuestUpgradeReplayRecord,
  updateUserEmailInExecutor,
  type GuestSessionRecord,
} from "../store/index";
import { guestSessionSecretHash, type GuestSessionProof } from "../shared";
import {
  assertGuestPlatformSupportsSurface,
  webGuestUpgradeRefusal,
} from "../webPlatform";
import type {
  GuestUpgradeCompleteCapabilities,
  GuestUpgradeCompletion,
  GuestUpgradePreparation,
  GuestUpgradeDroppedEntities,
  GuestUpgradeHistoryWrite,
  GuestUpgradeResolution,
  GuestUpgradeSelection,
} from "../types";

function createDroppedEntitiesUnsupportedReplayError(): HttpError {
  return new HttpError(
    409,
    "Guest upgrade replay includes dropped entities, but this client did not declare supportsDroppedEntities. Retry /guest-auth/upgrade/complete with supportsDroppedEntities: true.",
    "GUEST_UPGRADE_DROPPED_ENTITIES_UNSUPPORTED",
  );
}

export function createGuestWorkspaceNotDrainedError(): HttpError {
  return new HttpError(
    409,
    "Guest upgrade merge requires the current guest workspace to be fully synced and the local guest outbox to be empty. Sync the guest workspace, wait until the guest outbox is empty, then retry /guest-auth/upgrade/complete with guestWorkspaceSyncedAndOutboxDrained: true.",
    "GUEST_UPGRADE_GUEST_SYNC_NOT_DRAINED",
  );
}

export function createGuestUpgradeAccountRequiredError(): HttpError {
  return new HttpError(409, "Create or sign in to the destination account first.", "GUEST_UPGRADE_ACCOUNT_REQUIRED");
}

export type GuestUpgradeAdmission = "native" | "browser";

type GuestUpgradeReplayRequest = Readonly<{
  selection: GuestUpgradeSelection;
  strictSelection: boolean;
}>;

export function assertGuestUpgradeSupportedSession(
  session: GuestSessionRecord,
  admission: GuestUpgradeAdmission,
): void {
  if (admission === "browser") {
    if (session.purpose !== "browser_product" || session.platform !== "web") {
      throw new HttpError(401, "This credential cannot convert a browser guest. Resume the original browser guest cookie.", "GUEST_AUTH_INVALID");
    }
    return;
  }
  assertGuestPlatformSupportsSurface(session.platform, webGuestUpgradeRefusal);
}

function toUniqueSortedUserIds(userIds: ReadonlyArray<string>): Array<string> {
  return [...new Set(userIds)].sort((left, right) => left.localeCompare(right));
}

function assertGuestWorkspaceSyncedAndOutboxDrained(
  capabilities: GuestUpgradeCompleteCapabilities,
): void {
  if (
    capabilities.requiresGuestWorkspaceSyncedAndOutboxDrained &&
    !capabilities.guestWorkspaceSyncedAndOutboxDrained
  ) {
    throw createGuestWorkspaceNotDrainedError();
  }
}

/**
 * A guest user bound to a Cognito subject is that subject's account. A leftover guest token must
 * neither bind a second subject to it nor merge it into another account, which deletes it.
 */
export async function assertGuestOwnerIsNotRetiredInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
): Promise<void> {
  if (await resolveCanonicalAccountIdInExecutor(executor, guestUserId) !== guestUserId) {
    throw new HttpError(401, "Guest account ownership changed. Continue with the signed-in account.", "GUEST_AUTH_INVALID");
  }
}

export async function assertGuestUserIsNotAnAccountInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  admission: GuestUpgradeAdmission,
): Promise<void> {
  if (await hasCognitoIdentityMappingForUserInExecutor(executor, guestUserId)) {
    if (admission === "browser") throw createBrowserUpgradeIdentityMismatchError();
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }
}

async function lockGuestUpgradeUserSettingsRowsInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<boolean> {
  const userIds = toUniqueSortedUserIds([guestUserId, targetUserId]);

  for (const userId of userIds) {
    try {
      await lockUserSettingsForWorkspaceLifecycleInExecutor(executor, userId);
    } catch (error) {
      if (error instanceof UserSettingsRowNotFoundError) {
        if (error.userId === guestUserId) {
          return false;
        }

        if (error.userId === targetUserId) {
          throw createGuestUpgradeAccountRequiredError();
        }
      }

      throw error;
    }
  }

  return true;
}

async function lockGuestSessionAfterUserSettingsInExecutor(
  executor: DatabaseExecutor,
  proof: GuestSessionProof,
  unlockedSession: GuestSessionRecord,
  targetUserId: string,
): Promise<GuestSessionRecord | null> {
  const lockedUserSettings = await lockGuestUpgradeUserSettingsRowsInExecutor(
    executor,
    unlockedSession.userId,
    targetUserId,
  );
  if (!lockedUserSettings) {
    return null;
  }

  const lockedSession = await lockGuestSessionForUpgradeInExecutor(executor, proof);
  if (
    lockedSession === null
    || lockedSession.sessionId !== unlockedSession.sessionId
    || lockedSession.userId !== unlockedSession.userId
  ) {
    return null;
  }

  return lockedSession;
}

function logSuspiciousGuestUpgradeReplay(
  reason:
    | "deleted_session_subject_mismatch"
    | "revoked_session_without_history"
    | "revoked_session_subject_mismatch",
  guestSessionId: string | null,
  targetSubjectUserId: string,
  historyTargetSubjectUserId: string | null,
): void {
  captureBackendWarning({
    action: "guest_upgrade_complete_suspicious",
    message: "Guest upgrade completion hit a suspicious replay state.",
    scope: createBackendObservationScope(
      "backend-api",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      guestSessionId,
      null,
      null,
    ),
    details: {
      reason,
      guestSessionId,
      targetSubjectUserId,
      historyTargetSubjectUserId,
    },
  });
}

async function createGuestUpgradeReplayCompletionInExecutor(
  executor: DatabaseExecutor,
  replay: Readonly<{
    sourceGuestUserId: string;
    sourceGuestSessionId: string;
    targetSubjectUserId: string;
    targetUserId: string;
    canonicalTargetUserId: string;
    targetWorkspaceId: string;
    droppedEntities?: GuestUpgradeDroppedEntities;
  }>,
  capabilities: GuestUpgradeCompleteCapabilities,
): Promise<GuestUpgradeCompletion> {
  if (replay.droppedEntities !== undefined && !capabilities.supportsDroppedEntities) {
    throw createDroppedEntitiesUnsupportedReplayError();
  }

  return {
    workspace: await loadWorkspaceSummaryInExecutor(
      executor,
      replay.canonicalTargetUserId,
      replay.targetWorkspaceId,
    ),
    outcome: "idempotent_replay",
    guestSessionId: replay.sourceGuestSessionId,
    guestUserId: replay.sourceGuestUserId,
    guestPlatform: null,
    targetSubjectUserId: replay.targetSubjectUserId,
    targetUserId: replay.targetUserId,
    targetWorkspaceId: replay.targetWorkspaceId,
    ...(replay.droppedEntities === undefined
      ? {}
      : { droppedEntities: replay.droppedEntities }),
  };
}

/**
 * Replays the post-merge completion payload after the original guest session
 * has already been revoked.
 *
 * Because this path only returns stored merge history and never accepts local
 * outbox rows, it intentionally does not require the fresh-merge guest drain
 * assertion. The only replay-time client capability gate is whether the stored
 * result includes dropped entities the caller must be able to handle.
 */
async function resolveRevokedGuestUpgradeReplayInExecutor(
  executor: DatabaseExecutor,
  guestSessionId: string,
  cognitoSubject: string,
  capabilities: GuestUpgradeCompleteCapabilities,
  request: GuestUpgradeReplayRequest,
): Promise<GuestUpgradeCompletion> {
  const replay = await loadGuestUpgradeReplayInExecutor(executor, guestSessionId);
  if (replay === null) {
    logSuspiciousGuestUpgradeReplay(
      "revoked_session_without_history",
      guestSessionId,
      cognitoSubject,
      null,
    );
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }

  const mapping = await loadCognitoIdentityMappingInExecutor(executor, cognitoSubject);
  if (mapping === null || mapping.userId !== replay.canonicalTargetUserId) {
    logSuspiciousGuestUpgradeReplay(
      "revoked_session_subject_mismatch",
      guestSessionId,
      cognitoSubject,
      replay.targetSubjectUserId,
    );
    if (request.strictSelection) throw createBrowserUpgradeIdentityMismatchError();
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }

  assertGuestUpgradeReplaySelection(replay, request);
  return createGuestUpgradeReplayCompletionInExecutor(executor, { ...replay, targetSubjectUserId: cognitoSubject }, capabilities);
}

/**
 * Replays committed merge history when the source guest user cleanup has
 * already cascaded away the original auth.guest_sessions row.
 */
async function resolveDeletedGuestUpgradeReplayInExecutor(
  executor: DatabaseExecutor,
  proof: GuestSessionProof,
  cognitoSubject: string,
  capabilities: GuestUpgradeCompleteCapabilities,
  request: GuestUpgradeReplayRequest,
): Promise<GuestUpgradeCompletion> {
  const replay = await loadGuestUpgradeReplayByGuestTokenInExecutor(executor, proof);
  if (replay === null) {
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }

  const mapping = await loadCognitoIdentityMappingInExecutor(executor, cognitoSubject);
  if (mapping === null || mapping.userId !== replay.canonicalTargetUserId) {
    logSuspiciousGuestUpgradeReplay(
      "deleted_session_subject_mismatch",
      replay.sourceGuestSessionId,
      cognitoSubject,
      replay.targetSubjectUserId,
    );
    if (request.strictSelection) throw createBrowserUpgradeIdentityMismatchError();
    throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  }

  assertGuestUpgradeReplaySelection(replay, request);
  return createGuestUpgradeReplayCompletionInExecutor(executor, { ...replay, targetSubjectUserId: cognitoSubject }, capabilities);
}

type GuestReviewDeferral = Readonly<{
  card_id: string;
  deferred_until: string | null;
  observed_fsrs_last_reviewed_at: string | null;
  source_reviewed_at: string | null;
  cleared_revision: string | null;
  client_updated_at: string;
  authored_at: string;
  last_modified_by_replica_id: string;
  last_operation_id: string;
  deleted_at: string | null;
}>;

// A grade clears a hold on its old basis. Undo still needs that operation ID,
// even though the deadline can no longer compete on the new schedule.
async function loadGuestReviewDeferralsInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
): Promise<ReadonlyArray<GuestReviewDeferral>> {
  await applyWorkspaceDatabaseScopeInExecutor(executor, { userId, workspaceId });
  const result = await executor.query<GuestReviewDeferral>(
    `SELECT deferral.card_id, deferral.deferred_until::text, deferral.observed_fsrs_last_reviewed_at::text,
      cards.fsrs_last_reviewed_at::text AS source_reviewed_at,
      CASE WHEN NOT basis.matches THEN deferral.observed_maintenance_revision END AS cleared_revision,
      COALESCE(latest.client_updated_at, deferral.client_updated_at)::text AS authored_at,
      deferral.client_updated_at::text, deferral.last_modified_by_replica_id, deferral.last_operation_id, deferral.deleted_at::text
    FROM content.cards AS cards JOIN content.review_deferrals AS deferral USING (workspace_id, card_id)
    CROSS JOIN LATERAL (SELECT (${reviewDeferralBasisSql("deferral")}) AS matches) AS basis
    LEFT JOIN LATERAL (
      SELECT client_updated_at FROM sync.hot_changes
      WHERE workspace_id = $2 AND entity_type = 'review_deferral' AND entity_id = deferral.deferral_id::text
      ORDER BY change_id DESC LIMIT 1
    ) AS latest ON true
    WHERE deferral.user_id = $1 AND deferral.workspace_id = $2
      AND cards.status = 'active' AND cards.deleted_at IS NULL
      AND (basis.matches OR (deferral.deleted_at IS NOT NULL AND deferral.card_id IN (
        SELECT card_id FROM content.study_action_stack WHERE kind = 'review_rating'
      )))`,
    [userId, workspaceId],
  );
  return result.rows;
}

async function restoreGuestReviewDeferralsInExecutor(
  executor: DatabaseExecutor,
  history: GuestUpgradeHistoryWrite,
  holds: ReadonlyArray<GuestReviewDeferral>,
): Promise<void> {
  const dropped = new Set(history.droppedEntities?.cardIds);
  const retained = holds.filter((hold) => !dropped.has(hold.card_id)).map((hold) => ({
    ...hold,
    last_modified_by_replica_id: requireMappedReplicaId(history.replicaIdMap, hold.last_modified_by_replica_id),
  }));
  if (retained.length === 0) return;

  const { targetUserId: userId, targetWorkspaceId: workspaceId } = history;
  await applyWorkspaceDatabaseScopeInExecutor(executor, { userId, workspaceId });
  await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  await executor.query(
    `WITH holds AS (
      SELECT * FROM jsonb_to_recordset($3::jsonb) AS hold(
        card_id uuid, deferred_until timestamptz, observed_fsrs_last_reviewed_at timestamptz,
        client_updated_at timestamptz, authored_at timestamptz, last_modified_by_replica_id uuid,
        last_operation_id text, deleted_at timestamptz, source_reviewed_at timestamptz, cleared_revision bigint
      )
    ), restored AS (
      INSERT INTO content.review_deferrals (
        user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
        observed_maintenance_revision, client_updated_at, last_modified_by_replica_id, last_operation_id, deleted_at
      )
      SELECT $1, $2, hold.card_id, hold.deferred_until, hold.observed_fsrs_last_reviewed_at,
        COALESCE(hold.cleared_revision, card.maintenance_revision), hold.client_updated_at,
        hold.last_modified_by_replica_id, hold.last_operation_id, hold.deleted_at
      FROM holds AS hold
      JOIN content.cards AS card ON card.workspace_id = $2 AND card.card_id = hold.card_id
      WHERE card.status = 'active' AND card.deleted_at IS NULL
        AND date_trunc('milliseconds', hold.source_reviewed_at)
          IS NOT DISTINCT FROM date_trunc('milliseconds', card.fsrs_last_reviewed_at)
      RETURNING workspace_id, card_id, deferral_id
    )
    INSERT INTO sync.hot_changes (workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at)
    SELECT workspace_id, 'review_deferral', deferral_id::text, 'upsert', last_modified_by_replica_id,
      last_operation_id, authored_at FROM restored JOIN holds USING (card_id)`,
    [userId, workspaceId, JSON.stringify(retained)],
  );
}

export async function loadGuestUpgradeDestinationInExecutor(
  executor: DatabaseExecutor,
  targetUserId: string,
  targetWorkspaceId: string,
  admission: GuestUpgradeAdmission,
): Promise<Readonly<{ role: string }>> {
  const target = await loadWorkspaceManagementRowInExecutor(executor, targetUserId, targetWorkspaceId)
    .catch((error: unknown) => {
      if (
        admission === "native"
        && error instanceof HttpError
        && error.statusCode === 404
        && error.code === "WORKSPACE_NOT_FOUND"
      ) {
        throw new HttpError(error.statusCode, error.message, error.code, {
          ...error.details,
          guestUpgradeDestinationUnavailable: true,
        }, error);
      }
      throw error;
    });
  if (target.workspace_id !== targetWorkspaceId) {
    throw new HttpError(404, "Workspace not found", "WORKSPACE_NOT_FOUND");
  }
  return target;
}

async function resolveGuestUpgradeTargetInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
  selection: GuestUpgradeSelection,
  admission: GuestUpgradeAdmission,
  expectedGuestWorkspaceId: string | undefined,
): Promise<GuestUpgradeResolution> {
  const guestWorkspaceId = await loadGuestWorkspaceIdInExecutor(executor, guestUserId);
  if (expectedGuestWorkspaceId !== undefined && guestWorkspaceId !== expectedGuestWorkspaceId) {
    throw new HttpError(409, "Guest workspace changed. Sync and prepare the transfer again.", "GUEST_UPGRADE_SOURCE_CHANGED");
  }
  if (selection.type === "existing" && selection.workspaceId === guestWorkspaceId) {
    throw new HttpError(
      409,
      "Choose a different destination workspace. The guest workspace cannot be merged into itself.",
      "GUEST_UPGRADE_TARGET_SAME_AS_SOURCE",
    );
  }
  const ownedWorkspaceIds = await loadGuestOwnedWorkspaceIdsInExecutor(executor, guestUserId);
  await lockWorkspaceMembershipLifecyclesInExecutor(executor, [
    ...ownedWorkspaceIds,
    guestWorkspaceId,
    ...(selection.type === "existing" ? [selection.workspaceId] : []),
  ]);
  // The card merge locks the destination before the transfer routine locks retained workspaces.
  // Take any earlier shared metadata locks first. A newly created destination is still private.
  if (selection.type === "existing") {
    for (const workspaceId of ownedWorkspaceIds) {
      if (workspaceId >= selection.workspaceId) continue;
      await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: guestUserId, workspaceId });
      await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
    }
  }
  await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: guestUserId, workspaceId: guestWorkspaceId });
  await lockWorkspaceAccessLifecycleInExecutor(executor, guestUserId, guestWorkspaceId);
  const guestInstructions = await loadWorkspaceChatInstructionsWithExecutor(executor, guestWorkspaceId);

  if (selection.type === "existing") {
    const targetWorkspaceId = selection.workspaceId;
    await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: targetUserId, workspaceId: targetWorkspaceId });
    await lockWorkspaceAccessLifecycleInExecutor(executor, targetUserId, targetWorkspaceId);
    const target = await loadGuestUpgradeDestinationInExecutor(executor, targetUserId, targetWorkspaceId, admission);
    const targetInstructions = await loadWorkspaceChatInstructionsWithExecutor(executor, targetWorkspaceId);

    if (selection.discardDemoOnly === true) {
      return { guestWorkspaceId, targetUserId, targetWorkspaceId };
    }
    if (!ownedWorkspaceIds.includes(targetWorkspaceId)) {
      if (guestInstructions === null || guestInstructions === targetInstructions) {
        return { guestWorkspaceId, targetUserId, targetWorkspaceId };
      }
      if (targetInstructions === null && target.role === "owner") {
        await insertGuestChatInstructionsInExecutor(executor, targetWorkspaceId, guestInstructions);
        return { guestWorkspaceId, targetUserId, targetWorkspaceId };
      }
    }
  }

  const sourceName = await loadWorkspaceNameInExecutor(executor, guestUserId, guestWorkspaceId);
  const targetWorkspaceId = await createWorkspaceInExecutor(executor, targetUserId, {
    name: (selection.type === "create_new" ? selection.name : undefined)
      ?? (sourceName === "" ? AUTO_CREATED_WORKSPACE_NAME : sourceName),
    cause: "explicit",
  });
  if (guestInstructions !== null) {
    await applyWorkspaceDatabaseScopeInExecutor(executor, { userId: targetUserId, workspaceId: targetWorkspaceId });
    await insertGuestChatInstructionsInExecutor(executor, targetWorkspaceId, guestInstructions);
  }
  return { guestWorkspaceId, targetUserId, targetWorkspaceId };
}

async function insertGuestChatInstructionsInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  customInstructions: string,
): Promise<void> {
  await executor.query(
    "INSERT INTO ai.workspace_chat_instructions (workspace_id, custom_instructions) VALUES ($1, $2)",
    [workspaceId, customInstructions],
  );
}

async function prepareExistingAccountGuestUpgradeInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<GuestUpgradePreparation> {
  const workspaceId = await loadGuestWorkspaceIdInExecutor(executor, guestUserId);
  const demo = await loadGuestDemoOnlyCardInExecutor(executor, guestUserId, workspaceId);
  if (demo === null) return { mode: "merge_required" };
  const destination = await loadDemoOnlyDestinationWorkspaceIdInExecutor(executor, targetUserId);
  return {
    mode: "merge_required",
    ...(destination === null ? {} : { demoOnlyDestinationWorkspaceId: destination }),
  };
}

async function prepareCommittedGuestUpgradeInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
  guestSessionId: string | null,
  cognitoSubject: string,
): Promise<GuestUpgradePreparation> {
  const replay = guestSessionId === null
    ? await loadGuestUpgradeReplayByGuestTokenInExecutor(executor, guestToken)
    : await loadGuestUpgradeReplayInExecutor(executor, guestSessionId);
  if (replay === null) throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
  await lockAccountLifecyclesInExecutor(executor, [replay.canonicalTargetUserId]);
  await assertSubjectIsNotDeletedInExecutor(executor, cognitoSubject);
  await assertBrowserReplayIdentityInExecutor(executor, replay.canonicalTargetUserId, cognitoSubject);
  return {
    mode: "merge_required",
    ...(replay.requestedExistingWorkspaceId === null
      ? {} : { demoOnlyDestinationWorkspaceId: replay.requestedExistingWorkspaceId }),
  };
}

/**
 * Prepares one guest upgrade attempt using the already-open executor.
 *
 * `bound` keeps the existing guest user id and therefore does not create any
 * destructive merge history. Only `merge_required` leads to guest cleanup and
 * history recording later during completion.
 */
async function prepareGuestUpgradeWithAdmissionInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
  cognitoSubject: string,
  email: string | null,
  admission: GuestUpgradeAdmission,
): Promise<GuestUpgradePreparation> {
  await lockCognitoIdentityLifecycleInExecutor(executor, cognitoSubject);
  await assertSubjectIsNotDeletedInExecutor(executor, cognitoSubject);
  const unlockedSession = await loadGuestSessionRecordInExecutor(executor, guestToken, false);
  if (unlockedSession !== null) assertGuestUpgradeSupportedSession(unlockedSession, admission);
  if (unlockedSession === null || unlockedSession.revokedAt !== null) {
    return prepareCommittedGuestUpgradeInExecutor(executor, guestToken, unlockedSession?.sessionId ?? null, cognitoSubject);
  }
  await assertGuestOwnerIsNotRetiredInExecutor(executor, unlockedSession.userId);
  const existingMapping = await loadCognitoIdentityMappingInExecutor(executor, cognitoSubject);
  await lockAccountLifecyclesInExecutor(executor, [unlockedSession.userId, existingMapping?.userId ?? cognitoSubject]);
  await assertSubjectIsNotDeletedInExecutor(executor, cognitoSubject);
  const guestSession = await loadGuestSessionWithUserSettingsLockInExecutor(executor, guestToken);

  if (existingMapping !== null && existingMapping.userId === guestSession.userId) {
    await updateUserEmailInExecutor(executor, guestSession.userId, email);

    return {
      mode: "bound",
    };
  }

  // Every branch below either binds this subject to the guest user or leads to a merge that deletes
  // it. The subject that owns an already-bound guest user never gets here: its own mapping names
  // this guest user and returns `bound` above.
  await assertGuestUserIsNotAnAccountInExecutor(executor, guestSession.userId, admission);

  if (existingMapping !== null) {
    return prepareExistingAccountGuestUpgradeInExecutor(executor, guestSession.userId, existingMapping.userId);
  }

  await applyUserDatabaseScopeInExecutor(executor, { userId: cognitoSubject });
  const fallbackProfile = await executor.query<Readonly<{ user_id: string }>>(
    "SELECT user_id FROM org.user_settings WHERE user_id = $1 LIMIT 1",
    [cognitoSubject],
  );
  if (fallbackProfile.rows[0] !== undefined) {
    await bindCognitoIdentityMappingInExecutor(executor, cognitoSubject, cognitoSubject);
    return prepareExistingAccountGuestUpgradeInExecutor(executor, guestSession.userId, cognitoSubject);
  }

  // Only binding changes the guest's owner. A mapped account may still prepare a pending merge.
  await lockGuestSessionForUpgradeInExecutor(executor, guestToken);
  await bindCognitoIdentityMappingInExecutor(executor, cognitoSubject, guestSession.userId);
  await updateUserEmailInExecutor(executor, guestSession.userId, email);

  return {
    mode: "bound",
  };
}

/**
 * Completes one guest upgrade attempt using the already-open executor.
 *
 * For `merge_required`, the backend moves guest content into the destination
 * workspace from already-synced guest cloud rows without rekeying cards,
 * decks, or review events. Clients must sync the guest workspace and drain the
 * local guest outbox before calling this endpoint; pending local outbox rows are
 * never carried through this merge.
 */
export async function completeGuestUpgradeWithAdmissionInExecutor(
  executor: DatabaseExecutor,
  proof: GuestSessionProof,
  cognitoSubject: string,
  requestedSelection: GuestUpgradeSelection,
  capabilities: GuestUpgradeCompleteCapabilities,
  admission: GuestUpgradeAdmission,
  transfer?: Readonly<{
    guestUserId: string;
    guestSessionId: string;
    guestWorkspaceId: string;
    targetUserId: string;
    takeJob: (executor: DatabaseExecutor) => Promise<void>;
  }>,
): Promise<GuestUpgradeCompletion> {
  const selection: GuestUpgradeSelection = requestedSelection.type === "existing"
    ? { ...requestedSelection, workspaceId: normalizeWorkspaceId(requestedSelection.workspaceId).toLowerCase() }
    : requestedSelection;
  const replayRequest = {
    selection,
    strictSelection: typeof proof !== "string" || admission === "browser"
      || (selection.type === "existing" && selection.discardDemoOnly === true),
  };
  await lockCognitoIdentityLifecycleInExecutor(executor, cognitoSubject);
  await assertSubjectIsNotDeletedInExecutor(executor, cognitoSubject);
  // Phase 1: load the guest session identity before taking user row locks.
  const unlockedGuestSession = await loadGuestSessionRecordInExecutor(executor, proof, false);
  const targetMapping = await loadCognitoIdentityMappingInExecutor(executor, cognitoSubject);
  if (unlockedGuestSession !== null && unlockedGuestSession.revokedAt === null
      && targetMapping !== null && targetMapping.userId !== unlockedGuestSession.userId) {
    // A review can hold workspace metadata while waiting for either profile's authorship key.
    for (const userId of toUniqueSortedUserIds([unlockedGuestSession.userId, targetMapping.userId])) {
      if (!await tryLockGuestAccountWriterFenceInExecutor(executor, userId)) {
        throw new HttpError(409, "The guest or destination account is busy. Finish syncing and retry the saved destination.",
          "GUEST_UPGRADE_GUEST_BUSY");
      }
    }
  }
  await lockAccountLifecyclesInExecutor(executor, [
    ...(unlockedGuestSession === null ? [] : [unlockedGuestSession.userId]),
    ...(targetMapping === null ? [] : [targetMapping.userId]),
  ]);
  await assertSubjectIsNotDeletedInExecutor(executor, cognitoSubject);
  if (transfer !== undefined) {
    // Deletion also cascades into jobs. Keep its subject/account-before-job lock order.
    await transfer.takeJob(executor);
    if (unlockedGuestSession?.userId !== transfer.guestUserId
        || unlockedGuestSession.sessionId !== transfer.guestSessionId || unlockedGuestSession.revokedAt !== null) {
      throw new HttpError(401, "Guest session is invalid.", "GUEST_AUTH_INVALID");
    }
    if (targetMapping?.userId !== transfer.targetUserId) throw createBrowserUpgradeIdentityMismatchError();
  }
  if (unlockedGuestSession === null) {
    return resolveDeletedGuestUpgradeReplayInExecutor(
      executor,
      proof,
      cognitoSubject,
      capabilities,
      replayRequest,
    );
  }

  assertGuestUpgradeSupportedSession(unlockedGuestSession, admission);
  await assertGuestOwnerIsNotRetiredInExecutor(executor, unlockedGuestSession.userId);

  // Phase 2: resolve the mapped target user.
  if (targetMapping === null) {
    const guestSession = await lockGuestSessionAfterUserSettingsInExecutor(
      executor,
      proof,
      unlockedGuestSession,
      unlockedGuestSession.userId,
    );
    if (guestSession === null) {
      return resolveDeletedGuestUpgradeReplayInExecutor(
        executor,
        proof,
        cognitoSubject,
        capabilities,
        replayRequest,
      );
    }

    throw createGuestUpgradeAccountRequiredError();
  }
  const targetUserId = targetMapping.userId;

  // Phase 3: short-circuit revoked-session replay.
  if (unlockedGuestSession.revokedAt !== null) {
    const guestSession = await lockGuestSessionAfterUserSettingsInExecutor(
      executor,
      proof,
      unlockedGuestSession,
      unlockedGuestSession.userId,
    );
    if (guestSession === null) {
      return resolveDeletedGuestUpgradeReplayInExecutor(
        executor,
        proof,
        cognitoSubject,
        capabilities,
        replayRequest,
      );
    }

    return resolveRevokedGuestUpgradeReplayInExecutor(
      executor,
      guestSession.sessionId,
      cognitoSubject,
      capabilities,
      replayRequest,
    );
  }

  if (admission === "browser") {
    assertGuestWorkspaceSyncedAndOutboxDrained(capabilities);
  }

  // Phase 4: short-circuit same-user bound completion.
  // In this invariant the Cognito subject is already bound to the guest user,
  // so there is no cross-account merge and no guest source deletion. Keep this
  // path before the drain-capability check for released clients that completed
  // the bound flow before those merge-only capabilities existed; there are no
  // dropped entities to report because all rows already belong to the final
  // user/workspace.
  if (targetUserId === unlockedGuestSession.userId) {
    const guestSession = await lockGuestSessionAfterUserSettingsInExecutor(
      executor,
      proof,
      unlockedGuestSession,
      targetUserId,
    );
    if (guestSession === null) {
      return resolveDeletedGuestUpgradeReplayInExecutor(
        executor,
        proof,
        cognitoSubject,
        capabilities,
        replayRequest,
      );
    }

    if (guestSession.revokedAt !== null) {
      return resolveRevokedGuestUpgradeReplayInExecutor(
        executor,
        guestSession.sessionId,
        cognitoSubject,
        capabilities,
        replayRequest,
      );
    }

    // The bound shape keeps the guest's own org.user_settings row, so the answer moves between two
    // columns of the same person; the guest session it came from is never cleaned up here.
    await carryGuestAnalyticsConsentToAccountInExecutor(
      executor,
      guestSession.userId,
      guestSession.sessionId,
      targetUserId,
    );
    await carryGuestProductAnalyticsEnabledToAccountInExecutor(
      executor,
      guestSession.userId,
      guestSession.sessionId,
      targetUserId,
    );

    const guestWorkspaceId = await loadGuestWorkspaceIdInExecutor(executor, guestSession.userId);
    return {
      workspace: await loadWorkspaceSummaryInExecutor(executor, guestSession.userId, guestWorkspaceId),
      outcome: "fresh_completion",
      guestSessionId: guestSession.sessionId,
      guestUserId: guestSession.userId,
      guestPlatform: guestSession.platform,
      targetSubjectUserId: cognitoSubject,
      targetUserId,
      targetWorkspaceId: guestWorkspaceId,
    };
  }

  // Phase 5: lock source and target user rows in deterministic order, then lock the guest session.
  const guestSession = await lockGuestSessionAfterUserSettingsInExecutor(
    executor,
    proof,
    unlockedGuestSession,
    targetUserId,
  );
  if (guestSession === null) {
    return resolveDeletedGuestUpgradeReplayInExecutor(
      executor,
      proof,
      cognitoSubject,
      capabilities,
      replayRequest,
    );
  }

  if (guestSession.revokedAt !== null) {
    return resolveRevokedGuestUpgradeReplayInExecutor(
      executor,
      guestSession.sessionId,
      cognitoSubject,
      capabilities,
      replayRequest,
    );
  }

  // The owning subject of a bound guest user returned in Phase 4, and a committed merge deleted its
  // guest user, so its replays returned above; only a different account reaches this refusal.
  await assertGuestUserIsNotAnAccountInExecutor(executor, guestSession.userId, admission);

  // Phase 6: enforce the merge precondition for clients that declare the new
  // drain protocol. Omitted capability fields are the legacy shipped-client
  // route shape and must remain compatible until those clients are out of support.
  assertGuestWorkspaceSyncedAndOutboxDrained(capabilities);
  if (selection.type === "existing" && selection.discardDemoOnly === true) {
    if (!capabilities.guestWorkspaceSyncedAndOutboxDrained) throw createGuestWorkspaceNotDrainedError();
    if (!capabilities.supportsDroppedEntities) throw createDroppedEntitiesUnsupportedReplayError();
  }

  const guestUpgradeResolution = await resolveGuestUpgradeTargetInExecutor(
    executor,
    guestSession.userId,
    targetUserId,
    selection,
    admission,
    transfer?.guestWorkspaceId,
  );

  // Move the guest community identity onto the target before the merge below. The
  // merge re-records public activity facts under the target scope, so the guest public
  // profile must already belong to the target; otherwise the fact write would mint a
  // throwaway target profile and discard the guest's stable identity.
  await transferGuestPublicProfileInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );

  const discardDemo = selection.type === "existing" && selection.discardDemoOnly === true;
  const holds = discardDemo ? [] : await loadGuestReviewDeferralsInExecutor(
    executor, guestSession.userId, guestUpgradeResolution.guestWorkspaceId,
  );
  const mergeGuestWorkspace = discardDemo ? discardGuestDemoOnlyInExecutor : mergeGuestWorkspaceIntoTargetInExecutor;
  const guestUpgradeMerge = await mergeGuestWorkspace(
    executor,
    {
      guestSessionId: guestSession.sessionId,
      sourceGuestSessionSecretHash: guestSessionSecretHash(proof),
      guestUserId: guestSession.userId,
      guestWorkspaceId: guestUpgradeResolution.guestWorkspaceId,
      targetSubjectUserId: cognitoSubject,
      targetUserId: guestUpgradeResolution.targetUserId,
      targetWorkspaceId: guestUpgradeResolution.targetWorkspaceId,
      selectionType: selection.type,
      requestedExistingWorkspaceId: selection.type === "existing" ? selection.workspaceId : null,
      supportsDroppedEntities: capabilities.supportsDroppedEntities,
    },
  );

  // Phase 9: record durable merge history and replica aliases.
  // This is legacy/idempotency-only compatibility for shipped clients that can
  // replay completion or resend stale replica-bound operations after the guest
  // session is gone. Remove only after those clients are explicitly out of
  // support.
  await recordGuestUpgradeHistoryInExecutor(executor, guestUpgradeMerge.history);
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUpgradeResolution.targetUserId });
  await transferGuestAiConsentInExecutor(executor, guestSession.userId, guestUpgradeResolution.targetUserId);

  // Phase 10: persist the selected target workspace.
  await selectWorkspaceForUserInExecutor(
    executor,
    guestUpgradeResolution.targetUserId,
    guestUpgradeResolution.targetWorkspaceId,
  );

  // Phase 11: transfer remaining guest-owned support data before deleting source rows.
  // The guest community profile was already transferred ahead of the merge above.
  await transferGuestFeedbackInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.guestWorkspaceId,
    guestUpgradeResolution.targetUserId,
    guestUpgradeResolution.targetWorkspaceId,
  );

  // Phase 12: move what the guest paid for and what their AI calls consumed onto the destination
  // account, before the cleanup below deletes the guest org.user_settings row. A mover placed after it
  // matches nothing and still returns successfully. Usage crosses over deliberately: the monthly AI
  // allowance is a count of chat messages over those rows for one person, so leaving them would reset
  // the allowance for signing up. A destination that already holds an active purchase keeps it, and so
  // does the guest's: two active purchases on one person is a supported state and the resolver decides
  // which one wins.
  await transferBillingToUpgradedAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );
  await transferAiUsageToUpgradedAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.guestWorkspaceId,
    guestUpgradeResolution.targetUserId,
    guestUpgradeResolution.targetWorkspaceId,
  );

  // Phase 13: carry the guest's analytics answers - the consent decision and the product
  // analytics switch - onto the destination account, while the guest
  // session still exists. The cleanup below deletes the guest org.user_settings row, and the guest
  // session cascades away with it, so a withdrawal not copied here is lost.
  await carryGuestAnalyticsConsentToAccountInExecutor(
    executor,
    guestSession.userId,
    guestSession.sessionId,
    guestUpgradeResolution.targetUserId,
  );
  await carryGuestProductAnalyticsEnabledToAccountInExecutor(
    executor,
    guestSession.userId,
    guestSession.sessionId,
    guestUpgradeResolution.targetUserId,
  );

  await carryGuestAccentColorsToAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );
  await carryGuestSuggestionsToAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );
  await carryGuestThemeToAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );
  await carryGuestFirstReviewOnboardingToAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );

  await transferPaywallStateToUpgradedAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );

  await transferGuestOwnedWorkspacesInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeMerge.history.upgradeId,
    guestUpgradeMerge.history.sourceGuestSessionSecretHash,
  );

  await restoreGuestReviewDeferralsInExecutor(executor, guestUpgradeMerge.history, holds);

  await carryGuestCardAdditionOnboardingToAccountInExecutor(
    executor,
    guestSession.userId,
    guestUpgradeResolution.targetUserId,
  );

  await cleanupGuestSessionSourceInExecutor(
    executor,
    guestSession.userId,
    guestSession.sessionId,
    guestUpgradeResolution.guestWorkspaceId,
  );

  // Phase 15: load the final workspace summary for the response.
  return {
    workspace: await loadWorkspaceSummaryInExecutor(
      executor,
      guestUpgradeResolution.targetUserId,
      guestUpgradeResolution.targetWorkspaceId,
    ),
    outcome: "fresh_completion",
    guestSessionId: guestSession.sessionId,
    guestUserId: guestSession.userId,
    guestPlatform: guestSession.platform,
    targetSubjectUserId: cognitoSubject,
    targetUserId: guestUpgradeResolution.targetUserId,
    targetWorkspaceId: guestUpgradeResolution.targetWorkspaceId,
    ...(guestUpgradeMerge.history.droppedEntities === undefined
      ? {}
      : { droppedEntities: guestUpgradeMerge.history.droppedEntities }),
  };
}

async function assertBrowserReplayIdentityInExecutor(
  executor: DatabaseExecutor,
  targetUserId: string,
  cognitoSubject: string,
): Promise<void> {
  const mapping = await loadCognitoIdentityMappingInExecutor(executor, cognitoSubject);
  if (mapping === null || mapping.userId !== targetUserId) {
    throw createBrowserUpgradeIdentityMismatchError();
  }
}

function assertGuestUpgradeReplaySelection(
  replay: GuestUpgradeReplayRecord,
  request: GuestUpgradeReplayRequest,
): void {
  const redirected = replay.requestedExistingWorkspaceId !== null
    && replay.requestedExistingWorkspaceId !== replay.targetWorkspaceId;
  if (!request.strictSelection && !redirected) return;
  const selection = request.selection;
  if (selection.type !== replay.selectionType
      || (selection.type === "existing" && selection.workspaceId !== replay.requestedExistingWorkspaceId)) {
    throw new HttpError(409, "This guest conversion already completed with another destination. Retry the originally saved selection.", "GUEST_UPGRADE_SELECTION_MISMATCH");
  }
}

export function prepareGuestUpgradeInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
  cognitoSubject: string,
  email: string | null,
): Promise<GuestUpgradePreparation> {
  return prepareGuestUpgradeWithAdmissionInExecutor(executor, guestToken, cognitoSubject, email, "native");
}

export function prepareBrowserGuestUpgradeInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
  cognitoSubject: string,
  email: string | null,
): Promise<GuestUpgradePreparation> {
  return prepareGuestUpgradeWithAdmissionInExecutor(executor, guestToken, cognitoSubject, email, "browser");
}

export function completeGuestUpgradeInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
  cognitoSubject: string,
  selection: GuestUpgradeSelection,
  capabilities: GuestUpgradeCompleteCapabilities,
): Promise<GuestUpgradeCompletion> {
  return completeGuestUpgradeWithAdmissionInExecutor(executor, guestToken, cognitoSubject, selection, capabilities, "native");
}

export function completeBrowserGuestUpgradeInExecutor(
  executor: DatabaseExecutor,
  guestToken: string,
  cognitoSubject: string,
  selection: GuestUpgradeSelection,
  capabilities: GuestUpgradeCompleteCapabilities,
): Promise<GuestUpgradeCompletion> {
  return completeGuestUpgradeWithAdmissionInExecutor(executor, guestToken, cognitoSubject, selection, capabilities, "browser");
}

export function createBrowserUpgradeIdentityMismatchError(): HttpError {
  return new HttpError(409, "Sign in to the account that owns this guest conversion, then retry the saved destination.", "GUEST_UPGRADE_IDENTITY_MISMATCH");
}
