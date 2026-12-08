import type { Hono } from "hono";
import {
  queryWithUserScope,
  transactionWithUserScopeReadOnly,
  type DatabaseExecutor,
} from "../../database";
import { reviewPromptConfig } from "../../reviewPrompts/reviewPromptConfig";
import type { AppEnv } from "../../server/app";
import type { RequestContext, loadRequestContextFromRequest } from "../../server/requestContext";
import { expectUuidString } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import { assertReviewPlatformSummaryHumanTransport } from "./support";
import type {
  LoadReviewPlatformSummaryFn,
  ReviewPlatformSummary,
} from "./types";

type MobileReviewStatusRoutesOptions = Readonly<{
  allowedOrigins: ReadonlyArray<string>;
  loadRequestContextFromRequestFn: typeof loadRequestContextFromRequest;
  loadReviewPlatformSummaryFn: LoadReviewPlatformSummaryFn;
}>;

type MobileReviewStatusRow = Readonly<{
  has_mobile_review_event: boolean;
  has_agent_review_event: boolean;
}>;

type MobileAppPromoClaim = ReviewPlatformSummary & Readonly<{ claimId: string | null }>;

const reviewPlatformSummarySql = [
  "SELECT content.current_user_has_mobile_review_event() AS has_mobile_review_event,",
  "content.current_user_has_agent_review_event() AS has_agent_review_event",
].join(" ");

function mapMobileReviewStatusRow(row: MobileReviewStatusRow | undefined): ReviewPlatformSummary {
  if (row === undefined) {
    throw new Error("Failed to load review platform summary: database returned no rows.");
  }

  if (typeof row.has_mobile_review_event !== "boolean") {
    throw new Error("Failed to load review platform summary: has_mobile_review_event was not a boolean.");
  }

  if (typeof row.has_agent_review_event !== "boolean") {
    throw new Error("Failed to load review platform summary: has_agent_review_event was not a boolean.");
  }

  return {
    hasMobileReviewEvent: row.has_mobile_review_event,
    hasAgentReviewEvent: row.has_agent_review_event,
  };
}

export async function loadReviewPlatformSummaryInExecutor(
  executor: DatabaseExecutor,
): Promise<ReviewPlatformSummary> {
  const result = await executor.query<MobileReviewStatusRow>(
    reviewPlatformSummarySql,
    [],
  );

  return mapMobileReviewStatusRow(result.rows[0]);
}

export async function loadReviewPlatformSummary(userId: string): Promise<ReviewPlatformSummary> {
  return transactionWithUserScopeReadOnly(
    { userId },
    async (executor) => loadReviewPlatformSummaryInExecutor(executor),
  );
}

async function claimMobileAppPromo(userId: string): Promise<MobileAppPromoClaim> {
  const settings = reviewPromptConfig.prompts["web-mobile-app-promo"];
  const result = await queryWithUserScope<MobileReviewStatusRow & Readonly<{ claim_id: string | null }>>(
    { userId },
    `WITH summary AS (${reviewPlatformSummarySql}),
    claim AS (
      INSERT INTO org.mobile_app_promo_claims AS promo (user_id, claim_id, claimed_at)
      SELECT security.current_user_id(), pg_catalog.gen_random_uuid(), pg_catalog.statement_timestamp()
      FROM summary
      WHERE $1::boolean AND NOT has_mobile_review_event AND NOT has_agent_review_event
      ON CONFLICT (user_id) DO UPDATE SET
        claim_id = EXCLUDED.claim_id,
        claimed_at = EXCLUDED.claimed_at
      WHERE promo.claimed_at <= EXCLUDED.claimed_at - ($2::integer * INTERVAL '24 hours')
      RETURNING claim_id
    )
    SELECT summary.*, (SELECT claim_id FROM claim) AS claim_id FROM summary`,
    [settings.enabled, settings.cooldownDays ?? 0],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("Failed to claim mobile app promo: database returned no rows.");
  }
  return { ...mapMobileReviewStatusRow(row), claimId: row.claim_id };
}

function assertMobileAppPromoAccount(request: Request, account: RequestContext): void {
  const { transport } = account;
  if (transport !== "session" && transport !== "bearer" && transport !== "none") {
    throw new HttpError(
      403,
      "The mobile app promo requires signed-in human authentication",
      "MOBILE_APP_PROMO_HUMAN_AUTH_REQUIRED",
    );
  }
  if (new URL(request.url).searchParams.get("expectedAccountId") !== account.userId) {
    throw new HttpError(409, "The signed-in account changed. Reload the page.", "ACCOUNT_SCOPE_CHANGED");
  }
}

export function registerMobileReviewStatusRoutes(
  app: Hono<AppEnv>,
  options: MobileReviewStatusRoutesOptions,
): void {
  app.get("/me/review-platform-summary", async (context) => {
    const { requestContext } = await options.loadRequestContextFromRequestFn(
      context.req.raw,
      options.allowedOrigins,
    );

    assertReviewPlatformSummaryHumanTransport(requestContext.transport);

    const summary = await options.loadReviewPlatformSummaryFn(requestContext.userId);

    return context.json({
      hasMobileReviewEvent: summary.hasMobileReviewEvent,
      hasAgentReviewEvent: summary.hasAgentReviewEvent,
    } satisfies ReviewPlatformSummary);
  });

  app.post("/me/mobile-app-promo-claim", async (context) => {
    const { requestContext } = await options.loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    assertMobileAppPromoAccount(context.req.raw, requestContext);

    return context.json(await claimMobileAppPromo(requestContext.userId));
  });

  app.post("/me/mobile-app-promo-claim/:claimId/release", async (context) => {
    const { requestContext } = await options.loadRequestContextFromRequestFn(context.req.raw, options.allowedOrigins);
    assertMobileAppPromoAccount(context.req.raw, requestContext);
    const claimId = expectUuidString(context.req.param("claimId"), "claimId");
    await queryWithUserScope(
      { userId: requestContext.userId },
      "DELETE FROM org.mobile_app_promo_claims WHERE user_id = security.current_user_id() AND claim_id = $1",
      [claimId],
    );
    return context.body(null, 204);
  });
}
