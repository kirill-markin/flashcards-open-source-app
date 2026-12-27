import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

type Json = string | number | boolean | null | Json[] | JsonObject;
type JsonObject = { [key: string]: Json };
const properties = [
  "userId", "workspaceId", "connectionId", "surface", "caller", "method", "jsonRpcMethod",
  "toolName", "toolExecuted", "toolIsError", "toolErrorCode", "durationMs", "succeeded", "errorCode",
  "statementType", "resource", "rowOrAffectedCount", "kind", "chatRequestId", "agentToolCallId", "runId", "unexecutedToolCount",
] as const;
const indicators = ["errorClass", "exitCode", "mediaType", "explicitWorkspaceId"] as const;
type Field = typeof properties[number] | typeof indicators[number]
  | "toolCalls" | "invocation" | "request" | "topic" | "argumentWorkspaceId" | "validArguments" | "searchTool" | "restTool";
export type LogRow = Readonly<Partial<Record<Field, string>>> & {
  readonly sqlDirection?: "sql_query" | "sql_execute";
  readonly clientPlatform?: "ios" | "android" | "web";
  readonly action: string;
  readonly id: string;
  readonly log: string;
  readonly time: number;
};
type Worker = Readonly<{ name: string; since: number }>;
type Window = Readonly<{ start: number; end: number }>;

function object(value: Json, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid AWS ${label}`);
  return value;
}

function array(value: Json, label: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`Invalid AWS ${label}`);
  return value;
}

function required(value: Json | undefined, label: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Missing AWS ${label}`);
  return value;
}

function aws(service: string, operation: string, ...args: string[]): JsonObject {
  const result = spawnSync("aws", [service, operation, ...args, "--output", "json", "--no-cli-pager"], {
    encoding: "utf8", timeout: 90_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, AWS_RETRY_MODE: "standard", AWS_MAX_ATTEMPTS: "4" },
  });
  if (result.status !== 0) {
    // Never echo a CLI response, command arguments, or a query result into diagnostics.
    const reason = result.stderr?.match(/An error occurred \(([\w.-]+)\)/)?.[1] ?? result.error?.name ?? result.status;
    throw new Error(`AWS ${service} ${operation} failed (${reason}). Check CLI access, region and AWS CLI version.`);
  }
  let response: Json;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new Error(`Invalid JSON from AWS ${service} ${operation}`);
  }
  return object(response, operation);
}

export function discoverWorkers(stack: string, account: string): readonly Worker[] {
  if (!/^\d{12}$/.test(account) || aws("sts", "get-caller-identity").Account !== account) {
    throw new Error("AWS account does not match --account");
  }
  const stacks = aws("cloudformation", "describe-stacks", "--stack-name", stack);
  const deployed = object(array(stacks.Stacks, "Stacks")[0], "stack");
  const name = required(deployed.StackName, "StackName");
  const outputs = new Map(array(deployed.Outputs, "Outputs").map((entry) => {
    const output = object(entry, "output");
    return [required(output.OutputKey, "OutputKey"), output.OutputValue];
  }));
  const current = ["BackendFunctionName", "McpFunctionName", "ChatWorkerFunctionName"].map(
    (key) => "/aws/lambda/" + required(outputs.get(key), key),
  );
  const prefix = `/aws/lambda/${name}-`;
  const response = aws("logs", "describe-log-groups", "--log-group-name-prefix", prefix);
  const groups = array(response.logGroups, "logGroups").map((entry) => {
    const group = object(entry, "logGroup");
    const { creationTime, retentionInDays } = group;
    if (typeof creationTime !== "number" || (retentionInDays !== undefined && typeof retentionInDays !== "number")) {
      throw new Error("Missing group creation time or invalid retention");
    }
    const retention = retentionInDays === undefined ? 0 : Date.now() - retentionInDays * 86_400_000;
    return { name: required(group.logGroupName, "logGroupName"), since: Math.max(creationTime, retention) };
  });
  for (const group of current) {
    if (!groups.some((worker) => worker.name === group)) throw new Error(`Missing deployed worker group ${group}`);
  }
  return groups.filter((group) => current.includes(group.name)
    || /^(BackendHandler|McpHandler|ChatRunWorkerHandler|ChatStreamingHandler|ChatLiveHandler)[A-F0-9]+-/.test(group.name.slice(prefix.length)));
}

const resultLimit = 100_000;

