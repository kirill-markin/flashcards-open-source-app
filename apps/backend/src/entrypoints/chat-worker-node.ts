import { createServer, type Server } from "node:http";
import { initializeBackendSentry } from "../observability/sentry";

/**
 * Standalone chat worker process (NIBOMO_DEPLOYMENT=standalone). Polls `ai.chat_run_dispatches` and runs
 * each turn through the same worker code the AWS Lambda uses. It refuses to start rather than run with a
 * configuration that would reach a hosted cloud resource or queue work it cannot execute.
 *
 * Optional health endpoint: CHAT_WORKER_HEALTH_PORT (bind CHAT_WORKER_HEALTH_BIND_HOST, default
 * 127.0.0.1) serves `GET /health/live` (process loop running) and `GET /health/ready` (the last dispatch
 * poll reached Postgres recently and succeeded; with card image jobs on, also that the card image loop's
 * last batch did not fail).
 *
 * Card image jobs (NIBOMO_MCP_CARD_IMAGES_ENABLED=true, see aiTools/cardImageJobs/standalone.ts) add a
 * second loop in this process over `ai.card_image_job_items`, only when NIBOMO_CARD_IMAGE_GENERATION_FUNDING
 * is `operator`. Any other funding leaves generation refused at admission and starts no loop.
 */

function log(record: Readonly<Record<string, unknown>>): void {
  // Logged as an object, like every backend record (see entrypoints/index.ts). No record carries a key.
  console.log({ domain: "chat_worker", ...record });
}

class StartupRefusedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "StartupRefusedError";
  }
}

const HOSTED_ONLY_ENVIRONMENT_VARIABLES = ["CHAT_WORKER_FUNCTION_NAME", "CHAT_SANDBOX_FUNCTION_NAME"] as const;
const DISPATCH_SCHEMA_PROBE_SQL = `
  SELECT to_regprocedure('ai.lease_chat_run_dispatches(text,integer,integer)') IS NOT NULL
     AND to_regprocedure('ai.recover_chat_run_dispatches(text,integer,integer,integer,integer)') IS NOT NULL
     AND to_regprocedure('ai.complete_chat_run_dispatch(uuid,uuid)') IS NOT NULL
     AND to_regprocedure('ai.assert_chat_run_dispatch_lease(uuid,uuid,text,uuid,uuid,text)') IS NOT NULL
     AND to_regprocedure('ai.take_chat_run_dispatch_credential(uuid,uuid,text,uuid,uuid,text)') IS NOT NULL
     AND to_regprocedure('ai.purge_expired_chat_run_dispatch_credentials(integer)') IS NOT NULL AS ready
`;
const CARD_IMAGE_JOB_SCHEMA_PROBE_SQL = `
  SELECT to_regprocedure('ai.claim_card_image_job_items(text,integer,integer,text,integer,integer)') IS NOT NULL
     AND to_regprocedure('ai.settle_card_image_job_item(uuid,uuid,text,text,text,uuid,uuid,timestamptz,boolean)') IS NOT NULL AS ready
`;

function parseHealthPort(raw: string | undefined): number | null {
  const value = raw?.trim() ?? "";
  if (value === "") return null;
  const port = /^[0-9]+$/u.test(value) ? Number.parseInt(value, 10) : Number.NaN;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new StartupRefusedError("CHAT_WORKER_HEALTH_PORT must be a TCP port from 1 to 65535");
  }
  return port;
}

