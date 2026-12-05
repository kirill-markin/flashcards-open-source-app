import { ensureAgentSyncReplica } from "../agent/syncIdentity";
import {
  attachCardImage,
  listCardImages,
  removeCardImage,
  uploadCardImageFromBase64,
  type CardImageTrustedScope,
} from "../aiTools/cardImageAssets";
import {
  admitCardImageJob,
  cancelCardImageJob,
  getCardImageJobStatus,
  retryFailedCardImageJobItems,
} from "../aiTools/cardImageJobs";
import { assertCardImageWorkerFundingConsistent, readCardImageJobsMode } from "../aiTools/cardImageJobs/standalone";
import type { AgentCardImageActions, CardImageActor } from "../aiTools/toolRegistry/cardImageTools";
import { CARD_IMAGES_TOOL_NAME } from "../aiTools/toolRegistry/cardImageTools";
import { createBackendObservationScope } from "../observability/sentry";
import { getMcpRequestId } from "./requestTelemetry";
import { MAX_MCP_CARD_IMAGE_UPLOAD_BYTES } from "./requestLimits";
import {
  describeGeneratedCardImageGenerationQuotaPolicy,
  readGeneratedCardImageGenerationQuotaPolicy,
} from "../chat/cardImages/generationQuotaPolicy";
import {
  assertStandaloneMediaStorageConfigured,
  STANDALONE_MEDIA_STORAGE_ENV_NAMES,
} from "../mediaAssets/storage/config";

/**
 * The MCP binding of `card_images` to the card image asset and job services.
 *
 * The actor is the server's: user and connection from the verified token, the workspace from the
 * access-checked resolution. Writes carry the connection's own sync replica (`ensureAgentSyncReplica`,
 * the actor MCP SQL writes and reviews carry), never one named by the caller. Uploads use the bounded
 * inline path, which decodes the bytes and stores a normalized JPEG; the presigned path stores bytes
 * unexamined and is not offered here. Upload is bound only where this process has the bucket-scoped
 * media storage inputs (`readMcpCardImageUploadStorage`); everything else here is
 * database-only.
 */
export type McpCardImageServices = Readonly<{
  ensureAgentSyncReplica: typeof ensureAgentSyncReplica;
  listCardImages: typeof listCardImages;
  attachCardImage: typeof attachCardImage;
  removeCardImage: typeof removeCardImage;
  uploadCardImageFromBase64: typeof uploadCardImageFromBase64;
  admitCardImageJob: typeof admitCardImageJob;
  getCardImageJobStatus: typeof getCardImageJobStatus;
  cancelCardImageJob: typeof cancelCardImageJob;
  retryFailedCardImageJobItems: typeof retryFailedCardImageJobItems;
  getRequestId: () => string | null;
}>;

export const DEFAULT_MCP_CARD_IMAGE_SERVICES: McpCardImageServices = Object.freeze({
  ensureAgentSyncReplica,
  listCardImages: (scope, input) => listCardImages(scope, input),
  attachCardImage: (scope, input) => attachCardImage(scope, input),
  removeCardImage: (scope, input) => removeCardImage(scope, input),
  uploadCardImageFromBase64: (scope, input, requestContext) => uploadCardImageFromBase64(scope, input, requestContext),
  admitCardImageJob,
  getCardImageJobStatus,
  cancelCardImageJob,
  retryFailedCardImageJobItems,
  getRequestId: getMcpRequestId,
});

/** Only a signed-in account can hold an MCP connection (see `loadAiUsageStatus` in ./server.ts). */
function requireMcpActor(actor: CardImageActor): CardImageActor {
  if (actor.surface !== "mcp" || actor.accountKind !== "account") {
    throw new Error(`MCP card image actions were called for surface=${actor.surface} accountKind=${actor.accountKind}.`);
  }
  return actor;
}

async function resolveWriteScope(services: McpCardImageServices, actor: CardImageActor): Promise<CardImageTrustedScope> {
  return {
    userId: actor.userId,
    workspaceId: actor.workspaceId,
    replicaId: await services.ensureAgentSyncReplica(actor.workspaceId, actor.userId, actor.connectionId),
  };
}

