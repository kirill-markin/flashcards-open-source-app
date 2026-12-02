import { randomUUID } from "node:crypto";
import {
  cardAdditionOnboardingPreferenceColumnsSql,
  toCardAdditionOnboardingPreferences,
  type CardAdditionOnboardingPreferenceRow,
  type CardAdditionOnboardingPreferences,
} from "../cards/additionOnboarding";
import {
  applyUserDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../database";
import { unsafeTransaction } from "../database/unsafe";
import { ensureUserSelectedWorkspaceInExecutor } from "../workspaces/selection";
import { assertSubjectIsNotDeletedInExecutor } from "./deletedSubjects";
import {
  bindCognitoIdentityMappingInExecutor,
  loadCognitoIdentityMappingInExecutor,
  lockCognitoIdentityLifecycleInExecutor,
  lockAccountLifecyclesInExecutor,
  loadClientAccountIdentityInExecutor,
  resolveCanonicalAccountIdInExecutor,
  type ClientAccountIdentity,
} from "./userIdentities";

/** A recorded analytics consent decision. No decision is null, never a third choice value. */
export type AnalyticsConsentChoice = "granted" | "declined";

export type AccountTheme = "dark" | "light";

/**
 * The product-analytics off switch. `false` is an explicit opt-out, `true` an explicit opt-in, and
 * null no answer on this row, which reads as collection allowed: the basis is legitimate interest,
 * so nothing prompts for it. Deliberately not derived from `analyticsConsent`, which answers the
 * separate cookie-banner question; refusing that cookie leaves this switch unanswered and on.
 */
export type AccountPreferences = Readonly<{
  accentColor: string;
  theme: AccountTheme;
  followSystemAppearance: boolean;
  reviewReactionAnimationsEnabled: boolean;
  firstReviewOnboardingCompleted: boolean;
  analyticsConsent: AnalyticsConsentChoice | null;
  productAnalyticsEnabled: boolean | null;
}> & CardAdditionOnboardingPreferences;

export type UserProfile = Readonly<{
  userId: string;
  clientAccountIdentity?: ClientAccountIdentity;
  selectedWorkspaceId: string | null;
  email: string | null;
  locale: string;
  createdAt: string;
  preferences: AccountPreferences;
}>;

type UserSettingsRow = Readonly<{
  accent_color: string;
  theme: AccountTheme;
  follow_system_appearance: boolean;
  workspace_id: string | null;
  email: string | null;
  locale: string;
  review_reaction_animations_enabled: boolean;
  first_review_onboarding_completed: boolean;
  analytics_consent: AnalyticsConsentChoice | null;
  product_analytics_enabled: boolean | null;
  created_at: Date | string;
}> & CardAdditionOnboardingPreferenceRow;

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

const upsertUserSettingsSql = [
  "INSERT INTO org.user_settings (user_id, email)",
  "VALUES ($1, $2)",
  "ON CONFLICT (user_id) DO UPDATE",
  "SET email = EXCLUDED.email",
  "WHERE org.user_settings.email IS NULL",
  "AND EXCLUDED.email IS NOT NULL",
].join(" ");

export async function ensureUserProfileInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  email: string | null,
): Promise<UserProfile> {
  await lockAccountLifecyclesInExecutor(executor, [userId]);
  await executor.query("SELECT auth.assert_account_live($1)", [userId]);
  await executor.query(
    upsertUserSettingsSql,
    [userId, email],
  );

  const existing = await executor.query<UserSettingsRow>(
    [
      "SELECT workspace_id, email, locale, review_reaction_animations_enabled, analytics_consent,",
      "product_analytics_enabled, accent_color, theme, follow_system_appearance,",
      `first_review_onboarding_completed, ${cardAdditionOnboardingPreferenceColumnsSql}, created_at`,
      "FROM org.user_settings AS settings JOIN org.card_addition_onboarding AS state USING (user_id)",
      "WHERE settings.user_id = $1",
      "FOR UPDATE OF settings",
    ].join(" "),
    [userId],
  );

  if (existing.rows.length === 0) {
    throw new Error("Failed to load user settings after upsert");
  }

  const settings = existing.rows[0];
  const selectedWorkspaceId = await ensureUserSelectedWorkspaceInExecutor(
    executor,
    userId,
    settings.workspace_id,
  );

  return {
    userId,
    selectedWorkspaceId,
    email: settings.email,
    locale: settings.locale,
    createdAt: toIsoString(settings.created_at),
    preferences: {
      accentColor: settings.accent_color,
      theme: settings.theme,
      followSystemAppearance: settings.follow_system_appearance,
      reviewReactionAnimationsEnabled: settings.review_reaction_animations_enabled,
      firstReviewOnboardingCompleted: settings.first_review_onboarding_completed,
      ...toCardAdditionOnboardingPreferences(settings),
      analyticsConsent: settings.analytics_consent,
      productAnalyticsEnabled: settings.product_analytics_enabled,
    },
  };
}

