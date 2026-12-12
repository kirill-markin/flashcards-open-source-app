import { z } from "zod";
import {
  makeAgentReviewCardFilter,
  nextReviewCardSchema,
  revealAnswerSchema,
  submitReviewSchema,
  NEXT_REVIEW_DESCRIPTION,
  REVEAL_ANSWER_DESCRIPTION,
  SUBMIT_REVIEW_DESCRIPTION,
} from "../../agent/reviewContract";
import type { AgentReviewContext } from "../../agent/reviews";
import type { AiUsageStatus } from "../../aiUsage";
import type {
  AgentSqlContext,
  AgentSqlPayload,
  AgentSqlPayloadWithWorkspace,
  AgentSqlSinglePayload,
} from "../agentSql/shared";
import {
  USAGE_LIMITS_TOOL_DESCRIPTION,
  USAGE_LIMITS_TOOL_NAME,
} from "../toolContract/usageToolContract";
import {
  APP_HELP_GUIDE_TOPIC,
  buildWorkspaceReviewUrl,
  CARD_IMAGES_GUIDE_TOPIC,
  GUIDE_BODIES,
  GUIDE_TOPIC_DESCRIPTIONS,
  GUIDE_TOPICS,
  type GuideTopic,
  PRODUCT_CAPABILITIES_GUIDE_TOPIC,
  SQL_EXECUTE_TOOL_DESCRIPTION,
  SQL_EXECUTE_TOOL_NAME,
  SQL_QUERY_TOOL_DESCRIPTION,
  SQL_QUERY_TOOL_NAME,
} from "../toolContract/sqlToolContract";
import type {
  AgentToolContext,
  AgentToolResult,
  AgentToolSpec,
  AgentToolSurface,
} from "./types";
import {
  readUploadMediaOperation,
  uploadMediaSourceArguments,
  UPLOAD_MEDIA_TOOL_NAME,
} from "./uploadMedia";

export const LIST_WORKSPACES_TOOL_NAME = "list_workspaces";
export const GET_GUIDE_TOOL_NAME = "get_guide";
export const NEXT_REVIEW_CARD_TOOL_NAME = "next_review_card";
export const REVEAL_ANSWER_TOOL_NAME = "reveal_answer";
export const SUBMIT_REVIEW_TOOL_NAME = "submit_review";

const workspaceIdStringSchema = z.string().trim().check(z.guid()).toLowerCase();

export const optionalWorkspaceIdArgument = workspaceIdStringSchema
  .optional()
  .describe(
    "Workspace UUID from list_workspaces; omit for the selected default.",
  );

const LIST_WORKSPACES_TOOL_DESCRIPTION =
  "Lists the user's workspaces; isSelected marks the default used when workspaceId is omitted.";

/**
 * `get_guide` is the on-demand home for instructions a client only needs at one
 * moment, so none of this text has to sit in the always-loaded tool metadata.
 * The bodies live next to the contracts they are composed from, in
 * `apps/backend/src/aiTools/toolContract/sqlToolContract.ts`.
 */
const GET_GUIDE_TOOL_DESCRIPTION =
  `Guide topics: study (studying, nothing due), card_authoring (card rules, formatting, links), ${CARD_IMAGES_GUIDE_TOPIC} (${GUIDE_TOPIC_DESCRIPTIONS[CARD_IMAGES_GUIDE_TOPIC]}), bulk_authoring (bulk writes), review_flow (grading), sql_dialect (syntax, limits), ${PRODUCT_CAPABILITIES_GUIDE_TOPIC} (${GUIDE_TOPIC_DESCRIPTIONS[PRODUCT_CAPABILITIES_GUIDE_TOPIC]}), ${APP_HELP_GUIDE_TOPIC} (${GUIDE_TOPIC_DESCRIPTIONS[APP_HELP_GUIDE_TOPIC]}).`;

/**
 * Pins the registry's strictness policy where a spec is declared. A plain `z.object` strips an
 * unknown argument instead of rejecting it, which would let a misspelled `workspaceId` run a
 * statement against the selected workspace, so a spec that declares one fails at module load rather
 * than at the first misdirected write. Zod carries the rule as the object's catchall: `never` for a
 * strict object, absent for a stripping one, `unknown` for a loose one.
 */
