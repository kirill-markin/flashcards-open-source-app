import type { Hono } from "hono";
import { claimPaywall, parsePaywallClaimInput, releasePaywallClaim } from "../../paywallClaim";
import {
  loadPaywallState,
  parsePaywallShownInput,
  recordPaywallShown,
} from "../../paywallState";
import type { AppEnv } from "../../server/app";
import type { RequestContext, loadRequestContextFromRequest } from "../../server/requestContext";
import { expectRecord, expectUuidString, parseJsonBody } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import { assertAccountPreferencesHumanTransport } from "./support";

type PaywallRoutesOptions = Readonly<{
  allowedOrigins: ReadonlyArray<string>;
  loadRequestContextFromRequestFn: typeof loadRequestContextFromRequest;
}>;

export function registerPaywallRoutes(app: Hono<AppEnv>, options: PaywallRoutesOptions): void {
  async function loadPaywallAccount(request: Request): Promise<RequestContext> {
    const { requestContext } = await options.loadRequestContextFromRequestFn(request, options.allowedOrigins);
    if (requestContext.transport !== "none") assertAccountPreferencesHumanTransport(requestContext.transport);
    const expectedAccountId = new URL(request.url).searchParams.get("expectedAccountId");
    if (expectedAccountId !== null && expectedAccountId !== requestContext.userId) {
      throw new HttpError(409, "The signed-in account changed. Reload the page.", "ACCOUNT_SCOPE_CHANGED");
    }
    return requestContext;
  }

  app.get("/me/paywall-state", async (context) => {
    const requestContext = await loadPaywallAccount(context.req.raw);
    return context.json(await loadPaywallState(requestContext.userId));
  });

  app.post("/me/paywall-claim", async (context) => {
    const account = await loadPaywallAccount(context.req.raw);
    const input = parsePaywallClaimInput(expectRecord(await parseJsonBody(context.req.raw)));
    return context.json(await claimPaywall(account, input));
  });

  app.post("/me/paywall-claim/:presentationId/release", async (context) => {
    const account = await loadPaywallAccount(context.req.raw);
    const presentationId = expectUuidString(context.req.param("presentationId"), "presentationId");
    await releasePaywallClaim(account.userId, presentationId);
    return context.body(null, 204);
  });

  app.post("/me/paywall-shown", async (context) => {
    const requestContext = await loadPaywallAccount(context.req.raw);
    const input = parsePaywallShownInput(expectRecord(await parseJsonBody(context.req.raw)));
    return context.json(await recordPaywallShown(requestContext.userId, input));
  });
}
