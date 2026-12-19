import type Stripe from "stripe";
import { z } from "zod";
import countries from "./countries.json";
import { describeStripeOffer, describeStripeStylesPrice, resolveStripeOffer, resolveStripeStylesOffer,
  type StripeOfferDetails, type StripeResolvedOffer } from "./offers";
import { stripeTrialDays } from "../stripe/catalog";
import { StripeBillingError, type StripeCheckoutProduct, type StripeEnvironment } from "../stripe/contracts";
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
export const stripeStylesPriceSchema = z.object({
  currency: z.literal("usd"), unitAmount: z.number().int().positive(), taxBehavior: z.literal("inclusive"),
});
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

export async function getStripeProductOffers(
  environment: StripeEnvironment, country: string | null, stylesRestriction: StripeStylesOffer["salesUnavailableReason"],
  requestDeadlineAtMs: number,
): Promise<Readonly<{ region: Pick<StripeResolvedOffer, "selectedCountry" | "pricingBand" | "salesAvailable"> | null;
  selectedOffer: StripeOfferDetails | null; styles: StripeStylesOffer }>> {
  let provider: Promise<StripeProvider> | undefined;
  async function readPrice(priceId: string, deadlineAtMs: number): Promise<Stripe.Price> {
    provider ??= loadStripeProvider(environment, deadlineAtMs);
    return (await provider).retrieveCheckoutPrice(priceId, deadlineAtMs);
  }
  const [premium, styles] = await Promise.all([
    readStripeQuote(environment, "premium", requestDeadlineAtMs, async (deadlineAtMs) => {
      const selection = resolveStripeOffer(environment, country);
      const price = await readPrice(selection.priceId, deadlineAtMs);
      return { selection, offer: describeStripeOffer(selection, price) };
    }),
    readStripeQuote(environment, "styles", requestDeadlineAtMs, async (deadlineAtMs) => {
      const selection = resolveStripeStylesOffer(environment, country);
      const price = await readPrice(selection.priceId, deadlineAtMs);
      return { selection, price: describeStripeStylesPrice(selection, price) };
    }),
  ]);
  const reason = stylesRestriction ?? (styles === null ? "price_unavailable"
    : styles.selection.salesAvailable ? null : "country_unavailable");
  return { region: premium?.selection ?? styles?.selection ?? null, selectedOffer: premium?.offer ?? null,
    styles: { price: styles?.price ?? null, salesAvailable: reason === null, salesUnavailableReason: reason } };
}

export const publicRegionalOfferSchema = z.discriminatedUnion("state", [
  z.object({ ...commonShape, state: z.literal("needs_country"), selectedCountry: z.null(),
    countrySource: z.null(), reason: z.enum(["unknown_country", "detection_unavailable"]), offer: z.null() }),
  z.object({ ...commonShape, state: z.literal("offer"), selectedCountry: selectedCountrySchema,
    countrySource: z.enum(["explicit", "ip"]), offer: z.object({
      pricingBand: z.enum(["full", "discounted"]),
      basePrice: z.object({ currency: z.string().regex(/^[a-z]{3}$/), unitAmount: z.number().int().nonnegative(),
        interval: z.literal("month"), taxBehavior: z.literal("inclusive") }).nullable(),
      trialDays: z.literal(stripeTrialDays), trialEligibility: z.literal("eligible_new_subscribers"),
      salesAvailable: z.boolean(), salesUnavailableReason: z.enum(["purchases_disabled", "country_unavailable", "price_unavailable"]).nullable(),
      styles: stripeStylesOfferSchema,
    }) }),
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
  const { region, selectedOffer, styles } = await getStripeProductOffers("production", country,
    purchasesEnabled ? null : "purchases_disabled", quoteDeadlineAtMs);
  if (region === null) throw new StripeBillingError("STRIPE_BILLING_UNAVAILABLE", true, "No regional price could be verified.");
  const salesUnavailableReason = selectedOffer === null ? "price_unavailable" : !purchasesEnabled ? "purchases_disabled"
    : region.salesAvailable ? null : "country_unavailable";
  const result = publicRegionalOfferSchema.safeParse({
    state: "offer", selectedCountry: region.selectedCountry, countrySource,
    supportedCountryCodes: supportedRegionalCountryCodes,
    offer: { pricingBand: region.pricingBand, basePrice: selectedOffer?.basePrice ?? null, styles, trialDays: stripeTrialDays,
      trialEligibility: "eligible_new_subscribers", salesAvailable: salesUnavailableReason === null, salesUnavailableReason },
  });
  if (!result.success) throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false,
    "The regional subscription offer returned an invalid price response.");
  return result.data;
}
