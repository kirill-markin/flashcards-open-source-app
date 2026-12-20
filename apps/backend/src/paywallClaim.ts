import { z } from "zod";
import { resolveEntitlement } from "./billing/resolver";
import { resolveAccountKindForTransport } from "./billing/snapshot";
import { loadEntitlementResolutionInputsInExecutor } from "./billing/store";
import { freeEntitlementTier } from "./billing/tiers";
import {
  applyUserDatabaseScopeInExecutor,
  applyWorkspaceDatabaseScopeInExecutor,
  queryWithUserScope,
  transactionWithUserScope,
  type DatabaseExecutor,
} from "./database";
import { isStandaloneDeployment } from "./deployment/standalone";
import { isWebGuestSessionPlatform } from "./guestAuth/webPlatform";
import { isAutomaticPaywallTrigger, parsePaywallTimeZone, paywallClaimDurationSql } from "./paywallState";
import type { RequestContext } from "./server/requestContext";
import { expectBoolean, expectNonNegativeInteger, expectUuidString } from "./server/requestParsing";
import { HttpError } from "./shared/errors";
import { listUserWorkspaceIdsInExecutor } from "./workspaces/queries";

type PaywallClaimInput = Readonly<{
  presentationId: string;
  hasSystemPrompt: boolean;
}> & (
  | Readonly<{
    trigger: "app_open";
    timeZone: string;
    hasCurrentChatResult: boolean;
    localAppOpenShownAt: string | null;
    localLastShownAt: string | null;
  }>
  | Readonly<{ trigger: "chat_result"; createdCardCount: number }>
);

type PaywallClaim = Readonly<{ granted: false; expiresAt: null }> | Readonly<{ granted: true; expiresAt: string }>;
const declined: PaywallClaim = { granted: false, expiresAt: null };
const previousReviewDaysSchema = z.array(z.iso.date().refine((day) => !day.startsWith("0000-"))).max(2);

const localDisplaySchema = z.iso.datetime({ offset: true }).refine((value) => {
  const year = new Date(value).getUTCFullYear();
  return year >= 1 && year <= 9999 && !value.startsWith("0000-");
}).nullish();

function parseLocalDisplay(value: unknown, field: string): string | null {
  const parsed = localDisplaySchema.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(400, `${field} must be a valid ISO timestamp or null`, "PAYWALL_SHOWN_AT_INVALID");
  }
  return parsed.data === undefined || parsed.data === null ? null : new Date(parsed.data).toISOString();
}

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
  // Older clients send workspace dates without proof of authorship.
  const days = previousReviewDaysSchema.safeParse(body.previousReviewDays);
  if (!days.success) {
    throw new HttpError(400, "previousReviewDays must contain at most two YYYY-MM-DD dates", "PAYWALL_REVIEW_DAYS_INVALID");
  }
  return {
    presentationId, trigger, hasSystemPrompt,
    timeZone: parsePaywallTimeZone(body.timeZone),
    localAppOpenShownAt: parseLocalDisplay(body.localAppOpenShownAt, "localAppOpenShownAt"),
    localLastShownAt: parseLocalDisplay(body.localLastShownAt, "localLastShownAt"),
    hasCurrentChatResult: expectBoolean(body.hasCurrentChatResult, "hasCurrentChatResult"),
  };
}

type ClaimHistory = Readonly<{
  app_open: string | null;
  last_shown: string | null;
}>;

type StudyWindow = ClaimHistory & Readonly<{
  launch_start: string;
  repeat_start: string;
}>;

// Keep exact server timestamps for the locked comparison. Construct both 04:00
// boundaries in wall time before converting to instants, including on 23/25-hour days.
const historyColumns = "paywall_app_open_shown_at::TEXT AS app_open, paywall_last_shown_at::TEXT AS last_shown";
const studyWindowSql = `
  WITH history AS (
    SELECT ${historyColumns},
      GREATEST(paywall_app_open_shown_at, paywall_last_shown_at, $3::TIMESTAMPTZ, $4::TIMESTAMPTZ) AS displayed
    FROM org.user_settings WHERE user_id = $1
  )
  SELECT app_open, last_shown,
    ((((transaction_timestamp() AT TIME ZONE $2::TEXT) - INTERVAL '4 hours')::DATE
      + TIME '04:00') AT TIME ZONE $2::TEXT)::TEXT AS launch_start,
    CASE WHEN app_open IS NULL AND $3::TIMESTAMPTZ IS NULL THEN '-infinity'
      ELSE ((((displayed AT TIME ZONE $2::TEXT) - INTERVAL '4 hours')::DATE + 1
        + TIME '04:00') AT TIME ZONE $2::TEXT)::TEXT END AS repeat_start
  FROM history
  WHERE displayed IS NULL OR displayed <= transaction_timestamp() - INTERVAL '168 hours'`;

