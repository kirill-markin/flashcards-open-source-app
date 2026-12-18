import type Stripe from "stripe";
import countries from "./countries.json";
import taxCoverage from "./taxCoverage.json";
import { matchesStripeStylesCatalogPrice, stripeCatalog } from "../stripe/catalog";
import { StripeBillingError, type StripeCheckoutProduct, type StripeEnvironment } from "../stripe/contracts";

export type RegionalPricingBand = "full" | "discounted";
export type StripeOfferSelection = Readonly<{
  selectedCountry: string | null; pricingBand: RegionalPricingBand;
  priceId: string; checkoutMode: "legacy" | "managed";
}>;
export type StripeOfferPrice = Readonly<{
  currency: string; unitAmount: number; interval: "month"; taxBehavior: "inclusive";
}>;
export type StripeStylesPrice = Readonly<{
  currency: "usd"; unitAmount: number; taxBehavior: "inclusive";
}>;
export type StripeOfferDetails = StripeOfferSelection & Readonly<{ basePrice: StripeOfferPrice }>;

export function describeStripeOffer(offer: StripeOfferSelection, price: Stripe.Price): StripeOfferDetails {
  if (price.id !== offer.priceId || price.unit_amount === null || price.type !== "recurring") throw new StripeBillingError(
    "STRIPE_RESPONSE_INVALID", false, "Stripe returned no verified amount for the reserved offer.");
  return { selectedCountry: offer.selectedCountry, pricingBand: offer.pricingBand,
    priceId: offer.priceId, checkoutMode: offer.checkoutMode,
    basePrice: { currency: price.currency, unitAmount: price.unit_amount, interval: "month", taxBehavior: "inclusive" } };
}
type StripeOfferRegion = Readonly<{
  selectedCountry: string | null;
  pricingBand: RegionalPricingBand;
  salesAvailable: boolean;
}>;
export type StripeResolvedOffer = StripeOfferRegion & Readonly<{
  environment: StripeEnvironment;
  product: StripeCheckoutProduct;
  priceId: string;
  checkoutMode: "managed";
}>;

function resolveStripeOfferRegion(country: string | null): StripeOfferRegion {
  const selectedCountry = country === null ? null : country.trim().toUpperCase();
  const full = selectedCountry === null || countries.fullPriceCountries.some((entry) => entry.code === selectedCountry);
  if (!full && !countries.discountedCountries.some((entry) => entry.code === selectedCountry)) {
    throw new StripeBillingError("STRIPE_COUNTRY_INVALID", false, "Choose a known country code for the offer.");
  }
  return { selectedCountry, pricingBand: full ? "full" : "discounted",
    salesAvailable: selectedCountry === null || taxCoverage.codes.includes(selectedCountry) };
}

export function resolveStripeOffer(environment: StripeEnvironment, country: string | null): StripeResolvedOffer {
  const region = resolveStripeOfferRegion(country);
  const catalog = stripeCatalog[environment];
  const prices = catalog.knownPrices.filter((entry) => (entry.priceId === catalog.priceId) === (region.pricingBand === "full"));
  if (prices.length !== 1) throw new StripeBillingError("STRIPE_CONFIGURATION_INVALID", false,
    "Configure exactly one known subscription Price for each regional offer.");
  return { ...region, environment, product: "premium", priceId: prices[0].priceId, checkoutMode: "managed" };
}

export function resolveStripeStylesOffer(environment: StripeEnvironment, country: string | null): StripeResolvedOffer {
  const region = resolveStripeOfferRegion(country);
  const price = stripeCatalog[environment].styles.prices[region.pricingBand];
  if (price === undefined) throw new StripeBillingError("STRIPE_CONFIGURATION_INVALID", false,
    "Configure a one-time Styles Price for the selected regional offer.");
  return { ...region, environment, product: "styles", priceId: price.priceId, checkoutMode: "managed" };
}

export function describeStripeStylesPrice(
  offer: Pick<StripeResolvedOffer, "environment" | "product" | "pricingBand" | "priceId">, price: Stripe.Price,
): StripeStylesPrice {
  if (offer.product !== "styles" || price.id !== offer.priceId || !price.active || price.unit_amount === null
    || !matchesStripeStylesCatalogPrice(stripeCatalog[offer.environment], offer.pricingBand, price)) {
    throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
      "Stripe returned an inactive or mismatched one-time Price for the Styles offer.");
  }
  return { currency: "usd", unitAmount: price.unit_amount, taxBehavior: "inclusive" };
}

export function requireStripeOfferAvailable(offer: StripeResolvedOffer): void {
  if (!offer.salesAvailable) throw new StripeBillingError("STRIPE_COUNTRY_UNAVAILABLE", false,
    "New purchases are unavailable for the selected country. Choose a supported offer country.");
}
