import {
  ApiContractError, parseArray, parseBoolean, parseEnum, parseLiteral, parseNonNegativeInteger,
  parseNullableBoolean, parseObject, parseOptionalField, parseRequiredField, parseString, type ValueParser,
} from "./core";

export type StripeEnvironment = "production" | "sandbox";
export type StripeProduct = "premium" | "styles";
export type StripePrice = Readonly<{ currency: string; unitAmount: number; interval: "month"; taxBehavior: "inclusive" }>;
export type StripeStylesPrice = Readonly<{ currency: "usd"; unitAmount: number; taxBehavior: "inclusive" }>;
export type StripeStylesOffer = Readonly<{
  price: StripeStylesPrice | null; salesAvailable: boolean;
  salesUnavailableReason: "purchases_disabled" | "country_unavailable" | "price_unavailable" | "already_owned"
    | "existing_subscription" | "checkout_pending" | null;
}>;
type StripeSelection = Readonly<{ selectedCountry: string | null; pricingBand: "full" | "discounted";
  priceId: string; checkoutMode: "legacy" | "managed" }>;
export type StripeSelectedOffer = StripeSelection & Readonly<{ basePrice: StripePrice }>;
type PremiumReservation = StripeSelectedOffer & Readonly<{ product: "premium" }>;
type StylesReservation = StripeSelection & Readonly<{ product: "styles"; checkoutMode: "managed"; basePrice: StripeStylesPrice }>;
export type StripeReservedOffer = PremiumReservation | StylesReservation;
export type PublicRegionalOffer = Readonly<{ supportedCountryCodes: ReadonlyArray<string> }> & (
  Readonly<{ state: "needs_country"; selectedCountry: null; countrySource: null; reason: "unknown_country" | "detection_unavailable"; offer: null }>
  | Readonly<{ state: "offer"; selectedCountry: string; countrySource: "explicit" | "ip"; offer: Readonly<{
    pricingBand: "full" | "discounted"; basePrice: StripePrice | null; trialDays: 7; trialEligibility: "eligible_new_subscribers";
    styles: StripeStylesOffer | null;
    salesAvailable: boolean; salesUnavailableReason: "purchases_disabled" | "country_unavailable" | "price_unavailable" | null }> }>);
export type StripeOffer = Readonly<{
  environment: StripeEnvironment;
  checkoutAvailable: boolean;
  premiumAiMonthlyMessages: number | null;
  premiumPriceUnavailable: boolean;
  styles: StripeStylesOffer | null;
  checkoutUnavailableReason: "purchases_disabled" | "existing_subscription" | "checkout_pending" | "country_unavailable" | null;
  basePrice: StripePrice | null;
  selectedOffer: StripeSelectedOffer | null;
  trialEligible: boolean | null;
}>;
export type StripeSubscription = Readonly<{
  subscriptionId: string; status: "active" | "in_grace" | "expired" | "revoked";
  providerStatus: string; isTrial: boolean; willRenew: boolean; until: string;
  trialEnd: string | null; cancelAt: string | null; invalidated: boolean; basePrice: StripePrice;
}>;
export type StripeCustomer = Readonly<{
  identityId: string; environment: StripeEnvironment; managementAvailable: boolean;
  subscriptions: ReadonlyArray<StripeSubscription>;
}>;
type PendingAttempt = Readonly<{
  attemptId: string; identityId: string; sessionId: string | null;
  status: "pending" | "open"; expiresAt: string; trialDays?: 0 | 7;
}>;
export type StripePendingCheckout = PendingAttempt & Readonly<{ offer: StripeReservedOffer }>;
export type StripeDetails = StripeOffer & Readonly<{
  customers: ReadonlyArray<StripeCustomer>;
  pendingCheckouts: ReadonlyArray<PendingAttempt & Readonly<{ offer: PremiumReservation }>>;
  pendingStylesCheckouts: ReadonlyArray<PendingAttempt & Readonly<{ offer: StylesReservation }>>;
  unpricedPendingCheckouts: ReadonlyArray<PendingAttempt & Readonly<{ product: StripeProduct }>>;
}>;
export type StripeCheckout =
  | Readonly<{ outcome: "checkout"; attemptId: string; sessionId: string; url: string; expiresAt: string; trialDays: 0 | 7; offer: StripeReservedOffer; requoteRequired: boolean }>
  | Readonly<{ outcome: "requote"; attemptId: string; pendingProduct: StripeProduct; offer: StripeReservedOffer | null; requoteRequired: true }>
  | Readonly<{ outcome: "existing_subscription"; identityId: string }>
  | Readonly<{ outcome: "existing_access"; product: StripeProduct }>
  | Readonly<{ outcome: "complete"; product: StripeProduct; attemptId: string; sessionId: string }>;
