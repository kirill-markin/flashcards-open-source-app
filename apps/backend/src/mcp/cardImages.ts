import { ensureAgentSyncReplica } from "../agent/syncIdentity";
import {
  attachCardImage,
  listCardImages,
  removeCardImage,
  type CardImageTrustedScope,
} from "../aiTools/cardImageAssets";
import {
  admitCardImageJob,
  cancelCardImageJob,
  getCardImageJobStatus,
  retryFailedCardImageJobItems,
} from "../aiTools/cardImageJobs";
import { readCardImageJobsMode } from "../aiTools/cardImageJobs/standalone";
import type { AgentCardImageActions, CardImageActor } from "../aiTools/toolRegistry/cardImageTools";
import {
  describeGeneratedCardImageGenerationQuotaPolicy,
  readGeneratedCardImageGenerationQuotaPolicy,
} from "../chat/cardImages/generationQuotaPolicy";

/**
 * The MCP binding of `card_images` to the card image asset and job services.
 *
 * The actor is the server's: user and connection from the verified token, the workspace from the
 * access-checked resolution. Writes carry the connection's own sync replica (`ensureAgentSyncReplica`,
 * the actor MCP SQL writes and reviews carry).
 */
export type McpCardImageServices = Readonly<{
  ensureAgentSyncReplica: typeof ensureAgentSyncReplica;
  listCardImages: typeof listCardImages;
  attachCardImage: typeof attachCardImage;
  removeCardImage: typeof removeCardImage;
  admitCardImageJob: typeof admitCardImageJob;
  getCardImageJobStatus: typeof getCardImageJobStatus;
  cancelCardImageJob: typeof cancelCardImageJob;
  retryFailedCardImageJobItems: typeof retryFailedCardImageJobItems;
}>;

export const DEFAULT_MCP_CARD_IMAGE_SERVICES: McpCardImageServices = Object.freeze({
  ensureAgentSyncReplica,
  listCardImages: (scope, input) => listCardImages(scope, input),
  attachCardImage: (scope, input) => attachCardImage(scope, input),
  removeCardImage: (scope, input) => removeCardImage(scope, input),
  admitCardImageJob,
  getCardImageJobStatus,
  cancelCardImageJob,
  retryFailedCardImageJobItems,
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
  options: Readonly<{ generation: boolean }>,
): AgentCardImageActions {
  return {
    listImages: async (actor, input) => {
      const { userId, workspaceId } = requireMcpActor(actor);
      return services.listCardImages({ userId, workspaceId }, input);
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

export function describeMcpCardImageStartup(env: NodeJS.ProcessEnv): string {
  const mode = readCardImageJobsMode(env);
  if (!mode.enabled) {
    return "disabled";
  }
  return mode.generation.status === "available" ? "generating" : `refused:${mode.generation.code}`;
}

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
      "The card image schema is missing: apply db/migrations/0277_card_image_jobs.sql before enabling NIBOMO_MCP_CARD_IMAGES_ENABLED.",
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
  const mode = readCardImageJobsMode(env);
  if (!mode.enabled) {
    return null;
  }
  return createMcpCardImageActions(services, {
    generation: mode.generation.status === "available",
  });
}

export type McpCardImageStartup = Readonly<{
  cardImages: string;
  cardImageQuota: string;
}>;

type SchemaProbeQuery = Parameters<typeof assertMcpCardImageSchemaReady>[0];

async function queryWithDatabasePool(sql: string): ReturnType<SchemaProbeQuery> {
  const { unsafeQuery } = await import("../database/unsafe");
  return unsafeQuery<Readonly<{ ready: boolean }>>(sql, []);
}

export async function prepareMcpCardImageStartup(
  query: SchemaProbeQuery = queryWithDatabasePool,
): Promise<McpCardImageStartup> {
  const env = process.env;
  const cardImages = describeMcpCardImageStartup(env);
  // Admission bounds a job by the same quota policy the worker's provider boundary enforces.
  const cardImageQuota = describeGeneratedCardImageGenerationQuotaPolicy(readGeneratedCardImageGenerationQuotaPolicy(env));
  if (cardImages !== "disabled") {
    await assertMcpCardImageSchemaReady(query);
  }
  return { cardImages, cardImageQuota };
}
