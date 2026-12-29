import { AsyncLocalStorage } from "node:async_hooks";
import type { productAnalyticsEventCatalog, SqlBatchCountKey } from "../catalog";
import type { createToolAnalyticsQueue } from "./postCommitBudget";
import type { ServerDerivedProductAnalyticsEvent } from "./serverEvents";

type ToolProperties = typeof productAnalyticsEventCatalog.agent_tool_called.properties;
export type AgentToolSql = Readonly<{
  operation: ToolProperties["sql_operation"]["values"][number] | null;
  resource: ToolProperties["sql_resource"]["values"][number] | null;
  rowCount: number | null;
  batchCounts?: Readonly<Partial<Record<SqlBatchCountKey, number>>>;
}>;

export type ToolBatch = {
  enqueue: ReturnType<typeof createToolAnalyticsQueue>;
  events: Array<ServerDerivedProductAnalyticsEvent>;
  closed: boolean;
};

export type CallContext = {
  batch: ToolBatch;
  guestSessionId: string | null;
  requestId: string;
  workspaceId: string | null;
  sql: AgentToolSql | null;
  sqlErrorCode: string | null;
};

export const calls = new AsyncLocalStorage<CallContext>();

export function getAgentToolCallId(): string | null {
  return calls.getStore()?.requestId ?? null;
}
