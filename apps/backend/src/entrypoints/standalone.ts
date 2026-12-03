import { once } from "node:events";
import { Server } from "node:http";
import { serve } from "@hono/node-server";
import { getAuthConfig } from "../auth/config";
import { resolveStandaloneEntitlementLimits } from "../billing/limits";
import { validateOpenAIProviderSettings } from "../chat/openai/client";
import { getDatabaseUrl } from "../database/config";
import { closeDatabasePool } from "../database/core";
import { isStandaloneDeployment } from "../deployment/standalone";
import { startStandaloneScheduler, type StandaloneScheduler } from "../deployment/standaloneScheduler";
import { prepareMcpCardImageStartup } from "../mcp/cardImages";
import { getConfiguredPrimaryMcpHost, getConfiguredStandaloneAuthOrigin } from "../mcp/config";
import { createMcpApp } from "../mcp/httpApp";
import { getBackendErrorLogDetails } from "../observability/cloudWatch";
import { initializeBackendSentry } from "../observability/sentry";
import { endOpenChatLiveStreams } from "../routes/chatLive";
import { createApp } from "../server/app";
import { normalizeRequestHost } from "../shared/requestHost";

const chatLiveRoutePath = "/v1/chat/live";
const httpDrainTimeoutMs = 5_000;

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(hostname);
}

/** Clients open the stream at this URL, so it must name this server's live route. */
function validateChatLiveUrl(mcpHost: string): void {
  const value = process.env.CHAT_LIVE_URL;
  if (value === undefined || value.trim() === "") {
    throw new Error(`CHAT_LIVE_URL is required on standalone, such as https://api.example.com${chatLiveRoutePath}.`);
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`CHAT_LIVE_URL must be an absolute URL such as https://api.example.com${chatLiveRoutePath}.`);
  }
  const isLoopback = isLoopbackHostname(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("CHAT_LIVE_URL must use https, or http only for a loopback host.");
  }
  if (value !== url.origin + chatLiveRoutePath) {
    throw new Error(`CHAT_LIVE_URL must be a canonical URL ending in ${chatLiveRoutePath} without credentials, query, or fragment.`);
  }
  const apiBaseUrl = process.env.PUBLIC_API_BASE_URL;
  if (
    !isLoopback
    && (
      apiBaseUrl === undefined
      || !URL.canParse(apiBaseUrl)
      || new URL(apiBaseUrl).origin !== url.origin
      || normalizeRequestHost(url.hostname) === mcpHost
    )
  ) {
    throw new Error("CHAT_LIVE_URL must use the PUBLIC_API_BASE_URL origin and cannot use the MCP host.");
  }
}

/** The web guest reaper and the progress backfill scan through it (../admin/reportingDb.ts). */
function validateReportingDatabaseUrl(): void {
  if ((process.env.REPORTING_DATABASE_URL ?? "").trim() === "") {
    throw new Error("REPORTING_DATABASE_URL is required on standalone and must connect as the reporting_readonly role.");
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const drainTimer = setTimeout(() => server.closeAllConnections(), httpDrainTimeoutMs);
    server.close((error) => {
      clearTimeout(drainTimer);
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

/** Open live streams would hold the server open; in-process chat runs it cuts off end through stale-run recovery. */
async function stop(server: Server, scheduler: StandaloneScheduler): Promise<void> {
  console.log({ domain: "backend", action: "stop", signal: "SIGTERM" });
  const schedulerStopped = scheduler.stop();
  endOpenChatLiveStreams();
  await closeServer(server);
  await schedulerStopped;
  await closeDatabasePool();
}

async function main(): Promise<void> {
  if (!isStandaloneDeployment()) {
    throw new Error("The standalone server requires NIBOMO_DEPLOYMENT=standalone; AWS runs the Lambda entrypoints.");
  }
  if (getAuthConfig().mode === "none") {
    throw new Error("The standalone server requires AUTH_MODE=local or AUTH_MODE=guest.");
  }
  validateOpenAIProviderSettings();
  resolveStandaloneEntitlementLimits("account");
  const mcpHost = getConfiguredPrimaryMcpHost();
  getConfiguredStandaloneAuthOrigin();
  validateChatLiveUrl(mcpHost);
  validateReportingDatabaseUrl();
  await getDatabaseUrl();
  initializeBackendSentry("backend-api");
  // The MCP host's card image tool: the same startup check as entrypoints/mcp-node.ts. This process
  // holds the provider key the worker pays with, so an operator declaration it cannot back is refused.
  const mcpCardImages = await prepareMcpCardImageStartup({ providerKeyVisible: true });

  const apiApp = createApp("/v1");
  const mcpApp = createMcpApp();
  const port = Number.parseInt(process.env.PORT ?? "8080", 10);
  const hostname = process.env.BACKEND_BIND_HOST;

  const server = serve({
    fetch: (request, env) => {
      const authority = request.headers.get("host");
      if (authority === null || normalizeRequestHost(authority) !== mcpHost) {
        return apiApp.fetch(request, env);
      }
      if (authority === mcpHost) {
        return mcpApp.fetch(request, env);
      }
      const lowerAuthority = authority.toLowerCase();
      if (lowerAuthority !== mcpHost && lowerAuthority !== `${mcpHost}:443`) {
        return new Response("MCP requires its configured HTTPS authority.", { status: 421 });
      }
      const headers = new Headers(request.headers);
      headers.set("host", mcpHost);
      return mcpApp.fetch(new Request(request, { headers }), env);
    },
    port,
    hostname,
  }, (info) => {
    console.log({ domain: "backend", action: "start", port: info.port, mcp: mcpCardImages });
  });
  if (!(server instanceof Server)) {
    throw new Error("The standalone server requires an HTTP listener behind its TLS gateway.");
  }
  await once(server, "listening");
  const scheduler = startStandaloneScheduler();

  process.once("SIGTERM", () => {
    stop(server, scheduler).then(
      () => process.exit(0),
      (error: unknown) => {
        console.error({ domain: "backend", action: "stop_failed", ...getBackendErrorLogDetails(error) });
        process.exit(1);
      },
    );
  });
}

void main().catch((error: unknown) => {
  console.error({ domain: "backend", action: "startup_failed", ...getBackendErrorLogDetails(error) });
  process.exit(1);
});