// Probe the ends of each index range. Even a full day of attempts costs one
// candidate per end. Only a server-confirmed opening can waive the second day.
const personalStudyDaysSql = `
  WITH candidates AS (
    (SELECT reviewed_at_client AS answered_at FROM content.effective_review_events
     WHERE workspace_id = $1 AND reviewed_by_user_id = $2
       AND reviewed_at_client >= $3::TIMESTAMPTZ AND reviewed_at_client < $4::TIMESTAMPTZ
     ORDER BY reviewed_at_client DESC LIMIT 1)
    UNION ALL
    (SELECT answered_at_client FROM content.effective_practice_answers
     WHERE workspace_id = $1 AND user_id = $2
       AND answered_at_client >= $3::TIMESTAMPTZ AND answered_at_client < $4::TIMESTAMPTZ
     ORDER BY answered_at_client DESC LIMIT 1)
    UNION ALL
    (SELECT reviewed_at_client FROM content.effective_review_events
     WHERE $5::BOOLEAN AND workspace_id = $1 AND reviewed_by_user_id = $2 AND reviewed_at_client < $4::TIMESTAMPTZ
     ORDER BY reviewed_at_client LIMIT 1)
    UNION ALL
    (SELECT answered_at_client FROM content.effective_practice_answers
     WHERE $5::BOOLEAN AND workspace_id = $1 AND user_id = $2 AND answered_at_client < $4::TIMESTAMPTZ
     ORDER BY answered_at_client LIMIT 1)
  )
  SELECT ((answered_at AT TIME ZONE $6::TEXT) - INTERVAL '4 hours')::DATE::TEXT AS study_day,
    answered_at >= $3::TIMESTAMPTZ AS in_window
  FROM candidates`;

type StudyEvidence = ClaimHistory & Readonly<{ workspaceIds: ReadonlyArray<string> }>;
type StudyDay = Readonly<{ day: string; workspaceId: string }>;

async function findStudyEvidence(
  executor: DatabaseExecutor,
  userId: string,
  input: Extract<PaywallClaimInput, { trigger: "app_open" }>,
): Promise<StudyEvidence | null> {
  const window = (await executor.query<StudyWindow>(studyWindowSql, [
    userId, input.timeZone, input.localAppOpenShownAt, input.localLastShownAt,
  ])).rows[0];
  if (window === undefined || (window.app_open !== null && window.last_shown === null)) return null;

  const workspaceIds = await listUserWorkspaceIdsInExecutor(executor, userId);
  let first: StudyDay | null = null;
  let latest: StudyDay | null = null;
  for (const workspaceId of workspaceIds) {
    await applyWorkspaceDatabaseScopeInExecutor(executor, { userId, workspaceId });
    const result = await executor.query<Readonly<{ study_day: string; in_window: boolean }>>(
      personalStudyDaysSql,
      [workspaceId, userId, window.repeat_start, window.launch_start, window.app_open === null, input.timeZone],
    );
    for (const row of result.rows) {
      const day = row.study_day;
      if (first === null || day < first.day) first = { day, workspaceId };
      if (row.in_window && (latest === null || day > latest.day)) latest = { day, workspaceId };
    }
    if (latest !== null && first !== null && (window.app_open !== null || first.day !== latest.day)) {
      const ids = first.workspaceId === latest.workspaceId ? [latest.workspaceId] : [first.workspaceId, latest.workspaceId];
      return { ...window, workspaceIds: ids };
    }
  }
  return null;
}

export async function claimPaywall(account: RequestContext, input: PaywallClaimInput): Promise<PaywallClaim> {
  if (input.hasSystemPrompt || isWebGuestSessionPlatform(account.guestPlatform) || isStandaloneDeployment()) {
    return declined;
  }
  if (input.trigger === "chat_result" && input.createdCardCount < 5) return declined;
  if (input.trigger === "app_open" && input.hasCurrentChatResult) return declined;

  const { userId } = account;
  return transactionWithUserScope({ userId }, async (executor) => {
    let evidence: StudyEvidence | null = null;
    if (input.trigger === "app_open") {
      evidence = await findStudyEvidence(executor, userId, input);
      if (evidence === null) return declined;
      await applyUserDatabaseScopeInExecutor(executor, { userId });
    }

    // Billing writers lock this row first. Reject a changed display history
    // and read entitlement in a fresh statement after any wait.
    const profile = await executor.query<ClaimHistory>(
      `SELECT ${historyColumns} FROM org.user_settings
       WHERE user_id = $1
         AND (paywall_last_shown_at IS NULL OR paywall_last_shown_at <= statement_timestamp() - INTERVAL '168 hours')
       FOR UPDATE`, [userId],
    );
    const history = profile.rows[0];
    if (history === undefined || (evidence !== null
      && (history.app_open !== evidence.app_open || history.last_shown !== evidence.last_shown))) return declined;

    const { purchases, grants } = await loadEntitlementResolutionInputsInExecutor(executor, userId);
    const entitlement = resolveEntitlement(purchases, grants, resolveAccountKindForTransport(account.transport), new Date());
    if (entitlement.status !== "none" || entitlement.tier !== freeEntitlementTier || entitlement.isTrial) {
      return declined;
    }

    const result = await executor.query<Readonly<{ paywall_claim_expires_at: Date }>>(
      `UPDATE org.user_settings SET
        paywall_claim_id = $2,
        paywall_claim_trigger = $3,
        paywall_claim_expires_at = CASE WHEN paywall_claim_id = $2 THEN paywall_claim_expires_at
          ELSE statement_timestamp() + ${paywallClaimDurationSql} END
      WHERE user_id = $1
        AND ($3 = 'app_open' OR paywall_chat_result_shown_at IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM unnest($4::UUID[]) AS evidence(workspace_id)
          WHERE NOT security.user_has_workspace_access(evidence.workspace_id)
        )
        AND (
          (paywall_claim_id IS DISTINCT FROM $2
            AND (paywall_claim_expires_at IS NULL OR paywall_claim_expires_at <= statement_timestamp()))
          OR (paywall_claim_id = $2 AND paywall_claim_trigger = $3 AND paywall_claim_expires_at > statement_timestamp())
        )
      RETURNING paywall_claim_expires_at`,
      [userId, input.presentationId, input.trigger, evidence?.workspaceIds ?? []],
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