function requireStrictObjectInputSchema(toolName: string, inputSchema: z.ZodType): void {
  const catchall = inputSchema instanceof z.ZodObject ? inputSchema._zod.def.catchall : undefined;
  if (catchall === undefined || catchall._zod.def.type !== "never") {
    throw new Error(
      `Tool ${toolName} must declare its input schema as a strict object so an unknown argument is rejected instead of silently dropped.`,
    );
  }
}

/**
 * Binds a spec's typed handler to the erased `execute` the registry array carries, and parses the
 * raw arguments with the spec's own schema on the way in. Both surfaces also parse before they
 * reach a spec, MCP inside the SDK's input validation and the chat to echo back the trimmed
 * statement its result envelope carries, so this parse is the shared floor under them rather than
 * the only one.
 */
function defineAgentTool<Schema extends z.ZodType, Data>(
  definition: Readonly<{
    name: string;
    surfaces: ReadonlyArray<AgentToolSurface>;
    description: string;
    inputSchema: Schema;
    surfaceInputSchemas?: AgentToolSpec["surfaceInputSchemas"];
    execute: (context: AgentToolContext, input: z.output<Schema>) => Promise<AgentToolResult<Data>>;
  }>,
): AgentToolSpec<Data> {
  requireStrictObjectInputSchema(definition.name, definition.inputSchema);
  for (const schema of Object.values(definition.surfaceInputSchemas ?? {})) {
    requireStrictObjectInputSchema(definition.name, schema);
  }

  return {
    name: definition.name,
    surfaces: definition.surfaces,
    description: definition.description,
    inputSchema: definition.inputSchema,
    surfaceInputSchemas: definition.surfaceInputSchemas,
    execute: async (context, rawInput) =>
      definition.execute(context, definition.inputSchema.parse(rawInput)),
  };
}

export function getAgentToolInputSchema(spec: AgentToolSpec, surface: AgentToolSurface): z.ZodType {
  return spec.surfaceInputSchemas?.[surface] ?? spec.inputSchema;
}

function buildAgentSqlContext(context: AgentToolContext, workspaceId: string): AgentSqlContext {
  return {
    userId: context.userId,
    workspaceId,
    selectedWorkspaceId: context.selectedWorkspaceId,
    connectionId: context.connectionId,
    surface: context.sqlSurface,
    caller: context.caller,
  };
}

function buildReviewActor(context: AgentToolContext, workspaceId: string): AgentReviewContext {
  return { userId: context.userId, workspaceId, connectionId: context.connectionId };
}

function hasInsertedCards(data: AgentSqlPayload): boolean {
  const statements: ReadonlyArray<AgentSqlSinglePayload> = data.statementType === "batch"
    ? data.statements
    : [data];
  return statements.some((statement) =>
    statement.statementType === "insert" && statement.resource === "cards" && statement.affectedCount > 0);
}

/**
 * What a SQL tool returns for an executed payload. Exported so a surface that budgets its emitted
 * result measures exactly this payload rather than the one before it.
 */
export function buildAgentSqlToolPayload(
  data: AgentSqlPayload,
  workspaceId: string,
): AgentSqlPayloadWithWorkspace {
  const reviewUrl = hasInsertedCards(data) ? buildWorkspaceReviewUrl(workspaceId) : null;
  return reviewUrl === null ? { ...data, workspaceId } : { ...data, workspaceId, reviewUrl };
}

/**
 * Both SQL input schemas are exported because the chat parses with them too: its result envelope
 * echoes the trimmed statement, and whether a write invalidates the open workspace depends on the
 * workspaceId it targeted.
 */
export const SQL_QUERY_TOOL_INPUT_SCHEMA = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .describe(
      "One or more semicolon-separated read statements.",
    ),
  workspaceId: optionalWorkspaceIdArgument,
});

export const SQL_QUERY_TOOL_SPEC = defineAgentTool({
  name: SQL_QUERY_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: SQL_QUERY_TOOL_DESCRIPTION,
  inputSchema: SQL_QUERY_TOOL_INPUT_SCHEMA,
  execute: async (context, input): Promise<AgentToolResult<AgentSqlPayloadWithWorkspace>> => {
    const workspaceId = await context.resolveWorkspaceId(input.workspaceId);
    const result = await context.actions.runSqlQuery(
      buildAgentSqlContext(context, workspaceId),
      input.sql,
    );
    return { data: buildAgentSqlToolPayload(result.data, workspaceId) };
  },
});

