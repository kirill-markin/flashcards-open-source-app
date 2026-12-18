import { z } from "zod";
import { resolveEntitlement } from "./billing/resolver";
import { resolveAccountKindForTransport } from "./billing/snapshot";
import { loadEntitlementResolutionInputsInExecutor } from "./billing/store";
import { freeEntitlementTier } from "./billing/tiers";
import { queryWithUserScope, transactionWithUserScope } from "./database";
import { isStandaloneDeployment } from "./deployment/standalone";
import { isWebGuestSessionPlatform } from "./guestAuth/webPlatform";
import { isAutomaticPaywallTrigger, parsePaywallTimeZone, paywallClaimDurationSql } from "./paywallState";
import type { RequestContext } from "./server/requestContext";
import { expectBoolean, expectNonNegativeInteger, expectUuidString } from "./server/requestParsing";
import { HttpError } from "./shared/errors";

type PaywallClaimInput = Readonly<{
  presentationId: string;
  hasSystemPrompt: boolean;
}> & (
  | Readonly<{
    trigger: "app_open";
    timeZone: string;
    previousReviewDays: ReadonlyArray<string>;
    hasCurrentChatResult: boolean;
  }>
  | Readonly<{ trigger: "chat_result"; createdCardCount: number }>
);

type PaywallClaim = Readonly<{ granted: false; expiresAt: null }> | Readonly<{ granted: true; expiresAt: string }>;
const declined: PaywallClaim = { granted: false, expiresAt: null };
const previousReviewDaysSchema = z.array(z.iso.date().refine((day) => !day.startsWith("0000-"))).max(2);

export function parsePaywallClaimInput(body: Record<string, unknown>): PaywallClaimInput {
  const presentationId = expectUuidString(body.presentationId, "presentationId");
  const trigger = body.trigger;
  if (!isAutomaticPaywallTrigger(trigger)) {
    throw new HttpError(400, "trigger must be app_open or chat_result", "PAYWALL_CLAIM_TRIGGER_INVALID");
  }
  const hasSystemPrompt = expectBoolean(body.hasSystemPrompt, "hasSystemPrompt");
  if (trigger === "chat_result") {
    const createdCardCount = expectNonNegativeInteger(body.createdCardCount, "createdCardCount");
    return { presentationId, trigger, hasSystemPrompt, createdCardCount };
  }
  const days = previousReviewDaysSchema.safeParse(body.previousReviewDays);
  if (!days.success) {
    throw new HttpError(400, "previousReviewDays must contain at most two YYYY-MM-DD dates", "PAYWALL_REVIEW_DAYS_INVALID");
  }
  return {
    presentationId, trigger, hasSystemPrompt,
    timeZone: parsePaywallTimeZone(body.timeZone),
    previousReviewDays: days.data,
    hasCurrentChatResult: expectBoolean(body.hasCurrentChatResult, "hasCurrentChatResult"),
  };
}

export async function claimPaywall(account: RequestContext, input: PaywallClaimInput): Promise<PaywallClaim> {
  if (input.hasSystemPrompt || isWebGuestSessionPlatform(account.guestPlatform) || isStandaloneDeployment()) {
    return declined;
  }
  if (input.trigger === "chat_result" && input.createdCardCount < 5) return declined;
  const days = input.trigger === "app_open" ? [...new Set(input.previousReviewDays)].sort() : [];
  if (input.trigger === "app_open" && (input.hasCurrentChatResult || days.length === 0)) {
    return declined;
  }

  const { userId } = account;
  return transactionWithUserScope({ userId }, async (executor) => {
    // Billing writers lock this row first. Read entitlement in a fresh statement after any wait.
    const profile = await executor.query<Readonly<{ user_id: string }>>(
      "SELECT user_id FROM org.user_settings WHERE user_id = $1 FOR UPDATE", [userId],
    );
    if (profile.rows.length === 0) return declined;

    const { purchases, grants } = await loadEntitlementResolutionInputsInExecutor(executor, userId);
    const entitlement = resolveEntitlement(purchases, grants, resolveAccountKindForTransport(account.transport), new Date());
    if (entitlement.status !== "none" || entitlement.tier !== freeEntitlementTier || entitlement.isTrial) {
      return declined;
    }

    // A prior hint or manual price starts the cooldown but cannot waive the first opening's
    // two-day minimum. Shift the local wall clock to keep 04:00 fixed across DST changes.
    const result = await executor.query<Readonly<{ paywall_claim_expires_at: Date }>>(
      `UPDATE org.user_settings SET
        paywall_claim_id = $2,
        paywall_claim_trigger = $3,
        paywall_claim_expires_at = CASE WHEN paywall_claim_id = $2 THEN paywall_claim_expires_at
          ELSE statement_timestamp() + ${paywallClaimDurationSql} END
      WHERE user_id = $1
        AND (paywall_last_shown_at IS NULL OR paywall_last_shown_at <= statement_timestamp() - INTERVAL '168 hours')
        AND (
          ($3 = 'chat_result' AND paywall_chat_result_shown_at IS NULL)
          OR ($3 = 'app_open'
            AND $4::DATE < ((statement_timestamp() AT TIME ZONE $5::TEXT) - INTERVAL '4 hours')::DATE
            AND CASE WHEN paywall_app_open_shown_at IS NULL THEN $6::INTEGER >= 2
              ELSE $4::DATE > ((paywall_last_shown_at AT TIME ZONE $5::TEXT) - INTERVAL '4 hours')::DATE END)
        )
        AND (
          (paywall_claim_id IS DISTINCT FROM $2
            AND (paywall_claim_expires_at IS NULL OR paywall_claim_expires_at <= statement_timestamp()))
          OR (paywall_claim_id = $2 AND paywall_claim_trigger = $3 AND paywall_claim_expires_at > statement_timestamp())
        )
      RETURNING paywall_claim_expires_at`,
      [userId, input.presentationId, input.trigger, days.at(-1) ?? null,
        input.trigger === "app_open" ? input.timeZone : null, days.length],
    );
    const claim = result.rows[0];
    return claim === undefined ? declined : { granted: true, expiresAt: claim.paywall_claim_expires_at.toISOString() };
  });
}

export async function releasePaywallClaim(userId: string, presentationId: string): Promise<void> {
  await queryWithUserScope(
    { userId },
    `UPDATE org.user_settings SET paywall_claim_trigger = NULL, paywall_claim_expires_at = NULL
    WHERE user_id = $1 AND paywall_claim_id = $2 AND paywall_claim_expires_at IS NOT NULL`,
    [userId, presentationId],
  );
}
