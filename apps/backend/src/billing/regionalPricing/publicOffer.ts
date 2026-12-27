import type Stripe from "stripe";
import { z } from "zod";
import countries from "./countries.json";
import { describeStripeOffer, describeStripeStylesPrice, resolveStripeOffer, resolveStripeOfferRegion, resolveStripeStylesOffer,
  type StripeOfferDetails, type StripeOfferRegion } from "./offers";
import { getPremiumOfferAiMonthlyMessages, isAnnualPremiumEnabled } from "../limits";
import { stripeTrialDays } from "../stripe/catalog";
import { StripeBillingError, type StripeCheckoutProduct, type StripeEnvironment, type StripePremiumPeriod } from "../stripe/contracts";
import { loadStripeProvider, type StripeProvider } from "../stripe/provider";

export const supportedRegionalCountryCodes: ReadonlyArray<string> = [
  ...countries.fullPriceCountries, ...countries.discountedCountries,
].map((country) => country.code).sort();

const selectedCountrySchema = z.string().refine((code) => supportedRegionalCountryCodes.includes(code));
export function requireStripeOfferCountry(country: string): string {
  const code = country.trim().toUpperCase();
  if (!supportedRegionalCountryCodes.includes(code)) throw new StripeBillingError(
    "STRIPE_COUNTRY_INVALID", false, "Choose a known country code for the offer.");
  return code;
}

const commonShape = { supportedCountryCodes: z.array(selectedCountrySchema) };
const inclusivePriceSchema = z.object({
  currency: z.literal("usd"), unitAmount: z.number().int().positive(), taxBehavior: z.literal("inclusive"),
});
export const stripeStylesPriceSchema = inclusivePriceSchema;
export const stripePremiumPriceSchema = inclusivePriceSchema.extend({ interval: z.enum(["month", "year"]) });
export const stripeStylesOfferSchema = z.object({
  price: stripeStylesPriceSchema.nullable(), salesAvailable: z.boolean(),
  salesUnavailableReason: z.enum(["purchases_disabled", "country_unavailable", "price_unavailable",
    "already_owned", "existing_subscription", "checkout_pending"]).nullable(),
});
export type StripeStylesOffer = z.infer<typeof stripeStylesOfferSchema>;

