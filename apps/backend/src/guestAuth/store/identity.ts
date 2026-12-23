import {
  completeCardAdditionOnboardingInExecutor,
  readCardAdditionOnboardingInExecutor,
} from "../../cards/additionOnboarding";
import type { AccentTextColor, AccountTheme } from "../../auth/ensureUser";
import {
  applyUserDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../../database";

export async function carryGuestAccentColorsToAccountInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUserId });
  const guestResult = await executor.query<Readonly<{ accent_color: string; accent_text_color: AccentTextColor }>>(
    "SELECT accent_color, accent_text_color FROM org.user_settings WHERE user_id = $1",
    [guestUserId],
  );
  const guestSettings = guestResult.rows[0];
  if (guestSettings === undefined) {
    throw new Error(`Cannot transfer accent colors: guest user ${guestUserId} has no settings.`);
  }

  await applyUserDatabaseScopeInExecutor(executor, { userId: targetUserId });
  const targetResult = await executor.query(
    [
      "UPDATE org.user_settings",
      "SET accent_color = CASE WHEN accent_color = '#FF6719' THEN $2::TEXT ELSE accent_color END,",
      "accent_text_color = CASE WHEN accent_text_color = 'automatic' THEN $3::TEXT ELSE accent_text_color END",
      "WHERE user_id = $1",
      "RETURNING user_id",
    ].join(" "),
    [targetUserId, guestSettings.accent_color, guestSettings.accent_text_color],
  );
  if (targetResult.rows.length === 0) {
    throw new Error(`Cannot transfer accent colors: target user ${targetUserId} has no settings.`);
  }
}

/** The guest's theme and Follow System land only on an account still at the default, so an account's own choice wins. */
export async function carryGuestThemeToAccountInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUserId });
  const guestResult = await executor.query<Readonly<{ theme: AccountTheme; follow_system_appearance: boolean }>>(
    "SELECT theme, follow_system_appearance FROM org.user_settings WHERE user_id = $1",
    [guestUserId],
  );
  const guestSettings = guestResult.rows[0];
  if (guestSettings === undefined) {
    throw new Error(`Cannot transfer theme: guest user ${guestUserId} has no settings.`);
  }

  await applyUserDatabaseScopeInExecutor(executor, { userId: targetUserId });
  const targetResult = await executor.query(
    [
      "UPDATE org.user_settings",
      // Both right-hand sides read the row as it was before this UPDATE.
      "SET theme = CASE WHEN theme = 'dark' AND follow_system_appearance = FALSE THEN $2::TEXT ELSE theme END,",
      "follow_system_appearance = CASE WHEN theme = 'dark' AND follow_system_appearance = FALSE",
      "THEN $3::BOOLEAN ELSE follow_system_appearance END",
      "WHERE user_id = $1",
      "RETURNING user_id",
    ].join(" "),
    [targetUserId, guestSettings.theme, guestSettings.follow_system_appearance],
  );
  if (targetResult.rows.length === 0) {
    throw new Error(`Cannot transfer theme: target user ${targetUserId} has no settings.`);
  }
}

export async function carryGuestSuggestionsToAccountInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUserId });
  const guest = await executor.query<Readonly<{ ai_chat_suggestions_enabled: boolean; ai_chat_suggestions_revision: string }>>(
    "SELECT ai_chat_suggestions_enabled, ai_chat_suggestions_revision FROM org.user_settings"
      + " WHERE user_id = $1 AND ai_chat_suggestions_enabled IS NOT NULL",
    [guestUserId],
  );
  await applyUserDatabaseScopeInExecutor(executor, { userId: targetUserId });
  const choice = guest.rows[0];
  if (choice === undefined) return;

  // A checkout captured on the guest follows that choice only if both move together.
  await executor.query(
    "UPDATE org.user_settings SET ai_chat_suggestions_enabled = $2, ai_chat_suggestions_revision = $3"
      + " WHERE user_id = $1 AND ai_chat_suggestions_enabled IS NULL",
    [targetUserId, choice.ai_chat_suggestions_enabled, choice.ai_chat_suggestions_revision],
  );
}

export async function carryGuestFirstReviewOnboardingToAccountInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUserId });
  const guestResult = await executor.query<Readonly<{ first_review_onboarding_completed: boolean }>>(
    "SELECT first_review_onboarding_completed FROM org.user_settings WHERE user_id = $1",
    [guestUserId],
  );
  const guestSettings = guestResult.rows[0];
  if (guestSettings === undefined) {
    throw new Error(`Cannot transfer first-review onboarding: guest user ${guestUserId} has no settings.`);
  }

  await applyUserDatabaseScopeInExecutor(executor, { userId: targetUserId });
  const targetResult = await executor.query(
    [
      "UPDATE org.user_settings",
      "SET first_review_onboarding_completed = first_review_onboarding_completed OR $2::BOOLEAN",
      "WHERE user_id = $1",
      "RETURNING user_id",
    ].join(" "),
    [targetUserId, guestSettings.first_review_onboarding_completed],
  );
  if (targetResult.rows.length === 0) {
    throw new Error(`Cannot transfer first-review onboarding: target user ${targetUserId} has no settings.`);
  }
}

export async function carryGuestCardAdditionOnboardingToAccountInExecutor(
  executor: DatabaseExecutor,
  guestUserId: string,
  targetUserId: string,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId: guestUserId });
  const guestOnboarding = await readCardAdditionOnboardingInExecutor(executor);
  await applyUserDatabaseScopeInExecutor(executor, { userId: targetUserId });
  if (guestOnboarding.completed) {
    await completeCardAdditionOnboardingInExecutor(executor, guestOnboarding.last_added_at);
  }
}

export async function updateUserEmailInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  email: string | null,
): Promise<void> {
  await applyUserDatabaseScopeInExecutor(executor, { userId });
  await executor.query(
    "UPDATE org.user_settings SET email = $1 WHERE user_id = $2",
    [email, userId],
  );
}