async function main(): Promise<void> {
  initializeBackendSentry("chat-worker");
  const {
    assertStandaloneAiFundingConfigured,
    hasOperatorOpenAIApiKey,
    readChatDeploymentMode,
    readStandaloneAiFunding,
    readStandaloneAiMonthlyMessages,
  } = await import("../chat/deployment");

  const refuseOnConfigError = <Value>(read: () => Value): Value => {
    try {
      return read();
    } catch (error) {
      throw new StartupRefusedError(error instanceof Error ? error.message : String(error));
    }
  };
  if (refuseOnConfigError(() => readChatDeploymentMode()) !== "standalone") {
    throw new StartupRefusedError(
      "The standalone chat worker requires NIBOMO_DEPLOYMENT=standalone; AWS deployments dispatch chat runs to Lambda.",
    );
  }
  for (const name of HOSTED_ONLY_ENVIRONMENT_VARIABLES) {
    if ((process.env[name]?.trim() ?? "") !== "") {
      throw new StartupRefusedError(
        `${name} must not be set in standalone mode: the standalone worker never invokes hosted Lambda functions.`,
      );
    }
  }
  const cardImages = await import("../aiTools/cardImageJobs/standalone");
  const cardImageMode = refuseOnConfigError(() => cardImages.readCardImageJobsMode(process.env, { requireStandalone: true }));
  const cardImageGenerationRuns = cardImageMode.enabled && cardImageMode.generation.status === "available";
  if (cardImageGenerationRuns) {
    refuseOnConfigError(() => cardImages.assertCardImageWorkerFundingConsistent(process.env));
  }
  // The platform-key image ceilings this worker's provider boundary enforces, for chat images and queued jobs.
  const { describeGeneratedCardImageGenerationQuotaPolicy, readGeneratedCardImageGenerationQuotaPolicy } =
    await import("../chat/cardImages/generationQuotaPolicy");
  const cardImageQuota = describeGeneratedCardImageGenerationQuotaPolicy(
    refuseOnConfigError(() => readGeneratedCardImageGenerationQuotaPolicy(process.env)),
  );
  const funding = refuseOnConfigError(() => readStandaloneAiFunding());
  if (funding === "operator" && !hasOperatorOpenAIApiKey()) {
    throw new StartupRefusedError(
      "AI_PROVIDER_NOT_CONFIGURED: OPENAI_API_KEY is not set, so this worker cannot execute chat runs.",
    );
  }
  // `user-key` funding has no operator allowance: every run is billed to the sealed personal key.
  const monthlyMessages = funding === "operator"
    ? refuseOnConfigError(() => readStandaloneAiMonthlyMessages())
    : null;
  const healthPort = parseHealthPort(process.env.CHAT_WORKER_HEALTH_PORT);

  const [{ handleChatWorkerEvent }, standalone, { unsafeQuery }] = await Promise.all([
    import("../chat/worker"),
    import("../chat/worker/standalone"),
    import("../database/unsafe"),
  ]);
  const config = refuseOnConfigError(() => standalone.readStandaloneChatWorkerConfig());
  const cardImageConfig = cardImageGenerationRuns
    ? refuseOnConfigError(() => cardImages.readStandaloneCardImageJobWorkerConfig(process.env, config.shutdownGraceMs))
    : null;
  // Checked before the database: `user-key` needs the keyring and must not see an operator key.
  refuseOnConfigError(() => assertStandaloneAiFundingConfigured(config.credentialKeyring != null));
  // A malformed OPENAI_BASE_URL or OPENAI_MODEL stops the worker before it leases a run.
  const { validateOpenAIProviderSettings } = await import("../chat/openai/client");
  refuseOnConfigError(() => validateOpenAIProviderSettings());

  const probe = await unsafeQuery<Readonly<{ ready: boolean }>>(DISPATCH_SCHEMA_PROBE_SQL, []);
  if (probe.rows[0]?.ready !== true) {
    throw new StartupRefusedError(
      "The standalone dispatch schema is missing: apply db/migrations/0265_chat_run_standalone_dispatch.sql and 0267_chat_run_dispatch_lease_fence.sql before starting the worker.",
    );
  }

  if (cardImageConfig !== null) {
    const cardProbe = await unsafeQuery<Readonly<{ ready: boolean }>>(CARD_IMAGE_JOB_SCHEMA_PROBE_SQL, []);
    if (cardProbe.rows[0]?.ready !== true) {
      throw new StartupRefusedError(
        "The card image job schema is missing: apply db/migrations/0268_card_image_jobs.sql before enabling NIBOMO_MCP_CARD_IMAGES_ENABLED.",
      );
    }
  }

  const worker = standalone.createStandaloneChatWorker(config, {
    ...standalone.DEFAULT_STANDALONE_CHAT_WORKER_DEPENDENCIES,
    handleEvent: handleChatWorkerEvent,
    log,
  });

  let cardImageWorker: import("../aiTools/cardImageJobs/standalone").StandaloneCardImageJobWorker | null = null;
  if (cardImageConfig !== null) {
    const [{ runCardImageJobBatch }, { createBackendObservationScope }] = await Promise.all([
      import("../aiTools/cardImageJobs/worker"),
      import("../observability/sentry"),
    ]);
    cardImageWorker = cardImages.createStandaloneCardImageJobWorker(cardImageConfig, {
      runBatchFn: runCardImageJobBatch,
      observationScope: createBackendObservationScope(
        "chat-worker", cardImageConfig.workerId, null, null, null, null, null, null, null, null, null,
      ),
      nowFn: Date.now,
      log,
    });
  }

  log({
    action: "chat_worker_config",
    workerId: config.workerId,
    concurrency: config.concurrency,
    pollIntervalMs: config.pollIntervalMs,
    leaseDurationMs: config.leaseDurationMs,
    maxAttempts: config.maxAttempts,
    runTimeoutMs: config.runTimeoutMs,
    aiFunding: funding,
    aiMonthlyMessagesPerPerson: monthlyMessages,
    sandbox: "disabled",
    // Sealed keys need NIBOMO_CHAT_CREDENTIAL_KEY_FILE on both API and worker; without it they are refused
    // by the API and any sealed run reaching this worker is interrupted.
    personalOpenAIKeys: config.credentialKeyring ? "sealed" : "refused",
    instanceId: config.credentialKeyring?.instanceId ?? null,
    // Validated to carry no credentials (../chat/openai/client.ts), so both are safe to log.
    openaiBaseUrl: process.env.OPENAI_BASE_URL?.trim() || null,
    openaiModelOverride: process.env.OPENAI_MODEL?.trim() || null,
    cardImageJobs: !cardImageMode.enabled
      ? "disabled"
      : cardImageMode.generation.status === "available" ? "generating" : `refused:${cardImageMode.generation.code}`,
    cardImageQuota,
    cardImageWorker: cardImageConfig === null ? null : {
      workerId: cardImageConfig.workerId,
      leaseDurationMs: cardImageConfig.leaseDurationMs,
      maximumItemsPerBatch: cardImageConfig.maximumItemsPerBatch,
      parallelism: cardImageConfig.parallelism,
      providerMaxInFlight: cardImageConfig.providerMaxInFlight,
      batchBudgetMs: cardImageConfig.batchBudgetMs,
      pollIntervalMs: cardImageConfig.pollIntervalMs,
    },
  });

  let healthServer: Server | null = null;
  if (healthPort !== null) {
    const readyWindowMs = Math.max(3 * config.pollIntervalMs, 15_000);
    healthServer = createServer((request, response) => {
      const health = worker.health();
      const live = health.started && !health.stopping;
      const cardHealth = cardImageWorker?.health() ?? null;
      const ready = live && !health.lastPollFailed && health.lastPollSucceededAtMs !== null
        && Date.now() - health.lastPollSucceededAtMs <= readyWindowMs
        && (cardHealth === null || (cardHealth.started && !cardHealth.lastBatchFailed));
      const path = request.url?.split("?")[0];
      const ok = path === "/health/live" ? live : path === "/health/ready" ? ready : null;
      if (request.method !== "GET" || ok === null) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok, inFlight: health.inFlight }));
    });
    const bindHost = process.env.CHAT_WORKER_HEALTH_BIND_HOST?.trim() || "127.0.0.1";
    await new Promise<void>((resolve) => healthServer?.listen(healthPort, bindHost, resolve));
    log({ action: "chat_worker_health_listening", port: healthPort, host: bindHost });
  }

  let stopping: Promise<void> | null = null;
  const shutdown = (signal: string): void => {
    stopping ??= (async () => {
      log({ action: "chat_worker_stopping", signal });
      // Both loops stop claiming at once and share the one grace period.
      const [left, cardImagesDrained] = await Promise.all([worker.stop(), cardImageWorker?.stop() ?? true]);
      healthServer?.close();
      // Runs still in flight stop heartbeating; the next worker's recovery interrupts them. Card image
      // items still running keep their lease until it expires; the next holder replays the same identity.
      process.exit(left === 0 && cardImagesDrained ? 0 : 1);
    })();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // A card image loop that ends on its own (it never should) takes the process down with it, so the
  // container restarts instead of serving chat while queued images silently stall.
  await Promise.all([worker.run(), cardImageWorker?.run() ?? Promise.resolve()]);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error({ domain: "chat_worker", action: "startup_failed", error: message });
  process.exit(error instanceof StartupRefusedError ? 78 : 1);
});
