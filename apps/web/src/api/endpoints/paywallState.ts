import {
  parsePaywallClaim, parsePaywallState, type PaywallClaim, type PaywallClaimInput, type PaywallShownInput, type PaywallState,
} from "../../apiContracts/paywallState";
import { parseContractResponse } from "../transport/response";
import { skipAuthRecoveryWithTransientNetworkRetry, requestJson } from "../transport/transport";

type PaywallAccount = Readonly<{ userId: string; accountId: string }>;
type PaywallRequestIdentity = PaywallAccount & Readonly<{ signal: AbortSignal }>;

export async function loadPaywallState(identity: PaywallRequestIdentity): Promise<PaywallState> {
  return parseContractResponse(await requestJson("/me/paywall-state", {
    method: "GET", cache: "no-store", signal: identity.signal,
  }, { ...skipAuthRecoveryWithTransientNetworkRetry, expectedUserId: identity.userId }, identity.accountId),
  "GET /me/paywall-state", (value, endpoint) => parsePaywallState(value, endpoint, ""));
}

export async function recordPaywallShown(identity: PaywallRequestIdentity, input: PaywallShownInput): Promise<PaywallState> {
  return parseContractResponse(await requestJson("/me/paywall-shown", {
    method: "POST", body: JSON.stringify(input), cache: "no-store", keepalive: true, signal: identity.signal,
  }, { ...skipAuthRecoveryWithTransientNetworkRetry, expectedUserId: identity.userId }, identity.accountId),
  "POST /me/paywall-shown", (value, endpoint) => parsePaywallState(value, endpoint, ""));
}

export async function claimPaywall(identity: PaywallAccount, input: PaywallClaimInput): Promise<PaywallClaim> {
  return parseContractResponse(await requestJson("/me/paywall-claim", {
    method: "POST", body: JSON.stringify(input), cache: "no-store",
  }, { ...skipAuthRecoveryWithTransientNetworkRetry, networkRetryMode: "none", expectedUserId: identity.userId,
    expectedAuth: { kind: "registered" } }, identity.accountId), "POST /me/paywall-claim", parsePaywallClaim);
}

export async function releasePaywallClaim(identity: PaywallAccount, presentationId: string): Promise<void> {
  await requestJson(`/me/paywall-claim/${presentationId}/release`, {
    method: "POST", keepalive: true,
  }, { ...skipAuthRecoveryWithTransientNetworkRetry, expectedUserId: identity.userId, expectedAuth: { kind: "registered" } }, identity.accountId);
}