export function createMcpCardImageActions(
  services: McpCardImageServices,
  options: Readonly<{ generation: boolean; upload: boolean }>,
): AgentCardImageActions {
  return {
    listImages: async (actor, input) => {
      const { userId, workspaceId } = requireMcpActor(actor);
      return services.listCardImages({ userId, workspaceId }, input);
    },
    uploadImage: !options.upload ? null : async (actor, input, call) => {
      const mcpActor = requireMcpActor(actor);
      const scope = await resolveWriteScope(services, mcpActor);
      return services.uploadCardImageFromBase64(scope, input, {
        observationScope: createBackendObservationScope(
          "backend-api", services.getRequestId(), `mcp/${CARD_IMAGES_TOOL_NAME}`, "POST",
          mcpActor.userId, mcpActor.workspaceId, null, null, null, null, null,
        ),
        signal: call.signal,
        maximumImageBytes: MAX_MCP_CARD_IMAGE_UPLOAD_BYTES,
      });
    },
    attachImage: async (actor, input) => services.attachCardImage(await resolveWriteScope(services, requireMcpActor(actor)), input),
    removeImage: async (actor, input) => services.removeCardImage(await resolveWriteScope(services, requireMcpActor(actor)), input),
    readJob: async (actor, query) => services.getCardImageJobStatus(requireMcpActor(actor), query),
    cancelJob: async (actor, jobId) => services.cancelCardImageJob(requireMcpActor(actor), jobId),
    generation: options.generation
      ? {
        admitJob: async (actor, request) => services.admitCardImageJob(requireMcpActor(actor), request),
        retryJob: async (actor, request) => services.retryFailedCardImageJobItems(requireMcpActor(actor), request),
      }
      : null,
  };
}

/**
 * `none` when the process has no media storage input at all (an MCP server without a storage network
 * or credential), so upload is not listed; `rustfs` when every input the standalone store reads
 * (mediaAssets/storage/config.ts, the same bucket-scoped credential the API uses, never the RustFS root
 * user) is present. Anything in between throws naming the settings only: a half-wired process must stop
 * startup rather than list an upload that fails. Shapes and the secret file are checked at startup by
 * `prepareMcpCardImageStartup`.
 */
export function readMcpCardImageUploadStorage(env: NodeJS.ProcessEnv): "none" | "rustfs" {
  const present = STANDALONE_MEDIA_STORAGE_ENV_NAMES.filter((name) => (env[name]?.trim() ?? "") !== "");
  if (present.length === 0) {
    return "none";
  }
  const missing = STANDALONE_MEDIA_STORAGE_ENV_NAMES.filter((name) => !present.includes(name));
  if (missing.length > 0) {
    throw new Error(`MCP card image uploads need every media storage setting; missing ${missing.join(",")}.`);
  }
  return "rustfs";
}

/** What a standalone MCP server logs at startup; names modes only, never a setting value. */
export function describeMcpCardImageStartup(env: NodeJS.ProcessEnv): Readonly<{
  cardImages: string;
  cardImageUpload: "disabled" | "no_storage" | "rustfs";
}> {
  const mode = readCardImageJobsMode(env, { requireStandalone: true });
  if (!mode.enabled) {
    return { cardImages: "disabled", cardImageUpload: "disabled" };
  }
  return {
    cardImages: mode.generation.status === "available" ? "generating" : `refused:${mode.generation.code}`,
    cardImageUpload: readMcpCardImageUploadStorage(env) === "rustfs" ? "rustfs" : "no_storage",
  };
}

/**
 * Read-only: the tables and functions the MCP actions use (db/migrations/0268_card_image_jobs.sql).
 * Asset list/attach/remove use media and card tables that predate it.
 */
