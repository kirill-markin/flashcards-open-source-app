import { z } from "zod";
import {
  cardAdditionOnboardingPreferenceColumnsSql,
  readCardAdditionOnboardingInExecutor,
  toCardAdditionOnboardingPreferences,
  type CardAdditionOnboardingPreferenceRow,
  type CardAdditionOnboardingPreferences,
} from "../cards/additionOnboarding";
import { transactionWithUserScope } from "../database";
import { getDatabaseErrorFields } from "../database/transient";
import { HttpError } from "../shared/errors";
import { activeGuestSessionOwnerPredicateSql, guestSessionBoundToAccountSql, hashGuestToken } from "./shared";

const maximumResetClockSkewMs = 5 * 60 * 1000;
const earliestResetAtMs = Date.parse("0001-01-01T00:00:00Z");
const offlineOnboardingSchema = z.object({
  completed: z.boolean(),
  resetAt: z.iso.datetime({ offset: true })
    .refine((value) => !value.startsWith("0000-") && !/\.\d{7}/.test(value)
      && /(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/.test(value) && Date.parse(value) >= earliestResetAtMs)
    .nullable(),
});

type OfflineOnboarding = Readonly<z.infer<typeof offlineOnboardingSchema>>;

export function parseOfflineCardAdditionOnboarding(value: unknown): OfflineOnboarding {
  const parsed = offlineOnboardingSchema.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(
      400,
      "Provide completed as a boolean and resetAt as an ISO timestamp with a time zone and at most six fractional digits, or null.",
      "GUEST_CARD_ADDITION_ONBOARDING_INVALID",
    );
  }
  const { resetAt } = parsed.data;
  if (resetAt !== null) {
    // Date truncates fractions, so round up when comparing with the millisecond clock limit.
    const resetAtMs = Date.parse(resetAt) + (/\.\d{3}\d*[1-9]/.test(resetAt) ? 1 : 0);
    if (resetAtMs <= Date.now() + maximumResetClockSkewMs) return parsed.data;
    throw new HttpError(
      400,
      "resetAt is more than five minutes ahead of the server clock.",
      "GUEST_CARD_ADDITION_ONBOARDING_CLOCK_SKEW",
    );
  }
  return parsed.data;
}

function onboardingBusy(): HttpError {
  return new HttpError(409, "Guest guide state is busy. Retry the same initialization.", "GUEST_CARD_ADDITION_ONBOARDING_BUSY");
}

export async function initializeGuestCardAdditionOnboarding(
  userId: string,
  sessionId: string,
  guestToken: string,
  input: OfflineOnboarding,
): Promise<CardAdditionOnboardingPreferences> {
  try {
    return await transactionWithUserScope({ userId }, async (executor) => {
      // Row locks must not queue behind a writer while holding the lifecycle lock needed by Chat Stop.
      await executor.query("SET LOCAL lock_timeout = '100ms'", []);
      const { rows: lifecycle } = await executor.query<{ acquired: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_xact_lock_shared(
           pg_catalog.hashtextextended('auth.account:' || $1, 2::BIGINT)) AS acquired`,
        [userId],
      );
      if (lifecycle[0]?.acquired !== true) throw onboardingBusy();
      const active = await executor.query(
        `SELECT 1 FROM auth.guest_sessions WHERE ${activeGuestSessionOwnerPredicateSql}
         AND user_id = $2 AND session_secret_hash = $3 AND NOT ${guestSessionBoundToAccountSql}
         AND (purpose = 'browser_product' AND platform = 'web'
           OR purpose = 'legacy' AND platform IS DISTINCT FROM 'web')
         FOR SHARE NOWAIT`,
        [sessionId, userId, hashGuestToken(guestToken)],
      );
      if (active.rowCount !== 1) {
        throw new HttpError(401, "An active, unbound guest session is required.", "GUEST_AUTH_INVALID");
      }

      if (input.completed || input.resetAt !== null) {
        const { rows } = await executor.query<CardAdditionOnboardingPreferenceRow>(
          `UPDATE org.card_addition_onboarding AS state SET
             completed = $1 OR (last_added_at > $2::timestamptz) IS TRUE,
             last_added_at = CASE WHEN $2::timestamptz IS NULL OR last_added_at > $2::timestamptz
               THEN last_added_at END,
             reset_at = $2::timestamptz,
             server_reset_at = CASE WHEN $2::timestamptz IS NOT NULL
               THEN LEAST($2::timestamptz, pg_catalog.clock_timestamp()) END,
             guest_initialization_closed = TRUE
           WHERE user_id = (
             SELECT user_id FROM org.card_addition_onboarding WHERE user_id = security.current_user_id()
               AND NOT guest_initialization_closed AND reset_at IS NULL
             FOR NO KEY UPDATE NOWAIT
           )
           RETURNING ${cardAdditionOnboardingPreferenceColumnsSql}`,
          [input.completed, input.resetAt],
        );
        if (rows[0] !== undefined) return toCardAdditionOnboardingPreferences(rows[0]);
      }

      return toCardAdditionOnboardingPreferences(await readCardAdditionOnboardingInExecutor(executor));
    });
  } catch (error) {
    if (getDatabaseErrorFields(error).sqlState === "55P03") throw onboardingBusy();
    throw error;
  }
}