export type StripeCheckoutReturn = Readonly<{ attemptId: string; sessionId: string; product: StripeProduct; status: "open" | "complete" | "expired" }>;

export function parseStripeProduct(value: unknown, endpoint: string, path: string): StripeProduct {
  return parseEnum(value, endpoint, path, ["premium", "styles"]);
}

export function parseStripeUuid(value: unknown, endpoint: string, path: string): string {
  const text = parseString(value, endpoint, path);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) {
    throw new ApiContractError(endpoint, path, "UUID");
  }
  return text;
}

export function parseStripeSessionId(value: unknown, endpoint: string, path: string): string {
  const text = parseString(value, endpoint, path);
  if (text.length > 255 || !/^cs_[A-Za-z0-9_]+$/.test(text)) throw new ApiContractError(endpoint, path, "Checkout session ID");
  return text;
}

function parseDate(value: unknown, endpoint: string, path: string): string {
  const text = parseString(value, endpoint, path);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(text) || !Number.isFinite(Date.parse(text))) {
    throw new ApiContractError(endpoint, path, "ISO date");
  }
  return text;
}

function nullable<Value>(parser: ValueParser<Value>): ValueParser<Value | null> {
  return (value, endpoint, path) => value === null ? null : parser(value, endpoint, path);
}

function parseEnvironment(value: unknown, endpoint: string, path: string): StripeEnvironment {
  return parseEnum(value, endpoint, path, ["production", "sandbox"]);
}

function parseNonemptyString(value: unknown, endpoint: string, path: string): string {
  const text = parseString(value, endpoint, path);
  if (text.length === 0) throw new ApiContractError(endpoint, path, "nonempty string");
  return text;
}

function parseHostedUrl(value: unknown, endpoint: string, path: string): string {
  const text = parseString(value, endpoint, path);
  let url: URL;
  try { url = new URL(text); } catch { throw new ApiContractError(endpoint, path, "HTTPS hosted URL"); }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new ApiContractError(endpoint, path, "HTTPS hosted URL without credentials");
  }
  return url.href;
}

function parseCountry(value: unknown, endpoint: string, path: string): string {
  const code = parseString(value, endpoint, path);
  if (!/^[A-Z]{2}$/.test(code)) throw new ApiContractError(endpoint, path, "uppercase country code");
  return code;
}

export function parseStripePrice(value: unknown, endpoint: string, path: string): StripePrice {
  const price = parseObject(value, endpoint, path);
  const currency = parseRequiredField(price, "currency", endpoint, path, parseString);
  if (!/^[a-z]{3}$/.test(currency)) throw new ApiContractError(endpoint, `${path}.currency`, "three-letter currency");
  return { currency, unitAmount: parseRequiredField(price, "unitAmount", endpoint, path, parseNonNegativeInteger),
    interval: parseRequiredField(price, "interval", endpoint, path, (v, e, p) => parseLiteral(v, e, p, "month")),
    taxBehavior: parseRequiredField(price, "taxBehavior", endpoint, path, (v, e, p) => parseLiteral(v, e, p, "inclusive")) };
}

export function parseStripeStylesPrice(value: unknown, endpoint: string, path: string): StripeStylesPrice {
  const price = parseObject(value, endpoint, path);
  const unitAmount = parseRequiredField(price, "unitAmount", endpoint, path, parseNonNegativeInteger);
  if (unitAmount === 0 || !Number.isSafeInteger(unitAmount) || price.interval !== undefined) {
    throw new ApiContractError(endpoint, path, "positive one-time price without an interval");
  }
  return { unitAmount,
    currency: parseRequiredField(price, "currency", endpoint, path, (v, e, p) => parseLiteral(v, e, p, "usd")),
    taxBehavior: parseRequiredField(price, "taxBehavior", endpoint, path, (v, e, p) => parseLiteral(v, e, p, "inclusive")) };
}

