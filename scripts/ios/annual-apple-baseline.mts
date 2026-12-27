import { deepStrictEqual } from "node:assert";
import { resolve } from "node:path";
import { market } from "./annual-apple-prices.mts";
import { nanos } from "./annual-markets.mts";
import { object, resource, text } from "./app-store-connect-client.mts";
import type { Client, Json, JsonObject } from "./app-store-connect-client.mts";
import { PRODUCT, checkLocales, checkTrials, endpoint, indexed, pages, related, relatedId, verify } from "./configure-apple-subscription.mts";
import { loadSubscriptionLocalizations, loadSubscriptionReviewNote } from "./subscription-localization-inputs.mts";

export const MONTHLY = "6816418042";
export const METADATA = resolve(import.meta.dirname, "../../docs/subscription-store-metadata");
export const RELEASE = resolve(METADATA, "release.md");

export async function readMonthly(client: Client): Promise<JsonObject> {
  const product = await client.api("GET", endpoint("subscriptions", MONTHLY, "?include=subscriptionAvailability"), undefined);
  const subscription = related(product.data, "subscriptions");
  const availability = relatedId(subscription, "subscriptionAvailability", "subscriptionAvailabilities");
  return {
    product,
    access: await pages(client, endpoint("subscriptionAvailabilities", availability, "/availableTerritories?limit=200")),
    prices: await pages(client, endpoint("subscriptions", MONTHLY, "/prices?include=territory,subscriptionPricePoint&limit=200")),
    trials: await pages(client, endpoint("subscriptions", MONTHLY, "/introductoryOffers?include=territory&limit=200")),
    locales: await pages(client, endpoint("subscriptions", MONTHLY, "/subscriptionLocalizations?limit=200")),
    territories: await pages(client, "/v1/territories?limit=200"),
  };
}

function array(value: Json, label: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`Expected array: ${label}`);
  return value;
}

function monthly(snapshot: JsonObject, terms: "legacy" | "release") {
  const rows = (key: string, type: string) => array(snapshot[key], key).flatMap((raw) => {
    const page = object(raw, key);
    return array(page.data, key).map((entry) => related(entry, type));
  });
  const envelope = object(snapshot.product, "product");
  const subscription = related(envelope.data, "subscriptions");
  if (subscription.id !== MONTHLY) throw new Error(`Unexpected monthly ID ${subscription.id}`);
  verify(subscription, { ...PRODUCT, state: "APPROVED", groupLevel: 1 });
  const availability = relatedId(subscription, "subscriptionAvailability", "subscriptionAvailabilities");
  const included = array(envelope.included, "subscriptionAvailability");
  const access = resource(included[0], "subscriptionAvailabilities");
  if (included.length !== 1 || access.id !== availability) throw new Error("Monthly availability ID mismatch");
  verify(access, { availableInNewTerritories: false });

  const territories = rows("territories", "territories").sort((a, b) => a.id.localeCompare(b.id));
  const available = rows("access", "territories").sort((a, b) => a.id.localeCompare(b.id));
  if (indexed(territories, (item) => item.id).size !== 175) throw new Error("Expected 175 verified Apple markets");
  deepStrictEqual(available.map(market), territories.map(market), "Monthly availability must cover the verified Apple markets");
  const points = indexed(array(snapshot.prices, "prices").flatMap((raw) =>
    array(object(raw, "prices").included, "included").filter((entry) => object(entry, "included").type === "subscriptionPricePoints")
      .map((entry) => related(entry, "subscriptionPricePoints"))), (item) => item.id);
  const prices = indexed(rows("prices", "subscriptionPrices"), (item) => relatedId(item, "territory", "territories"));
  if (prices.size !== territories.length) throw new Error("Expected one monthly price per Apple market");
  const markets = territories.map((item) => {
    const price = prices.get(item.id);
    if (!price) throw new Error(`Missing monthly price for ${item.id}`);
    verify(price, { startDate: null, preserved: false, planType: "UPFRONT" });
    const point = points.get(relatedId(price, "subscriptionPricePoint", "subscriptionPricePoints"));
    if (!point) throw new Error(`Missing monthly price point for ${item.id}`);
    const value = text(point, "customerPrice");
    const amount = nanos(value);
    if (item.id === "USA" && amount !== nanos("6.99")) throw new Error(`Unexpected monthly US price ${value}`);
    return { ...market(item), id: price.id, point: point.id, value };
  });

  const trials = checkTrials(rows("trials", "subscriptionIntroductoryOffers"), territories, new Date().toISOString().slice(0, 10));
  if (trials.size !== (terms === "legacy" ? territories.length : 0)) throw new Error(`Unexpected monthly ${terms} trials: ${trials.size}`);
  const introductions = [...trials].sort(([a], [b]) => a.localeCompare(b)).map(([territory, trial]) => {
    verify(trial, { targetSubscriptionPlanType: "UPFRONT" });
    return { territory, id: trial.id, start: trial.attributes.startDate };
  });
  const inputs = loadSubscriptionLocalizations(terms === "legacy" ? `${METADATA}.md` : RELEASE);
  const locales = checkLocales(rows("locales", "subscriptionLocalizations"), inputs);
  const localizations = inputs.map(({ locale, name, description }) => {
    const actual = locales.get(locale);
    if (!actual) throw new Error(`Missing Apple monthly localization: ${locale}`);
    verify(actual, { name, description, state: "APPROVED" });
    return { locale, id: actual.id, name, description, state: text(actual, "state") };
  });
  const { reviewNote, ...attributes } = subscription.attributes;
  text(subscription, "reviewNote");
  if (terms === "release") verify(subscription, { reviewNote: loadSubscriptionReviewNote(RELEASE) });
  const localizationIds = localizations.map(({ locale, id }) => ({ locale, id }));
  return { territories, protected: { attributes, availability, markets, localizationIds }, reviewNote, introductions, localizations };
}

export function baseline(snapshot: JsonObject) {
  const { protected: configuration, reviewNote, introductions } = monthly(snapshot, "legacy");
  return { protected: configuration, reviewNote, introductions };
}

export async function verifyMonthly(client: Client, before: ReturnType<typeof baseline>, terms: "legacy" | "release") {
  const current = monthly(await readMonthly(client), terms);
  deepStrictEqual(current.protected, before.protected, "Monthly configuration, storefront, price or localization identity changed");
  if (terms === "legacy") {
    deepStrictEqual(current.reviewNote, before.reviewNote, "Monthly App Review note changed");
    deepStrictEqual(current.introductions, before.introductions, "Monthly introductory offers changed");
  }
  const { territories, reviewNote, localizations, introductions } = current;
  return { territories, monthlyReadback: { terms, reviewNote, localizations, introductions } };
}