export async function readStripeQuote<Value>(
  environment: StripeEnvironment, product: StripeCheckoutProduct, requestDeadlineAtMs: number | undefined,
  load: (deadlineAtMs: number) => Promise<Value>,
): Promise<Value | null> {
  const now = Date.now();
  const deadlineAtMs = Math.min(now + 7_000, requestDeadlineAtMs ?? Infinity);
  let timer: NodeJS.Timeout | undefined;
  try {
    // Stripe's socket timeout alone cannot bound the full read, including connection setup and retries.
    const timeout = new StripeBillingError("STRIPE_PROVIDER_FAILED", true, "Stripe price lookup exceeded its deadline.");
    if (deadlineAtMs <= now) throw timeout;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout), deadlineAtMs - now);
    });
    return await Promise.race([load(deadlineAtMs), expired]);
  } catch (error) {
    if (!(error instanceof StripeBillingError) || !["STRIPE_PROVIDER_FAILED", "STRIPE_RESPONSE_INVALID",
      "STRIPE_CONFIGURATION_INVALID", "STRIPE_BILLING_UNAVAILABLE", "STRIPE_IDENTITY_MISMATCH"].includes(error.code)) throw error;
    console.warn(JSON.stringify({ event: "stripe_price_unavailable", environment, product,
      errorCode: error.code, retryable: error.retryable }));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function getStripePremiumTerms(environment: StripeEnvironment): Readonly<{
  annualEnabled: boolean; premiumAiMonthlyMessages: number;
}> {
  const annualEnabled = isAnnualPremiumEnabled(environment);
  const premiumAiMonthlyMessages = getPremiumOfferAiMonthlyMessages(environment);
  if (annualEnabled !== isAnnualPremiumEnabled(environment)) throw new StripeBillingError(
    "STRIPE_BILLING_UNAVAILABLE", true, "Premium terms changed while quoting. Refresh the offer.");
  return { annualEnabled, premiumAiMonthlyMessages };
}

export async function getStripeProductOffers(
  environment: StripeEnvironment, country: string | null, stylesRestriction: StripeStylesOffer["salesUnavailableReason"],
  requestDeadlineAtMs: number,
): Promise<Readonly<{
  terms: ReturnType<typeof getStripePremiumTerms>; region: StripeOfferRegion;
  selectedOffer: StripeOfferDetails | null; annualOffer: StripeOfferDetails | null; styles: StripeStylesOffer;
}>> {
  const region = resolveStripeOfferRegion(country);
  const terms = getStripePremiumTerms(environment);
  let provider: Promise<StripeProvider> | undefined;
  async function readPrice(priceId: string, deadlineAtMs: number): Promise<Stripe.Price> {
    provider ??= loadStripeProvider(environment, deadlineAtMs);
    return (await provider).retrieveCheckoutPrice(priceId, deadlineAtMs);
  }
  function readPremium(period: StripePremiumPeriod): Promise<StripeOfferDetails | null> {
    return readStripeQuote(environment, "premium", requestDeadlineAtMs, async (deadlineAtMs) => {
      const selection = resolveStripeOffer(environment, country, period);
      return describeStripeOffer(selection, await readPrice(selection.priceId, deadlineAtMs));
    });
  }
  const [selectedOffer, annualOffer, price] = await Promise.all([
    readPremium("monthly"),
    terms.annualEnabled ? readPremium("annual") : null,
    readStripeQuote(environment, "styles", requestDeadlineAtMs, async (deadlineAtMs) => {
      const selection = resolveStripeStylesOffer(environment, country);
      return describeStripeStylesPrice(selection, await readPrice(selection.priceId, deadlineAtMs));
    }),
  ]);
  const reason = stylesRestriction ?? (price === null ? "price_unavailable"
    : region.salesAvailable ? null : "country_unavailable");
  return { terms, region, selectedOffer, annualOffer,
    styles: { price, salesAvailable: reason === null, salesUnavailableReason: reason } };
}

const publicSales = {
  salesAvailable: z.boolean(),
  salesUnavailableReason: z.enum(["purchases_disabled", "country_unavailable", "price_unavailable"]).nullable(),
};
const publicTrial = { trialDays: z.literal(stripeTrialDays), trialEligibility: z.literal("eligible_new_subscribers") };
const publicMonthly = z.object({
  ...publicSales, pricingBand: z.enum(["full", "discounted"]),
  basePrice: stripePremiumPriceSchema.extend({ interval: z.literal("month") }).nullable(),
  styles: stripeStylesOfferSchema,
});
export const publicRegionalOfferSchema = z.discriminatedUnion("state", [
  z.object({ ...commonShape, state: z.literal("needs_country"), selectedCountry: z.null(),
    countrySource: z.null(), reason: z.enum(["unknown_country", "detection_unavailable"]), offer: z.null() }),
  z.object({ ...commonShape, state: z.literal("offer"), selectedCountry: selectedCountrySchema,
    countrySource: z.enum(["explicit", "ip"]), offer: z.discriminatedUnion("trialDays", [
      publicMonthly.extend(publicTrial),
      publicMonthly.extend({
        trialDays: z.literal(0), trialEligibility: z.literal("none"), premiumAiMonthlyMessages: z.number().int().positive(),
        annual: z.object({ ...publicSales, ...publicTrial,
          basePrice: stripePremiumPriceSchema.extend({ interval: z.literal("year") }).nullable() }),
      }),
    ]) }),
]);
export type PublicRegionalOffer = z.infer<typeof publicRegionalOfferSchema>;

export function needsRegionalCountry(reason: "unknown_country" | "detection_unavailable"): PublicRegionalOffer {
  return { state: "needs_country", selectedCountry: null, countrySource: null, reason, offer: null,
    supportedCountryCodes: [...supportedRegionalCountryCodes] };
}

export async function getPublicRegionalOffer(
  country: string, countrySource: "explicit" | "ip", quoteDeadlineAtMs: number,
): Promise<PublicRegionalOffer> {
  const purchasesEnabled = process.env.STRIPE_CHECKOUT_LIVE_ENABLED === "true";
  const { terms, region, selectedOffer, annualOffer, styles } = await getStripeProductOffers("production", country,
    purchasesEnabled ? null : "purchases_disabled", quoteDeadlineAtMs);
  if (!terms.annualEnabled && selectedOffer === null && styles.price === null) {
    throw new StripeBillingError("STRIPE_BILLING_UNAVAILABLE", true, "No regional price could be verified.");
  }
  function publicPrice(quote: StripeOfferDetails | null) {
    const salesUnavailableReason = quote === null ? "price_unavailable" : !purchasesEnabled ? "purchases_disabled"
      : region.salesAvailable ? null : "country_unavailable";
    return { basePrice: quote?.basePrice ?? null, salesAvailable: salesUnavailableReason === null, salesUnavailableReason };
  }
  const trial = { trialDays: stripeTrialDays, trialEligibility: "eligible_new_subscribers" };
  const result = publicRegionalOfferSchema.safeParse({
    state: "offer", selectedCountry: region.selectedCountry, countrySource,
    supportedCountryCodes: supportedRegionalCountryCodes,
    offer: { pricingBand: region.pricingBand, ...publicPrice(selectedOffer), styles, ...(terms.annualEnabled ? {
      premiumAiMonthlyMessages: terms.premiumAiMonthlyMessages, trialDays: 0, trialEligibility: "none",
      annual: { ...publicPrice(annualOffer), ...trial },
    } : trial) },
  });
  if (!result.success) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
    "The regional subscription offer returned an invalid price response.");
  return result.data;
}