function parseStylesOffer(value: unknown, endpoint: string, path: string): StripeStylesOffer {
  const offer = parseObject(value, endpoint, path);
  return {
    price: parseRequiredField(offer, "price", endpoint, path, nullable(parseStripeStylesPrice)),
    salesAvailable: parseRequiredField(offer, "salesAvailable", endpoint, path, parseBoolean),
    salesUnavailableReason: parseRequiredField(offer, "salesUnavailableReason", endpoint, path, nullable((v, e, p) =>
      parseEnum(v, e, p, ["purchases_disabled", "country_unavailable", "price_unavailable", "already_owned", "existing_subscription", "checkout_pending"]))),
  };
}

function parseSelection(value: unknown, endpoint: string, path: string): StripeSelection {
  const object = parseObject(value, endpoint, path);
  const field = <Value,>(key: string, parser: ValueParser<Value>): Value => parseRequiredField(object, key, endpoint, path, parser);
  return { selectedCountry: field("selectedCountry", nullable(parseCountry)),
    pricingBand: field("pricingBand", (v, e, p) => parseEnum(v, e, p, ["full", "discounted"])),
    priceId: field("priceId", parseNonemptyString), checkoutMode: field("checkoutMode", (v, e, p) => parseEnum(v, e, p, ["legacy", "managed"])) };
}

function parseSelectedOffer(value: unknown, endpoint: string, path: string): StripeSelectedOffer {
  const offer = parseObject(value, endpoint, path);
  return { ...parseSelection(offer, endpoint, path), basePrice: parseRequiredField(offer, "basePrice", endpoint, path, parseStripePrice) };
}

function parseReservedOffer(value: unknown, endpoint: string, path: string): StripeReservedOffer {
  const offer = parseObject(value, endpoint, path);
  const product = parseOptionalField(offer, "product", endpoint, path, parseStripeProduct) ?? "premium";
  if (product === "premium") return { product, ...parseSelectedOffer(offer, endpoint, path) };
  const selection = parseSelection(offer, endpoint, path);
  return { ...selection, product, checkoutMode: parseLiteral(selection.checkoutMode, endpoint, path, "managed"),
    basePrice: parseRequiredField(offer, "basePrice", endpoint, path, parseStripeStylesPrice) };
}

export function parsePublicRegionalOffer(value: unknown, endpoint: string, path: string): PublicRegionalOffer {
  const object = parseObject(value, endpoint, path);
  const field = <Value,>(key: string, parser: ValueParser<Value>): Value => parseRequiredField(object, key, endpoint, path, parser);
  const supportedCountryCodes = field("supportedCountryCodes", (v, e, p) => parseArray(v, e, p, parseCountry));
  const state = field("state", (v, e, p) => parseEnum<"offer" | "needs_country">(v, e, p, ["offer", "needs_country"]));
  if (state === "needs_country") return { state, supportedCountryCodes,
    selectedCountry: field("selectedCountry", (v, e, p) => parseLiteral(v, e, p, null)),
    countrySource: field("countrySource", (v, e, p) => parseLiteral(v, e, p, null)),
    offer: field("offer", (v, e, p) => parseLiteral(v, e, p, null)),
    reason: field("reason", (v, e, p) => parseEnum(v, e, p, ["unknown_country", "detection_unavailable"])) };
  const selectedCountry = field("selectedCountry", parseCountry);
  if (!supportedCountryCodes.includes(selectedCountry)) throw new ApiContractError(endpoint, path, "supported selected country");
  const offer = field("offer", parseObject);
  const offerField = <Value,>(key: string, parser: ValueParser<Value>): Value => parseRequiredField(offer, key, endpoint, `${path}.offer`, parser);
  return { state, supportedCountryCodes, selectedCountry,
    countrySource: field("countrySource", (v, e, p) => parseEnum(v, e, p, ["explicit", "ip"])),
    offer: { pricingBand: offerField("pricingBand", (v, e, p) => parseEnum(v, e, p, ["full", "discounted"])),
      basePrice: offerField("basePrice", nullable(parseStripePrice)), trialDays: offerField("trialDays", (v, e, p) => parseLiteral(v, e, p, 7)),
      styles: parseOptionalField(offer, "styles", endpoint, `${path}.offer`, parseStylesOffer) ?? null,
      trialEligibility: offerField("trialEligibility", (v, e, p) => parseLiteral(v, e, p, "eligible_new_subscribers")),
      salesAvailable: offerField("salesAvailable", parseBoolean),
      salesUnavailableReason: offerField("salesUnavailableReason", nullable((v, e, p) => parseEnum(v, e, p, ["purchases_disabled", "country_unavailable", "price_unavailable"]))) } };
}

