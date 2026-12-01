import { isStandaloneDeployment } from "../deployment/standalone";
import { getPublicAgentDocs, getPublicDiscoveryLinks, type PublicSourceLinks } from "./publicUrls";

export type SourceDiscoveryResponse = Readonly<{
  ok: true;
  openapiAvailable: false;
  message: string;
  discoveryUrl: string;
  websiteUrl?: string;
  docsUrl: string;
  source: PublicSourceLinks;
}>;

export function createSourceDiscoveryResponse(requestUrl: string): SourceDiscoveryResponse {
  const { discoveryUrl, source } = getPublicAgentDocs(requestUrl);
  const { websiteUrl, docsUrl } = getPublicDiscoveryLinks(requestUrl);

  return {
    ok: true,
    openapiAvailable: false,
    message: "Use runtime discovery and the open-source implementation instead.",
    discoveryUrl,
    ...(isStandaloneDeployment() ? { websiteUrl } : {}),
    docsUrl,
    source,
  };
}