export const MCP_CARD_IMAGE_SCHEMA_PROBE_SQL = `
  SELECT to_regclass('ai.card_image_jobs') IS NOT NULL
     AND to_regclass('ai.card_image_job_items') IS NOT NULL
     AND to_regprocedure('ai.cancel_card_image_job(uuid)') IS NOT NULL
     AND to_regprocedure('ai.retry_failed_card_image_job_items(uuid,boolean)') IS NOT NULL AS ready
`;

export async function assertMcpCardImageSchemaReady(
  query: (sql: string) => Promise<Readonly<{ rows: ReadonlyArray<Readonly<{ ready: boolean }>> }>>,
): Promise<void> {
  let ready: boolean;
  try {
    ready = (await query(MCP_CARD_IMAGE_SCHEMA_PROBE_SQL)).rows[0]?.ready === true;
  } catch (error) {
    throw new Error(`The card image schema probe failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!ready) {
    throw new Error(
      "The card image schema is missing: apply db/migrations/0268_card_image_jobs.sql before enabling NIBOMO_MCP_CARD_IMAGES_ENABLED.",
    );
  }
}

/**
 * Null unless this is an opted-in self-hosted deployment (NIBOMO_DEPLOYMENT=standalone and
 * NIBOMO_MCP_CARD_IMAGES_ENABLED=true): hosted deployments run no card image job consumer, so the flag
 * there lists nothing. Generation is bound only when the deployment declares operator-funded generation,
 * the same declaration that starts the worker loop (aiTools/cardImageJobs/standalone.ts). A malformed
 * value throws.
 */
export function resolveMcpCardImageActions(
  env: NodeJS.ProcessEnv,
  services: McpCardImageServices = DEFAULT_MCP_CARD_IMAGE_SERVICES,
): AgentCardImageActions | null {
  const mode = readCardImageJobsMode(env, { requireStandalone: false });
  if (!mode.enabled || mode.deployment !== "standalone") {
    return null;
  }
  return createMcpCardImageActions(services, {
    generation: mode.generation.status === "available",
    upload: readMcpCardImageUploadStorage(env) === "rustfs",
  });
}

export type McpCardImageStartup = Readonly<{
  cardImages: string;
  cardImageUpload: "disabled" | "no_storage" | "rustfs";
  cardImageQuota: string;
}>;

type SchemaProbeQuery = Parameters<typeof assertMcpCardImageSchemaReady>[0];

async function queryWithDatabasePool(sql: string): ReturnType<SchemaProbeQuery> {
  const { unsafeQuery } = await import("../database/unsafe");
  return unsafeQuery<Readonly<{ ready: boolean }>>(sql, []);
}

/**
 * The startup check every standalone MCP server runs before listening (entrypoints/mcp-node.ts and the
 * combined entrypoints/standalone.ts), so a bad setting refuses startup instead of failing each request:
 * the opt-in and funding declaration, the quota override, the media storage inputs uploads use, and,
 * when enabled, a read-only probe for the card image schema. `providerKeyVisible` is set by a process
 * that also holds the AI provider settings (the combined server): it then refuses an `operator`
 * declaration the worker could not pay for, so no admitted job waits on a worker that never starts.
 * Returns only mode names for the start record.
 */
export async function prepareMcpCardImageStartup(
  options: Readonly<{ providerKeyVisible: boolean; query?: SchemaProbeQuery }>,
): Promise<McpCardImageStartup> {
  const env = process.env;
  const cardImages = describeMcpCardImageStartup(env);
  // Admission bounds a job by the same quota policy the worker's provider boundary enforces.
  const cardImageQuota = describeGeneratedCardImageGenerationQuotaPolicy(readGeneratedCardImageGenerationQuotaPolicy(env));
  if (cardImages.cardImages === "disabled") {
    return { ...cardImages, cardImageQuota };
  }
  if (options.providerKeyVisible) {
    assertCardImageWorkerFundingConsistent(env);
  }
  if (cardImages.cardImageUpload === "rustfs") {
    assertStandaloneMediaStorageConfigured();
  }
  await assertMcpCardImageSchemaReady(options.query ?? queryWithDatabasePool);
  return { ...cardImages, cardImageQuota };
}
