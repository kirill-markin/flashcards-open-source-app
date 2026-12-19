import {
  freeEntitlementTier,
  getEntitlementTierRank,
  tierIncludesPremiumAi,
  type EntitlementTier,
} from "./tiers";
import {
  resolveEntitlementLimits,
  type AccountKind,
  type EntitlementLimits,
} from "./limits";

/**
 * The status stored on one purchase, in the vocabulary every provider is mapped into
 * (docs/premium-entitlements.md, "Access status"). Constrained in the schema, so these four are the
 * only values billing.purchases.status can hold.
 */
export type PurchaseStatus = "active" | "in_grace" | "expired" | "revoked";

/** Constrained in the schema like the status above (db/migrations/0151_billing_schema.sql). */
export type PurchaseProvider = "apple" | "google" | "stripe";
export type PurchaseEnvironment = "production" | "sandbox";
export type PurchaseKind = "subscription" | "one_time";

/**
 * The status of a resolved entitlement, which is not a copy of a purchase status: only a purchase or
 * grant that currently grants access can become the effective entitlement, so `expired` and
 * `revoked` cannot appear here, and `none` is needed to express holding nothing.
 */
export type EntitlementStatus = "none" | "active" | "in_grace";

/**
 * Whether a stored string is one of those three. The cached snapshot keeps its status as text and is
 * healed by comparison (store.ts), so this is how a reader that has to name the status it read - and
 * not merely compare it - finds out whether it can.
 */
export function isEntitlementStatus(value: string): value is EntitlementStatus {
  return value === "none" || value === "active" || value === "in_grace";
}

export type EntitlementSource = "none" | "purchase" | "grant";

/**
 * A purchase attached to the person being resolved. A purchase with no `user_id` is not an input at
 * all: an unattached purchase has no account to grant to
 * (docs/premium-entitlements.md, "A purchase belongs to the store transaction, not to our account").
 */
export type EntitlementPurchaseInput = Readonly<{
  purchaseId: string;
  provider: PurchaseProvider;
  environment: PurchaseEnvironment;
  kind: PurchaseKind;
  tier: EntitlementTier;
  status: PurchaseStatus;
  isTrial: boolean;
  willRenew: boolean;
  until: Date | null;
  graceUntil: Date | null;
}>;

export type EntitlementGrantInput = Readonly<{
  grantId: string;
  tier: EntitlementTier;
  expiresAt: Date | null;
  revokedAt: Date | null;
}>;

/**
 * Who sold the purchase that won and in which store environment, for reporting only: nothing about
 * granting reads it.
 */
export type WinningPurchase = Readonly<{
  provider: PurchaseProvider;
  environment: PurchaseEnvironment;
}>;

export type ResolvedEntitlement = Readonly<{
  tier: EntitlementTier;
  ownsStyles: boolean;
  hasPremiumAi: boolean;
  status: EntitlementStatus;
  until: Date | null;
  isTrial: boolean;
  willRenew: boolean;
  source: EntitlementSource;
  // Null whenever `source` is not `purchase`.
  winningPurchase: WinningPurchase | null;
  limits: EntitlementLimits;
}>;

type GrantingCandidate = Readonly<{
  candidateId: string;
  tier: EntitlementTier;
  status: "active" | "in_grace";
  until: Date | null;
  isTrial: boolean;
  willRenew: boolean;
  source: "purchase" | "grant";
  winningPurchase: WinningPurchase | null;
}>;

/**
 * Expiry is decided here, by comparing the stored dates with the injected `now`, which is why no
 * expiry worker exists and why a stored row never has to be rewritten when it lapses.
 *
 * A missing end date is treated as "no end we know of" rather than as "already over", both for an
 * active purchase - which is the shape of a one-time lifetime purchase - and for a purchase the
 * provider has put in grace without telling us when the grace ends. Withdrawing access from a person
 * the provider says is paid up is the worse of the two mistakes.
 */
function toPurchaseCandidate(
  purchase: EntitlementPurchaseInput,
  now: Date,
): GrantingCandidate | null {
  if (purchase.status === "revoked" || purchase.status === "expired") {
    return null;
  }

  const isStyles = purchase.tier === "styles";
  if (isStyles && (purchase.kind !== "one_time" || purchase.status !== "active")) {
    return null;
  }

  if (purchase.status === "in_grace") {
    if (purchase.graceUntil !== null && purchase.graceUntil.getTime() <= now.getTime()) {
      return null;
    }

    return {
      candidateId: purchase.purchaseId,
      tier: purchase.tier,
      status: "in_grace",
      until: purchase.graceUntil,
      isTrial: purchase.isTrial,
      willRenew: purchase.willRenew,
      source: "purchase",
      winningPurchase: { provider: purchase.provider, environment: purchase.environment },
    };
  }

  if (purchase.until !== null && purchase.until.getTime() <= now.getTime()) {
    return null;
  }

  return {
    candidateId: purchase.purchaseId,
    tier: purchase.tier,
    status: "active",
    until: isStyles ? null : purchase.until,
    isTrial: !isStyles && purchase.isTrial,
    willRenew: !isStyles && purchase.willRenew,
    source: "purchase",
    winningPurchase: { provider: purchase.provider, environment: purchase.environment },
  };
}

/**
 * A grant stands beside a purchase rather than modifying one, and it carries neither a trial nor a
 * renewal: nobody is going to be charged for it. Revocation is terminal and is not compared with
 * `now`: a revoked grant never grants again, whatever date the revocation carries.
 */
