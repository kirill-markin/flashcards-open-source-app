import { isStandaloneDeployment } from "./deployment.js";

function stripTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function toRequestOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${url.protocol}//${url.host}`;
}

/** Standalone never derives a public URL from the request Host, which the client controls. */
function requireConfiguredUrlOnStandalone(variableName: string): void {
  if (isStandaloneDeployment()) {
    throw new Error(`${variableName} is required when NIBOMO_DEPLOYMENT=standalone.`);
  }
}

/**
 * Resolves the public auth base URL used inside agent-facing action payloads.
 * Local development falls back to the current request origin.
 */
export function getPublicAuthBaseUrl(requestUrl: string): string {
  const configuredValue = process.env.PUBLIC_AUTH_BASE_URL;
  if (configuredValue !== undefined && configuredValue !== "") {
    return stripTrailingSlash(configuredValue);
  }
  requireConfiguredUrlOnStandalone("PUBLIC_AUTH_BASE_URL");

  return stripTrailingSlash(toRequestOrigin(requestUrl));
}

/**
 * Resolves the public API base URL used inside agent-facing next-step payloads.
 * Local development defaults to the existing backend dev server.
 */
export function getPublicApiBaseUrl(requestUrl: string): string {
  const configuredValue = process.env.PUBLIC_API_BASE_URL;
  if (configuredValue !== undefined && configuredValue !== "") {
    return stripTrailingSlash(configuredValue);
  }
  requireConfiguredUrlOnStandalone("PUBLIC_API_BASE_URL");

  const requestOrigin = toRequestOrigin(requestUrl);
  const host = new URL(requestUrl).host;
  if (host === "localhost:8081" || host === "127.0.0.1:8081") {
    return "http://localhost:8080/v1";
  }

  return stripTrailingSlash(requestOrigin.replace("//auth.", "//api.")) + "/v1";
}

export function getStandalonePublicAppUrl(): URL {
  const configured = process.env.PUBLIC_APP_BASE_URL ?? "";
  const url = URL.parse(configured);
  if (
    url === null
    || configured !== url.origin
    || (url.protocol !== "https:" && url.protocol !== "http:")
    || !url.hostname.startsWith("app.")
    || url.hostname.replace(/\.$/u, "").length <= "app.".length
    || url.hostname.includes("*")
    || (url.hostname.replace(/\.$/u, "").endsWith(".localhost")
      && (url.protocol !== "https:" || !url.hostname.endsWith(".localhost")))
  ) {
    throw new Error("PUBLIC_APP_BASE_URL must be a canonical app.<base-domain> origin on standalone.");
  }
  return url;
}

/**
 * Resolves the canonical MCP protected-resource identifier
 * (`https://mcp.<domain>/mcp`) that authorization codes and access tokens must
 * be bound to. The backend validates `oauth_access_tokens.resource` against this
 * exact value (apps/backend/src/mcp/httpApp.ts), so the /authorize endpoint binds the
 * code to it. Standalone derives the resource from its configured auth host.
 */
export function getMcpResource(requestUrl: string): string {
  const standalone = isStandaloneDeployment();
  const configuredValue = process.env.MCP_RESOURCE;
  if (!standalone && configuredValue !== undefined && configuredValue !== "") {
    return stripTrailingSlash(configuredValue);
  }

  const authBaseUrl = getPublicAuthBaseUrl(requestUrl);
  const url = new URL(authBaseUrl);
  if (standalone) {
    const appHostname = getStandalonePublicAppUrl().hostname.replace(/\.$/u, "");
    const authOrigin = `https://${appHostname.replace(/^app\./u, "auth.")}`;
    if (authBaseUrl !== authOrigin) {
      throw new Error(`PUBLIC_AUTH_BASE_URL must match the standalone app domain at ${authOrigin}.`);
    }
  }
  url.hostname = url.hostname.startsWith("auth.")
    ? `mcp.${url.hostname.slice("auth.".length)}`
    : url.hostname;
  const resource = `${url.protocol}//${url.host}/mcp`;
  if (standalone && configuredValue && stripTrailingSlash(configuredValue) !== resource) {
    throw new Error(`MCP_RESOURCE must be ${resource} on standalone or be unset.`);
  }
  return resource;
}

/**
 * Resolves the optional second MCP protected-resource identifier, set by the
 * infrastructure only when the MCP API actually serves a second public host
 * (`MCP_ALTERNATE_RESOURCE`, infra/aws/lib/mcp-alternate-host.ts). Unset
 * everywhere else, which leaves the canonical resource above as the only one
 * this authorization server will mint a token for.
 */
export function getMcpAlternateResource(): string | null {
  const configuredValue = process.env.MCP_ALTERNATE_RESOURCE;
  if (configuredValue === undefined || configuredValue.trim() === "") {
    return null;
  }
  if (isStandaloneDeployment()) {
    throw new Error("MCP_ALTERNATE_RESOURCE is available only on hosted deployments.");
  }

  return stripTrailingSlash(configuredValue.trim());
}

/**
 * Every MCP protected-resource identifier this authorization server issues
 * tokens for, canonical first.
 */
export function getMcpResources(requestUrl: string): ReadonlyArray<string> {
  const canonicalResource = getMcpResource(requestUrl);
  const alternateResource = getMcpAlternateResource();
  if (alternateResource === null || alternateResource === canonicalResource) {
    return [canonicalResource];
  }

  return [canonicalResource, alternateResource];
}

/**
 * Whether an RFC 8707 `resource` parameter names an MCP host this server serves.
 *
 * The match is exact, and the value the client sent is what the grant is bound
 * to, so the minted token carries the identifier of the host that client will
 * actually call. The MCP handler accepts a token only on the host named by its
 * own resource (apps/backend/src/mcp/hosts.ts): tokens do not cross hosts, and a
 * client that moves to the other host authorizes again.
 */
export function isSupportedMcpResource(resource: string, requestUrl: string): boolean {
  return getMcpResources(requestUrl).includes(resource);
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