export async function ensureUserProfile(userId: string, email: string | null): Promise<UserProfile> {
  return unsafeTransaction(async (executor) => {
    const canonicalUserId = await resolveCanonicalAccountIdInExecutor(executor, userId);
    await applyUserDatabaseScopeInExecutor(executor, { userId: canonicalUserId });
    const profile = await ensureUserProfileInExecutor(executor, canonicalUserId, email);
    return {
      ...profile,
      clientAccountIdentity: await loadClientAccountIdentityInExecutor(executor, canonicalUserId, userId),
    };
  });
}

/** Reads under the caller's scope, so the caller applies the scope of the id it is asking about. */
async function userSettingsRowExistsInExecutor(
  executor: DatabaseExecutor,
  userId: string,
): Promise<boolean> {
  const result = await executor.query<Readonly<{ user_id: string }>>(
    "SELECT user_id FROM org.user_settings WHERE user_id = $1 LIMIT 1",
    [userId],
  );

  return result.rows[0] !== undefined;
}

/**
 * Resolves the application user behind a verified Cognito subject, provisioning the account on a
 * first-ever request. A new account's id is minted here and only then bound to the subject, so the
 * two are independent values from the start.
 */
export async function ensureCognitoUserProfileInExecutor(
  executor: DatabaseExecutor,
  subjectUserId: string,
  email: string | null,
): Promise<UserProfile> {
  await lockCognitoIdentityLifecycleInExecutor(executor, subjectUserId);
  await assertSubjectIsNotDeletedInExecutor(executor, subjectUserId);
  const existingMapping = await loadCognitoIdentityMappingInExecutor(executor, subjectUserId);

  if (existingMapping !== null) {
    await lockAccountLifecyclesInExecutor(executor, [existingMapping.userId]);
    await assertSubjectIsNotDeletedInExecutor(executor, subjectUserId);
    await applyUserDatabaseScopeInExecutor(executor, { userId: existingMapping.userId });
    const profile = await ensureUserProfileInExecutor(executor, existingMapping.userId, email);
    return { ...profile, clientAccountIdentity: await loadClientAccountIdentityInExecutor(
      executor, existingMapping.userId, existingMapping.originalClientUserId,
    ) };
  }

  // An account can be stored under the subject itself with no mapping row until something binds
  // one. Adopting it under that id is what keeps this person from getting a second account.
  await applyUserDatabaseScopeInExecutor(executor, { userId: subjectUserId });
  if (await userSettingsRowExistsInExecutor(executor, subjectUserId)) {
    const adoptedProfile = await ensureUserProfileInExecutor(executor, subjectUserId, email);
    await bindCognitoIdentityMappingInExecutor(executor, subjectUserId, subjectUserId);
    return { ...adoptedProfile, clientAccountIdentity: await loadClientAccountIdentityInExecutor(
      executor, subjectUserId, subjectUserId,
    ) };
  }

  const mintedUserId = randomUUID();
  await applyUserDatabaseScopeInExecutor(executor, { userId: mintedUserId });
  // ensureUserProfileInExecutor upserts, so a minted id that somehow already names an account would
  // otherwise hand this subject that account instead of failing.
  if (await userSettingsRowExistsInExecutor(executor, mintedUserId)) {
    throw new Error(
      `Minted user id ${mintedUserId} already names an account; refusing to bind Cognito subject ${subjectUserId} to it.`,
    );
  }

  // Profile before mapping: auth.user_identities.user_id references org.user_settings(user_id)
  // (db/migrations/0031_guest_ai_identity_and_quota.sql).
  const mintedProfile = await ensureUserProfileInExecutor(executor, mintedUserId, email);
  await bindCognitoIdentityMappingInExecutor(executor, subjectUserId, mintedUserId);

  return { ...mintedProfile, clientAccountIdentity: await loadClientAccountIdentityInExecutor(
    executor, mintedUserId, mintedUserId,
  ) };
}

export async function ensureCognitoUserProfile(
  subjectUserId: string,
  email: string | null,
): Promise<UserProfile> {
  return unsafeTransaction(
    async (executor) => ensureCognitoUserProfileInExecutor(executor, subjectUserId, email),
  );
}