function projection({ start, end }: Window): string {
  // Older text-format Lambdas put app fields at the root and the invocation id in @requestId.
  // With JSON logging, requestId belongs to Lambda and only message.requestId belongs to the app.
  const columns = {
    ts: "toMillis(@timestamp)",
    invocation: "if(ispresent(message.action), requestId, @requestId)",
    request: "if(ispresent(message.action), message.requestId, requestId)",
    toolCalls: "jsonStringify(envelope.message.toolCalls)",
    topic: "args.topic",
    argumentWorkspaceId: "args.workspaceId",
    validArguments: 'substr(jsonStringify(args), 0, 1) = "{"',
    searchTool: "coalesce(message.tool, tool)",
    clientPlatform: 'if(coalesce(message.clientPlatform, clientPlatform) in ["ios", "android", "web"], coalesce(message.clientPlatform, clientPlatform), "")',
    rowsOmitted: "coalesce(message.rowsOmitted, rowsOmitted)",
    wrongToolDirection: `if(coalesce(message.dialectReason, dialectReason) = "wrong_tool_for_statement",
      if(coalesce(message.rejectedName, rejectedName) in ["INSERT", "UPDATE", "DELETE"], "sql_query",
      if(coalesce(message.rejectedName, rejectedName) in ["SELECT", "DESCRIBE", "SHOW_TABLES"], "sql_execute", "")), "")`,
    // A large toolCalls array can exhaust field discovery before the following scalar fields.
    ...Object.fromEntries(properties.map((key) => [key, `coalesce(message.${key}, ${key}, envelope.message.${key})`])),
    ...Object.fromEntries(indicators.map((key) => [key, `ispresent(message.${key}) or ispresent(${key})`])),
  };
  return `fields coalesce(message.action, action) as v_action
    | fields coalesce(message.route, message.path, route, path) as endpoint
    | fields if(endpoint in ["/agent/sql/query", "/v1/agent/sql/query"], "sql_query",
        if(endpoint in ["/agent/sql/execute", "/v1/agent/sql/execute"], "sql_execute", "")) as v_restTool
    | filter coalesce(message.domain, domain) = "backend" and
      (v_action in ["agent_sql", "chat_worker_claimed", "chat_sandbox_sql", "chat_sandbox_command", "chat_view_file",
        "generated_card_image_provider_complete", "generated_card_image_provider_failed"]
      or (v_action = "chat_web_search_failed" and coalesce(message.tool, tool) in ["search_web", "find_web_images"])
      or (v_action = "request_error" and coalesce(message.method, method) = "POST" and v_restTool != "")
      or (v_action = "generated_card_image_provider_outcome_unknown" and ispresent(message.agentToolCallId))
      or v_action = "mcp_request")
    | filter toMillis(@timestamp) >= ${start} and toMillis(@timestamp) < ${end}
    | fields jsonParse(@message) as envelope
    | fields jsonParse(coalesce(message.toolCallArguments, toolCallArguments)) as args
    | fields ${Object.entries(columns).map(([key, expr]) => `(${expr}) as v_${key}`).join(", ")}
    | display @log, @logStream, v_action, v_restTool, ${Object.keys(columns).map((key) => `v_${key}`).join(", ")}`;
}

type SourceRow = Readonly<{ pointer: string; key: string; data: Omit<LogRow, "id"> }>;

function parseRow(result: Json, groups: readonly string[], range: Window): SourceRow {
  const fields: Record<string, string> = Object.create(null);
  for (const entry of array(result, "row")) {
    const pair = object(entry, "result field");
    if (typeof pair.value !== "string") throw new Error("Invalid Insights result field value");
    fields[required(pair.field, "field").replace(/^v_/, "")] = pair.value;
  }
  const time = Number(fields.ts);
  const log = required(fields["@log"], "@log").replace(/^\d{12}:/, "");
  if (!groups.includes(log) || !Number.isSafeInteger(time) || time < range.start || time >= range.end) {
    throw new Error("Unexpected Insights log group or timestamp");
  }
  const { "@ptr": pointer, "@logStream": stream, "@log": source,
    rowsOmitted, wrongToolDirection, clientPlatform, ...data } = fields;
  const action = required(data.action, "action");
  const key = JSON.stringify([source, required(stream, "@logStream"), data.invocation, time, action]);
  const sqlDirection = rowsOmitted === "1" || rowsOmitted === "true" ? "sql_execute" : wrongToolDirection;
  return {
    pointer: required(pointer, "@ptr"), key,
    data: {
      ...data, action, time, log,
      sqlDirection: sqlDirection === "sql_execute" || sqlDirection === "sql_query" ? sqlDirection : undefined,
      clientPlatform: clientPlatform === "ios" || clientPlatform === "android" || clientPlatform === "web" ? clientPlatform : undefined,
    },
  };
}

