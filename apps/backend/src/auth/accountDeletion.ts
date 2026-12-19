import { randomUUID } from "node:crypto";
import { deleteCognitoUser } from "./cognitoUsers";
import { getAuthConfig } from "./config";
import { deleteLocalIdentity } from "./localIdentityVerifier";
import { anonymizeAiUsageForDeletedPersonInExecutor } from "../aiUsage/identity";
import { anonymizeBillingForDeletedPersonInExecutor } from "../billing/identity";
import { cancelStripeBeforeAccountDeletionInExecutor } from "../billing/stripe/deletion";
import { publishCheckoutTransitions } from "../billing/stripe/checkout";
import {
  applyUserDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../database";
import { unsafeTransaction } from "../database/unsafe";
import {
  isDeletedSubjectInExecutor,
  markDeletedSubjectInExecutor,
  hashDeletedSubject,
} from "./deletedSubjects";
import {
  bindCognitoIdentityMappingInExecutor,
  loadCognitoIdentityMappingInExecutor,
  lockCognitoIdentityLifecycleInExecutor,
  lockAccountLifecyclesInExecutor,
} from "./userIdentities";
import { isConfiguredDemoEmail } from "./demoEmailAccess";
import {
  anonymizeProductAnalyticsInExecutor,
  eraseAnalyticsExclusionsInExecutor,
  loadAnalyticsUserIdsForPersonInExecutor,
} from "../productAnalytics/accountDeletion";
import { recordAccountDeletedAnalytics } from "../productAnalytics/serverFacts/decisionFacts";
import { HttpError } from "../shared/errors";
import {
  lockUserWorkspaceAccessLifecyclesInExecutor,
  lockWorkspaceMembershipLifecyclesInExecutor,
} from "../workspaces/accessLocks";

export const deleteAccountConfirmationText: string = "delete my account";

type AccountDeletionInput = Readonly<{
  authSubjectUserId: string;
  email: string | null;
  cognitoUsername: string | null;
  confirmationText: string;
}>;

type AccountDeletionDependencies = Readonly<{
  unsafeTransaction: typeof unsafeTransaction;
  deleteCognitoUser: (cognitoSubject: string) => Promise<void>;
  isConfiguredDemoEmail: (email: string | null) => boolean;
}>;

type WorkspaceIdRow = Readonly<{
  workspace_id: string;
}>;

type WorkspaceMembershipRow = Readonly<{
  workspace_id: string;
  user_id: string;
}>;

type UserSettingsEmailRow = Readonly<{
  email: string | null;
}>;

/** The identity provider's own record of a subject, removed after the account data. */
function deleteIdentityProviderUser(subject: string): Promise<void> {
  return getAuthConfig().mode === "local" ? deleteLocalIdentity(subject) : deleteCognitoUser(subject);
}

const defaultAccountDeletionDependencies: AccountDeletionDependencies = {
  unsafeTransaction,
  deleteCognitoUser: deleteIdentityProviderUser,
  isConfiguredDemoEmail,
};

function assertValidConfirmationText(confirmationText: string): void {
  if (confirmationText !== deleteAccountConfirmationText) {
    throw new HttpError(
      400,
      `Type "${deleteAccountConfirmationText}" exactly to confirm account deletion.`,
      "ACCOUNT_DELETE_CONFIRMATION_INVALID",
    );
  }
}

/** The demo reset uses the locked profile read to avoid provisioning an account during deletion. */
async function deleteAccountDataInExecutor(
  executor: DatabaseExecutor,
  appUserId: string,
): Promise<boolean> {
  const userSettingsResult = await executor.query<UserSettingsEmailRow>(
    "SELECT email FROM org.user_settings WHERE user_id = $1 FOR UPDATE",
    [appUserId],
  );
  const workspaceRows = await executor.query<WorkspaceIdRow>(
    "SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $1",
    [appUserId],
  );
  const workspaceIds = workspaceRows.rows.map((row) => row.workspace_id);
  const email = userSettingsResult.rows[0]?.email ?? null;
  const soleMemberWorkspaceIds: Array<string> = [];

  if (workspaceIds.length > 0) {
    await lockWorkspaceMembershipLifecyclesInExecutor(executor, workspaceIds);
    await lockUserWorkspaceAccessLifecyclesInExecutor(executor, appUserId, workspaceIds);

    await executor.query(
      "SELECT workspace_id FROM org.workspace_memberships WHERE user_id = $1 FOR UPDATE",
      [appUserId],
    );

    const workspaceMembershipRows = await executor.query<WorkspaceMembershipRow>(
      [
        "SELECT workspace_id, user_id",
        "FROM org.workspace_memberships",
        "WHERE workspace_id = ANY($1::uuid[])",
        "FOR UPDATE",
      ].join(" "),
      [workspaceIds],
    );
    const membershipCounts = new Map<string, number>();

    for (const row of workspaceMembershipRows.rows) {
      const currentCount = membershipCounts.get(row.workspace_id) ?? 0;
      membershipCounts.set(row.workspace_id, currentCount + 1);
    }

    for (const workspaceId of workspaceIds) {
      const memberCount = membershipCounts.get(workspaceId) ?? 0;
      if (memberCount === 1) {
        soleMemberWorkspaceIds.push(workspaceId);
      }
    }

    if (soleMemberWorkspaceIds.length > 0) {
      await executor.query(
        "DELETE FROM org.workspaces WHERE workspace_id = ANY($1::uuid[])",
        [soleMemberWorkspaceIds],
      );
    }
  }

  await executor.query(
    "SELECT auth.delete_user_auth_artifacts($1, $2)",
    [appUserId, email],
  );
  await executor.query("DELETE FROM org.user_settings WHERE user_id = $1", [appUserId]);

  return userSettingsResult.rows.length > 0;
}

/**
 * The authenticated deletion flow stages the Cognito tombstone before this sweep
 * to block the removed identity from reprovisioning.
 */
export async function deleteRealAccountDataInExecutor(
  executor: DatabaseExecutor,
  appUserId: string,
): Promise<void> {
  await deleteAccountDataInExecutor(executor, appUserId);
  // Workspace access locks now exclude late sync receipts. Shared replicas and retirement aliases
  // outlive the profile, so the sweep can still identify every private change.
  await executor.query("SELECT auth.erase_retired_account_shells()", []);
  // The event writer commits on a separate connection. Record before anonymizing
  // so the deletion event is included in the sweep under the same pseudonym.
  await recordAccountDeletedAnalytics(appUserId);
  // One UUID keeps the three histories joinable across the analytics UUID
  // columns and the text IDs used by billing and AI usage.
  const anonymizedUserId = randomUUID();
  const personUserIds = await anonymizeProductAnalyticsInExecutor(
    executor,
    appUserId,
    anonymizedUserId,
  );
  // The person-wide IDs let both rewrites reach purchases and AI calls from the guest phase.
  await anonymizeBillingForDeletedPersonInExecutor(executor, personUserIds, anonymizedUserId);
  await anonymizeAiUsageForDeletedPersonInExecutor(executor, personUserIds, anonymizedUserId);
  await eraseAnalyticsExclusionsInExecutor(executor, personUserIds);
}

/**
 * Review accounts on the `DEMO_EMAIL_DOSTIP` allowlist in the `@example.com`
 * domain keep their Cognito identity and account ID. Their billing, AI usage,
 * and analytics exclusions, including restores, still apply after the reset.
 *
 * Deleting org.user_settings cascades the Cognito bindings. Restore the profile
 * and bind the original subjects before commit, including the signing-in subject
 * if it had no prior mapping. Otherwise the next sign-in could mint a new ID.
 *
 * POST /v1/me/delete can authenticate an unprovisioned subject. Leave provisioning
 * to the next request so the account receives a minted ID.
 *
 * Counting a reset as account_deleted would inflate the deletion metric each
 * time a review account is recycled.
 */
async function deleteDemoAccountDataInExecutor(
  executor: DatabaseExecutor,
  appUserId: string,
  authSubjectUserId: string,
): Promise<void> {
  const mappings = await executor.query<Readonly<{ provider_subject: string }>>(
    "SELECT provider_subject FROM auth.user_identities WHERE provider_type = 'cognito' AND user_id = $1", [appUserId],
  );
  const accountExisted = await deleteAccountDataInExecutor(executor, appUserId);

  if (accountExisted) {
    // Only user_id is restored. Everything the next sign-in fills in itself, the email included, is
    // left to it, so the review account comes back as empty as the sweep left it.
    await executor.query("INSERT INTO org.user_settings (user_id) VALUES ($1)", [appUserId]);
    // Profile before mapping: auth.user_identities.user_id references org.user_settings(user_id)
    // (db/migrations/0031_guest_ai_identity_and_quota.sql).
    for (const subject of new Set([authSubjectUserId, ...mappings.rows.map((row) => row.provider_subject)])) {
      await bindCognitoIdentityMappingInExecutor(executor, subject, appUserId);
    }
  }

  await anonymizeProductAnalyticsInExecutor(executor, appUserId, randomUUID());
}

/** The account lock freezes its alias inventory until the cascade and tombstones commit. */
async function stageAccountIdentityDeletionInExecutor(
  executor: DatabaseExecutor,
  appUserId: string,
  input: AccountDeletionInput,
): Promise<void> {
  const deletionId = randomUUID();
  const principals = await executor.query<Readonly<{ provider_subject: string }>>(
    [
      "SELECT identity.provider_subject FROM auth.user_identities AS identity",
      "WHERE identity.provider_type = 'cognito' AND identity.user_id = $1",
    ].join(" "), [appUserId],
  );
  const subjects = new Set([input.authSubjectUserId, ...principals.rows.map((row) => row.provider_subject)]);
  for (const subject of subjects) {
    await markDeletedSubjectInExecutor(executor, subject);
    await executor.query("UPDATE auth.deleted_subjects SET deletion_id = $2 WHERE subject_sha256 = $1", [hashDeletedSubject(subject), deletionId]);
  }
  for (const subject of subjects) {
    await executor.query("INSERT INTO auth.cognito_deletion_jobs (deletion_id, cognito_subject) VALUES ($1, $2)", [deletionId, subject]);
  }
  await executor.query("SELECT auth.stage_deleted_apple_revocations($1)", [deletionId]);
  const emails = await executor.query<Readonly<{ email: string }>>(
    "SELECT email FROM auth.verified_login_emails WHERE cognito_subject = ANY($1::text[])", [[...subjects]],
  );
  const loginEmails = new Set(emails.rows.map((row) => row.email));
  if (input.email !== null) loginEmails.add(input.email);
  for (const email of loginEmails) {
    await executor.query("SELECT auth.delete_user_auth_artifacts($1, $2)", [appUserId, email]);
  }
  await executor.query("DELETE FROM auth.cognito_principals WHERE cognito_subject = ANY($1::text[])", [[...subjects]]);
  await executor.query("INSERT INTO auth.deleted_accounts (user_id_sha256) VALUES ($1) ON CONFLICT DO NOTHING", [hashDeletedSubject(appUserId)]);
}

async function finishAccountIdentityDeletion(
  subject: string,
  dependencies: AccountDeletionDependencies,
): Promise<void> {
  const deletionId = await dependencies.unsafeTransaction(async (executor) => {
    const result = await executor.query<Readonly<{ deletion_id: string | null }>>(
      "SELECT deletion_id FROM auth.deleted_subjects WHERE subject_sha256 = $1", [hashDeletedSubject(subject)],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Account deletion did not persist its subject tombstone.");
    return row.deletion_id;
  });
  // Pre-lifecycle tombstones have no durable multi-principal cleanup inventory.
  if (deletionId === null) {
    await deleteCognitoIdentity(subject, dependencies);
    return;
  }
  const jobs = await dependencies.unsafeTransaction(async (executor) => executor.query<Readonly<{
    deletion_id: string; cognito_subject: string;
  }>>(
    "SELECT deletion_id, cognito_subject FROM auth.cognito_deletion_jobs WHERE deletion_id = $1 ORDER BY cognito_subject",
    [deletionId],
  ));
  for (const job of jobs.rows) {
    await deleteCognitoIdentity(job.cognito_subject, dependencies);
    await dependencies.unsafeTransaction(async (executor) => {
      await executor.query("DELETE FROM auth.cognito_deletion_jobs WHERE deletion_id = $1 AND cognito_subject = $2", [job.deletion_id, job.cognito_subject]);
    });
  }
}

async function deleteCognitoIdentity(
  cognitoSubject: string,
  dependencies: AccountDeletionDependencies,
): Promise<void> {
  try {
    await dependencies.deleteCognitoUser(cognitoSubject);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new HttpError(
      503,
      `Account deletion could not finish the Cognito cleanup step. Retry the delete request. (${message})`,
      "ACCOUNT_DELETE_IDENTITY_DELETE_FAILED",
    );
  }
}

export async function deleteAccountForAuthenticatedUser(
  input: AccountDeletionInput,
  dependencies: AccountDeletionDependencies = defaultAccountDeletionDependencies,
): Promise<void> {
  assertValidConfirmationText(input.confirmationText);
  const isDemoAccount = dependencies.isConfiguredDemoEmail(input.email);

  const stripeTransitions = await dependencies.unsafeTransaction(async (executor) => {
    await lockCognitoIdentityLifecycleInExecutor(executor, input.authSubjectUserId);
    if (await isDeletedSubjectInExecutor(executor, input.authSubjectUserId)) {
      return [];
    }

    const mapping = await loadCognitoIdentityMappingInExecutor(executor, input.authSubjectUserId);
    const authoritativeUserId = mapping?.userId ?? input.authSubjectUserId;
    await lockAccountLifecyclesInExecutor(executor, [authoritativeUserId]);
    if (await isDeletedSubjectInExecutor(executor, input.authSubjectUserId)) return [];
    await applyUserDatabaseScopeInExecutor(executor, { userId: authoritativeUserId });

    const personUserIds = await loadAnalyticsUserIdsForPersonInExecutor(executor, authoritativeUserId);
    const transitions = await cancelStripeBeforeAccountDeletionInExecutor(executor, personUserIds);

    if (isDemoAccount) {
      await deleteDemoAccountDataInExecutor(executor, authoritativeUserId, input.authSubjectUserId);
      return transitions;
    }

    await stageAccountIdentityDeletionInExecutor(executor, authoritativeUserId, input);
    await deleteRealAccountDataInExecutor(executor, authoritativeUserId);
    // One-time publication re-reads the erased buyer and evidence after commit.
    return transitions.filter((transition) => !("state" in transition));
  });

  await publishCheckoutTransitions(stripeTransitions);
  if (isDemoAccount) return;

  await finishAccountIdentityDeletion(input.authSubjectUserId, dependencies);
}
