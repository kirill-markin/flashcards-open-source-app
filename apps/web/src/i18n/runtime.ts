import { ApiContractError, parseObject } from "../apiContracts/core";
import { readPremiumPeriod, parseStripeProduct, parseStripeSessionId, parseStripeUuid, type StripeProduct } from "../apiContracts/stripeBilling";
import { getAppConfig } from "../config";
import { settingsSubscriptionRoute } from "../routes";
import { getLoadedTranslationCatalog, type TranslationKey, type TranslationMessages } from "./catalog";
import {
  getDefaultLocale,
  getLocaleDirection,
  migrateLegacyLocalePreference,
  normalizeLanguageTag,
  normalizeSupportedLocale,
  resolveSupportedLocale,
} from "./locales";
import {
  autoLocalePreference,
  type DateTimeValue,
  type Locale,
  type LocaleDirection,
  type LocalePreference,
  type PluralCountLabels,
  type PluralMessages,
  type TranslationValues,
} from "./types";

interface TranslationCatalogNode {
  readonly [key: string]: string | TranslationCatalogNode;
}

type BrowserLocaleSource = "fallback" | "navigator.language" | "navigator.languages";
type ResolvedLocaleSource = BrowserLocaleSource | "storage" | "entry";

type BrowserLanguageCandidate = Readonly<{
  languageTag: string;
  source: BrowserLocaleSource;
}>;

export type BrowserLanguageSnapshot = Readonly<{
  language: string | null;
  languages: ReadonlyArray<string>;
}>;

export type BrowserLocaleResolution = Readonly<{
  locale: Locale;
  matchedLanguageTag: string | null;
  source: BrowserLocaleSource;
}>;

export type ResolvedLocaleState = Readonly<{
  locale: Locale;
  direction: LocaleDirection;
  localePreference: LocalePreference;
  matchedBrowserLanguageTag: string | null;
  source: ResolvedLocaleSource;
}>;

export const LOCALE_PREFERENCE_STORAGE_KEY = "flashcards-web-locale-preference";

const checkoutLocaleKey = "flashcards-checkout-locale";

export function rememberCheckoutLocale(storageKey: string, userId: string, intentId: string): void {
  try {
    window.sessionStorage.setItem(checkoutLocaleKey, JSON.stringify({ storageKey, userId, intentId }));
  } catch (error) {
    console.error("Could not remember the checkout language in this tab", { error });
  }
}

// The locale provider boots before the account. A clean URL needs this tab's reference.
// A provider return can open in another tab, but identifies one exact saved reservation.
function readCheckoutLocale(query: URLSearchParams): Locale | null {
  if (readPremiumPeriod(query) !== null || query.has("offer") || query.has("premium") || query.has("portal") || query.has("premium_checkout_token")) return null;
  try {
    const returning = query.has("checkout") || query.has("checkout_attempt_id") || query.has("checkout_session_id") || query.has("product");
    if (!returning) {
      const raw = window.sessionStorage.getItem(checkoutLocaleKey);
      if (raw === null) return null;
      const reference = parseObject(JSON.parse(raw), "sessionStorage", "checkoutLocale");
      if (typeof reference.storageKey !== "string" || typeof reference.userId !== "string") return null;
      const saved = readCheckoutRecord(reference.storageKey);
      return saved !== null && saved.userId === reference.userId && saved.intentId === reference.intentId ? saved.locale : null;
    }
    const outcome = query.get("checkout");
    if (query.getAll("checkout").length !== 1 || (outcome !== "success" && outcome !== "cancelled")
      || query.getAll("checkout_attempt_id").length !== 1 || query.getAll("product").length > 1
      || query.getAll("checkout_session_id").length !== (outcome === "success" ? 1 : 0)) return null;
    const attemptId = parseStripeUuid(query.get("checkout_attempt_id"), "Checkout return", "attemptId");
    const keys = Object.keys(window.localStorage).filter((key) => key.endsWith(`:${attemptId}`));
    const [key] = keys;
    if (keys.length !== 1 || key === undefined) return null;
    const saved = readCheckoutRecord(key);
    if (saved === null || saved.attemptId !== attemptId || saved.sessionId === null || (query.get("product") ?? "premium") !== saved.product
      || (outcome === "success" && query.get("checkout_session_id") !== saved.sessionId)) return null;
    return saved.locale;
  } catch (error) {
    if (error instanceof ApiContractError || error instanceof SyntaxError || error instanceof DOMException) return null;
    throw error;
  }
}

