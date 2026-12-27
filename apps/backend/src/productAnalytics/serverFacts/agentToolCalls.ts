import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { HttpError } from "../../shared/errors";
import {
  agentToolNames,
  findProductAnalyticsEventDefinition,
  productAnalyticsEventCatalog,
  productAnalyticsUuidPattern,
  type ProductAnalyticsClientReportablePlatform,
} from "../catalog";
import { analyticsWriteAllowanceMs, type ServerProductAnalyticsEventRow } from "../writer";
import { createToolAnalyticsQueue, type PostCommitAnalyticsBudget } from "./postCommitBudget";
import {
  createServerDerivedProductAnalyticsRow,
  deriveServerDerivedProductAnalyticsEventId,
  emitServerDerivedProductAnalyticsEvents,
  type ServerDerivedProductAnalyticsEvent,
} from "./serverEvents";

const properties = productAnalyticsEventCatalog.agent_tool_called.properties;
export type AgentToolName = (typeof agentToolNames)[number];
export type AgentToolOutcome = (typeof properties.outcome.values)[number];
export type AgentToolSql = Readonly<{
  operation: (typeof properties.sql_operation.values)[number] | null;
  resource: (typeof properties.sql_resource.values)[number] | null;
  rowCount: number | null;
}>;

type AgentToolMetadata = Readonly<{
  userId: string;
  workspaceId: string | null;
  tool: AgentToolName;
  client: (typeof properties.client.values)[number];
  transportRequestId?: string | null;
  guideTopic?: string | null;
}> & (
  | Readonly<{
    surface: "mcp" | "agent_rest";
    connectionId: string | null;
    plugin?: (typeof properties.plugin.values)[number] | null;
  }>
  | Readonly<{
    surface: "ai_chat";
    platform: ProductAnalyticsClientReportablePlatform | null;
  }>
);

export type AgentToolCall = AgentToolMetadata & (
  | Readonly<{ surface: "ai_chat"; guestSessionId: string | null }>
  | Readonly<{ surface: "mcp" | "agent_rest" }>
);

export type AgentToolResult = Readonly<{
  outcome: AgentToolOutcome;
  errorCode?: string | null;
}>;

export type AgentToolFact = AgentToolMetadata & AgentToolResult & Readonly<{
  occurredAt: Date;
  requestId: string | null;
  durationMs: number | null;
  sql?: AgentToolSql | null;
}>;

type ToolBatch = {
  enqueue: ReturnType<typeof createToolAnalyticsQueue>;
  events: Array<ServerDerivedProductAnalyticsEvent>;
  closed: boolean;
};

type CallContext = {
  batch: ToolBatch;
  guestSessionId: string | null;
  requestId: string;
  workspaceId: string | null;
  sql: AgentToolSql | null;
  sqlErrorCode: string | null;
};

const calls = new AsyncLocalStorage<CallContext>();
const batches = new AsyncLocalStorage<ToolBatch>();
// The legacy MCP SDK accepts up to 100 messages in one transport request.
const maxToolEventsPerBatch = 100;

function warnDroppedToolEvents(
  reason: "batch_closed" | "batch_full" | "budget_exhausted",
  eventCount: number,
): void {
  console.warn({ domain: "backend", action: "product_analytics_tool_events_dropped", reason, eventCount });
}

/** Await all tool responses in dispatch. MCP passes its absolute deadline with the response margin already deducted. */
export async function runWithAgentToolCallBatch<Result>(
  deadlineAtMs: number | null,
  dispatch: () => Promise<Result>,
): Promise<Result> {
  const batch: ToolBatch = {
    enqueue: createToolAnalyticsQueue(deadlineAtMs, analyticsWriteAllowanceMs),
    events: [],
    closed: false,
  };
  try {
    return await batches.run(batch, dispatch);
  } finally {
    batch.closed = true;
    if (batch.events.length > 0) {
      await batch.enqueue(async (budget) => {
        if (budget.hasTimeForAnotherOperation()) {
          await emitServerDerivedProductAnalyticsEvents(batch.events, budget.transportDeadlineAtMs);
        } else {
          warnDroppedToolEvents("budget_exhausted", batch.events.length);
        }
      });
    }
  }
}

/** Parallel tools share one analytics connection at a time, after releasing their product connections. */
export async function drainAgentToolEffects(
  budget: PostCommitAnalyticsBudget,
  drain: (sharedBudget: PostCommitAnalyticsBudget) => Promise<void>,
): Promise<void> {
  const batch = calls.getStore()?.batch;
  if (batch === undefined) {
    return drain(budget);
  }
  return batch.enqueue(drain);
}

export type AgentToolEffect = Readonly<{ requestId: string; guestSessionId: string | null }>;

export function getAgentToolEffect(): AgentToolEffect | null {
  const call = calls.getStore();
  return call === undefined ? null : { requestId: call.requestId, guestSessionId: call.guestSessionId };
}

export function readAgentToolName(name: string): AgentToolName {
  return agentToolNames.find((tool) => tool === name) ?? "unknown";
}

export function getAgentToolCallId(): string | null {
  return calls.getStore()?.requestId ?? null;
}

/** Record the workspace only after access resolution, including cross-workspace calls. */
export function setAgentToolWorkspaceId(workspaceId: string): void {
  const call = calls.getStore();
  if (call !== undefined) {
    call.workspaceId = workspaceId;
  }
}

