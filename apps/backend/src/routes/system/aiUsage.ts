import type { Hono } from "hono";
import { loadBrowserGuestAiTrialStatus } from "../../aiUsage/browserGuestTrial/repository";
import { readStandaloneGuestChatBudgetInExecutor } from "../../aiUsage/standaloneGuestChatBudget";
import { canStandaloneGuestSignInForChat } from "../../chat/standaloneAllowance";
import { transactionWithUserScopeReadOnly } from "../../database";
import { isStandaloneDeployment, readStandaloneGuestChatBudgetLimits } from "../../deployment/standalone";
import {
  getBrowserGuestCapabilities,
  isWebGuestSessionPlatform,
  readProductGuestSessionId,
} from "../../guestAuth/webPlatform";
import type { AiUsageStatus, loadAiUsageStatus } from "../../aiUsage";
import { isConfiguredDemoEmail } from "../../auth/demoEmailAccess";
import { getPremiumOfferAiMonthlyMessages, resolveFreeEntitlementLimits } from "../../billing/limits";
import { resolveAccountKindForTransport } from "../../billing/snapshot";
import type { AppEnv } from "../../server/app";
import type { loadRequestContextFromRequest } from "../../server/requestContext";
import { HttpError } from "../../shared/errors";
import { assertAiUsageHumanTransport } from "./support";

type AiUsageRouteOptions = Readonly<{
  allowedOrigins: ReadonlyArray<string>;
  loadRequestContextFromRequestFn: typeof loadRequestContextFromRequest;
  loadAiUsageStatusFn: typeof loadAiUsageStatus;
  loadBrowserGuestAiTrialStatusFn: typeof loadBrowserGuestAiTrialStatus;
}>;

function canContinueWithFreeAccount(status: AiUsageStatus): boolean {
  const freeAccountLimit = resolveFreeEntitlementLimits("account").aiMonthlyMessages;
  return status.entitlement.hasPremiumAi === false
    && status.usage.remainingMessages === 0
    && (freeAccountLimit === null || status.usage.usedMessages < freeAccountLimit);
}

/**
 * The account kind is read from the transport exactly as the
 * chat route reads it when it enforces the allowance, so the count reported here is the one enforced.
 */
export function registerAiUsageRoute(
  app: Hono<AppEnv>,
  options: AiUsageRouteOptions,
): void {
  app.get("/me/ai-usage", async (context) => {
    const { requestContext } = await options.loadRequestContextFromRequestFn(
      context.req.raw,
      options.allowedOrigins,
    );

    assertAiUsageHumanTransport(requestContext.transport);
    const expectedAccountId = context.req.query("expectedAccountId");
    if (expectedAccountId !== undefined && expectedAccountId !== requestContext.userId) {
      throw new HttpError(409, "The signed-in account changed. Reload the page.", "ACCOUNT_SCOPE_CHANGED");
    }

    const accountKind = resolveAccountKindForTransport(requestContext.transport);
    const status = await options.loadAiUsageStatusFn(
      requestContext.userId,
      accountKind,
      new Date(),
    );
    const browserGuestAiTrial = await options.loadBrowserGuestAiTrialStatusFn(requestContext);
    const standalone = isStandaloneDeployment();
    const standaloneGuest = standalone && accountKind === "guest";
    const guestSessionId = readProductGuestSessionId(requestContext);
    const hostedNativeGuest = !standalone && guestSessionId !== null
      && !isWebGuestSessionPlatform(requestContext.guestPlatform);
    // This opt-in changes only the quote. Native purchase environments come from the stores.
    const sandboxOffer = requestContext.transport === "session"
      ? isConfiguredDemoEmail(requestContext.email)
      : (hostedNativeGuest || requestContext.transport === "bearer") && context.req.query("offerEnvironment") === "sandbox";
    const limits = standaloneGuest ? readStandaloneGuestChatBudgetLimits() : null;
    const standaloneGuestChatBudget = limits === null || guestSessionId === null ? null : {
      ...limits,
      ...await transactionWithUserScopeReadOnly({ userId: requestContext.userId }, (executor) =>
        readStandaloneGuestChatBudgetInExecutor(executor, guestSessionId, limits)),
    };
    return context.json({
      ...(expectedAccountId === undefined ? {} : { canonicalAccountId: requestContext.userId }),
      browserGuestAiTrial,
      ...status,
      ...(hostedNativeGuest ? { canContinueWithFreeAccount: canContinueWithFreeAccount(status) } : {}),
      ...(standaloneGuest ? {
        standaloneGuestChatBudget,
        standaloneGuestChatCanSignIn: canStandaloneGuestSignInForChat(),
        usage: {
          ...status.usage,
          usedMessages: standaloneGuestChatBudget?.monthlyUsedMessages ?? 0,
          remainingMessages: standaloneGuestChatBudget?.monthlyRemainingMessages ?? 0,
          monthStartsAt: standaloneGuestChatBudget?.monthStartsAt ?? status.usage.monthStartsAt,
          monthEndsAt: standaloneGuestChatBudget?.monthEndsAt ?? status.usage.monthEndsAt,
        },
      } : {}),
      premiumAiMonthlyMessages: standalone ? null
        : getPremiumOfferAiMonthlyMessages(sandboxOffer ? "sandbox" : "production"),
      browserGuestCapabilities: getBrowserGuestCapabilities(requestContext),
    });
  });
}