function toGrantCandidate(
  grant: EntitlementGrantInput,
  now: Date,
): GrantingCandidate | null {
  if (grant.revokedAt !== null) {
    return null;
  }

  if (grant.expiresAt !== null && grant.expiresAt.getTime() <= now.getTime()) {
    return null;
  }

  return {
    candidateId: grant.grantId,
    tier: grant.tier,
    status: "active",
    until: grant.expiresAt,
    isTrial: false,
    willRenew: false,
    source: "grant",
    winningPurchase: null,
  };
}

/**
 * How long a candidate's access lasts, as one comparable number. A missing end date means two
 * different things, so it cannot map to one value: on an `active` candidate it is a purchase or grant
 * with no end at all, which is the shape of a lifetime purchase, while on an `in_grace` candidate it
 * is a provider that has not told us when the grace ends. Only the first is unbounded. An unknown
 * grace end therefore sorts below every known one rather than above all of them, so wherever there is
 * a choice the candidate carrying a real date wins. This orders candidates and nothing more: a lone
 * `in_grace` candidate with no grace end is still published as `until: null`, and what a null end
 * means is settled for clients by the status beside it
 * (docs/premium-entitlements.md, "What a client receives"). Because the status is compared first, an
 * unknown grace end is only ever compared with another grace period.
 */
function getAccessDurationOrder(candidate: GrantingCandidate): number {
  if (candidate.until !== null) {
    return candidate.until.getTime();
  }

  return candidate.status === "active" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
}

/**
 * The status is compared before the duration because the published status is what a client shows the
 * person. Someone holding an `active` subscription with a real paid-through date and an `in_grace` row
 * of the same tier would otherwise be told they have a payment problem while they are paid up, since a
 * grace period whose end the provider never sent lasts longer than any date.
 */
function isBetterCandidate(candidate: GrantingCandidate, best: GrantingCandidate): boolean {
  const candidateRank = getEntitlementTierRank(candidate.tier);
  const bestRank = getEntitlementTierRank(best.tier);
  if (candidateRank !== bestRank) {
    return candidateRank > bestRank;
  }

  if (candidate.status !== best.status) {
    return candidate.status === "active";
  }

  const candidateAccessDurationOrder = getAccessDurationOrder(candidate);
  const bestAccessDurationOrder = getAccessDurationOrder(best);
  if (candidateAccessDurationOrder !== bestAccessDurationOrder) {
    return candidateAccessDurationOrder > bestAccessDurationOrder;
  }

  if (candidate.willRenew !== best.willRenew) {
    return candidate.willRenew;
  }

  if (candidate.isTrial !== best.isTrial) {
    return best.isTrial;
  }

  if (candidate.source !== best.source) {
    return candidate.source === "purchase";
  }

  return candidate.candidateId < best.candidateId;
}

/**
 * The pure derivation: stored purchases and grants in, one effective entitlement out, no I/O and no
 * clock read beyond the injected `now` (docs/premium-entitlements.md, "Derivation is a pure function;
 * the snapshot is a cache"). Every field of the result is resolved together, so no caller can publish
 * a half-resolved entitlement.
 *
 * `environment` is deliberately not consulted for granting: a purchase marked `sandbox` grants
 * entitlement in production (docs/premium-offer.md, "Sandbox purchases grant entitlement"), and
 * reports separate test purchases from revenue by `environment` instead.
 */
export function resolveEntitlement(
  purchases: ReadonlyArray<EntitlementPurchaseInput>,
  grants: ReadonlyArray<EntitlementGrantInput>,
  accountKind: AccountKind,
  now: Date,
): ResolvedEntitlement {
  const candidates: ReadonlyArray<GrantingCandidate> = [
    ...purchases.flatMap((purchase) => {
      const candidate = toPurchaseCandidate(purchase, now);
      return candidate === null ? [] : [candidate];
    }),
    ...grants.flatMap((grant) => {
      const candidate = toGrantCandidate(grant, now);
      return candidate === null ? [] : [candidate];
    }),
  ];

  // A permanent style purchase shares Premium's rank and would otherwise hide even a renewing trial.
  const premiumCandidates = candidates.filter((candidate) => tierIncludesPremiumAi(candidate.tier));
  const winner = (premiumCandidates.length > 0 ? premiumCandidates : candidates).reduce<GrantingCandidate | null>(
    (best, candidate) => (best === null || isBetterCandidate(candidate, best) ? candidate : best),
    null,
  );

  if (winner === null) {
    return {
      tier: freeEntitlementTier,
      ownsStyles: false,
      hasPremiumAi: false,
      status: "none",
      until: null,
      isTrial: false,
      willRenew: false,
      source: "none",
      winningPurchase: null,
      limits: resolveEntitlementLimits(freeEntitlementTier, accountKind),
    };
  }

  return {
    tier: winner.tier,
    ownsStyles: candidates.some((candidate) => candidate.tier === "styles" && candidate.source === "purchase"),
    hasPremiumAi: premiumCandidates.length > 0,
    status: winner.status,
    until: winner.until,
    isTrial: winner.isTrial,
    willRenew: winner.willRenew,
    source: winner.source,
    winningPurchase: winner.winningPurchase,
    limits: resolveEntitlementLimits(winner.tier, accountKind),
  };
}
