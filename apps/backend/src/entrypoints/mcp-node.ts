/**
 * Standalone (self-hosted) MCP server: the same app the AWS Lambda serves
 * (../mcp/httpApp), on a Node HTTP listener, behind the standalone Host/Origin and
 * concurrency guard (../mcp/standalone). docs/self-hosting.md lists its settings.
 *
 * Card image settings (../aiTools/cardImageJobs/standalone.ts, ../mcp/cardImages.ts) are read once here so
 * a malformed value, NIBOMO_MCP_CARD_IMAGES_ENABLED=true without NIBOMO_DEPLOYMENT=standalone, or partial
 * media storage settings, or a malformed or non-standalone image quota override
 * (../chat/cardImages/generationQuotaPolicy.ts) refuse startup instead of failing each request. When enabled, a read-only probe
 * also refuses a database without the card image schema before the tool can be listed.
 */
import { serve } from "@hono/node-server";
import { getAuthConfig } from "../auth/config";
import {
  describeGeneratedCardImageGenerationQuotaPolicy,
  readGeneratedCardImageGenerationQuotaPolicy,
} from "../chat/cardImages/generationQuotaPolicy";
import { assertMcpCardImageSchemaReady, describeMcpCardImageStartup } from "../mcp/cardImages";
import { createMcpApp } from "../mcp/httpApp";
import { createStandaloneMcpGuard, loadStandaloneMcpConfig } from "../mcp/standalone";
import { initializeBackendSentry } from "../observability/sentry";

async function main(): Promise<void> {
  initializeBackendSentry("backend-api");
  const config = loadStandaloneMcpConfig(process.env);
  // Fails closed on the deployment switch, the auth mode and the local ID-token key before listening.
  getAuthConfig();
  const cardImages = describeMcpCardImageStartup(process.env);
  // Admission bounds a job by the same quota policy the worker's provider boundary enforces.
  const cardImageQuota = describeGeneratedCardImageGenerationQuotaPolicy(
    readGeneratedCardImageGenerationQuotaPolicy(process.env),
  );
  if (cardImages.cardImageUpload === "rustfs") {
    // Endpoint and bucket shapes, checked now rather than on the first upload.
    const { getMediaAssetsStorageConfig } = await import("../mediaAssets/storage/config");
    getMediaAssetsStorageConfig();
  }
  if (cardImages.cardImages !== "disabled") {
    const { unsafeQuery } = await import("../database/unsafe");
    await assertMcpCardImageSchemaReady((sql) => unsafeQuery<Readonly<{ ready: boolean }>>(sql, []));
  }
  const app = createMcpApp(createStandaloneMcpGuard(config));
  const port = Number.parseInt(process.env.PORT ?? "8082", 10);
  const hostname = process.env.MCP_BIND_HOST;

  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    console.log({ domain: "mcp", action: "start", port: info.port, hosts: config.allowedHosts, ...cardImages, cardImageQuota });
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
