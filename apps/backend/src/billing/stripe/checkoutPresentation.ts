import type Stripe from "stripe";
import { resolvePremiumEntitlementLimits } from "../limits";
import { describeStripeOffer, type StripeOfferDetails, type StripeOfferSelection, type StripeStylesPrice } from "../regionalPricing/offers";
import { matchesStripeStylesCatalogPrice, stripeCatalog, stripeCheckoutSuccessUrl, stripeSubscriptionReturnUrl, type StripeCatalog } from "./catalog";
import { StripeBillingError, type StripeCheckoutAttempt } from "./contracts";
import { getStripeCopy } from "./copy/catalog";

const hostedLocales = new Set(["bg", "cs", "da", "de", "el", "en", "en-GB", "et", "fi", "fr", "fr-CA", "hr",
  "hu", "id", "it", "ja", "ko", "lt", "lv", "ms", "nb", "nl", "pl", "pt-BR", "ro", "ru", "sk",
  "sl", "sv", "th", "tr", "vi"]);

const hostedLocaleOverrides = new Map<string, Stripe.Checkout.SessionCreateParams.Locale>([
  ["en-AU", "en"], ["en-CA", "en"], ["es-ES", "es"], ["es-MX", "es-419"],
  ["or", "en"], ["pt-PT", "pt"], ["zh-Hans", "zh"], ["zh-Hant", "zh-TW"], ["zh-HK", "zh-HK"],
]);
const hostedCopyLocales = new Map([
  ["es", "es-ES"], ["es-419", "es-MX"], ["pt", "pt-PT"], ["zh", "zh-Hans"], ["zh-TW", "zh-Hant"],
]);

// Checkout's auto locale follows the browser. Select a hosted locale from the app language.
export function stripeHostedLocale(locale: string): Stripe.Checkout.SessionCreateParams.Locale {
  return hostedLocaleOverrides.get(locale) ?? (hostedLocales.has(locale) ? locale : "en");
}

export type StripeCheckoutOffer =
  | (StripeOfferDetails & Readonly<{ product: "premium"; premiumAiMonthlyMessages: number | null }>)
  | (StripeOfferSelection & Readonly<{ product: "styles"; basePrice: StripeStylesPrice }>);

// An existing Session retains its Price even if Stripe stops offering it for new sales.
export function describeReservedOffer(attempt: StripeCheckoutAttempt, price: Stripe.Price): StripeCheckoutOffer {
  if (attempt.product === "premium") {
    const limits = resolvePremiumEntitlementLimits([{ tier: "premium", termsAt: attempt.createdAt,
      winningPurchase: { provider: "stripe", environment: attempt.environment } }]);
    return { product: "premium", ...describeStripeOffer(attempt, price), premiumAiMonthlyMessages: limits.aiMonthlyMessages };
  }
  if (price.id !== attempt.priceId || price.unit_amount === null
    || !matchesStripeStylesCatalogPrice(stripeCatalog[attempt.environment], attempt.pricingBand, price)) {
    throw new StripeBillingError("STRIPE_RESPONSE_INVALID", false, "Stripe returned a different Price for the reserved styles Checkout.");
  }
  return { product: "styles", selectedCountry: attempt.selectedCountry, pricingBand: attempt.pricingBand,
    priceId: attempt.priceId, checkoutMode: attempt.checkoutMode,
    basePrice: { currency: "usd", unitAmount: price.unit_amount, taxBehavior: "inclusive" } };
}

export function stripeCheckoutParameters(
  attempt: StripeCheckoutAttempt, catalog: StripeCatalog,
): Stripe.Checkout.SessionCreateParams {
  const metadata = { application: "nibomo", nibomo_checkout_attempt_id: attempt.attemptId };
  const returnQuery = `checkout_attempt_id=${attempt.attemptId}${attempt.product === "styles" ? "&product=styles" : ""}`;
  const common = {
    customer: attempt.customerId, client_reference_id: attempt.attemptId,
    line_items: [{ price: attempt.priceId, quantity: 1 }],
    ...(attempt.checkoutMode === "managed" ? { managed_payments: { enabled: true } } : {}),
    branding_settings: { display_name: "Nibomo", icon: { type: "file", file: catalog.iconFileId } },
    metadata, locale: attempt.locale, expires_at: Math.floor(attempt.expiresAt.getTime() / 1000),
    success_url: `${stripeCheckoutSuccessUrl}&checkout=success&${returnQuery}`,
    cancel_url: `${stripeSubscriptionReturnUrl}?checkout=cancelled&${returnQuery}`,
  } satisfies Stripe.Checkout.SessionCreateParams;
  if (attempt.product === "styles") {
    return { ...common, mode: "payment", payment_intent_data: { metadata } };
  }
  return { ...common, mode: "subscription",
    subscription_data: { metadata, billing_mode: { type: "flexible" }, ...(attempt.trialDays === 7 ? {
      trial_period_days: 7, trial_settings: { end_behavior: { missing_payment_method: "cancel" } },
    } : {}) } };
}

export function stripeCheckoutCustomText(
  locale: Stripe.Checkout.SessionCreateParams.Locale,
): Stripe.Checkout.SessionCreateParams.CustomText {
  const copy = getStripeCopy(hostedCopyLocales.get(locale) ?? locale);
  if (copy === undefined) throw new Error("Checkout requires a server-mapped Nibomo locale.");
  return { submit: { message: [copy["offer.renewalDisclosure"], copy["offer.taxDisclosure"],
    `[${copy["legal.terms"]}](https://nibomo.com/terms/)`,
    `[${copy["legal.privacy"]}](https://nibomo.com/privacy/)`].join(" ") } };
}
