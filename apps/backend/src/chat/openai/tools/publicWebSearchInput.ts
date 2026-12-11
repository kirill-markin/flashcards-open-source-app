import { isIP } from "node:net";
import { secretTextMaskPatterns } from "../../../observability/sanitizer";
import type { ContentPart } from "../../types";

export const MAX_PUBLIC_WEB_QUERY_CHARS = 1_200;

const explicitSearch = /^(?:please,? +)?(?:public (?:web )?search|public topic): */iu;
const webSearch = /^(?:(?:please,? +)?(?:search (?:the )?(?:web|internet) for|(?:find|look up) on the (?:web|internet))|(?:пожалуйста,? +)?(?:найди(?:те)?|поищи(?:те)?) в интернете) +/iu;
const englishImageSearch = /^(?:please,? +)?(?:find|search for|look up) +(?:(?:[0-9]+|one|two|three|four|five|six|seven|eight|nine|ten|some) +)?(?:public |existing )?(?:images?|pictures?|photos?) +of +/iu;
const russianImageSearch = /^(?:пожалуйста,? +)?(?:найди(?:те)?|поищи(?:те)?) +(?:в интернете +)?(?:(?:[0-9]+|одно|одну|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|несколько) +)?(?:изображени[еяй]|картин(?:а|у|ы|ка|ку|ки|ок)?|фотографи[яюйи]|фото) +/iu;
const collageSuffix = /^ +(?:and make a collage|и (?:сделай|собери) коллаж)[.!?]?$/iu;
const pageRequest = /^(?:(?:please,? +)?(?:(?:read|open|visit|check) +(?:the page (?:at|on) +|(?:the|this) (?:page|link|url) +)?|public page: *)|(?:пожалуйста,? +)?(?:открой(?:те)?|прочитай(?:те)?) +(?:(?:эту )?(?:страницу|ссылку) +)?)/iu;
const quotedTarget = /^(?:"([^"]+)"|“([^”]+)”|«([^»]+)»)(?=$|[\s.,;:!?–—])/u;
const privateMaterial = /\b(?:private|confidential|internal|attached|my|our) +(?:\p{L}+ +){0,2}(?:chat|cards?|notes?|attachments?|files?|docs?|documents?|workspaces?|messages?|records?)\b/iu;
const credentialLiteral = /\b(?:bearer|credentials?|password|passphrase|passcode|api[ _-]?key|(?:access|auth|refresh)[ _-]?token|client[ _-]?secret|secret[ _-]?key|private[ _-]?key|seed[ _-]?phrase|(?:otp|pin) +[0-9]{4,})\b|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)[A-Za-z0-9_-]{8,}\b|\b[0-9a-f]{24,}\b/iu;
const credentialRoute = /\/(?:invite|friend-invitations|invitations?|reset-password|magic-link|redeem)\/+[^/]/iu;
const uuidPathToken = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const jwtPathToken = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const base64PathToken = /^[A-Za-z0-9_-]{22,}$/u;
const descriptivePathSlug = /^(?:[0-9]{4}[_-])?\p{Lu}?\p{Ll}{2,}(?:[_-]\p{Lu}?\p{Ll}{2,}){2,}$/u;
const wikiTitleSlug = /^(?:[0-9]{4}[_-])?(?:\p{Lu}\p{Ll}*|\p{Ll}+)(?:[_-](?:\p{Lu}\p{Ll}*|\p{Ll}+)){2,}$/u;
const publicFileExtension = /\.(?:html?|pdf|avif|bmp|gif|jpe?g|png|svg|tiff?|webp)$/iu;
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/u;
const localDomain = /(?:^|\.)(?:localhost|localdomain|local|internal|test|invalid|example|home\.arpa|onion|lan|corp|intranet|alt)$/u;
const sensitiveLinkParameter = /(?:^x[-_.]?(?:amz|goog)[-_.]|token|secret|signature|credential|password|passphrase|passcode|(?:api|access|auth|private|resource)[-_.]?key|key[-_.]?pair[-_.]?id)|^(?:auth|authorization|awsaccesskeyid|googleaccessid|hdnea|hdnts|hmac|jwt|policy|rlkey|sas|session[-_.]?id|sig)$/iu;

function containsCredential(value: string): boolean {
  return credentialLiteral.test(value) || secretTextMaskPatterns.some(({ pattern }) => value.search(pattern) >= 0);
}

function isSupportedWikiPage(host: string, path: string): boolean {
  return (/^[a-z][a-z0-9-]*\.wikipedia\.org$/u.test(host) && /^\/wiki\/[^/:]+$/u.test(path))
    || (host === "commons.wikimedia.org" && /^\/wiki\/File:[^/:]+$/u.test(path));
}

function isOpaquePathSegment(segment: string, descriptiveSlug: RegExp): boolean {
  const name = segment.replace(/^File:/u, "");
  const stem = name.replace(publicFileExtension, "");
  return uuidPathToken.test(stem) || jwtPathToken.test(name) || jwtPathToken.test(stem)
    || (base64PathToken.test(stem) && !descriptiveSlug.test(stem));
}

