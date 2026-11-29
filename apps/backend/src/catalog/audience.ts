import { HttpError } from "../shared/errors";
import { catalogWrittenLanguageTags } from "./types";

const regionalAudiencesByLanguage = new Map<string, ReadonlyArray<string>>([
  ["en", ["en-us", "en-gb", "en-ca", "en-au"]],
  ["fr", ["fr-fr", "fr-ca"]],
  ["es", ["es-es", "es-mx"]],
  ["pt", ["pt-br", "pt-pt"]],
]);

const technicalAudienceAliases = new Map<string, string>([
  ["no", "nb"],
  ["zh-hans", "zh"],
  ["zh-cn", "zh"],
  ["zh-tw", "zh-hant"],
]);

export const canonicalAudienceTags: ReadonlySet<string> = new Set(catalogWrittenLanguageTags.flatMap(
  (languageTag) => regionalAudiencesByLanguage.get(languageTag) ?? [languageTag],
));

export const audienceByLocale: Readonly<Record<string, string>> = Object.fromEntries([
  ...Array.from(canonicalAudienceTags, (tag) => [tag, tag] as const),
  ...Array.from(regionalAudiencesByLanguage, ([language, regions]) => [language, regions[0]] as const),
  ...technicalAudienceAliases,
]);

export function normalizeCatalogAudienceTag(value: string): string {
  const tag = value.trim().toLowerCase().replaceAll("_", "-");
  return technicalAudienceAliases.get(tag) ?? tag;
}

export function isCanonicalCatalogAudienceList(tags: ReadonlyArray<string>): boolean {
  return tags.length > 0 && tags.every((tag) => canonicalAudienceTags.has(tag));
}

export function normalizeAuthoredCatalogAudienceTags(tags: ReadonlyArray<string>): ReadonlyArray<string> {
  if (tags.length === 0) {
    throw new HttpError(400, "audienceLanguageTags must include at least one item", "CATALOG_INVALID_INPUT");
  }

  const normalizedTags = tags.map((value, index) => {
    const tag = normalizeCatalogAudienceTag(value);
    if (canonicalAudienceTags.has(tag) === false) {
      throw new HttpError(
        400,
        `audienceLanguageTags[${index}] must be a supported catalog audience. `
          + `tag=${value} supported=${[...canonicalAudienceTags].join(", ")}`,
        "CATALOG_INVALID_INPUT",
      );
    }

    return tag;
  });
  return [...new Set(normalizedTags)];
}

export function resolveCatalogAudienceTags(
  languageTags: ReadonlyArray<string>,
  authoredAudienceTags: ReadonlyArray<string> | null,
): ReadonlyArray<string> {
  return authoredAudienceTags ?? [...new Set(languageTags.flatMap(
    (tag) => regionalAudiencesByLanguage.get(tag) ?? [tag],
  ))];
}

// Generic requests retain the written-language filter used by deployed clients.
export function usesLegacyCatalogLanguageFilter(tag: string): boolean {
  return regionalAudiencesByLanguage.has(tag);
}

export function legacyCatalogLanguageTagsForAudience(tag: string): ReadonlyArray<string> {
  const regionalLanguage = [...regionalAudiencesByLanguage].find(([, regions]) => regions.includes(tag));
  return regionalLanguage === undefined ? [tag] : [tag, regionalLanguage[0]];
}