function readCheckoutRecord(key: string): Readonly<{
  userId: string; intentId: string; product: StripeProduct; locale: Locale | null; attemptId: string | null; sessionId: string | null;
}> | null {
  const raw = readStoredValue(key);
  if (raw === null) return null;
  const saved = parseObject(JSON.parse(raw), "localStorage", "stripeIntent");
  if (saved.guestApiBaseUrl !== getAppConfig().apiBaseUrl || saved.checkoutAfterSignIn != null
    || typeof saved.userId !== "string" || saved.userId === "" || typeof saved.locale !== "string") return null;
  const intentId = parseStripeUuid(saved.intentId, "localStorage", "stripeIntent.intentId");
  const attemptId = saved.attemptId === null ? null : parseStripeUuid(saved.attemptId, "localStorage", "stripeIntent.attemptId");
  const scope = JSON.stringify([saved.guestApiBaseUrl, saved.userId]);
  if (!key.endsWith(`:${scope}:${attemptId ?? `draft:${intentId}`}`)) return null;
  return {
    userId: saved.userId, locale: resolveSupportedLocale(saved.locale), intentId, attemptId,
    product: saved.product === undefined ? "premium" : parseStripeProduct(saved.product, "localStorage", "stripeIntent.product"),
    sessionId: saved.sessionId === null ? null : parseStripeSessionId(saved.sessionId, "localStorage", "stripeIntent.sessionId"),
  };
}

function readWebsiteEntry(): Readonly<{ locale: Locale; checkout: boolean }> | null {
  if (typeof window === "undefined") return null;
  const query = new URLSearchParams(window.location.search);
  const subscription = window.location.pathname.endsWith(settingsSubscriptionRoute);
  const recoveryLocale = subscription ? readCheckoutLocale(query) : null;
  if (recoveryLocale !== null) return { locale: recoveryLocale, checkout: true };
  const locale = query.getAll("locale").length === 1 ? resolveSupportedLocale(query.get("locale") ?? "") : null;
  if (locale === null) return null;
  const styles = query.getAll("offer").length === 1 && query.get("offer") === "styles";
  const returning = query.getAll("premium").length === 1 && query.get("premium") === "checkout"
    && query.getAll("premium_checkout_token").length === 1 && Boolean(query.get("premium_checkout_token"));
  const checkout = subscription && (styles || returning || readPremiumPeriod(query) !== null);
  return { locale, checkout };
}

const websiteEntry = readWebsiteEntry();

function buildBrowserLanguageCandidates(snapshot: BrowserLanguageSnapshot): ReadonlyArray<BrowserLanguageCandidate> {
  const candidates: Array<BrowserLanguageCandidate> = [];
  const seenLanguageTags = new Set<string>();

  for (const languageTag of snapshot.languages) {
    const normalizedLanguageTag = normalizeLanguageTag(languageTag);
    if (normalizedLanguageTag === null || seenLanguageTags.has(normalizedLanguageTag)) {
      continue;
    }

    seenLanguageTags.add(normalizedLanguageTag);
    candidates.push({
      languageTag: normalizedLanguageTag,
      source: "navigator.languages",
    });
  }

  if (snapshot.language !== null) {
    const normalizedLanguageTag = normalizeLanguageTag(snapshot.language);
    if (normalizedLanguageTag === null || seenLanguageTags.has(normalizedLanguageTag)) {
      return candidates;
    }

    seenLanguageTags.add(normalizedLanguageTag);
    candidates.push({
      languageTag: normalizedLanguageTag,
      source: "navigator.language",
    });
  }

  return candidates;
}

