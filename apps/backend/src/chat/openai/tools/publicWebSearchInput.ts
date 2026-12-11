import { isIP } from "node:net";
import { secretTextMaskPatterns } from "../../../observability/sanitizer";

export const MAX_PUBLIC_WEB_QUERY_CHARS = 1_200;

const privateMaterial = /\b(?:private|confidential|internal|attached|my|our) +(?:\p{L}+ +){0,2}(?:chat|cards?|notes?|attachments?|files?|docs?|documents?|workspaces?|messages?|records?)\b/iu;
const credentialLiteral = /\b(?:bearer|credentials?|password|passphrase|passcode|api[ _-]?key|(?:access|auth|refresh)[ _-]?token|client[ _-]?secret|secret[ _-]?key|private[ _-]?key|seed[ _-]?phrase)\b|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)[A-Za-z0-9_-]{8,}\b|\b[0-9a-f]{24,}\b/iu;
const labeledAuthenticationCode = /(?:\b(?:otp|pin(?= +is\b| *[:=–—-])|(?:sign[ -]?in|log[ -]?in|verification|one[ -]time|authentication)[ -]+code)|(?<![0-9]-)\bpin)(?: +(?:is|for +\p{L}+|to continue(?: in +\p{L}+)?))? *[:=–—-]? *[0-9]{4,}\b/iu;
const credentialRoute = /\/(?:invite|friend-invitations|invitations?|reset-password|magic-link|redeem)\/+[^/]/iu;
const uuidPathToken = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const jwtPathToken = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const base64PathToken = /^(?![a-z]+$)[A-Za-z0-9_-]{22,}$/u;
const separatedNumericPathToken = /(?:^|[_-])[0-9]{8,}[_-][0-9]{8,}$/u;
const descriptivePathSlug = /^(?:[0-9]{4}[_-])?\p{Lu}?\p{Ll}{2,}(?:[_-]\p{Lu}?\p{Ll}{2,}){2,}$/u;
const datedPathSlug = /^(?:\p{Lu}?\p{Ll}{2,}[_-]){2,}([0-9]{4})([0-9]{2})([0-9]{2})$/u;
const wikiTitleSlug = /^(?:[0-9]{4}[_-])?(?:\p{Lu}\p{Ll}*|\p{Ll}+)(?:[_-](?:\p{Lu}\p{Ll}*|\p{Ll}+)){2,}$/u;
const publicFileExtension = /\.(?:html?|pdf|avif|bmp|gif|jpe?g|png|svg|tiff?|webp)$/iu;
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/u;
const localDomain = /(?:^|\.)(?:localhost|localdomain|local|internal|test|invalid|example|home\.arpa|onion|lan|corp|intranet|alt)$/u;
const sensitiveLinkParameter = /(?:^x[-_.]?(?:amz|goog)[-_.]|token|secret|signature|credential|password|passphrase|passcode|(?:api|access|auth|private|resource)[-_.]?key|key[-_.]?pair[-_.]?id)|^(?:auth|authorization|awsaccesskeyid|googleaccessid|hdnea|hdnts|hmac|jwt|policy|rlkey|sas|session[-_.]?id|sig)$/iu;

