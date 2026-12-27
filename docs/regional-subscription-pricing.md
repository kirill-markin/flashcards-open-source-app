# Regional pricing for Premium and styles

Use the same country groups for the two Premium renewal periods and the permanent
one-time styles purchase. The [offer table](premium-offer.md#price-and-products) sets
the USD targets for both. Sales availability is checked separately for each product.

## Country lists

The canonical [country lists](../apps/backend/src/billing/regionalPricing/countries.json)
contain `fullPriceCountries` and `discountedCountries`, each with a code and English name.
The first group pays full price; the second receives approximately 50% off wherever selling
is supported. The lists are a practical pricing choice, not an audited classification of
worldwide household income.

The universe is the 249 ISO country/territory codes in IANA's public-domain
[iso3166.tab](https://data.iana.org/time-zones/tzdb/iso3166.tab) from TZDB 2026f, retrieved
2026-10-31. Its header identifies the ISO code reference as 2024-02-29. Kosovo (`XK`) is an
explicit non-ISO provider-code exception. Every entry outside the full-price group is discounted.
Provider codes must be mapped explicitly; an unknown code must not silently receive a price.

A pricing band does not establish provider availability, sanctions eligibility or tax coverage.
Some entries have no independent storefront or cannot be sold to through a particular provider.

## Products and providers

- Preserve existing monthly prices and use the
  [annual setup](regional-subscription-pricing-stores.md#annual-catalog-preflight)
  for the new period. On Apple and Google, use `styles_lifetime`
  for a separate, non-consumable purchase. For discounted storefronts choose the allowed
  price point nearest half the comparable local full price for that product. Verify
  provider previews and show the storefront's formatted price, including local rounding
  and tax treatment.
- For new web purchases use [Stripe Managed Payments](stripe-subscriptions.md#regional-offers-and-managed-activation-gate)
  and the [regional resolver](../apps/backend/src/billing/regionalPricing/offers.ts).
  Each band has monthly and annual Premium prices and a separate one-time styles price.
  Keep existing subscriptions on their purchased terms. Check
  [tax coverage](../apps/backend/src/billing/regionalPricing/taxCoverage.json) independently
  of the pricing band.

## EU web offers

Make cheaper EU offers accessible to customers across the EU. Do not block an offer solely
because of the customer's EU residence or the EU country issuing their card. This is the
chosen commercial design, not a legal opinion. The web offer selector is not strong country
verification; some customers may choose a cheaper offer.

## Public web offer

The marketing site and web app call `GET https://api.nibomo.com/v1/billing/regional-offer`
directly, with `credentials: "omit"`; `/billing/regional-offer` serves the same contract.
A server relay would suggest the server’s country. The API accepts only the trusted API
Gateway transport address for detection, never browser-supplied IP or location headers.

An optional `country=XX` selects any canonical supported offer and wins without an IP
lookup. Without it, a known IP country suggests the offer; language does not select a band.
The [public schema and projection](../apps/backend/src/billing/regionalPricing/publicOffer.ts)
publish the canonical `supportedCountryCodes`, `selectedCountry` and `countrySource`:

- `state: "offer"` has source `explicit` or `ip` and one country band. Existing
  `offer.basePrice`, trial terms and sale availability describe monthly Premium.
  Request `allowPartial=true` to handle unavailable quotes independently. On new terms
  monthly has `trialDays=0` and `trialEligibility="none"`. The offer includes
  `premiumAiMonthlyMessages=100` and `annual` with its own `basePrice` (interval `year`,
  null if unavailable), `trialDays=7`, `trialEligibility="eligible_new_subscribers"`,
  `salesAvailable` and `salesUnavailableReason`. An unavailable price does not remove
  the annual option. Under existing terms there is no annual option and the eligible
  seven-day trial remains on monthly.
  Optional `offer.styles` contains its own `price` (`currency`, `unitAmount`, `taxBehavior`),
  `salesAvailable` and `salesUnavailableReason`. Show the verified tax-inclusive total
  once, without an interval or trial. If this field is absent, omit the styles offer.
  Never substitute a monthly or hardcoded price. A valid quote can still be unavailable
  for purchase.
- `state: "needs_country"` has null country, source and offer. `unknown_country` means no
  supported country was detected; `detection_unavailable` means missing transport context or
  a failed lookup. Both keep the code list so the person can select manually.
- Invalid explicit codes return 400; provider/configuration failures return 502/503 with
  `error`, `code` and `requestId`. A failed quote never substitutes another price.

Every answer, including errors and preflight, is `no-store`. Credential-free GET/OPTIONS
CORS covers only configured site/app and local development origins. The route creates no
identity, customer or trial history and exposes no personal trial eligibility. Public
Premium trial copy must say “for eligible new subscribers”. Authenticated billing rechecks
eligibility.

IP is a suggestion and selection is a commercial preference. Neither proves billing
jurisdiction or provider/tax eligibility. The public quote grants no purchase authorization.
Authenticated Checkout selects styles with `product=styles`. Premium links carry
`premiumPeriod=annual` or `premiumPeriod=monthly` to `/settings/subscription` alongside
`pricing_country` and `locale`. Premium Checkout and requote use `period` with the same
values. Omission defaults to monthly for new Premium attempts. The reservation freezes
product, period, country, band and price. Confirm any replacement offer explicitly.
