/**
 * Standalone (self-hosted) MCP server: the same app the AWS Lambda serves
 * (../mcp/httpApp), on a Node HTTP listener, behind the standalone Host/Origin and
 * concurrency guard (../mcp/standalone). docs/self-hosting.md lists its settings.
 *
 * Card image settings are checked once here by ../mcp/cardImages.ts `prepareMcpCardImageStartup`, shared
 * with the combined standalone server (./standalone.ts), so a bad setting refuses startup instead of
 * failing each request.
 */
import { serve } from "@hono/node-server";
import { getAuthConfig } from "../auth/config";
import { prepareMcpCardImageStartup } from "../mcp/cardImages";
import { createMcpApp } from "../mcp/httpApp";
import { createStandaloneMcpGuard, loadStandaloneMcpConfig } from "../mcp/standalone";
import { initializeBackendSentry } from "../observability/sentry";

async function main(): Promise<void> {
  initializeBackendSentry("backend-api");
  const config = loadStandaloneMcpConfig(process.env);
  // Fails closed on the deployment switch, the auth mode and the local ID-token key before listening.
  getAuthConfig();
  // This process never sees the AI provider key: the funding declaration alone decides generation.
  const cardImages = await prepareMcpCardImageStartup({ providerKeyVisible: false });
  const app = createMcpApp(createStandaloneMcpGuard(config));
  const port = Number.parseInt(process.env.PORT ?? "8082", 10);
  const hostname = process.env.MCP_BIND_HOST;

  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log({ domain: "mcp", action: "start", port: info.port, hosts: config.allowedHosts, ...cardImages });
  });
  // Containers stop with SIGTERM: stop accepting connections and let in-flight requests finish.
  process.once("SIGTERM", () => {
    console.log({ domain: "mcp", action: "shutdown" });
    server.close(() => process.exit(0));
  });
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error({ domain: "mcp", action: "startup_failed", error: message });
  process.exit(1);
});
