import type Stripe from "stripe";
import type { RegionalPricingBand } from "../regionalPricing/offers";
import { StripeBillingError, type StripeEnvironment, type StripePremiumPeriod } from "./contracts";

// Public inventory: docs/stripe-subscriptions/configuration.json. Do not import its audit payload.
export const stripeApiVersion = "2026-09-30.endive";
export const stripePremiumMonthlyAmount = 699;
export const stripeTrialDays = 7;
export const stripeSubscriptionReturnUrl = "https://app.nibomo.com/settings/subscription";
export const stripeCheckoutSuccessUrl = `${stripeSubscriptionReturnUrl}?checkout_session_id={CHECKOUT_SESSION_ID}`;
export type StripeKnownPrice = Readonly<{ priceId: string; unitAmount: number }>;
export type StripePremiumPrice = StripeKnownPrice & Readonly<{
  period: StripePremiumPeriod;
  pricingBand: RegionalPricingBand;
}>;
export const stripePremiumIntervals = { monthly: "month", annual: "year" } as const;

export type StripeCatalog = Readonly<{
  accountId: string;
  livemode: boolean;
  productId: string;
  priceId: string;
  knownPrices: ReadonlyArray<StripePremiumPrice>;
  premiumPrices: ReadonlyArray<StripePremiumPrice>;
  styles: Readonly<{
    productId: string;
    prices: Readonly<Record<RegionalPricingBand, StripeKnownPrice>>;
  }>;
  portalConfigurationId: string;
  iconFileId: string;
}>;

function premiumCatalog(
  ids: Readonly<Record<StripePremiumPeriod, Readonly<Record<RegionalPricingBand, string>>>>,
): Pick<StripeCatalog, "priceId" | "knownPrices" | "premiumPrices"> {
  const premiumPrices: ReadonlyArray<StripePremiumPrice> = [
    { period: "monthly", pricingBand: "full", priceId: ids.monthly.full, unitAmount: stripePremiumMonthlyAmount },
    { period: "monthly", pricingBand: "discounted", priceId: ids.monthly.discounted, unitAmount: 349 },
    { period: "annual", pricingBand: "full", priceId: ids.annual.full, unitAmount: 3199 },
    { period: "annual", pricingBand: "discounted", priceId: ids.annual.discounted, unitAmount: 1599 },
  ];
  // The monthly offer resolver treats every non-default Price in knownPrices as discounted.
  return { priceId: ids.monthly.full, knownPrices: premiumPrices.filter((price) => price.period === "monthly"), premiumPrices };
}

export const stripeCatalog: Readonly<Record<StripeEnvironment, StripeCatalog>> = {
  sandbox: {
    accountId: "acct_1UMQBkCVkVWAch1V", livemode: false,
    productId: "prod_VNApGSuXOif51N",
    ...premiumCatalog({
      monthly: { full: "price_1UMQUDCVkVWAch1VJzr1hELW", discounted: "price_1UWZpMCVkVWAch1VvqKgvUc1" },
      annual: { full: "price_1UrNN6CVkVWAch1VLV6euUsc", discounted: "price_1UrNN7CVkVWAch1VxqEH2hS6" },
    }),
    styles: {
      productId: "prod_VpmBDMer4aqN1G",
      prices: {
        full: { priceId: "price_1Uo6dFCVkVWAch1V1OhXqKky", unitAmount: 999 },
        discounted: { priceId: "price_1Uo6dGCVkVWAch1VLVYU7EQ1", unitAmount: 499 },
      },
    },
    portalConfigurationId: "bpc_1UMQUECVkVWAch1VcQK8QOoM", iconFileId: "file_1URfr3CVkVWAch1VLvRCSVUi",
  },
  production: {
    accountId: "acct_1KrGW6E3K3xV54Nr", livemode: true,
    productId: "prod_VNAqU0IRKOL0TD",
    ...premiumCatalog({
      monthly: { full: "price_1UMQUtE3K3xV54NrvU8rT8ef", discounted: "price_1UWZpNE3K3xV54NrDlTNJoIl" },
      annual: { full: "price_1UrNN8E3K3xV54Nr6TU14bNh", discounted: "price_1UrNN9E3K3xV54NrxuLYQkvG" },
    }),
    styles: {
      productId: "prod_VpmB3GtkKWJ4N4",
      prices: {
        full: { priceId: "price_1Uo6dNE3K3xV54NrIBk8gp2o", unitAmount: 999 },
        discounted: { priceId: "price_1Uo6dOE3K3xV54NrNi4tJooE", unitAmount: 499 },
      },
    },
    portalConfigurationId: "bpc_1UMQUtE3K3xV54NruoEezugO", iconFileId: "file_1URfr6E3K3xV54Nrdw0XAXLm",
  },
};

export function requireStripePremiumPrice(catalog: StripeCatalog, priceId: string): StripePremiumPrice {
  const price = catalog.premiumPrices.find((entry) => entry.priceId === priceId);
  if (price === undefined) throw new StripeBillingError("STRIPE_IDENTITY_MISMATCH", false,
    "The subscription Price is outside this environment's Nibomo Premium catalog.");
  return price;
}

export function matchesStripeCatalogPrice(catalog: StripeCatalog, price: Stripe.Price): boolean {
  const known = catalog.premiumPrices.find((entry) => entry.priceId === price.id);
  const productId = typeof price.product === "string" ? price.product : price.product.id;
  return known !== undefined && price.livemode === catalog.livemode && productId === catalog.productId
    && price.currency === "usd" && price.unit_amount === known.unitAmount
    && price.tax_behavior === "inclusive" && price.type === "recurring"
    && price.recurring?.interval === stripePremiumIntervals[known.period] && price.recurring.interval_count === 1
    && price.recurring.usage_type === "licensed";
}

export function matchesStripeStylesCatalogPrice(
  catalog: StripeCatalog, pricingBand: RegionalPricingBand, price: Stripe.Price,
): boolean {
  const known = catalog.styles.prices[pricingBand];
  const productId = typeof price.product === "string" ? price.product : price.product.id;
  return known !== undefined && price.id === known.priceId && price.livemode === catalog.livemode
    && productId === catalog.styles.productId && price.currency === "usd" && price.unit_amount === known.unitAmount
    && price.tax_behavior === "inclusive" && price.type === "one_time" && price.recurring === null
    && price.billing_scheme === "per_unit" && price.custom_unit_amount === null && price.transform_quantity === null;
}
