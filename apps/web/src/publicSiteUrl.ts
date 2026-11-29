import type { Locale } from "./i18n";

const publicSiteBaseUrl: string = "https://nibomo.com";

// Mirrors NON_DEFAULT_LOCALES in the website repository's src/lib/localeConfig.ts.
const publicSiteNonDefaultLocales: ReadonlySet<string> = new Set([
  "es", "ar", "de", "hi", "ja", "fr", "pt", "ru", "zh", "it", "ko", "id",
  "tr", "nl", "pl", "vi", "th", "uk", "he", "sv", "da", "nb", "fi", "cs",
  "el", "ro", "hu", "fa", "ca", "bn", "gu", "kn", "ml", "mr", "pa", "ta",
  "te", "ur", "sw", "bg", "et", "hr", "is", "lt", "lv", "sk", "sl", "zu",
  "zh-hant", "ms", "or", "en-au", "en-ca", "en-gb", "fr-ca", "pt-pt",
]);

function getPublicSiteLocale(locale: Locale): string | null {
  const siteLocale: string = locale.toLowerCase();
  if (publicSiteNonDefaultLocales.has(siteLocale)) {
    return siteLocale;
  }

  const baseLanguage: string = siteLocale.split("-")[0];
  return publicSiteNonDefaultLocales.has(baseLanguage) ? baseLanguage : null;
}

export function getPublicSiteHomeUrl(locale: Locale): string {
  const siteLocale = getPublicSiteLocale(locale);
  return siteLocale === null
    ? `${publicSiteBaseUrl}/`
    : `${publicSiteBaseUrl}/${siteLocale}/`;
}

export function getPublicSiteCatalogUrl(locale: Locale): string {
  const siteLocale = getPublicSiteLocale(locale);
  const path: string = siteLocale === null ? "/catalog/" : `/${siteLocale}/catalog/`;
  return `${publicSiteBaseUrl}${path}?audienceLocale=${locale.toLowerCase()}`;
}

// The UTM parameters record the header click: the site stores them on its page view.
export function getPublicSiteMcpUrl(locale: Locale): string {
  const siteLocale = getPublicSiteLocale(locale);
  const path: string = siteLocale === null ? "/mcp/" : `/${siteLocale}/mcp/`;
  return `${publicSiteBaseUrl}${path}?utm_source=web_app&utm_medium=referral&utm_campaign=web_app_header`;
}
