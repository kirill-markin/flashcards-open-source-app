/**
 * Released clients unlock local styles at rank 20. AI access is independent of that threshold.
 */
export type EntitlementTier = "free" | "styles" | "premium" | "lifetime";

type EntitlementTierDefinition = Readonly<{
  rank: number;
  displayName: string;
  hasPremiumAi: boolean;
}>;

const entitlementTierDefinitions: Readonly<Record<EntitlementTier, EntitlementTierDefinition>> = {
  free: { rank: 10, displayName: "Free", hasPremiumAi: false },
  styles: { rank: 20, displayName: "Styles", hasPremiumAi: false },
  premium: { rank: 20, displayName: "Premium", hasPremiumAi: true },
  lifetime: { rank: 30, displayName: "Lifetime", hasPremiumAi: true },
};

export const freeEntitlementTier: EntitlementTier = "free";

export const entitlementTiers: ReadonlyArray<EntitlementTier> = Object.keys(entitlementTierDefinitions)
  .filter(isEntitlementTier);

export const highestEntitlementTier: EntitlementTier = entitlementTiers
  .reduce((highest, tier) => (getEntitlementTierRank(tier) > getEntitlementTierRank(highest) ? tier : highest));

export function tierIncludesPremiumAi(tier: EntitlementTier): boolean {
  return entitlementTierDefinitions[tier].hasPremiumAi;
}

export function getEntitlementTierRank(tier: EntitlementTier): number {
  return entitlementTierDefinitions[tier].rank;
}

export function getEntitlementTierDisplayName(tier: EntitlementTier): string {
  return entitlementTierDefinitions[tier].displayName;
}

export function isEntitlementTierAtLeast(
  tier: EntitlementTier,
  requiredTier: EntitlementTier,
): boolean {
  return getEntitlementTierRank(tier) >= getEntitlementTierRank(requiredTier);
}

/**
 * billing.purchases.tier and billing.grants.tier are unconstrained TEXT, because the catalogue lives
 * here rather than in db/migrations/0151_billing_schema.sql. This is the one place a stored value
 * becomes a tier.
 */
export function isEntitlementTier(value: string): value is EntitlementTier {
  return Object.hasOwn(entitlementTierDefinitions, value);
}
