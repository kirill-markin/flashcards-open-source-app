import type { LogRow } from "./cloudwatch.mts";

const mcpTools = new Set([
  "sql_query", "sql_execute", "list_workspaces", "get_guide", "get_usage_limits",
  "next_review_card", "reveal_answer", "submit_review", "upload_media",
]);
const reviewTools = new Set(["next_review_card", "reveal_answer", "submit_review"]);
const topics = new Set([
  "study", "sql_dialect", "card_authoring", "bulk_authoring", "review_flow",
  "card_images", "product_capabilities", "app_help",
]);
const read = new Set(["select", "describe", "show_tables"]);
const write = new Set(["insert", "update", "delete"]);
const resources = new Set(["cards", "decks", "workspace", "review_events"]);
const callerProducts = new Set([
  "ChatGPT", "OpenAI", "Codex", "codex-cli", "Claude", "Claude-User", "Claude-Code",
  "claude-cli", "Cursor", "Gemini", "nibomo-mcp-smoke",
]);

function uuid(value: string | undefined): string | null {
  return value && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value) ? value : null;
}

function integer(value: string | undefined): number | null {
  if (!value) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function flag(value: string | undefined): boolean | null {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return null;
}

function sqlTool(row: LogRow): string {
  const operation = row.statementType;
  if (operation && read.has(operation)) return "sql_query";
  if (operation && write.has(operation)) return "sql_execute";
  return row.sqlDirection ?? "unknown";
}

type Outcome = "success" | "error" | "refused" | "unknown";

function outcome(row: LogRow, sql: LogRow | undefined): Outcome {
  if (row.action === "chat_web_search_failed" || row.action === "generated_card_image_provider_failed") return "error";
  if (row.action === "generated_card_image_provider_complete") return "unknown";
  if (row.action === "mcp_request") {
    if (flag(row.toolExecuted) === false) return "refused";
    const failed = flag(row.toolIsError);
    if (failed !== null) return failed ? "error" : "success";
  }
  if (row.action === "chat_view_file" || row.action === "chat_sandbox_command") {
    if (flag(row.errorClass)) return "error";
    return flag(row.action === "chat_view_file" ? row.mediaType : row.exitCode) ? "success" : "unknown";
  }
  const succeeded = flag(row.succeeded ?? sql?.succeeded);
  return succeeded === null ? "unknown" : succeeded ? "success" : "error";
}

function toolName(row: LogRow): string {
  switch (row.action) {
    case "mcp_request": return row.toolName && mcpTools.has(row.toolName) ? row.toolName : "unknown";
    case "chat_sandbox_sql":
      if (row.kind === "batchStatus") return "sql_batch_status";
      if (row.kind === "query") return "sandbox_sql_query";
      if (row.kind === "execute") return "sandbox_sql_execute";
      return "unknown";
    case "chat_web_search_failed":
      return row.searchTool === "search_web" || row.searchTool === "find_web_images" ? row.searchTool : "unknown";
    case "generated_card_image_provider_outcome_unknown":
    case "generated_card_image_provider_complete":
    case "generated_card_image_provider_failed": return "add_generated_image_to_card";
    case "chat_view_file": return "view_file";
    case "chat_sandbox_command": return "bash";
    default: {
      const tool = sqlTool(row);
      return row.surface === "chat-sandbox" && tool !== "unknown" ? `sandbox_${tool}` : tool;
    }
  }
}

function surfaceOf(row: LogRow) {
  if (row.action === "mcp_request" || row.surface === "mcp") return "mcp";
  if (row.surface === "agent-rest") return "agent_rest";
  if (row.action !== "agent_sql" || row.surface === "chat-tool" || row.surface === "chat-sandbox") return "ai_chat";
  throw new Error(`Unknown SQL surface on ${row.id}`);
}

type Evidence = Readonly<{
  primary: LogRow;
  workerClaim?: LogRow;
  sql?: LogRow;
  restError?: LogRow;
  batch?: Readonly<{ transportRequestId: string | null }>;
}>;

function workspaceOf(primary: LogRow, sql: LogRow | undefined, result: Outcome): string | null {
  if (sql) return uuid(sql.workspaceId);
  if (primary.action === "mcp_request") {
    // SQL and uploads hide their arguments. Only a successful review with intact arguments
    // proves that the handler resolved the explicit workspace or its selected default.
    if (!reviewTools.has(toolName(primary)) || result !== "success" || !flag(primary.validArguments)) return null;
    return uuid(primary.argumentWorkspaceId ?? primary.workspaceId);
  }
  if (primary.action === "chat_sandbox_sql" && primary.kind === "batchStatus" && result === "success") {
    return uuid(primary.workspaceId);
  }
  return flag(primary.explicitWorkspaceId) ? null : uuid(primary.workspaceId);
}

function normalize({ primary, workerClaim, sql, restError, batch }: Evidence) {
  const userId = uuid(primary.userId);
  if (!userId) return null;
  const surface = surfaceOf(primary);
  const tool = restError?.restTool ?? toolName(primary);
  const ambiguous = batch !== undefined && primary.action === "mcp_request";
  const result = ambiguous ? "unknown" : outcome(primary, sql);
  const provider = tool === "add_generated_image_to_card";
  const operation = primary.statementType ?? sql?.statementType;
  const resource = primary.resource ?? sql?.resource;
  const code = ambiguous || provider ? null : primary.toolErrorCode ?? primary.errorCode ?? sql?.errorCode;
  const caller = surface === "ai_chat" ? null : primary.caller ?? sql?.caller ?? null;
  const product = caller?.split(/[\/\s]/, 1)[0];
  const transportRequestId = batch?.transportRequestId ?? uuid(primary.chatRequestId)
    ?? uuid(primary.request) ?? uuid(sql?.request) ?? uuid(restError?.request);
  const record = {
    sourceEventId: primary.id,
    sourceLogGroup: primary.log,
    sourceAction: primary.action,
    sqlSourceEventId: sql?.id ?? null,
    occurredAt: new Date(primary.time).toISOString(),
    userId, workspaceId: workspaceOf(primary, sql, result),
    connectionId: surface === "ai_chat" ? null : uuid(primary.connectionId ?? sql?.connectionId),
    agentToolCallId: uuid(primary.agentToolCallId) ?? uuid(sql?.agentToolCallId),
    transportRequestId,
    surface, tool,
    clientPlatform: surface === "ai_chat" ? primary.clientPlatform ?? sql?.clientPlatform ?? null : null,
    callerSignal: product && callerProducts.has(product) ? product : null,
    outcome: result,
    durationMs: ambiguous || provider ? null : integer(primary.durationMs ?? sql?.durationMs),
    errorCode: code && /^(?:[A-Z][A-Z0-9_]{0,95}|-?\d{1,8})$/.test(code) ? code : null,
    sqlOperation: operation && (operation === "batch" || read.has(operation) || write.has(operation))
      ? operation : primary.action === "agent_sql" || sql !== undefined ? "unknown" : null,
    sqlResource: resource && resources.has(resource) ? resource : null,
    rowCount: integer(primary.rowOrAffectedCount ?? sql?.rowOrAffectedCount),
    guideTopic: tool === "get_guide" && primary.topic && topics.has(primary.topic) ? primary.topic : null,
  } as const;
  return {
    record, caller,
    evidence: {
      runId: uuid(primary.runId ?? workerClaim?.runId),
      sessionWorkspaceId: surface === "ai_chat"
        ? uuid(primary.action === "agent_sql" ? workerClaim?.workspaceId : primary.workspaceId) : null,
      handlerExecuted: flag(primary.toolExecuted),
    },
  };
}

export type ToolHistoryRecord = NonNullable<ReturnType<typeof normalize>>["record"];

export type ToolHistoryEvidence = NonNullable<ReturnType<typeof normalize>>["evidence"];

function isMcpCall(row: LogRow): boolean {
  if (row.method && row.method !== "POST") return false;
  if (flag(row.toolExecuted)) return true;
  if (row.jsonRpcMethod && row.jsonRpcMethod !== "tools/call") return false;
  return Boolean(row.toolName && (mcpTools.has(row.toolName) || row.jsonRpcMethod === "tools/call"
    || flag(row.toolExecuted) === false));
}

function* restCalls(rows: readonly LogRow[]): Generator<Evidence> {
  const executions = rows.filter((row) => row.action === "agent_sql");
  const errors = rows.filter((row) => row.action === "request_error");
  const error = errors[0];
  for (const primary of executions) {
    if (executions.length === 1 && errors.length === 1 && flag(primary.succeeded) === false
      && (error.restTool === "sql_query" || error.restTool === "sql_execute")
      && (!primary.request || !error.request || primary.request === error.request)) {
      yield { primary, restError: error };
    } else {
      yield { primary };
    }
  }
}

function canRepresent(wrapper: LogRow, sql: LogRow): boolean {
  const callId = uuid(wrapper.agentToolCallId);
  const executionId = uuid(sql.agentToolCallId);
  if (callId && executionId && callId !== executionId) return false;
  if (wrapper.action === "chat_sandbox_sql") return true;
  const name = toolName(wrapper);
  if (flag(wrapper.toolExecuted) === false || (name !== "sql_query" && name !== "sql_execute")) return false;
  const direction = sqlTool(sql);
  return direction === "unknown" || direction === name;
}

function conflictingMcpOutcome(wrapper: LogRow, sql: LogRow): boolean {
  if (wrapper.action !== "mcp_request") return false;
  const handler = outcome(wrapper, undefined);
  const executor = outcome(sql, undefined);
  if (handler !== "unknown" && executor !== "unknown" && handler !== executor) return true;
  if (handler === "success" && sql.errorCode || executor === "success" && wrapper.toolErrorCode) return true;
  if (!wrapper.toolErrorCode) return false;
  if (sql.errorCode) return wrapper.toolErrorCode !== sql.errorCode;
  return executor === "error" && wrapper.toolErrorCode !== "REQUEST_FAILED" && wrapper.toolErrorCode !== "INTERNAL_ERROR";
}

function* joinInvocation(rows: readonly LogRow[]): Generator<Evidence> {
  const wrappers = rows.filter((row) => row.action !== "agent_sql");
  const executions = rows.filter((row) => row.action === "agent_sql");
  if (wrappers.length > 1) throw new Error(`Ambiguous wrapper records on ${rows[0].id}`);
  const wrapper = wrappers[0];
  if (!wrapper || !executions.length) {
    for (const primary of rows) yield { primary };
    return;
  }
  for (const sql of executions) {
    if (sql.userId !== wrapper.userId || (sql.request && wrapper.request && sql.request !== wrapper.request)
      || (wrapper.connectionId && sql.connectionId && wrapper.connectionId !== sql.connectionId)) {
      throw new Error(`Conflicting identities on ${wrapper.id} and ${sql.id}`);
    }
  }
  const candidates = executions.filter((sql) => canRepresent(wrapper, sql));
  if (executions.length === 1 && candidates.length === 1 && !conflictingMcpOutcome(wrapper, executions[0])) {
    yield { primary: wrapper, sql: executions[0] };
    return;
  }
  // The last handler started and last handler finished can differ. Keep executor facts
  // and count the named handler separately only when no execution could represent it.
  const batch = { transportRequestId: uuid(wrapper.request) ?? uuid(executions.find((row) => uuid(row.request))?.request) };
  if (candidates.length === 0) yield { primary: wrapper, batch };
  for (const primary of executions) yield { primary, batch };
}

// Batch wrappers carry one outcome per executed handler. Request-level timing and
// arguments cannot be assigned to any individual member.
function* expandBatches(rows: readonly LogRow[]): Generator<LogRow> {
  for (const row of rows) {
    if (row.agentToolCallId && !uuid(row.agentToolCallId)) throw new Error(`Invalid invocation ID on ${row.id}`);
    if (row.action !== "mcp_request" || !row.toolCalls || row.toolCalls === "[]") {
      if (row.action === "mcp_request" && flag(row.toolExecuted) && row.unexecutedToolCount !== undefined
        && !row.agentToolCallId && row.caller !== "nibomo-mcp-smoke/1") {
        throw new Error(`Missing MCP invocation or batch on ${row.id}. Check the Insights projection.`);
      }
      yield row;
      continue;
    }
    let members: unknown;
    try {
      members = JSON.parse(row.toolCalls);
    } catch {
      throw new Error(`Invalid MCP batch JSON on ${row.id}`);
    }
    if (!Array.isArray(members) || !members.length || row.agentToolCallId || !flag(row.toolExecuted)) {
      throw new Error(`Invalid MCP batch on ${row.id}`);
    }
    for (const [index, member] of members.entries()) {
      if (!member || typeof member.toolName !== "string" || typeof member.toolIsError !== "boolean"
        || !(typeof member.agentToolCallId === "string" && uuid(member.agentToolCallId)
          || member.agentToolCallId === null && row.caller === "nibomo-mcp-smoke/1")) {
        throw new Error(`Invalid MCP batch member on ${row.id}`);
      }
      yield {
        ...row, id: `${row.id}/${index}`, agentToolCallId: member.agentToolCallId ?? undefined,
        toolName: member.toolName, toolIsError: String(member.toolIsError),
        toolErrorCode: typeof member.toolErrorCode === "string" ? member.toolErrorCode : undefined,
        durationMs: undefined, validArguments: undefined, topic: undefined,
      };
    }
  }
}

export function* toolCalls(rows: readonly LogRow[], start: number, end: number) {
  const claims = Map.groupBy(
    rows.filter((row) => row.action === "chat_worker_claimed" && uuid(row.invocation)),
    (row) => `${row.log}/${row.invocation}`,
  );
  const groups = new Map<string, LogRow[]>();
  for (const row of expandBatches(rows)) {
    if (row.action === "chat_worker_claimed") continue;
    if (row.action === "agent_sql" && row.surface === "chat-tool") {
      if (row.time < start || row.time >= end) continue;
      const matches = claims.get(`${row.log}/${row.invocation}`);
      const claim = matches?.length === 1 ? matches[0] : undefined;
      const workerClaim = claim && claim.userId === row.userId && uuid(claim.runId) && uuid(claim.workspaceId)
        && (!row.runId || row.runId === claim.runId) ? claim : undefined;
      yield normalize({ primary: row, workerClaim });
      continue;
    }
    if (row.action === "mcp_request" && !isMcpCall(row)) continue;
    if (row.action === "generated_card_image_provider_outcome_unknown"
      || row.action === "chat_view_file" || row.action === "chat_sandbox_command"
      || row.action === "chat_web_search_failed" || row.action === "generated_card_image_provider_complete"
      || row.action === "generated_card_image_provider_failed") {
      if (row.time >= start && row.time < end) yield normalize({ primary: row });
      continue;
    }
    if (!["mcp_request", "agent_sql", "chat_sandbox_sql", "request_error"].includes(row.action)) {
      throw new Error(`Invalid action on ${row.id}`);
    }
    const rest = row.action === "request_error" || row.surface === "agent-rest";
    if (row.action === "mcp_request" && row.caller === "nibomo-mcp-smoke/1" && row.toolCalls && row.toolCalls !== "[]") {
      if (row.time >= start && row.time < end) yield normalize({ primary: row });
      continue;
    }
    const key = row.agentToolCallId
      ? `call/${row.agentToolCallId}`
      : uuid(row.invocation) ?? (rest ? null : uuid(row.request));
    const group = `${row.log}/${rest ? "rest" : "wrapper"}/${key ?? row.id}`;
    const existing = groups.get(group);
    if (existing) existing.push(row);
    else groups.set(group, [row]);
  }
  for (const group of groups.values()) {
    const rest = group[0].action === "request_error" || group[0].surface === "agent-rest";
    for (const evidence of rest ? restCalls(group) : joinInvocation(group)) {
      if (evidence.primary.time >= start && evidence.primary.time < end) yield normalize(evidence);
    }
  }
}