function parseDateTimeValue(value: DateTimeValue): Date {
  const dateValue = value instanceof Date ? new Date(value.getTime()) : new Date(value);

  if (Number.isNaN(dateValue.getTime())) {
    throw new Error(`Invalid date/time value: ${String(value)}`);
  }

  return dateValue;
}

function interpolateMessage(template: string, values: TranslationValues | undefined): string {
  if (values === undefined) {
    return template;
  }

  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, tokenName: string) => {
    const tokenValue = values[tokenName];

    return tokenValue === undefined ? match : String(tokenValue);
  });
}

function getTranslationTemplate(messages: TranslationMessages, key: TranslationKey): string {
  const segments = key.split(".");
  let currentValue: string | TranslationCatalogNode = messages as TranslationCatalogNode;

  for (const segment of segments) {
    if (typeof currentValue === "string") {
      throw new Error(`Translation key "${key}" resolved before reaching a leaf value`);
    }

    if (Object.prototype.hasOwnProperty.call(currentValue, segment) === false) {
      throw new Error(`Missing translation key "${key}"`);
    }

    currentValue = currentValue[segment] as string | TranslationCatalogNode;
  }

  if (typeof currentValue !== "string") {
    throw new Error(`Translation key "${key}" did not resolve to a string value`);
  }

  return currentValue;
}

function readLocalStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    const storageValue = window.localStorage;

    if (
      typeof storageValue?.getItem !== "function"
      || typeof storageValue.setItem !== "function"
      || typeof storageValue.removeItem !== "function"
    ) {
      return null;
    }

    return storageValue;
  } catch {
    // Browsers with blocked site data throw on the localStorage getter itself; treat that as
    // storage being unavailable.
    return null;
  }
}

// Reachable storage is not usable storage: quota-exceeded storage, and the stub storage some
// privacy extensions install, throw on the operation rather than on the getter, so every read and
// write below goes through these helpers and reports unavailability instead of raising.
function readStoredValue(storageKey: string): string | null {
  const storage = readLocalStorage();
  if (storage === null) {
    return null;
  }

  try {
    return storage.getItem(storageKey);
  } catch {
    return null;
  }
}

function writeStoredValue(storageKey: string, storageValue: string): boolean {
  const storage = readLocalStorage();
  if (storage === null) {
    return false;
  }

  try {
    storage.setItem(storageKey, storageValue);

    return true;
  } catch {
    return false;
  }
}

function removeStoredValue(storageKey: string): boolean {
  const storage = readLocalStorage();
  if (storage === null) {
    return false;
  }

  try {
    storage.removeItem(storageKey);

    return true;
  } catch {
    return false;
  }
}

export function readBrowserLanguageSnapshot(): BrowserLanguageSnapshot {
  if (typeof navigator === "undefined") {
    return {
      language: null,
      languages: [],
    };
  }

  const languages = Array.isArray(navigator.languages) ? navigator.languages.filter((languageTag) => languageTag.trim() !== "") : [];
  const language = typeof navigator.language === "string" && navigator.language.trim() !== "" ? navigator.language : null;

  return {
    language,
    languages,
  };
}

export function resolveBrowserLocaleFromSnapshot(snapshot: BrowserLanguageSnapshot): BrowserLocaleResolution {
  const candidates = buildBrowserLanguageCandidates(snapshot);

  for (const candidate of candidates) {
    const locale = resolveSupportedLocale(candidate.languageTag);
    if (locale !== null) {
      return {
        locale,
        matchedLanguageTag: candidate.languageTag,
        source: candidate.source,
      };
    }
  }

  return {
    locale: getDefaultLocale(),
    matchedLanguageTag: null,
    source: "fallback",
  };
}

export function resolveBrowserLocale(): BrowserLocaleResolution {
  return resolveBrowserLocaleFromSnapshot(readBrowserLanguageSnapshot());
}