export function recordAgentToolSql(
  workspaceId: string,
  sql: AgentToolSql | null,
  errorCode: string | null,
): void {
  const call = calls.getStore();
  if (call !== undefined) {
    call.workspaceId = workspaceId;
    call.sql = sql;
    call.sqlErrorCode = errorCode;
  }
}

function createAgentToolEvent(
  fact: AgentToolFact,
  key: ReadonlyArray<string>,
): ServerDerivedProductAnalyticsEvent {
  const eventName = fact.surface === "mcp" ? "mcp_tool_called" : "agent_tool_called";
  const connectionId = fact.surface === "ai_chat" ? null : fact.connectionId;
  const guideTopic = fact.tool === "get_guide"
    ? properties.guide_topic.values.find((topic) => topic === fact.guideTopic)
    : undefined;
  return {
    eventId: deriveServerDerivedProductAnalyticsEventId(eventName, key),
    eventName,
    requestId: fact.requestId,
    occurredAt: fact.occurredAt,
    serverReceivedAt: fact.occurredAt,
    userId: fact.userId,
    subjectUserId: fact.userId,
    guestSessionId: null,
    workspaceId: fact.workspaceId,
    anonymousId: null,
    platform: fact.surface === "ai_chat" ? fact.platform : "agent",
    osName: null,
    deviceType: null,
    properties: {
      surface: fact.surface,
      tool: fact.tool,
      client: fact.client,
      outcome: fact.outcome,
      ...(fact.surface !== "ai_chat" && fact.plugin != null && { plugin: fact.plugin }),
      ...(connectionId !== null && productAnalyticsUuidPattern.test(connectionId) && { connection_id: connectionId }),
      ...(fact.transportRequestId != null && productAnalyticsUuidPattern.test(fact.transportRequestId)
        && { transport_request_id: fact.transportRequestId }),
      ...(fact.durationMs !== null && { duration_ms: fact.durationMs }),
      ...(fact.errorCode != null && properties.error_code.pattern.test(fact.errorCode) && { error_code: fact.errorCode }),
      ...(fact.sql?.operation != null && { sql_operation: fact.sql.operation }),
      ...(fact.sql?.resource != null && { sql_resource: fact.sql.resource }),
      ...(fact.sql?.rowCount != null && { row_count: fact.sql.rowCount }),
      ...(guideTopic !== undefined && { guide_topic: guideTopic }),
    },
    details: null,
  };
}

/** A log ID identifies a historical observation, never an inferred link to a product write. */
export function createAgentToolBackfillRow(
  fact: AgentToolFact & Readonly<{ sourceEventId: string; backfillId: string }>,
): ServerProductAnalyticsEventRow {
  if (fact.requestId !== null && !productAnalyticsUuidPattern.test(fact.requestId)) {
    throw new Error("A historical tool link requires an exact internal call UUID.");
  }
  if (!fact.sourceEventId.trim() || !Number.isFinite(fact.occurredAt.getTime())) {
    throw new Error("A historical tool fact requires a source event ID and occurrence time.");
  }
  const event = createAgentToolEvent(fact, fact.requestId === null
    ? ["backfill", fact.surface, fact.sourceEventId]
    : [fact.requestId]);
  const definition = findProductAnalyticsEventDefinition(event.eventName);
  if (definition === null || definition.parseProperties(event.properties, null, event.platform) === null) {
    throw new Error("Historical tool properties do not match the product analytics catalog.");
  }
  return {
    ...createServerDerivedProductAnalyticsRow(event),
    origin: "backfill",
    trustLevel: "backfill_derived",
    backfillId: fact.backfillId,
  };
}

/**
 * Wrap one dispatched tool, inside transport batching. The adapter knows when a resolved
 * response represents an error or refusal. SQL completion alone cannot establish that.
 */
export async function runWithAgentToolCall<Result>(
  input: AgentToolCall,
  execute: (requestId: string) => Promise<AgentToolResult & Readonly<{ result: Result }>>,
): Promise<Result> {
  const batch = batches.getStore();
  if (batch === undefined) {
    return runWithAgentToolCallBatch(null, () => runWithAgentToolCall(input, execute));
  }
  const call: CallContext = {
    batch,
    guestSessionId: input.surface === "ai_chat" ? input.guestSessionId : null,
    requestId: randomUUID(),
    workspaceId: input.workspaceId,
    sql: null,
    sqlErrorCode: null,
  };
  const occurredAt = new Date();
  const start = performance.now();
  let outcome: AgentToolOutcome = "error";
  let errorCode: string | null = null;
  try {
    const response = await calls.run(call, () => execute(call.requestId));
    outcome = response.outcome;
    errorCode = response.errorCode ?? null;
    return response.result;
  } catch (error) {
    errorCode = error instanceof HttpError ? error.code : null;
    throw error;
  } finally {
    if (batch.closed || batch.events.length >= maxToolEventsPerBatch) {
      warnDroppedToolEvents(batch.closed ? "batch_closed" : "batch_full", 1);
    } else {
      const event = createAgentToolEvent({
        ...input,
        workspaceId: call.workspaceId,
        requestId: call.requestId,
        occurredAt,
        durationMs: Math.round(performance.now() - start),
        outcome,
        errorCode: outcome === "success" ? null : errorCode ?? call.sqlErrorCode,
        sql: call.sql,
      }, [call.requestId]);
      batch.events.push({ ...event, guestSessionId: call.guestSessionId });
    }
  }
}
