import { deepStrictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { nanos, priceBand } from "../ios/annual-markets.mts";
import { object, request, string } from "../ios/app-store-connect-client.mts";
import type { Json, JsonObject } from "../ios/app-store-connect-client.mts";
import { loadPlayListings } from "../ios/subscription-localization-inputs.mts";

const PRODUCT = { packageName: "com.flashcardsopensourceapp.app", productId: "premium" };
const OFFER = "free-trial-7d";
const METADATA = resolve(import.meta.dirname, "../../docs/subscription-store-metadata");
const CURRENT = loadPlayListings(`${METADATA}.md`);
const RELEASE = loadPlayListings(resolve(METADATA, "release.md"));
const URL_ROOT = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PRODUCT.packageName}/subscriptions/${PRODUCT.productId}`;

function load(file: string): JsonObject {
  return object(JSON.parse(readFileSync(file, "utf8")), file);
}

function rows(value: Json, label: string): JsonObject[] {
  if (!Array.isArray(value)) throw new Error(`Expected array: ${label}`);
  return value.map((entry) => object(entry, label));
}

function sorted(value: Json, key: string): JsonObject[] {
  const entries = rows(value, key);
  const id = (entry: JsonObject): string => string(entry[key], key);
  if (new Set(entries.map(id)).size !== entries.length) throw new Error(`Duplicate Play ${key}`);
  return entries.sort((a, b) => id(a).localeCompare(id(b)));
}

async function readPlay(): Promise<JsonObject> {
  const token = string(process.env.PLAY_ACCESS_TOKEN, "PLAY_ACCESS_TOKEN");
  const get = async (path: string): Promise<JsonObject> => {
    const body = await request(URL_ROOT + path, "GET", { Authorization: `Bearer ${token}` }, undefined, `GET ${URL_ROOT}${path}`);
    return object(JSON.parse(body), path);
  };
  const product = await get("");
  const subscriptionOffers: JsonObject[] = [];
  const visited = new Set<string>();
  let path = "/basePlans/-/offers";
  while (path) {
    if (visited.has(path)) throw new Error("Repeated Play offers page");
    visited.add(path);
    const page = await get(path);
    subscriptionOffers.push(...rows(page.subscriptionOffers, "subscriptionOffers"));
    path = page.nextPageToken === undefined ? "" : `/basePlans/-/offers?pageToken=${encodeURIComponent(string(page.nextPageToken, "nextPageToken"))}`;
  }
  const trial = await get(`/basePlans/monthly/offers/${OFFER}`);
  return { observedAt: new Date().toISOString(), product, offers: { subscriptionOffers }, trial };
}

function snapshot(input: JsonObject) {
  const { basePlans, listings, ...settings } = object(input.product, "product");
  deepStrictEqual(settings, { ...PRODUCT, taxAndComplianceSettings: { eeaWithdrawalRightType: "WITHDRAWAL_RIGHT_SERVICE" } }, "Unexpected Play subscription or tax settings");
  const plans = sorted(basePlans, "basePlanId");
  const offers = object(input.offers, "offers");
  if (offers.nextPageToken !== undefined) throw new Error("Incomplete Play offers readback");
  const all = sorted(offers.subscriptionOffers, "basePlanId");
  const monthly = plans.find((plan) => plan.basePlanId === "monthly");
  const annual = plans.find((plan) => plan.basePlanId === "annual");
  const trial = all.find((offer) => offer.basePlanId === "monthly");
  const annualOffer = all.find((offer) => offer.basePlanId === "annual");
  if (!monthly || !trial || plans.length !== (annual ? 2 : 1) || all.length !== (annualOffer ? 2 : 1)) {
    throw new Error("Expected monthly and only the optional annual plan and their own offers");
  }
  deepStrictEqual(input.trial, trial, "Monthly offers list and GET disagree");
  return { monthly, trial, annual, annualOffer, listings: sorted(listings, "languageCode") };
}

function money(price: Json) {
  const value = object(price, "price");
  const currency = string(value.currencyCode, "currencyCode");
  const whole = string(value.units, "units");
  const fraction = value.nanos === undefined ? 0 : value.nanos;
  if (!/^[A-Z]{3}$/.test(currency) || !/^\d+$/.test(whole) || typeof fraction !== "number"
    || !Number.isInteger(fraction) || fraction < 0 || fraction >= 1e9) throw new Error(`Invalid Play price: ${JSON.stringify(price)}`);
  const amount = `${whole}.${String(fraction).padStart(9, "0")}`;
  nanos(amount);
  return { currency, amount };
}

function verifyTrial(offer: JsonObject, plan: string, state: string, regions: string[]): void {
  const { regionalConfigs, phases, otherRegionsConfig, ...header } = offer;
  deepStrictEqual(header, {
    ...PRODUCT, basePlanId: plan, offerId: OFFER, state,
    targeting: { acquisitionRule: { scope: { thisSubscription: {} } } },
  }, `Check ${plan}/${OFFER} identity, state and acquisition rule`);
  deepStrictEqual(sorted(regionalConfigs, "regionCode"), regions.map((regionCode) => ({ regionCode, newSubscriberAvailability: true })), `${plan} trial regions`);
  const entries = rows(phases, "phases");
  if (entries.length !== 1) throw new Error(`${plan} trial needs exactly one phase`);
  const { regionalConfigs: free, otherRegionsConfig: other, ...phase } = entries[0];
  deepStrictEqual(phase, { recurrenceCount: 1, duration: "P7D" });
  deepStrictEqual(sorted(free, "regionCode"), regions.map((regionCode) => ({ regionCode, free: {} })), `${plan} free phase`);
  if (plan === "monthly") {
    deepStrictEqual(otherRegionsConfig, { otherRegionsNewSubscriberAvailability: true });
    deepStrictEqual(other, { free: {} });
  } else {
    if (otherRegionsConfig !== undefined && (object(otherRegionsConfig, "otherRegionsConfig").otherRegionsNewSubscriberAvailability ?? false) !== false) {
      throw new Error("Annual trial must exclude future regions");
    }
    if (other !== undefined) deepStrictEqual(other, { free: {} });
  }
}

function baseline(input: JsonObject) {
  const original = snapshot(input);
  if (original.annual || original.annualOffer) throw new Error("Use the immutable pre-annual Play baseline");
  const { regionalConfigs, ...settings } = original.monthly;
  deepStrictEqual(settings, {
    basePlanId: "monthly", state: "ACTIVE",
    autoRenewingBasePlanType: {
      billingPeriodDuration: "P1M", gracePeriodDuration: "P7D", resubscribeState: "RESUBSCRIBE_STATE_ACTIVE",
      prorationMode: "SUBSCRIPTION_PRORATION_MODE_CHARGE_ON_NEXT_BILLING_DATE",
      legacyCompatible: true, legacyCompatibleSubscriptionOfferId: OFFER,
    },
    otherRegionsConfig: {
      usdPrice: { currencyCode: "USD", units: "6", nanos: 990000000 },
      eurPrice: { currencyCode: "EUR", units: "6", nanos: 210000000 }, newSubscriberAvailability: true,
    },
  }, "Verify monthly defaults, legacy offer and other-regions settings");
  const configs = sorted(regionalConfigs, "regionCode");
  const markets = configs.map((item) => {
    const regionCode = string(item.regionCode, "regionCode");
    if (item.newSubscriberAvailability !== true) throw new Error(`Monthly unavailable in ${regionCode}`);
    const { currency, amount } = money(item.price);
    if (regionCode === "US" && (currency !== "USD" || nanos(amount) !== nanos("6.99"))) throw new Error("Unexpected US monthly price");
    return { regionCode, currency, band: priceBand(regionCode), monthly: amount };
  });
  const regions = markets.map((item) => item.regionCode);
  if (regions.length !== 174 || !regions.includes("US")) throw new Error("Expected 174 explicit Play regions including US");
  verifyTrial(original.trial, "monthly", "ACTIVE", regions);
  const saved = new Set(original.listings.map((item) => string(item.languageCode, "languageCode")));
  if (saved.size !== 51 || !saved.has("en-US")) throw new Error("Expected 51 saved Play listings including en-US");
  deepStrictEqual(original.listings, sorted(CURRENT.filter((entry) => saved.has(entry.languageCode)), "languageCode"), "Legacy Play listing drift");
  const additions = RELEASE.filter((entry) => !saved.has(entry.languageCode)).map((entry) => entry.languageCode);
  if (additions.length !== 9) throw new Error("Release listing omits saved Play languages");
  return { original, settings, configs, markets, regions, additions };
}

type Baseline = ReturnType<typeof baseline>;

function verifyMonthly(before: Baseline, actual: ReturnType<typeof snapshot>, phase: "draft" | "release"): void {
  const { regionalConfigs, ...settings } = actual.monthly;
  deepStrictEqual(settings, before.settings, "Monthly plan, backward compatibility or future-region settings changed");
  deepStrictEqual(sorted(regionalConfigs, "regionCode"), before.configs, "Monthly prices or availability changed");
  verifyTrial(actual.trial, "monthly", phase === "draft" ? "ACTIVE" : "INACTIVE", before.regions);
  if (phase === "draft") deepStrictEqual(actual.listings, before.original.listings, "Published listings changed");
}

function template(before: Baseline) {
  return {
    ...PRODUCT, basePlanId: "annual", billingPeriodDuration: "P1Y", offerId: OFFER, state: "DRAFT",
    newRegions: false, pickerChecks: before.additions, excludedLocales: {},
    markets: before.markets.map((market) => ({ ...market, full: "", taxBasis: "", lower: "", upper: "", discountedAnchor: "" })),
  };
}

function preview(before: Baseline, input: JsonObject) {
  const { markets, excludedLocales, ...identity } = input;
  const { markets: expected, excludedLocales: empty, ...target } = template(before);
  deepStrictEqual(identity, target, "Wrong Play conversion sheet");
  const values = sorted(markets, "regionCode");
  if (values.length !== expected.length) throw new Error("Incomplete Play conversion sheet");
  return values.map((entry, index) => {
    const { full, lower, upper, taxBasis, discountedAnchor, ...market } = entry;
    deepStrictEqual(market, before.markets[index], `Unverified Play market ${market.regionCode}`);
    const code = market.regionCode;
    const value = nanos(string(full, `${code} full conversion`));
    if (taxBasis !== "inclusive" && taxBasis !== "exclusive") throw new Error(`${code}: record inclusive or exclusive tax basis`);
    if (code === "US" && value !== nanos("31.99")) throw new Error("Play US annual anchor must be USD 31.99");
    if (market.band === "full") return { ...market, full, taxBasis, price: string(full, "full") };
    const low = nanos(string(lower, `${code} nearest permitted amount at or below half`));
    const high = nanos(string(upper, `${code} nearest permitted amount at or above half`));
    if (low * 2n > value || high * 2n < value || high >= value) throw new Error(`${code}: invalid half-price bounds`);
    const usd = market.currency === "USD" && value === nanos("31.99");
    const tie = low !== high && low + high === value;
    const anchor = tie ? nanos(string(discountedAnchor, `${code} Play conversion of USD 15.99 to resolve tie`)) : null;
    if (anchor !== null && (2n * anchor === value || anchor >= value)) throw new Error(`${code}: ambiguous half price`);
    const chooseLow = anchor === null ? low + high >= value : 2n * anchor < value;
    const price = string(chooseLow ? lower : upper, "discounted price");
    if (usd && nanos(price) !== nanos("15.99")) throw new Error(`${code}: expected USD 15.99`);
    return { ...market, full, taxBasis, price };
  });
}

function releaseListings(before: Baseline, sheet: JsonObject) {
  const exclusions = object(sheet.excludedLocales, "excludedLocales");
  for (const [locale, reason] of Object.entries(exclusions)) {
    if (!before.additions.includes(locale) || !string(reason, locale).trim()) throw new Error(`Invalid Play picker exclusion ${locale}`);
  }
  return sorted(RELEASE.filter((entry) => !Object.hasOwn(exclusions, entry.languageCode)), "languageCode");
}

function verifyAnnual(before: Baseline, actual: ReturnType<typeof snapshot>, prices: ReturnType<typeof preview>, state: "DRAFT" | "ACTIVE"): void {
  if (!actual.annual || !actual.annualOffer) throw new Error("Missing annual plan or annual/free-trial-7d");
  const { regionalConfigs, otherRegionsConfig, autoRenewingBasePlanType, ...plan } = actual.annual;
  deepStrictEqual(plan, { basePlanId: "annual", state });
  const renewal = object(autoRenewingBasePlanType, "annual.autoRenewingBasePlanType");
  if (renewal.billingPeriodDuration !== "P1Y" || (renewal.legacyCompatible ?? false) !== false
    || (renewal.legacyCompatibleSubscriptionOfferId ?? "") !== "") throw new Error("Expected non-legacy upfront auto-renewing annual plan");
  if (otherRegionsConfig !== undefined && (object(otherRegionsConfig, "otherRegionsConfig").newSubscriberAvailability ?? false) !== false) {
    throw new Error("Annual plan must exclude future regions");
  }
  const configs = sorted(regionalConfigs, "regionCode");
  if (configs.length !== prices.length) throw new Error("Unexpected annual Play region count");
  for (const [index, config] of configs.entries()) {
    const expected = prices[index];
    const { currency, amount } = money(config.price);
    if (config.regionCode !== expected.regionCode || config.newSubscriberAvailability !== true
      || currency !== expected.currency || nanos(amount) !== nanos(expected.price)) {
      throw new Error(`Play annual mismatch: ${JSON.stringify({ expected, config })}`);
    }
  }
  verifyTrial(actual.annualOffer, "annual", state, before.regions);
}

async function run(): Promise<object> {
  const [mode, file, current, sheet, ...extra] = process.argv.slice(2);
  if (mode === "--read" && file === undefined) return readPlay();
  if (!file || !current || extra.length || !["--dry-run", "--preview", "--verify", "--preview-activation", "--verify-release"].includes(mode)
    || (mode === "--dry-run") !== (sheet === undefined)) {
    throw new Error("Expected --read OR --dry-run before.json current.json OR --preview|--verify|--preview-activation|--verify-release before.json current.json sheet.json");
  }
  const before = baseline(load(file));
  const actual = snapshot(load(current));
  verifyMonthly(before, actual, mode === "--verify-release" ? "release" : "draft");
  if (mode === "--dry-run" || mode === "--preview") {
    if (actual.annual || actual.annualOffer) throw new Error("Annual already exists. Inspect it before resuming, never create a duplicate.");
    if (mode === "--dry-run") return template(before);
  }
  const input = load(sheet);
  const prices = preview(before, input);
  if (mode === "--preview") return { ...PRODUCT, prices };
  verifyAnnual(before, actual, prices, mode === "--verify-release" ? "ACTIVE" : "DRAFT");
  if (mode === "--preview-activation") return {
    ...PRODUCT, manualCutoverOnly: {
      listings: releaseListings(before, input), deactivateOffer: `monthly/${OFFER}`,
      activatePlan: "annual", activateOffer: `annual/${OFFER}`,
    }, prices,
  };
  if (mode === "--verify-release") deepStrictEqual(actual.listings, releaseListings(before, input), "Play release listing mismatch");
  return { ...PRODUCT, annual: actual.annual?.state, monthlyTrial: actual.trial.state, prices, locales: actual.listings.length };
}

console.log(JSON.stringify(await run(), null, 2));
