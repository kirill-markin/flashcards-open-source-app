import { isStandaloneDeployment } from "../deployment/standalone";
import { getConfiguredPublicAppOrigin } from "../shared/publicUrls";
import { getMcpAuthorizationServerUrl, getPrimaryMcpHost } from "./hosts";

export function getMcpBaseDomain(): string {
  if (isStandaloneDeployment()) {
    const appOrigin = getConfiguredPublicAppOrigin();
    const appHostname = appOrigin === undefined ? "" : new URL(appOrigin).hostname.replace(/\.$/u, "");
    const appHostPrefix = "app.";
    if (!appHostname.startsWith(appHostPrefix) || appHostname.length === appHostPrefix.length) {
      throw new Error("PUBLIC_APP_BASE_URL must use app.<base-domain> on standalone to derive the MCP host.");
    }
    return appHostname.slice(appHostPrefix.length);
  }

  const baseDomain = process.env.MCP_BASE_DOMAIN;
  if (baseDomain === undefined || baseDomain.trim() === "") {
    throw new Error("MCP_BASE_DOMAIN environment variable is required for the MCP handler");
  }

  return baseDomain.trim();
}

export function getConfiguredPrimaryMcpHost(): string {
  return getPrimaryMcpHost(getMcpBaseDomain());
}

export function getConfiguredStandaloneAuthOrigin(): string {
  const authOrigin = getMcpAuthorizationServerUrl(getMcpBaseDomain());
  if (process.env.PUBLIC_AUTH_BASE_URL?.replace(/\/$/u, "") !== authOrigin) {
    throw new Error(`PUBLIC_AUTH_BASE_URL must be ${authOrigin} on standalone to match the MCP resource origin.`);
  }
  return authOrigin;
}
