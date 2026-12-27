import { pricePeriod, type PremiumPeriod, type PublicRegionalOffer, type StripeOffer, type StripeProduct,
  type StripePurchase, type StripeReservedOffer } from "../apiContracts/stripeBilling";
import { isCheckoutCountryCovered } from "./regionalCountry";
import { sameStripePrice, type StripeIntent } from "./stripeIntent";

type PremiumPlan = Readonly<{
  selection: StripeOffer["selectedOffer"];
  available: boolean;
  reason: StripeOffer["annualCheckoutUnavailableReason"];
  trialEligible: boolean | null;
}>;

export function premiumPlan(offer: StripeOffer | null, period: PremiumPeriod): PremiumPlan {
  if (period === "annual") return {
    selection: offer?.annualOffer ?? null,
    available: offer?.annualCheckoutAvailable === true,
    reason: offer?.annualCheckoutUnavailableReason,
    trialEligible: offer?.annualTrialEligible ?? null,
  };
  return {
    selection: offer?.selectedOffer != null && !offer.premiumPriceUnavailable
      && sameStripePrice(offer.basePrice, offer.selectedOffer.basePrice) ? offer.selectedOffer : null,
    available: offer?.checkoutAvailable === true,
    reason: offer?.checkoutUnavailableReason,
    trialEligible: offer?.trialEligible ?? null,
  };
}

export function purchaseFor(intent: StripeIntent): StripePurchase {
  const period = pricePeriod(intent.price);
  if (intent.product === "styles") {
    if (period !== undefined) throw new Error("Lifetime styles require a one-time price.");
    return { product: "styles" };
  }
  if (period === undefined) throw new Error("Confirm the Premium billing period before opening Checkout.");
  return { product: "premium", period };
}

export function allowsRegionalSale(offer: StripeOffer, quote: PublicRegionalOffer | null, country: string,
  product: StripeProduct, period: PremiumPeriod): boolean {
  // Public sales switches are live-only. Sandbox shares the same country coverage.
  if (offer.environment === "sandbox") return isCheckoutCountryCovered(country);
  if (quote?.state !== "offer" || quote.selectedCountry !== country) return false;
  if (product === "styles") return quote.offer.styles?.salesAvailable === true;
  return period === "monthly" ? quote.offer.salesAvailable : quote.offer.trialDays === 0 && quote.offer.annual.salesAvailable;
}

export function availablePrice(offer: StripeOffer | null, product: StripeProduct, period: PremiumPeriod, country: string | null,
  action: "buy" | "requote", regionalQuote: PublicRegionalOffer | null): StripeIntent["price"] {
  if (offer === null || country === null) return null;
  // A pending checkout masks any regional restriction on a replacement.
  if (action === "requote" && !allowsRegionalSale(offer, regionalQuote, country, product, period)) return null;
  if (product === "styles") {
    if (offer.stylesSettlementPending) return null;
    const region = offer.selectedOffer ?? offer.annualOffer;
    if (region != null && region.selectedCountry !== country) return null;
    const styles = offer.styles;
    return styles?.salesAvailable || (action === "requote" && styles?.salesUnavailableReason === "checkout_pending")
      ? styles.price : null;
  }
  const plan = premiumPlan(offer, period);
  if (plan.selection?.selectedCountry !== country) return null;
  return plan.available || (action === "requote" && plan.reason === "checkout_pending") ? plan.selection.basePrice : null;
}

export function premiumTermsChanged(intent: StripeIntent | null, price: StripeIntent["price"], country: string | null,
  trialEligible: boolean | null, allowance: number | null | undefined): boolean {
  return intent?.product === "premium" && price !== null && "interval" in price
    && (intent.country !== country || !sameStripePrice(intent.price, price)
      || (intent.trialEligible !== null && intent.trialEligible !== trialEligible)
      || (intent.premiumAiMonthlyMessages !== undefined && intent.premiumAiMonthlyMessages !== allowance));
}

export function needsRequote(original: StripeReservedOffer | null, product: StripeProduct, price: StripeIntent["price"],
  country: string | null, offer: StripeOffer): boolean {
  if (original === null || original.product !== product || original.selectedCountry !== country
    || !sameStripePrice(original.basePrice, price)) return true;
  if (original.product === "styles") return false;
  const selection = premiumPlan(offer, original.basePrice.interval === "year" ? "annual" : "monthly").selection;
  return original.priceId !== selection?.priceId || original.pricingBand !== selection.pricingBand;
}