export function parseStripeOffer(value: unknown, endpoint: string, path: string): StripeOffer {
  const object = parseObject(value, endpoint, path);
  const field = <Value,>(key: string, parser: ValueParser<Value>): Value => parseRequiredField(object, key, endpoint, path, parser);
  return {
    environment: field("environment", parseEnvironment), checkoutAvailable: field("checkoutAvailable", parseBoolean),
    premiumAiMonthlyMessages: field("premiumAiMonthlyMessages", nullable(parseNonNegativeInteger)),
    premiumPriceUnavailable: parseOptionalField(object, "premiumPriceUnavailable", endpoint, path, parseBoolean) ?? false,
    styles: parseOptionalField(object, "styles", endpoint, path, parseStylesOffer) ?? null,
    checkoutUnavailableReason: field("checkoutUnavailableReason", nullable((v, e, p) => parseEnum(v, e, p,
      ["purchases_disabled", "existing_subscription", "checkout_pending", "country_unavailable"]))),
    trialEligible: field("trialEligible", parseNullableBoolean), basePrice: field("basePrice", nullable(parseStripePrice)),
    selectedOffer: field("selectedOffer", nullable(parseSelectedOffer)),
  };
}

function parseSubscription(value: unknown, endpoint: string, path: string): StripeSubscription {
  const object = parseObject(value, endpoint, path);
  const field = <Value,>(key: string, parser: ValueParser<Value>): Value => parseRequiredField(object, key, endpoint, path, parser);
  return {
    subscriptionId: field("subscriptionId", parseNonemptyString),
    status: field("status", (v, e, p) => parseEnum(v, e, p, ["active", "in_grace", "expired", "revoked"])),
    providerStatus: field("providerStatus", parseNonemptyString), isTrial: field("isTrial", parseBoolean),
    willRenew: field("willRenew", parseBoolean), until: field("until", parseDate),
    trialEnd: field("trialEnd", nullable(parseDate)), cancelAt: field("cancelAt", nullable(parseDate)),
    invalidated: field("invalidated", parseBoolean), basePrice: field("basePrice", parseStripePrice),
  };
}

function parseTrialDays(value: unknown, endpoint: string, path: string): 0 | 7 {
  return parseEnum(value, endpoint, path, [0, 7] as const);
}

function parsePendingAttempt(value: unknown, endpoint: string, path: string): PendingAttempt {
  const attempt = parseObject(value, endpoint, path);
  return {
    attemptId: parseRequiredField(attempt, "attemptId", endpoint, path, parseStripeUuid),
    identityId: parseRequiredField(attempt, "identityId", endpoint, path, parseStripeUuid),
    sessionId: parseRequiredField(attempt, "sessionId", endpoint, path, nullable(parseStripeSessionId)),
    status: parseRequiredField(attempt, "status", endpoint, path, (v, e, p) => parseEnum(v, e, p, ["pending", "open"])),
    expiresAt: parseRequiredField(attempt, "expiresAt", endpoint, path, parseDate),
  };
}

function parsePendingCheckout(value: unknown, endpoint: string, path: string): StripePendingCheckout {
  const attempt = parseObject(value, endpoint, path);
  const offer = parseRequiredField(attempt, "offer", endpoint, path, parseReservedOffer);
  const trialDays = offer.product === "premium" ? parseOptionalField(attempt, "trialDays", endpoint, path, parseTrialDays) : undefined;
  return { ...parsePendingAttempt(attempt, endpoint, path), offer, ...(trialDays === undefined ? {} : { trialDays }) };
}