function readPublicHttpsPage(value: string): Readonly<{ url: URL; host: string; path: string }> | null {
  if (!/^https:\/\/[^/]/iu.test(value) || /[\s\p{C}\\<>"]/u.test(value)) return null;
  const url = URL.parse(value);
  if (url === null || url.port !== "" || url.username !== "" || url.password !== ""
    || url.href.length > MAX_PUBLIC_WEB_QUERY_CHARS) {
    return null;
  }
  const host = url.hostname.replace(/\.$/u, "");
  if (!dnsName.test(host) || isIP(host) !== 0 || localDomain.test(host) || containsCredential(host)) return null;

  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
  const descriptiveSlug = isSupportedWikiPage(host, path) ? wikiTitleSlug : descriptivePathSlug;
  return /[\p{C}\\<>?@#%;=]/u.test(path)
    || containsCredential(path)
    || credentialRoute.test(path)
    || path.split("/").some((segment) => isOpaquePathSegment(segment, descriptiveSlug))
    ? null
    : { url, host, path };
}

export function readPublicSearchPageUrl(value: string): string | null {
  if (/[?#@]/u.test(value)) return null;
  const page = readPublicHttpsPage(value);
  if (page === null || /%2f/iu.test(page.url.pathname)) return null;
  // An exact open forwards the entire path to the provider. Only open routes known to serve public pages.
  const { host, path } = page;
  const isPublicPage = (host === "www.moma.org" && /^\/(?:collection\/works|artists)\/[0-9]+\/?$/u.test(path))
    || isSupportedWikiPage(host, path);
  return isPublicPage ? page.url.href : null;
}

export function readPublicSourceDisplayUrl(value: string): string | null {
  const page = readPublicHttpsPage(value);
  if (page === null) return null;
  const { url } = page;

  let suffix: string;
  try {
    suffix = decodeURIComponent(url.search + url.hash);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
  if (/[\p{C}\\<>;]|%[0-9a-f]{2}|https?:\/\/[^/?#@\s]+@/iu.test(suffix) || containsCredential(suffix)) return null;
  for (const [name] of suffix.matchAll(/[^?&#/=:]+(?==)/gu)) {
    if (sensitiveLinkParameter.test(name.trim().replace(/\+/gu, "-"))) return null;
  }
  return url.href;
}

function readPublicPhrase(value: string): string | null {
  const phrase = value.trim().replace(/ +/gu, " ");
  return phrase.length <= MAX_PUBLIC_WEB_QUERY_CHARS
    && /[\p{L}\p{N}]/u.test(phrase)
    && /^[\p{L}\p{M}\p{N} .,'’&|():+#!?–—-]+$/u.test(phrase)
    && !/[\p{L}\p{N}-]\.\p{L}{2,}/u.test(phrase)
    && !containsCredential(phrase)
    && !privateMaterial.test(phrase)
    ? phrase
    : null;
}

function extractLookupTarget(text: string, hasAdditionalParts: boolean): string | null {
  const message = text.trim();
  const request = message.split(/[\r\n\u0085\u2028\u2029]/u, 1)[0].trim();
  const marker = request.match(/^🔎 /u)?.[0];
  // Only the explicit marker can authorize a lookup when later lines add context.
  if (marker === undefined && (request !== message || hasAdditionalParts)) return null;
  const pagePrefix = request.match(pageRequest)?.[0];
  const imagePrefix = request.match(englishImageSearch)?.[0] ?? request.match(russianImageSearch)?.[0];
  const prefix = marker
    ?? request.match(explicitSearch)?.[0]
    ?? imagePrefix
    ?? request.match(webSearch)?.[0]
    ?? pagePrefix;
  if (prefix === undefined) return null;

  const value = request.slice(prefix.length);
  const quote = value.match(quotedTarget);
  if (quote === null) return null;
  const suffix = value.slice(quote[0].length);
  const isComplete = suffix === "" || (marker === undefined
    && (/^[.!?]$/u.test(suffix) || (imagePrefix !== undefined && collageSuffix.test(suffix))));
  if (!isComplete) return null;
  const topic = quote[1] ?? quote[2] ?? quote[3];
  const page = readPublicSearchPageUrl(topic);
  if (page !== null || pagePrefix !== undefined) return page;

  const phrase = topic.trim();
  return phrase.length <= MAX_PUBLIC_WEB_QUERY_CHARS && readPublicPhrase(phrase) !== null ? phrase : null;
}

export function createPublicWebQueryAdmission(turnInput: ReadonlyArray<ContentPart>): Readonly<{
  resolve: (query: string) => string | null;
  rememberSource: (label: string, url: string | null) => void;
}> {
  const opening = turnInput.find((part) => part.type === "text");
  const target = opening === undefined ? null : extractLookupTarget(opening.text, turnInput.length > 1);
  const targetPhrase = target === null ? null : readPublicPhrase(target);
  const sourceTitles = new Set<string>();
  const pages = new Set<string>();
  if (target !== null && target.startsWith("https:")) pages.add(target);

  return {
    resolve(query) {
      const url = readPublicSearchPageUrl(query);
      if (url !== null) return pages.has(url) ? url : null;
      const phrase = readPublicPhrase(query);
      if (phrase === null) return null;
      if (targetPhrase?.toLowerCase() === phrase.toLowerCase()) return target;
      const literal = phrase.replace(/[.*+?^\${}()|[\]\\]/gu, "\\$&");
      const match = new RegExp("(?<![\\p{L}\\p{M}\\p{N}_-])" + literal + "(?![\\p{L}\\p{M}\\p{N}_-])", "iu");
      for (const evidence of sourceTitles) {
        const admitted = evidence.match(match)?.[0];
        if (admitted !== undefined) return admitted;
      }
      return null;
    },
    rememberSource(label, url) {
      const phrase = readPublicPhrase(label);
      if (phrase !== null) sourceTitles.add(phrase);
      const page = url === null ? null : readPublicSearchPageUrl(url);
      if (page !== null) pages.add(page);
    },
  };
}

export function maskSearchResultLinks(text: string): string {
  // Preserve citation offsets while leaving link selection to the structured source rows.
  return text.replace(/(?:\b[a-z][a-z0-9+.-]*:\/\/|\/\/|\bwww\.|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:/?#]))[^\s<>"]+/giu, (link) => " ".repeat(link.length));
}