export function readStoredLocalePreference(): LocalePreference {
  const storedValue = readStoredValue(LOCALE_PREFERENCE_STORAGE_KEY);
  if (storedValue === null) {
    return autoLocalePreference;
  }

  if (storedValue === autoLocalePreference) {
    return autoLocalePreference;
  }

  const normalizedStoredLocale = normalizeSupportedLocale(storedValue);
  if (normalizedStoredLocale !== null) {
    if (normalizedStoredLocale !== storedValue) {
      writeStoredValue(LOCALE_PREFERENCE_STORAGE_KEY, normalizedStoredLocale);
    }

    return normalizedStoredLocale;
  }

  const migratedStoredLocale = migrateLegacyLocalePreference(storedValue);
  if (migratedStoredLocale !== null) {
    writeStoredValue(LOCALE_PREFERENCE_STORAGE_KEY, migratedStoredLocale);
    return migratedStoredLocale;
  }

  return autoLocalePreference;
}

// Returns whether the preference reached storage, so it survives a reload.
export function persistLocalePreference(localePreference: LocalePreference): boolean {
  if (localePreference === autoLocalePreference) {
    return removeStoredValue(LOCALE_PREFERENCE_STORAGE_KEY);
  }

  return writeStoredValue(LOCALE_PREFERENCE_STORAGE_KEY, localePreference);
}

export function resolveLocaleState(localePreference: LocalePreference): ResolvedLocaleState {
  if (localePreference !== autoLocalePreference) {
    return {
      locale: localePreference,
      direction: getLocaleDirection(localePreference),
      localePreference,
      matchedBrowserLanguageTag: null,
      source: "storage",
    };
  }

  const hasRegisteredSessionHint = typeof document !== "undefined" && document.cookie.split(";").some((cookie) => cookie.trim() === "logged_in=1");
  const entryLocale = hasRegisteredSessionHint && !websiteEntry?.checkout ? null : websiteEntry?.locale ?? null;
  if (entryLocale !== null) return { locale: entryLocale, direction: getLocaleDirection(entryLocale), localePreference, matchedBrowserLanguageTag: null, source: "entry" };
  const browserLocale = resolveBrowserLocale();

  return {
    locale: browserLocale.locale,
    direction: getLocaleDirection(browserLocale.locale),
    localePreference,
    matchedBrowserLanguageTag: browserLocale.matchedLanguageTag,
    source: browserLocale.source,
  };
}

export function translateMessage(locale: Locale, key: TranslationKey, values: TranslationValues | undefined): string {
  const template = getTranslationTemplate(getLoadedTranslationCatalog(locale), key);

  return interpolateMessage(template, values);
}

export function formatDate(locale: Locale, value: DateTimeValue, options?: Readonly<Intl.DateTimeFormatOptions>): string {
  return new Intl.DateTimeFormat(locale, options).format(parseDateTimeValue(value));
}

export function formatTime(locale: Locale, value: DateTimeValue, options?: Readonly<Intl.DateTimeFormatOptions>): string {
  return new Intl.DateTimeFormat(locale, options).format(parseDateTimeValue(value));
}

export function formatDateTime(locale: Locale, value: DateTimeValue, options?: Readonly<Intl.DateTimeFormatOptions>): string {
  return new Intl.DateTimeFormat(locale, options).format(parseDateTimeValue(value));
}

export function formatNumber(locale: Locale, value: number, options?: Readonly<Intl.NumberFormatOptions>): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

export function selectCountLabel(locale: Locale, value: number, labels: PluralCountLabels): string {
  const pluralCategory = value === 0 && labels.zero !== undefined ? "zero" : new Intl.PluralRules(locale).select(value);

  switch (pluralCategory) {
    case "zero":
      return labels.zero ?? labels.other;
    case "one":
      return labels.one;
    case "two":
      return labels.two ?? labels.other;
    case "few":
      return labels.few ?? labels.other;
    case "many":
    case "other":
      return labels.other;
  }
}

export function formatCount(locale: Locale, value: number, labels: PluralCountLabels): string {
  return `${formatNumber(locale, value)} ${selectCountLabel(locale, value, labels)}`;
}

export function formatPluralMessage(locale: Locale, value: number, messages: PluralMessages): string {
  return interpolateMessage(messages[new Intl.PluralRules(locale).select(value)], { count: formatNumber(locale, value) });
}
