import { isStandaloneDeployment } from "../deployment/standalone";

function stripTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function toRequestOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${url.protocol}//${url.host}`;
}

const fixedLocalPublicOrigin = "http://localhost:3000";

function isLocalOrLoopbackHostname(hostname: string): boolean {
  const normalizedHostname = hostname.toLowerCase().replace(/\.$/u, "");
  if (
    normalizedHostname === "localhost"
    || normalizedHostname.endsWith(".localhost")
    || normalizedHostname === "0.0.0.0"
    || normalizedHostname === "[::]"
    || normalizedHostname === "[::1]"
    || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(normalizedHostname)
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\./u.exec(normalizedHostname);
  return ipv4Match !== null && Number(ipv4Match[1]) === 127;
}

function assertConfiguredLocalOriginPolicy(
  url: URL,
  rawValue: string,
  variableName: string,
): void {
  if (isLocalOrLoopbackHostname(url.hostname) && rawValue !== fixedLocalPublicOrigin) {
    // Standalone's local gateway uses TLS for each public subdomain.
    if (isStandaloneDeployment() && url.protocol === "https:" && url.hostname.endsWith(".localhost")) return;
    throw new Error(
      `${variableName} local or loopback origin must be exactly ${fixedLocalPublicOrigin}`,
    );
  }
}

export function parsePublicOrigin(value: string, variableName: string): string {
  if (
    value.trim() !== value
    || /[\\\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw new Error(
      `${variableName} must be an absolute HTTP or HTTPS origin without control characters or backslashes, surrounding whitespace, or non-canonical representation`,
    );
  }

  if (/^https?:\/\/[^/?#]+$/iu.test(value) === false) {
    throw new Error(
      `${variableName} must be an absolute HTTP or HTTPS origin without credentials, path, query, or fragment and in canonical form`,
    );
  }

  const authorityStart = value.indexOf("://") + 3;
  const rawAuthority = value.slice(authorityStart);
  if (rawAuthority.includes("@")) {
    throw new Error(
      `${variableName} must be an absolute HTTP or HTTPS origin without credentials, path, query, or fragment and in canonical form`,
    );
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${variableName} must be an absolute HTTP or HTTPS origin in canonical form`);
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:")
    || url.username !== ""
    || url.password !== ""
    || url.hostname.includes("*")
    || url.pathname !== "/"
    || url.search !== ""
    || url.hash !== ""
  ) {
    throw new Error(
      `${variableName} must be an absolute HTTP or HTTPS origin without credentials, path, query, or fragment and in canonical form`,
    );
  }

  assertConfiguredLocalOriginPolicy(url, value, variableName);

  if (value !== url.origin) {
    throw new Error(
      `${variableName} must be an absolute HTTP or HTTPS origin that exactly matches its canonical serialized form`,
    );
  }

  return url.origin;
}

function isExplicitLocalPublicUrlPolicyEnabled(): boolean {
  return process.env.AUTH_MODE === "none"
    && process.env.ALLOW_INSECURE_LOCAL_AUTH === "true";
}

export function validatePublicUrlConfiguration(): void {
  const publicAppBaseUrl = process.env.PUBLIC_APP_BASE_URL;
  if (publicAppBaseUrl === undefined || publicAppBaseUrl === "") {
    if (isExplicitLocalPublicUrlPolicyEnabled() === false) {
      throw new Error(
        "PUBLIC_APP_BASE_URL is required outside explicit local development",
      );
    }
  } else {
    parsePublicOrigin(publicAppBaseUrl, "PUBLIC_APP_BASE_URL");
  }

  getConfiguredPublicSiteOrigin();
}

function requireStandaloneHttpsOrigin(variableName: string, path: string): string {
  const value = process.env[variableName];
  if (value === undefined || value === "") {
    throw new Error(`${variableName} is required in standalone mode (AUTH_MODE=local)`);
  }
  if (value.endsWith(path) === false) {
    throw new Error(`${variableName} must be an https origin followed by "${path}" in standalone mode`);
  }
  const origin = parsePublicOrigin(path === "" ? value : value.slice(0, -path.length), variableName);
  if (origin.startsWith("https://") === false) {
    throw new Error(`${variableName} must be https in standalone mode`);
  }
  return origin;
}

/**
 * Standalone (AUTH_MODE=local) serves agent discovery, legal links and MCP metadata without any
 * Host-derived fallback: every public URL the API or MCP process can hand to a client is configured,
 * so a forged Host never changes where a client is sent and nothing defaults to the hosted service.
 * Returns the configured origins for callers that pin more (the MCP process checks its own host).
 */
export function validateStandalonePublicUrlConfiguration(): Readonly<{
  app: string; api: string; auth: string; mcp: string; site: string;
}> {
  return {
    app: requireStandaloneHttpsOrigin("PUBLIC_APP_BASE_URL", ""),
    api: requireStandaloneHttpsOrigin("PUBLIC_API_BASE_URL", "/v1"),
    auth: requireStandaloneHttpsOrigin("PUBLIC_AUTH_BASE_URL", ""),
    mcp: requireStandaloneHttpsOrigin("PUBLIC_MCP_BASE_URL", ""),
    site: requireStandaloneHttpsOrigin("PUBLIC_SITE_BASE_URL", ""),
  };
}

function getConfiguredPublicSiteOrigin(): string | undefined {
  const publicSiteBaseUrl = process.env.PUBLIC_SITE_BASE_URL;
  if (publicSiteBaseUrl === undefined || publicSiteBaseUrl === "") {
    return undefined;
  }

  return parsePublicOrigin(publicSiteBaseUrl, "PUBLIC_SITE_BASE_URL");
}

export function getConfiguredPublicSiteOrigins(): ReadonlyArray<string> {
  const origin = getConfiguredPublicSiteOrigin();
  return origin === undefined ? [] : [origin];
}

/**
 * The origin of a second host serving the same browser clients, empty unless
 * this deployment serves one. For the app this is whichever accepted app origin
 * `PUBLIC_APP_BASE_URL` does not name: that value says where links point, and it
 * moves off `app.<baseDomain>` when that host is retired while both stay accepted.
 *
 * Every public host of this stack may have a second name (the nibomo hosts beside
 * the original ones). API Gateway already allows both on the CORS preflight, so a
 * list here that knows only the primary host answers the preflight and then
 * refuses the request itself. These are appended to the lists below, never
 * substituted: the primary origins keep being accepted for already shipped
 * clients. The CDK side that sets them is `infra/aws/lib/gateways/api-gateway.ts`.
 */
function getConfiguredSecondHostOrigin(variableName: string): ReadonlyArray<string> {
  const configuredValue = process.env[variableName];
  if (configuredValue === undefined || configuredValue === "") {
    return [];
  }

  return [parsePublicOrigin(stripTrailingSlash(configuredValue), variableName)];
}

export function getConfiguredPublicCatalogCorsOrigins(): ReadonlyArray<string> {
  const origins: Array<string> = [...getConfiguredPublicSiteOrigins()];
  const publicAppBaseUrl = process.env.PUBLIC_APP_BASE_URL;
  if (publicAppBaseUrl !== undefined && publicAppBaseUrl !== "") {
    origins.push(parsePublicOrigin(publicAppBaseUrl, "PUBLIC_APP_BASE_URL"));
  }
  origins.push(...getConfiguredSecondHostOrigin("PUBLIC_APP_ADDITIONAL_BASE_URL"));

  return origins;
}

/** The auth origins of this deployment, empty when no auth host is configured. */
export function getConfiguredPublicAuthOrigins(): ReadonlyArray<string> {
  const origins: Array<string> = [];
  const publicAuthBaseUrl = process.env.PUBLIC_AUTH_BASE_URL;
  if (publicAuthBaseUrl !== undefined && publicAuthBaseUrl !== "") {
    origins.push(
      parsePublicOrigin(stripTrailingSlash(publicAuthBaseUrl), "PUBLIC_AUTH_BASE_URL"),
    );
  }
  // The login pages of the second auth host post anonymous analytics here too.
  // PUBLIC_AUTH_BASE_URL stays pinned to the primary host because it is also the
  // OAuth issuer (docs/published-api-origin.md), so the second host needs its own
  // entry rather than a change to that one.
  origins.push(...getConfiguredSecondHostOrigin("PUBLIC_AUTH_ALTERNATE_BASE_URL"));

  return origins;
}

export function getConfiguredAnonymousAnalyticsCorsOrigins(): ReadonlyArray<string> {
  return [...getConfiguredPublicCatalogCorsOrigins(), ...getConfiguredPublicAuthOrigins()];
}

/**
 * Resolves the public backend base URL used by external AI-agent responses.
 * The public contract is versioned under `/v1`, even when the current request
 * arrives through an alias route such as `/v1/agent`.
 */
export function getPublicApiBaseUrl(requestUrl: string): string {
  const configuredValue = process.env.PUBLIC_API_BASE_URL;
  if (configuredValue !== undefined && configuredValue !== "") {
    return stripTrailingSlash(configuredValue);
  }
  if (isStandaloneDeployment()) {
    throw new Error("PUBLIC_API_BASE_URL is required when NIBOMO_DEPLOYMENT=standalone.");
  }

  const requestOrigin = toRequestOrigin(requestUrl);
  const host = new URL(requestUrl).host;
  if (host === "localhost:8080" || host === "127.0.0.1:8080") {
    return `${requestOrigin}/v1`;
  }

  return `${stripTrailingSlash(requestOrigin)}/v1`;
}

/**
 * The app origin this deployment was configured with, or `undefined` when it has
 * none. `PUBLIC_APP_BASE_URL` is the single value CDK uses to say which host
 * currently serves the app, so every server-generated link reads it here instead
 * of naming a host of its own.
 */
export function getConfiguredPublicAppOrigin(): string | undefined {
  const configuredValue = process.env.PUBLIC_APP_BASE_URL;
  if (configuredValue === undefined || configuredValue === "") {
    return undefined;
  }

  return parsePublicOrigin(configuredValue, "PUBLIC_APP_BASE_URL");
}

/**
 * The app origin for links minted outside any request, such as invitations. Startup validation
 * already refuses a deployment without `PUBLIC_APP_BASE_URL` unless the explicit local policy is on,
 * so the local Vite origin is the only fallback that can be reached here.
 */
export function getPublicAppOriginForGeneratedLinks(): string {
  const configuredOrigin = getConfiguredPublicAppOrigin();
  if (configuredOrigin !== undefined) {
    return configuredOrigin;
  }

  if (isExplicitLocalPublicUrlPolicyEnabled()) {
    return fixedLocalPublicOrigin;
  }

  throw new Error("PUBLIC_APP_BASE_URL is required to build links to the web app");
}

/**
 * Resolves the public web-app origin used by exact catalog installation links.
 * Deployed Lambdas receive `PUBLIC_APP_BASE_URL` from CDK, which resolves it to
 * whichever host currently serves the app. Explicit local development uses the
 * fixed Vite origin; other environments must configure the app origin and fail
 * closed when it is absent.
 */
export function getPublicAppBaseUrl(requestUrl: string): string {
  const configuredOrigin = getConfiguredPublicAppOrigin();
  if (configuredOrigin !== undefined) {
    return configuredOrigin;
  }

  const requestUrlValue = new URL(requestUrl);
  if (requestUrlValue.host === "localhost:8080" || requestUrlValue.host === "127.0.0.1:8080") {
    if (isExplicitLocalPublicUrlPolicyEnabled()) {
      return fixedLocalPublicOrigin;
    }
  }

  throw new Error(
    "PUBLIC_APP_BASE_URL is required for non-local public catalog requests",
  );
}

export type PublicSourceLinks = Readonly<{
  repositoryUrl: string;
  agentRoutesUrl: string;
  authRoutesUrl: string;
}>;

export type PublicAgentDocs = Readonly<{
  discoveryUrl: string;
  source: PublicSourceLinks;
}>;

export function getPublicSourceLinks(): PublicSourceLinks {
  const repositoryUrl = "https://github.com/kirill-markin/flashcards-open-source-app";

  return {
    repositoryUrl,
    agentRoutesUrl: `${repositoryUrl}/tree/main/apps/backend/src/routes`,
    authRoutesUrl: `${repositoryUrl}/tree/main/apps/auth/src/routes/agent`,
  };
}

/**
 * Builds the public runtime-discovery and implementation-source links surfaced
 * inside AI-agent responses.
 */
export function getPublicAgentDocs(requestUrl: string): PublicAgentDocs {
  const apiBaseUrl = getPublicApiBaseUrl(requestUrl);

  return {
    discoveryUrl: `${apiBaseUrl}/`,
    source: getPublicSourceLinks(),
  };
}

function getHostedSiteOriginFromRequest(requestUrl: string): string {
  const origin = toRequestOrigin(requestUrl);
  const host = new URL(requestUrl).host;
  if (host === "localhost:8080" || host === "127.0.0.1:8080") {
    return stripTrailingSlash(origin);
  }

  return stripTrailingSlash(origin.replace(/\/\/(api|auth|mcp)\./, "//"));
}

export type PublicDiscoveryLinks = Readonly<{
  websiteUrl: string;
  privacyUrl?: string;
  termsUrl?: string;
  supportUrl?: string;
  docsUrl: string;
}>;

export function getPublicDiscoveryLinks(requestUrl: string): PublicDiscoveryLinks {
  const configuredSiteOrigin = getConfiguredPublicSiteOrigin();
  const standaloneDocsUrl = isStandaloneDeployment()
    ? `${getPublicSourceLinks().repositoryUrl}/blob/main/docs/self-hosting.md`
    : undefined;
  if (configuredSiteOrigin === undefined && standaloneDocsUrl !== undefined) {
    return {
      websiteUrl: `${getPublicAppOriginForGeneratedLinks()}/`,
      docsUrl: standaloneDocsUrl,
    };
  }

  const siteBaseUrl = configuredSiteOrigin ?? getHostedSiteOriginFromRequest(requestUrl);
  return {
    websiteUrl: `${siteBaseUrl}/`,
    privacyUrl: `${siteBaseUrl}/privacy/`,
    termsUrl: `${siteBaseUrl}/terms/`,
    supportUrl: `${siteBaseUrl}/support/`,
    docsUrl: standaloneDocsUrl ?? `${siteBaseUrl}/docs/`,
  };
}