// @ptr changes on replay. Use it only to detect repeated pages within one query.
// Freeze the tie-break fields independently of the projection. Enrichment must not change imported IDs.
const tieFields = [
  "userId", "workspaceId", "connectionId", "surface", "request", "chatRequestId", "agentToolCallId",
  "toolName", "toolExecuted", "toolIsError", "toolErrorCode", "kind", "searchTool", "topic", "argumentWorkspaceId",
  "statementType", "resource", "rowOrAffectedCount", "durationMs", "succeeded", "errorCode", "errorClass", "exitCode", "mediaType",
] as const satisfies readonly Field[];

function identify(rows: SourceRow[]): LogRow[] {
  const ties = new Map<string, number>();
  for (const row of rows) ties.set(row.key, (ties.get(row.key) ?? 0) + 1);
  const ordinals = new Map<string, number>();
  return rows.map(({ key, data }) => {
    let identity = key;
    if ((ties.get(key) ?? 0) > 1) {
      const values = tieFields.map((field) => data[field]);
      if (data.sqlDirection || data.clientPlatform) values.push(data.sqlDirection, data.clientPlatform);
      const detail = JSON.stringify(values);
      const same = key + detail;
      const ordinal = ordinals.get(same) ?? 0;
      ordinals.set(same, ordinal + 1);
      identity = JSON.stringify([key, detail, ordinal]);
    }
    return { ...data, id: createHash("sha256").update(identity).digest("hex") };
  });
}

async function completePage(id: string, token: string | null): Promise<JsonObject> {
  const deadline = Date.now() + 180_000;
  do {
    const page = aws("logs", "get-query-results", "--query-id", id, "--no-paginate",
      ...(token === null ? [] : ["--next-token", token]));
    if (page.status === "Complete") return page;
    if (page.status !== "Scheduled" && page.status !== "Running") {
      throw new Error(`Insights query ${id} ended with status ${page.status}`);
    }
    await sleep(1200);
  } while (Date.now() < deadline);
  throw new Error(`Insights query ${id} still running after 180s. Check its status and narrow the range.`);
}

async function readRows(groups: readonly string[], range: Window): Promise<LogRow[] | null> {
  const query = aws("logs", "start-query", "--log-group-names", ...groups,
    "--start-time", String(Math.floor(range.start / 1000)), "--end-time", String(Math.ceil(range.end / 1000)),
    "--limit", String(resultLimit), "--query-string", projection(range));
  const id = required(query.queryId, "queryId");
  const rows: SourceRow[] = [];
  let page = await completePage(id, null);
  const matched = object(page.statistics, "statistics").recordsMatched;
  if (typeof matched !== "number" || !Number.isSafeInteger(matched) || matched < 0) {
    throw new Error(`Missing match count on Insights query ${id}`);
  }
  if (matched >= resultLimit) return null;
  const tokens = new Set<string>();
  for (;;) {
    for (const row of array(page.results, "results")) rows.push(parseRow(row, groups, range));
    if (page.nextToken === undefined) break;
    const token = required(page.nextToken, "nextToken");
    if (tokens.has(token) || rows.length >= matched) throw new Error(`Invalid pagination on Insights query ${id}`);
    tokens.add(token);
    page = await completePage(id, token);
  }
  if (rows.length !== matched || new Set(rows.map((row) => row.pointer)).size !== matched) {
    throw new Error(`Incomplete Insights query ${id}. Expected ${matched} unique rows, received ${rows.length}.`);
  }
  return identify(rows);
}

// Cover the full chat worker timeout when a claim and its SQL span a window boundary.
const overlapMs = 30 * 60_000;
const windowMs = 14 * 86_400_000;

async function* readWindow(workers: readonly Worker[], start: number, end: number): AsyncGenerator<{
  start: number; end: number; rows: LogRow[];
}> {
  const range = { start: Math.max(0, start - overlapMs), end: Math.min(Date.now(), end + overlapMs) };
  const groups = workers.filter((worker) => worker.since < range.end).map((worker) => worker.name);
  const rows = await readRows(groups, range);
  if (rows !== null) {
    yield { start, end, rows };
    return;
  }
  const middle = Math.floor((start + end) / 2);
  if (middle <= start) throw new Error(`Insights result limit exceeded around ${new Date(start).toISOString()}`);
  yield* readWindow(workers, start, middle);
  yield* readWindow(workers, middle, end);
}

export async function* historyWindows(workers: readonly Worker[], from: number, until: number) {
  const earliest = Math.min(...workers.map((worker) => worker.since));
  for (let start = Math.max(from, earliest); start < until; start += windowMs) {
    yield* readWindow(workers, start, Math.min(start + windowMs, until));
  }
}