export const SQL_EXECUTE_TOOL_INPUT_SCHEMA = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .describe(
      "One or more semicolon-separated write statements.",
    ),
  workspaceId: optionalWorkspaceIdArgument,
});

export const SQL_EXECUTE_TOOL_SPEC = defineAgentTool({
  name: SQL_EXECUTE_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: SQL_EXECUTE_TOOL_DESCRIPTION,
  inputSchema: SQL_EXECUTE_TOOL_INPUT_SCHEMA,
  execute: async (context, input): Promise<AgentToolResult<AgentSqlPayloadWithWorkspace>> => {
    const workspaceId = await context.resolveWorkspaceId(input.workspaceId);
    const result = await context.actions.runSqlExecute(
      buildAgentSqlContext(context, workspaceId),
      input.sql,
    );
    return { data: buildAgentSqlToolPayload(result.data, workspaceId) };
  },
});

const uploadMediaInputSchema = z.strictObject({
  workspaceId: optionalWorkspaceIdArgument.meta({ pattern: undefined }),
  ...uploadMediaSourceArguments,
});

export const UPLOAD_MEDIA_SPEC = defineAgentTool({
  name: UPLOAD_MEDIA_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: `Save a JPEG, PNG or WebP as reusable card media. Provide exactly one source or upload phase. Read get_guide(${CARD_IMAGES_GUIDE_TOPIC}) for upload and card editing steps.`,
  inputSchema: uploadMediaInputSchema,
  surfaceInputSchemas: {
    mcp: uploadMediaInputSchema.omit({ attachmentPath: true }),
    chat: uploadMediaInputSchema.pick({ workspaceId: true, url: true, attachmentPath: true }),
  },
  execute: async (context, input) => {
    const operation = readUploadMediaOperation(input);
    const data = await context.actions.uploadMedia(async () => ({
      userId: context.userId,
      workspaceId: await context.resolveWorkspaceId(input.workspaceId),
      connectionId: context.connectionId,
    }), operation);
    return { data };
  },
});

/**
 * `isSelected` marks the surface's selected default workspace, which on the chat is the workspace
 * its session is bound to.
 */
export const LIST_WORKSPACES_TOOL_SPEC = defineAgentTool({
  name: LIST_WORKSPACES_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: LIST_WORKSPACES_TOOL_DESCRIPTION,
  inputSchema: z.strictObject({}),
  execute: async (context): Promise<AgentToolResult> => {
    const workspaces = await context.actions.listUserWorkspacesWithStatsForSelectedWorkspace(
      context.userId,
      context.selectedWorkspaceId,
    );
    return { data: { workspaces } };
  },
});

/**
 * The guide payload, typed so the surface that renders its fields keeps them through the registry.
 */
export type AgentGuidePayload = Readonly<{
  topic: GuideTopic;
  guide: string;
}>;

/**
 * Served on both surfaces from one definition, so a topic added here reaches the in-app chat and
 * MCP together. It reaches no action: a guide is static text composed at module load.
 */
export const GET_GUIDE_TOOL_SPEC = defineAgentTool({
  name: GET_GUIDE_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: GET_GUIDE_TOOL_DESCRIPTION,
  inputSchema: z.strictObject({
    topic: z.enum(GUIDE_TOPICS),
  }),
  execute: async (_context, input): Promise<AgentToolResult<AgentGuidePayload>> => ({
    data: { topic: input.topic, guide: GUIDE_BODIES[input.topic] },
  }),
});

/**
 * What a surface reads out of a review payload: which workspace the call resolved. The chat needs it
 * to decide whether a submitted review landed in the workspace the user has open; nothing else
 * inside these payloads is read through the registry.
 */
export type AgentReviewPayload = Readonly<{ workspaceId: string }>;

