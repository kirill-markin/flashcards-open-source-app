import { deepStrictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { baseline, METADATA, MONTHLY, RELEASE, verifyMonthly } from "./annual-apple-baseline.mts";
import { annualPoints } from "./annual-apple-prices.mts";
import { createClient, object, text } from "./app-store-connect-client.mts";
import type { Client, JsonObject, Resource } from "./app-store-connect-client.mts";
import {
  APP_ID, GROUP, PRODUCT, TRIAL, checkLocales, checkPrices, checkTrials, create, endpoint, indexed,
  list, localizations, only, readAvailability, relationship, verify,
} from "./configure-apple-subscription.mts";
import { loadSubscriptionLocalizations, loadSubscriptionReviewNote } from "./subscription-localization-inputs.mts";

const GROUP_ID = "22415526";
const ANNUAL = resolve(METADATA, "annual.md");
const PRODUCT_INPUT = {
  name: "Premium Annual", productId: "premium_annual", subscriptionPeriod: "ONE_YEAR",
  familySharable: false, groupLevel: 1, reviewNote: loadSubscriptionReviewNote(ANNUAL),
};
const OFFER = { ...TRIAL, targetSubscriptionPlanType: "UPFRONT" };
const INPUTS = loadSubscriptionLocalizations(ANNUAL);
const DRAFT_STATES = ["MISSING_METADATA", "READY_TO_SUBMIT"];

function products(client: Client) {
  return list(client, endpoint("subscriptionGroups", GROUP_ID, "/subscriptions?limit=200"), "subscriptions");
}

async function identity(client: Client) {
  if (client.appId !== APP_ID) throw new Error(`Expected Apple app ${APP_ID}, got ${client.appId}`);
  const app = await client.read(endpoint("apps", APP_ID, ""), "apps");
  if (app.id !== APP_ID) throw new Error(`Unexpected app ${app.id}`);
  verify(app, { bundleId: "com.flashcards-open-source-app.app" });
  const group = only(await list(client, endpoint("apps", APP_ID, "/subscriptionGroups?limit=200"), "subscriptionGroups"), "Premium group");
  if (group?.id !== GROUP_ID) throw new Error(`Expected Premium group ${GROUP_ID}, got ${group?.id}`);
  verify(group, GROUP);
  const purchases = await client.list(endpoint("apps", APP_ID, "/inAppPurchasesV2?limit=200"), "inAppPurchases");
  for (const purchase of purchases) {
    if ([PRODUCT.productId, PRODUCT_INPUT.productId].includes(text(purchase, "productId"))) {
      throw new Error(`Product collision with in-app purchase ${purchase.id}`);
    }
  }
  const subscriptions = indexed(await products(client), (item) => text(item, "productId"));
  const monthly = subscriptions.get(PRODUCT.productId);
  if (monthly?.id !== MONTHLY) throw new Error(`Expected Premium Monthly ${MONTHLY}, got ${monthly?.id}`);
  verify(monthly, { ...PRODUCT, state: "APPROVED", groupLevel: 1 });
  const annual = subscriptions.get(PRODUCT_INPUT.productId);
  if (subscriptions.size !== (annual ? 2 : 1) || annual?.id === MONTHLY) throw new Error("Unexpected Premium group inventory");
  if (annual) verify(annual, PRODUCT_INPUT);
  const groups = checkLocales(await localizations(client, "subscriptionGroupLocalizations", "subscriptionGroups", GROUP_ID), INPUTS);
  const names = INPUTS.map(({ locale, groupName }) => {
    const item = groups.get(locale);
    if (!item) throw new Error(`Missing group localization ${locale}`);
    verify(item, { name: groupName, state: "APPROVED" });
    return { id: item.id, ...item.attributes };
  });
  return { annual, names };
}

type Baseline = ReturnType<typeof baseline>;
type Phase = "draft" | "activation" | "release";

async function catalog(client: Client, before: Baseline, phase: Phase) {
  const { annual, names } = await identity(client);
  const { territories, monthlyReadback } = await verifyMonthly(client, before, phase === "release" ? "release" : "legacy");
  const plan = {
    app: APP_ID, group: GROUP_ID, names, monthlyBaseline: before,
    annual: PRODUCT_INPUT, localizations: INPUTS, offer: OFFER,
  };
  if (!annual) {
    if (phase !== "draft") throw new Error("Missing annual subscription");
    return { plan: { ...plan, id: null }, monthlyReadback, writes: ["Create annual draft only. Run a fresh dry run to obtain annual prices."] };
  }
  const state = text(annual, "state");
  const states = { draft: DRAFT_STATES, activation: ["DEVELOPER_REMOVED_FROM_SALE", "APPROVED"], release: ["APPROVED"] };
  if (!states[phase].includes(state)) throw new Error(`Annual subscription ${annual.id} is ${state}, expected ${states[phase]}`);
  const id = annual.id;
  const availability = await readAvailability(client, id, phase === "release" ? territories : []);
  if (phase === "release" && !availability) throw new Error("Annual availability missing");
  const { chosen, rows } = await annualPoints(client, id, territories);
  const readPrices = () => list(client, endpoint("subscriptions", id, "/prices?include=territory,subscriptionPricePoint&limit=200"), "subscriptionPrices");
  const readTrials = () => list(client, endpoint("subscriptions", id, "/introductoryOffers?include=territory&limit=200"), "subscriptionIntroductoryOffers");
  const readLocales = () => localizations(client, "subscriptionLocalizations", "subscriptions", id);
  const today = new Date().toISOString().slice(0, 10);
  const prices = checkPrices(await readPrices(), chosen, today);
  for (const price of prices.values()) verify(price, { planType: "UPFRONT" });
  const trials = checkTrials(await readTrials(), territories, today);
  for (const trial of trials.values()) verify(trial, OFFER);
  const locales = checkLocales(await readLocales(), INPUTS);
  const writes: string[] = [];
  const subscription = relationship("subscriptions", id);
  const pending: (() => Promise<Resource>)[] = [];
  for (const row of rows.toSorted((a, b) => Number(b.territory === "USA") - Number(a.territory === "USA"))) {
    const relationships = { subscription, territory: relationship("territories", row.territory) };
    if (!prices.has(row.territory)) {
      writes.push(`price ${row.territory}`);
      pending.push(() => create(client, "subscriptionPrices", { planType: "UPFRONT", preserveCurrentPrice: false }, {
        ...relationships, subscriptionPricePoint: relationship("subscriptionPricePoints", row.point),
      }, readPrices));
    }
  }
  for (const row of rows) {
    if (!trials.has(row.territory)) {
      const relationships = { subscription, territory: relationship("territories", row.territory) };
      writes.push(`trial ${row.territory}`);
      pending.push(() => create(client, "subscriptionIntroductoryOffers", OFFER, relationships, readTrials));
    }
  }
  for (const { locale, name, description } of INPUTS) {
    const item = locales.get(locale);
    if (item) {
      verify(item, { name, description, state: phase === "draft" ? "PREPARE_FOR_SUBMISSION" : "APPROVED" });
    } else {
      writes.push(`localization ${locale}`);
      pending.push(() => create(client, "subscriptionLocalizations", { locale, name, description }, { subscription }, readLocales));
    }
  }
  return {
    plan: { ...plan, id, rows }, monthlyReadback, state, writes, pending, availability: availability?.id ?? null,
    readback: rows.map(({ territory }) => ({ territory, price: prices.get(territory)?.id, trial: trials.get(territory)?.id })),
  };
}

function load(path: string): JsonObject {
  return object(JSON.parse(readFileSync(path, "utf8")), path);
}

function report(value: object): void {
  console.log(JSON.stringify({ observedAt: new Date().toISOString(), ...value }, null, 2));
}

async function run(): Promise<void> {
  const [mode, file, preview, ...extra] = process.argv.slice(2);
  const modes = ["--baseline", "--dry-run", "--apply", "--verify", "--preview-activation", "--verify-release"];
  const needsPreview = mode !== "--baseline" && mode !== "--dry-run";
  if (!modes.includes(mode) || !file || extra.length || needsPreview !== Boolean(preview)) {
    throw new Error("Expected --baseline|--dry-run apple-before.json OR --apply|--verify|--preview-activation|--verify-release apple-before.json reviewed-preview.json");
  }
  const before = baseline(load(file));
  if (mode === "--baseline") return report({ monthlyBaseline: before });
  const client = createClient(resolve(import.meta.dirname, "../.."));
  const phase = mode === "--verify-release" ? "release" : mode === "--preview-activation" ? "activation" : "draft";
  const current = await catalog(client, before, phase);
  const { pending, ...result } = current;
  if (mode === "--dry-run") return report(result);
  deepStrictEqual(current.plan, load(preview).plan, "Reviewed preview differs from the current catalog or inputs. Stop and review a fresh dry run.");
  if (mode === "--apply" && current.plan.id === null) {
    const created = await create(client, "subscriptions", PRODUCT_INPUT, { group: relationship("subscriptionGroups", GROUP_ID) }, () => products(client));
    const after = await identity(client);
    if (after.annual?.id !== created.id) throw new Error(`Missing new draft ${created.id}`);
    if (!DRAFT_STATES.includes(text(after.annual, "state"))) throw new Error(`Unexpected state on new annual draft ${created.id}`);
    await readAvailability(client, created.id, []);
    deepStrictEqual(after.names, current.plan.names);
    await verifyMonthly(client, before, "legacy");
    return report({ draft: created.id, next: "Review a fresh dry run with annual pricing before applying." });
  }
  if (!pending) throw new Error("Annual draft missing. Create it and review a fresh price preview first.");
  if (mode === "--apply" && pending.length) {
    for (const write of pending) await write();
    const { pending: remaining, ...after } = await catalog(client, before, "draft");
    deepStrictEqual(after.plan, current.plan, "Catalog changed during staging");
    if (remaining?.length !== 0) throw new Error(`Incomplete Apple annual readback: ${after.writes.join(", ")}`);
    return report(after);
  }
  if (pending.length) throw new Error(`Incomplete Apple annual draft: ${current.writes.join(", ")}`);
  if (mode === "--preview-activation") {
    return report({ ...result, manualCutoverOnly: {
      monthlyReviewNote: loadSubscriptionReviewNote(RELEASE), monthlyCopy: loadSubscriptionLocalizations(RELEASE),
      retireMonthlyIntroductions: before.introductions, annualMarkets: before.protected.markets.map((row) => row.territory),
    } });
  }
  report(result);
}

await run();