function containsCredential(value: string): boolean {
  const labelText = value.normalize("NFKC").replace(/[\p{Pi}\p{Pf}"'*\x60]/gu, "").replace(/[\s_]+/gu, " ");
  return credentialLiteral.test(value) || labeledAuthenticationCode.test(labelText)
    || secretTextMaskPatterns.some(({ pattern }) => value.search(pattern) >= 0);
}

function containsHostReference(value: string): boolean {
  const lowercase = value.toLowerCase();
  if (dnsName.test(lowercase.replace(/\.$/u, ""))) return true;
  for (const [, candidate] of lowercase.matchAll(/\b([a-z][a-z0-9-]*)\.?(?=:[0-9]+\b)/gu)) {
    if (localDomain.test(candidate)) return true;
  }
  for (const [candidate] of lowercase.matchAll(/(?<![\p{L}\p{N}_:])(?:[0-9a-f]*:){2,}[0-9a-f:.]*(?![\p{L}\p{N}_:])/gu)) {
    if (isIP(candidate.replace(/\.$/u, "")) === 6) return true;
  }
  for (const [candidate] of lowercase.matchAll(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gu)) {
    if (isIP(candidate) !== 0 || localDomain.test(candidate)
      || (dnsName.test(candidate) && candidate.split(".").length > 2)) return true;
  }
  return false;
}

function hasWikiTitlePath(host: string, path: string): boolean {
  return (/^[a-z][a-z0-9-]*\.wikipedia\.org$/u.test(host) && /^\/wiki\/[^/:]+$/u.test(path))
    || (host === "commons.wikimedia.org" && /^\/wiki\/File:[^/:]+$/u.test(path));
}

function hasTrailingCalendarDate(segment: string): boolean {
  const match = datedPathSlug.exec(segment);
  if (match === null) return false;
  const isoDate = match.slice(1).join("-");
  const date = new Date(isoDate);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === isoDate;
}

function isOpaquePathSegment(segment: string, descriptiveSlug: RegExp): boolean {
  const name = segment.replace(/^File:/u, "");
  const stem = name.replace(publicFileExtension, "");
  return uuidPathToken.test(stem) || jwtPathToken.test(name) || jwtPathToken.test(stem)
    || separatedNumericPathToken.test(stem)
    || (base64PathToken.test(stem) && !descriptiveSlug.test(stem) && !hasTrailingCalendarDate(stem));
}

function readPublicHttpsPage(value: string): URL | null {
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
  const descriptiveSlug = hasWikiTitlePath(host, path) ? wikiTitleSlug : descriptivePathSlug;
  return /[\p{C}\\<>?@#%;=]/u.test(path)
    || containsCredential(path)
    || credentialRoute.test(path)
    || path.split("/").some((segment) => isOpaquePathSegment(segment, descriptiveSlug))
    ? null
    : url;
}

export function readPublicSearchPageUrl(value: string): string | null {
  if (/[?#@]/u.test(value)) return null;
  const url = readPublicHttpsPage(value);
  return url === null || /%2f/iu.test(url.pathname) ? null : url.href;
}

export function readPublicSourceDisplayUrl(value: string): string | null {
  const url = readPublicHttpsPage(value);
  if (url === null) return null;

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
  for (const parameters of [url.searchParams, new URLSearchParams(url.hash.slice(1))]) {
    for (const [name, parameterValue] of parameters) {
      if (containsCredential(name + "=" + parameterValue)) return null;
    }
  }
  return url.href;
}

export function readPublicSearchQuery(value: string): string | null {
  const query = value.trim();
  const pageUrl = readPublicSearchPageUrl(query);
  if (pageUrl !== null) return pageUrl;

  const phrase = query.replace(/\p{Zs}+/gu, " ");
  const normalized = phrase.normalize("NFKC").replace(/[\u200c\u200d]/gu, "");
  return phrase.length <= MAX_PUBLIC_WEB_QUERY_CHARS
    && /[\p{L}\p{N}]/u.test(normalized)
    && /^[\p{L}\p{M}\p{N}\p{P} +|]+$/u.test(normalized)
    && !/[/\\@_]|%[0-9a-f]{2}|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+(?=[:?#][^\s])/iu.test(normalized)
    && !containsHostReference(normalized)
    && !containsCredential(normalized)
    && !privateMaterial.test(normalized)
    ? phrase
    : null;
}

export function maskSearchResultLinks(text: string): string {
  // Preserve citation offsets while leaving link selection to the structured source rows.
  return text.replace(/(?:\b[a-z][a-z0-9+.-]*:\/\/|\/\/|\bwww\.|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:/?#]))[^\s<>"]+/giu, (link) => " ".repeat(link.length));
}
