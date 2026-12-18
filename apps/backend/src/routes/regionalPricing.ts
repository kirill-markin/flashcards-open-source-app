import { Hono } from "hono";
import { getPublicRegionalOffer, needsRegionalCountry, requireStripeOfferCountry, supportedRegionalCountryCodes } from "../billing/regionalPricing/publicOffer";
import { StripeBillingError } from "../billing/stripe/contracts";
import { GeoLiteDatabaseError } from "../geolocation/database";
import { getDirectRequestCountryLookup } from "../geolocation/requestCountry";
import type { AppEnv } from "../server/appEnv";
import { publicRestApiIntegrationTimeoutMs } from "../server/mediaRequests/directImageIngestionRequestTiming";
import { readMultipartCompletionIngressAtMs } from "../server/mediaRequests/multipartCompletionRequestTiming";
import { HttpError } from "../shared/errors";

export const regionalOfferPath = "/billing/regional-offer";

export function stripeQuoteDeadlineAtMs(event: AppEnv["Bindings"]["event"]): number {
  const now = Date.now();
  const ingressAtMs = readMultipartCompletionIngressAtMs(event) ?? now;
  return Math.min(now, ingressAtMs) + publicRestApiIntegrationTimeoutMs - 2_000;
}

export function createRegionalPricingRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get(regionalOfferPath, async (context) => {
    const quoteDeadlineAtMs = stripeQuoteDeadlineAtMs(context.env?.event);
    const countries = context.req.queries("country");
    if (countries !== undefined && countries.length !== 1) throw new HttpError(400,
      "Specify country once, using a supported two-letter code.", "STRIPE_COUNTRY_INVALID");
    let country = countries?.[0];
    const countrySource = country === undefined ? "ip" : "explicit";
    try {
      if (country !== undefined) {
        country = requireStripeOfferCountry(country);
      } else {
        const lookup = getDirectRequestCountryLookup();
        if (lookup === null) return context.json(needsRegionalCountry("detection_unavailable"));
        let detectedCountry: string | null;
        try {
          detectedCountry = await lookup();
        } catch (error) {
          console.warn(JSON.stringify({
            event: "regional_offer_country_lookup_failed", requestId: context.get("requestId"),
            errorMessage: error instanceof GeoLiteDatabaseError ? error.message
              : "GeoLite country lookup failed while loading or reading the database.",
          }));
          return context.json(needsRegionalCountry("detection_unavailable"));
        }
        if (detectedCountry === null || !supportedRegionalCountryCodes.includes(detectedCountry)) {
          return context.json(needsRegionalCountry("unknown_country"));
        }
        country = detectedCountry;
      }
      const result = await getPublicRegionalOffer(country, countrySource, quoteDeadlineAtMs);
      // Released public clients require a monthly basePrice on every successful offer.
      if (result.offer?.basePrice === null && context.req.query("allowPartial") !== "true") {
        throw new StripeBillingError("STRIPE_BILLING_UNAVAILABLE", true, "The monthly price could not be verified.");
      }
      return context.json(result);
    } catch (error) {
      if (error instanceof StripeBillingError) {
        console.warn(JSON.stringify({ event: "public_regional_offer_failed", errorCode: error.code, retryable: error.retryable }));
        if (error.code === "STRIPE_COUNTRY_INVALID") throw new HttpError(400, error.message, error.code);
        throw new HttpError(error.retryable || error.code === "STRIPE_CONFIGURATION_INVALID"
          || error.code === "STRIPE_BILLING_UNAVAILABLE" ? 503 : 502,
        "The subscription price could not be verified. Retry and use requestId if it persists.", error.code);
      }
      throw new HttpError(503, "The subscription price could not be loaded. Retry and use requestId if it persists.",
        "STRIPE_BILLING_UNAVAILABLE");
    }
  });
  return app;
}
