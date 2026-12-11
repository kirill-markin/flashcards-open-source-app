import type { z } from "zod";
import type { BoundAgentReviewSubmit, nextReviewCard, revealAnswer } from "../../agent/reviews";
import type { AiUsageStatus } from "../../aiUsage";
import type { ImageUploadSessionScope } from "../../mediaAssets/imageUploadSessions";
import type { WorkspaceSummaryWithStats } from "../../workspaces";
import type {
  AgentSqlContext,
  AgentSqlExecutionResult,
  AgentSqlSurface,
} from "../agentSql/shared";
import type { UploadMediaOperation, UploadMediaResult } from "./uploadMedia";

/**
 * Which agent surfaces expose a tool. Membership only: a spec never branches on it, it declares
 * where it belongs and each adapter registers the specs that list its own surface.
 */
export type AgentToolSurface = "mcp" | "chat";

/**
 * Runs one SQL statement batch. How an external surface measures its emitted result is bound by
 * that surface when it builds the action, so no spec has to carry it.
 */
export type AgentSqlAction = (
  context: AgentSqlContext,
  sql: string,
) => Promise<AgentSqlExecutionResult>;

/**
 * The backend work a tool handler reaches. Each adapter names every action, which is what keeps the
 * existing injection points intact: the MCP server binds from `McpServerDependencies` and the chat
 * from `OpenAIToolDependencies`, and an action no tool on that surface reaches is bound to
 * `unboundAgentToolAction`. Omitting one is a type error, so a tool added to a surface later cannot
 * quietly call production code around that surface's dependencies and its tests' fakes.
 */
export type AgentToolActions = Readonly<{
  runSqlQuery: AgentSqlAction;
  runSqlExecute: AgentSqlAction;
  listUserWorkspacesWithStatsForSelectedWorkspace: (
    userId: string,
    selectedWorkspaceId: string | null,
  ) => Promise<ReadonlyArray<WorkspaceSummaryWithStats>>;
  nextReviewCard: typeof nextReviewCard;
  revealAnswer: typeof revealAnswer;
  /** Already bound to the surface's own sync replica, which the review write does not choose itself. */
  submitAgentReview: BoundAgentReviewSubmit;
  /**
   * Already bound to the account kind the surface's own credential implies, which a tool cannot read:
   * a limit is resolved per tier and account kind (`apps/backend/src/billing/limits.ts`), and only the
   * surface knows whether a guest or an account is calling it.
   */
  loadAiUsageStatus: (userId: string, now: Date) => Promise<AiUsageStatus>;
  uploadMedia: (
    resolveScope: () => Promise<ImageUploadSessionScope>,
    operation: UploadMediaOperation,
  ) => Promise<UploadMediaResult>;
}>;

/**
 * What a tool handler is given, in terms no surface owns. The result envelope, the output budget,
 * and the telemetry channel differ per surface and stay in the adapters.
 */
export type AgentToolContext = Readonly<{
  userId: string;
  selectedWorkspaceId: string | null;
  connectionId: string;
  /** Best-effort label of the foreign client behind the surface, recorded in SQL telemetry. */
  caller: string | null;
  sqlSurface: AgentSqlSurface;
  resolveWorkspaceId: (explicitWorkspaceId: string | undefined) => Promise<string>;
  actions: AgentToolActions;
}>;

/**
 * The payload each surface wraps in its own result envelope. Facts only: what to do with them lives
 * in the tool descriptions and the `get_guide` topics.
 */
export type AgentToolResult<Data = unknown> = Readonly<{
  data: Data;
}>;

/**
 * `Data` stays open so a surface that reads inside a payload keeps its type through the registry:
 * the chat renders the SQL payload's own fields, while a surface that only forwards the payload
 * into an envelope reads it as `unknown`.
 */
export type AgentToolSpec<Data = unknown> = Readonly<{
  name: string;
  surfaces: ReadonlyArray<AgentToolSurface>;
  description: string;
  /**
   * A strict object, enforced by `defineAgentTool` at module load: an unknown argument is rejected
   * on every surface instead of silently dropped, so a misspelled `workspaceId` cannot run a
   * statement against the selected workspace.
   */
  inputSchema: z.ZodType;
  surfaceInputSchemas?: Readonly<Partial<Record<AgentToolSurface, z.ZodObject>>>;
  execute: (context: AgentToolContext, rawInput: unknown) => Promise<AgentToolResult<Data>>;
}>;