export function parseStripeDetails(value: unknown, endpoint: string, path: string): StripeDetails {
  const object = parseObject(value, endpoint, path);
  return {
    ...parseStripeOffer(value, endpoint, path),
    customers: parseRequiredField(object, "customers", endpoint, path, (v, e, p) => parseArray(v, e, p, (v1, e1, p1) => {
      const customer = parseObject(v1, e1, p1);
      return {
        identityId: parseRequiredField(customer, "identityId", e1, p1, parseStripeUuid),
        environment: parseRequiredField(customer, "environment", e1, p1, parseEnvironment),
        managementAvailable: parseRequiredField(customer, "managementAvailable", e1, p1, parseBoolean),
        subscriptions: parseRequiredField(customer, "subscriptions", e1, p1, (v2, e2, p2) => parseArray(v2, e2, p2, parseSubscription)),
      };
    })),
    pendingCheckouts: parseRequiredField(object, "pendingCheckouts", endpoint, path, (v, e, p) => parseArray(v, e, p, (v1, e1, p1) => {
      const attempt = parsePendingCheckout(v1, e1, p1);
      if (attempt.offer.product !== "premium") throw new ApiContractError(e1, p1, "Premium reservation");
      return { ...attempt, offer: attempt.offer };
    })),
    pendingStylesCheckouts: parseOptionalField(object, "pendingStylesCheckouts", endpoint, path, (v, e, p) => parseArray(v, e, p, (v1, e1, p1) => {
      const attempt = parsePendingCheckout(v1, e1, p1);
      if (attempt.offer.product !== "styles") throw new ApiContractError(e1, p1, "styles reservation");
      return { ...attempt, offer: attempt.offer };
    })) ?? [],
    unpricedPendingCheckouts: parseOptionalField(object, "unpricedPendingCheckouts", endpoint, path, (v, e, p) => parseArray(v, e, p, (v1, e1, p1) => {
      const attempt = parseObject(v1, e1, p1);
      return { ...parsePendingAttempt(attempt, e1, p1), product: parseRequiredField(attempt, "product", e1, p1, parseStripeProduct) };
    })) ?? [],
  };
}

export function parseStripeCheckout(value: unknown, endpoint: string, path: string): StripeCheckout {
  const object = parseObject(value, endpoint, path);
  const outcome = parseRequiredField(object, "outcome", endpoint, path,
    (v, e, p) => parseEnum<StripeCheckout["outcome"]>(v, e, p, ["checkout", "complete", "existing_subscription", "existing_access", "requote"]));
  if (outcome === "existing_subscription") return { outcome, identityId: parseRequiredField(object, "identityId", endpoint, path, parseStripeUuid) };
  if (outcome === "existing_access") return { outcome, product: parseRequiredField(object, "product", endpoint, path, parseStripeProduct) };
  const attemptId = parseRequiredField(object, "attemptId", endpoint, path, parseStripeUuid);
  if (outcome === "requote") {
    const pendingProduct = parseRequiredField(object, "pendingProduct", endpoint, path, parseStripeProduct);
    const offer = parseRequiredField(object, "offer", endpoint, path, nullable(parseReservedOffer));
    if (offer !== null && offer.product !== pendingProduct) throw new ApiContractError(endpoint, path, "matching pending product");
    return { outcome, attemptId, pendingProduct, offer,
      requoteRequired: parseRequiredField(object, "requoteRequired", endpoint, path, (v, e, p) => parseLiteral(v, e, p, true)) };
  }
  const sessionId = parseRequiredField(object, "sessionId", endpoint, path, parseStripeSessionId);
  if (outcome === "complete") return { outcome, attemptId, sessionId,
    product: parseOptionalField(object, "product", endpoint, path, parseStripeProduct) ?? "premium" };
  const offer = parseRequiredField(object, "offer", endpoint, path, parseReservedOffer);
  const trialDays = parseRequiredField(object, "trialDays", endpoint, path, parseTrialDays);
  if (offer.product === "styles" && trialDays !== 0) throw new ApiContractError(endpoint, path, "one-time checkout without trial");
  return {
    outcome, attemptId, sessionId, offer, trialDays, url: parseRequiredField(object, "url", endpoint, path, parseHostedUrl),
    expiresAt: parseRequiredField(object, "expiresAt", endpoint, path, parseDate),
    requoteRequired: parseRequiredField(object, "requoteRequired", endpoint, path, parseBoolean),
  };
}

export function parseStripePortal(value: unknown, endpoint: string, path: string): Readonly<{ url: string }> {
  const object = parseObject(value, endpoint, path);
  return { url: parseRequiredField(object, "url", endpoint, path, parseHostedUrl) };
}

export function parseStripeCheckoutReturn(value: unknown, endpoint: string, path: string): StripeCheckoutReturn {
  const object = parseObject(value, endpoint, path);
  return {
    product: parseOptionalField(object, "product", endpoint, path, parseStripeProduct) ?? "premium",
    attemptId: parseRequiredField(object, "attemptId", endpoint, path, parseStripeUuid),
    sessionId: parseRequiredField(object, "sessionId", endpoint, path, parseStripeSessionId),
    status: parseRequiredField(object, "status", endpoint, path, (v, e, p) => parseEnum(v, e, p, ["open", "complete", "expired"])),
  };
}