export const NEXT_REVIEW_CARD_TOOL_SPEC = defineAgentTool({
  name: NEXT_REVIEW_CARD_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: NEXT_REVIEW_DESCRIPTION,
  inputSchema: nextReviewCardSchema,
  execute: async (context, input): Promise<AgentToolResult<AgentReviewPayload>> => {
    const workspaceId = await context.resolveWorkspaceId(input.workspaceId);
    const result = await context.actions.nextReviewCard(
      buildReviewActor(context, workspaceId),
      makeAgentReviewCardFilter(input),
    );
    return { data: result };
  },
});

export const REVEAL_ANSWER_TOOL_SPEC = defineAgentTool({
  name: REVEAL_ANSWER_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: REVEAL_ANSWER_DESCRIPTION,
  inputSchema: revealAnswerSchema,
  execute: async (context, input): Promise<AgentToolResult<AgentReviewPayload>> => {
    const workspaceId = await context.resolveWorkspaceId(input.workspaceId);
    const result = await context.actions.revealAnswer(
      buildReviewActor(context, workspaceId),
      input.cardId,
    );
    return { data: result };
  },
});

export const SUBMIT_REVIEW_TOOL_SPEC = defineAgentTool({
  name: SUBMIT_REVIEW_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: SUBMIT_REVIEW_DESCRIPTION,
  inputSchema: submitReviewSchema,
  execute: async (context, input): Promise<AgentToolResult<AgentReviewPayload>> => {
    const workspaceId = await context.resolveWorkspaceId(input.workspaceId);
    const result = await context.actions.submitAgentReview(
      buildReviewActor(context, workspaceId),
      input,
    );
    return { data: result };
  },
});

/**
 * Account-scoped on purpose: an allowance belongs to the person rather than to one of their
 * workspaces, so it takes no `workspaceId` and resolves no workspace, as `list_workspaces` and
 * `get_guide` also do. What is particular to this spec is that its answer depends on the caller's
 * account kind, which is why the surface binds `loadAiUsageStatus` with that kind instead of this
 * handler reading one.
 *
 * It and the app-facing `GET /me/ai-usage`, which serves the same payload, are the only places a caller
 * can learn its consumption. The entitlement reaches clients in the sync pull response, but without the
 * month's spend, so that the published object does not change after every AI call
 * (docs/premium-entitlements.md, "What a client receives"). The tier, the limit and the window are read
 * through `loadAiUsageStatus`, never re-derived here.
 */
export const GET_USAGE_LIMITS_TOOL_SPEC = defineAgentTool({
  name: USAGE_LIMITS_TOOL_NAME,
  surfaces: ["mcp", "chat"],
  description: USAGE_LIMITS_TOOL_DESCRIPTION,
  inputSchema: z.strictObject({}),
  execute: async (context): Promise<AgentToolResult<AiUsageStatus>> => ({
    data: await context.actions.loadAiUsageStatus(context.userId, new Date()),
  }),
});

/**
 * Every agent tool this backend exposes, on every surface.
 *
 * A spec carries what both surfaces need to expose and run a tool. What differs per surface stays
 * in the adapters: MCP titles, annotations and `_meta` hints in `apps/backend/src/mcp/server.ts`,
 * the OpenAI function-tool JSON and the tool-output budget in
 * `apps/backend/src/chat/openai/tools/tools.ts`.
 */
export const AGENT_TOOL_SPECS: ReadonlyArray<AgentToolSpec> = Object.freeze([
  SQL_QUERY_TOOL_SPEC,
  SQL_EXECUTE_TOOL_SPEC,
  LIST_WORKSPACES_TOOL_SPEC,
  GET_GUIDE_TOOL_SPEC,
  NEXT_REVIEW_CARD_TOOL_SPEC,
  REVEAL_ANSWER_TOOL_SPEC,
  SUBMIT_REVIEW_TOOL_SPEC,
  GET_USAGE_LIMITS_TOOL_SPEC,
  UPLOAD_MEDIA_SPEC,
]);

export function listAgentToolSpecsForSurface(
  surface: AgentToolSurface,
): ReadonlyArray<AgentToolSpec> {
  return AGENT_TOOL_SPECS.filter((spec) => spec.surfaces.includes(surface));
}

export function findAgentToolSpecForSurface(
  surface: AgentToolSurface,
  toolName: string,
): AgentToolSpec | null {
  return AGENT_TOOL_SPECS.find(
    (spec) => spec.name === toolName && spec.surfaces.includes(surface),
  ) ?? null;
}
