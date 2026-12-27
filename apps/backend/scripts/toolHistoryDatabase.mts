import pg from "pg";
import { lockAccountLifecyclesInExecutor } from "../src/auth/userIdentities.ts";
import {
  applyUserDatabaseScopeInExecutor, applyWorkspaceDatabaseScopeInExecutor, type DatabaseExecutor,
} from "../src/database/index.ts";
import {
  classifyRegisteredAgentClient, resolveAgentClient, type AgentClient,
} from "../src/productAnalytics/agentClient.ts";
import { productAnalyticsEventCatalog } from "../src/productAnalytics/catalog.ts";
import { createAgentToolBackfillRow, readAgentToolName } from "../src/productAnalytics/serverFacts/agentToolCalls.ts";
import { deriveServerDerivedProductAnalyticsEventId } from "../src/productAnalytics/serverFacts/serverEvents.ts";
import type { ToolHistoryRecord } from "../../../scripts/analytics/tool-history.mts";

export type Observation = Readonly<{
  record: ToolHistoryRecord;
  client: AgentClient;
  runId: string | null;
  sessionWorkspaceId: string | null;
}>;

export type Mode = "dry-run" | "apply";
type Fact = ReturnType<typeof createAgentToolBackfillRow>;
type Owner = Readonly<{
  deleted: boolean;
  retired: boolean;
  guest_link: boolean;
  guest_history: boolean;
  signed_since: Date | null;
}>;

export function database(connectionString: string): pg.Client {
  return new pg.Client({
    connectionString, application_name: "tool-history", connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000, lock_timeout: 2_000, options: "-c transaction_timeout=30000",
  });
}

export async function checkTarget(client: pg.Client, cutoff: Date, backfillId: string): Promise<void> {
  const { rows: [target] } = await client.query<{ role: string; overlap: boolean; other_import: boolean }>(
    `SELECT current_user AS role,
       EXISTS (SELECT FROM analytics.product_events
         WHERE event_name IN ('agent_tool_called', 'mcp_tool_called') AND origin = 'server'
           AND occurred_at < $1) AS overlap,
       EXISTS (SELECT FROM analytics.product_events
         WHERE event_name IN ('agent_tool_called', 'mcp_tool_called') AND origin = 'backfill'
           AND (backfill_id <> $2 OR occurred_at >= $1)) AS other_import`,
    [cutoff, backfillId],
  );
  if (target.role !== "backend_app") throw new Error("Connect as backend_app.");
  if (target.overlap) throw new Error("Live tool events precede --cutoff. Verify all deployment times.");
  if (target.other_import) throw new Error("Existing tool import has different bounds or identity. Check the original arguments.");
}

function executor(client: pg.Client): DatabaseExecutor {
  return { query: (text, params) => client.query(text, [...params]) };
}

async function readOwner(client: pg.Client, userId: string, mode: Mode): Promise<Owner> {
  // Read committed takes a fresh snapshot after waiting for deletion or retirement.
  if (mode === "apply") await lockAccountLifecyclesInExecutor(executor(client), [userId]);
  const { rows: [owner] } = await client.query<Owner>(
    `SELECT EXISTS (SELECT FROM auth.deleted_accounts
         WHERE user_id_sha256 = encode(sha256(convert_to($1, 'UTF8')), 'hex')) AS deleted,
       auth.canonical_account_id($1) <> $1 AS retired,
       EXISTS (SELECT FROM auth.guest_upgrade_history WHERE source_guest_user_id = $1)
         OR EXISTS (SELECT FROM analytics.identity_links WHERE anonymous_id = $1::text::uuid
           AND source = 'server_derived' AND user_id <> $1::text::uuid) AS guest_link,
       EXISTS (SELECT FROM auth.guest_sessions WHERE user_id = $1) AS guest_history,
       (SELECT min(created_at) FROM auth.user_identities
         WHERE provider_type = 'cognito' AND user_id = $1 AND original_client_user_id = $1) AS signed_since`,
    [userId],
  );
  return owner;
}

type SignedChatRun = Readonly<{ run_id: string; client_platform: ToolHistoryRecord["clientPlatform"] }>;

async function signedChatCalls(
  client: pg.Client, batch: readonly Observation[],
): Promise<ReadonlyMap<Observation, SignedChatRun>> {
  const verified = new Map<Observation, SignedChatRun>();
  const byWorkspace = Map.groupBy(
    batch.filter(({ record, runId }) => record.surface === "ai_chat" && runId !== null),
    ({ sessionWorkspaceId }) => sessionWorkspaceId,
  );
  for (const [workspaceId, calls] of byWorkspace) {
    if (!workspaceId) continue;
    await applyWorkspaceDatabaseScopeInExecutor(executor(client), { userId: batch[0].record.userId, workspaceId });
    const { rows } = await client.query<SignedChatRun>(
      `SELECT run_id, client_platform FROM ai.chat_runs
       WHERE run_id = ANY($1::uuid[]) AND initiating_auth_is_signed_in AND initiating_guest_session_id IS NULL`,
      [calls.map(({ runId }) => runId)],
    );
    const runs = new Map(rows.map((run) => [run.run_id, run]));
    for (const call of calls) {
      const run = call.runId && runs.get(call.runId.toLowerCase());
      if (run) verified.set(call, run);
    }
  }
  return verified;
}

async function needsChatProof(client: pg.Client, owner: Owner, batch: readonly Observation[]): Promise<boolean> {
  if (!batch.some(({ record }) => record.surface === "ai_chat")) return false;
  if (owner.guest_history) return true;
  // A retired profile's guest credential can still be presented under the surviving account.
  const result = await client.query(
    "SELECT FROM auth.guest_sessions WHERE user_id = ANY(auth.account_retirement_aliases()) LIMIT 1",
  );
  return result.rowCount === 1;
}

type SmokeKey = Readonly<{ connection_id: string; surface: "agent_rest" | "mcp" }>;

async function smokeKeySurfaces(
  client: pg.Client, batch: readonly Observation[],
): Promise<ReadonlyMap<string, SmokeKey["surface"]>> {
  const ids = batch.flatMap(({ record }) => record.connectionId ? [record.connectionId] : []);
  if (!ids.length) return new Map();
  const { rows } = await client.query<SmokeKey>(
    `SELECT key.connection_id, smoke.surface FROM auth.agent_api_keys AS key
     JOIN org.user_settings AS owner ON owner.user_id = key.user_id
     JOIN (VALUES ('agent_rest', 'E2E agent api '), ('mcp', 'E2E mcp ')) AS smoke(surface, prefix)
       ON starts_with(key.label, smoke.prefix)
     WHERE key.user_id = security.current_user_id() AND key.connection_id = ANY($1::uuid[])
       AND lower(btrim(owner.email)) = 'google-review@example.com'`,
    [ids],
  );
  return new Map(rows.map(({ connection_id, surface }) => [connection_id, surface]));
}

type Registration = Readonly<{ client: AgentClient; created: Date }>;

async function registeredClients(
  client: pg.Client, batch: readonly Observation[],
): Promise<ReadonlyMap<string, Registration>> {
  const ids = batch.flatMap(({ record }) => record.surface === "mcp" && record.connectionId ? [record.connectionId] : []);
  if (!ids.length) return new Map<string, Registration>();
  const { rows } = await client.query<{ connection_id: string; label: string; created_at: Date }>(
    `SELECT connection_id, label, created_at FROM auth.oauth_connections AS oauth
     WHERE connection_id = ANY($1::uuid[]) AND user_id = security.current_user_id()
       AND NOT EXISTS (SELECT FROM auth.agent_api_keys AS key WHERE key.connection_id = oauth.connection_id)`,
    [ids],
  );
  return new Map(rows.map((row) => [row.connection_id, {
    client: classifyRegisteredAgentClient(row.label), created: row.created_at,
  }]));
}

function factFor(
  { record, client }: Observation, registered: AgentClient | undefined, run: SignedChatRun | undefined, backfillId: string,
): Fact {
  const properties = productAnalyticsEventCatalog.agent_tool_called.properties;
  return createAgentToolBackfillRow({
    sourceEventId: record.sourceEventId, backfillId, userId: record.userId, workspaceId: record.workspaceId,
    occurredAt: new Date(record.occurredAt), requestId: record.agentToolCallId,
    transportRequestId: record.transportRequestId, tool: readAgentToolName(record.tool),
    outcome: record.outcome, durationMs: record.durationMs, errorCode: record.errorCode,
    guideTopic: record.guideTopic, client: resolveAgentClient(client, registered),
    sql: {
      operation: properties.sql_operation.values.find((value) => value === record.sqlOperation) ?? null,
      resource: properties.sql_resource.values.find((value) => value === record.sqlResource) ?? null,
      rowCount: record.rowCount,
    },
    ...(record.surface === "ai_chat"
      ? { surface: record.surface, platform: record.clientPlatform ?? run?.client_platform ?? null }
      : { surface: record.surface, connectionId: record.connectionId }),
  });
}

async function insert(client: pg.Client, facts: readonly Fact[]): Promise<Set<string>> {
  const { rows } = await client.query<{ event_id: string }>(
    `INSERT INTO analytics.product_events (event_id, schema_version, event_name, origin, backfill_id,
       server_received_at, occurred_at, user_id, subject_user_id, trust_level, workspace_id, platform,
       event_properties, request_id)
     SELECT * FROM jsonb_to_recordset($1::jsonb) AS facts(
       "eventId" uuid, "schemaVersion" smallint, "eventName" text, origin text, "backfillId" uuid,
       "serverReceivedAt" timestamptz, "occurredAt" timestamptz, "userId" uuid, "subjectUserId" uuid,
       "trustLevel" text, "workspaceId" uuid, platform text, "eventProperties" jsonb, "requestId" text)
     ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
    [JSON.stringify(facts)],
  );
  return new Set(rows.map(({ event_id }) => event_id));
}

type Disposition = "smoke" | "deleted" | "retired" | "linkedGuest" | "guest" | "unmapped" | "beforeBinding"
  | "unprovenChat" | "existing" | "inserted" | "wouldInsert" | "erased" | "liveErased" | "liveMatched" | "liveMissing";
type Count = (record: ToolHistoryRecord, disposition: Disposition) => void;

type Stored = Readonly<{
  event_id: string;
  origin: string;
  backfill_id: string | null;
  event_name: string;
  occurred_at: Date;
  surface: string;
  erased: boolean;
  user_id: string | null;
  request_id: string | null;
}>;

async function storedEvents(client: pg.Client, ids: string[]): Promise<ReadonlyMap<string, Stored>> {
  const { rows } = await client.query<Stored>(
    `SELECT event_id, event_name, occurred_at, origin, backfill_id, event_properties->>'surface' AS surface,
       identity_state = 'anonymized' AS erased, CASE WHEN identity_state = 'active' THEN user_id END AS user_id,
       request_id FROM analytics.product_events WHERE event_id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((row) => [row.event_id, row]));
}

export async function reconcileMarkers(
  client: pg.Client, batch: readonly ToolHistoryRecord[], count: Count,
): Promise<void> {
  const observed = batch.map((record) => {
    if (!record.agentToolCallId) throw new Error("Missing live invocation UUID.");
    const eventName = record.surface === "mcp" ? "mcp_tool_called" : "agent_tool_called";
    return { record, eventName, id: deriveServerDerivedProductAnalyticsEventId(eventName, [record.agentToolCallId]) };
  });
  const stored = await storedEvents(client, observed.map(({ id }) => id));
  for (const { id, record, eventName } of observed) {
    const row = stored.get(id);
    if (!row) count(record, "liveMissing");
    else if (row.erased) count(record, "liveErased");
    else if (row.origin === "server" && row.event_name === eventName && row.surface === record.surface
      && row.user_id === record.userId.toLowerCase() && row.request_id === record.agentToolCallId) count(record, "liveMatched");
    else throw new Error("Stored tool event conflicts with a live invocation. Check the deployment.");
  }
}

export async function processBatch(
  client: pg.Client, batch: readonly Observation[], mode: Mode, backfillId: string, count: Count,
): Promise<void> {
  const userId = batch[0].record.userId;
  if (batch.some(({ record }) => record.userId !== userId || record.agentToolCallId !== null)) {
    throw new Error("Historical batch must contain only unmarked calls from one account.");
  }
  await client.query(mode === "apply" ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN READ ONLY");
  try {
    const owner = await readOwner(client, userId, mode);
    const skip = owner.deleted ? "deleted" : owner.retired ? "retired" : owner.guest_link ? "linkedGuest"
      : !owner.signed_since ? (owner.guest_history ? "guest" : "unmapped") : null;
    if (skip) {
      for (const { record } of batch) count(record, skip);
    } else {
      await applyUserDatabaseScopeInExecutor(executor(client), { userId });
      const registered = await registeredClients(client, batch);
      const smokeSurfaces = await smokeKeySurfaces(client, batch);
      const proofRequired = await needsChatProof(client, owner, batch);
      const signedCalls = await signedChatCalls(client, batch);
      const candidates: Array<{ record: ToolHistoryRecord; fact: Fact }> = [];
      for (const observation of batch) {
        const { record } = observation;
        const run = signedCalls.get(observation);
        const time = new Date(record.occurredAt);
        if (!owner.signed_since || time <= owner.signed_since) {
          count(record, "beforeBinding");
        } else if (record.connectionId && smokeSurfaces.get(record.connectionId.toLowerCase()) === record.surface) {
          count(record, "smoke");
        } else if (record.surface === "ai_chat" && proofRequired && !run) {
          count(record, "unprovenChat");
        } else {
          const oauth = record.connectionId ? registered.get(record.connectionId) : undefined;
          const clientName = oauth && oauth.created < time && record.surface === "mcp" ? oauth.client : undefined;
          candidates.push({ record, fact: factFor(observation, clientName, run, backfillId) });
        }
      }
      const facts = candidates.map(({ fact }) => fact);
      const inserted = mode === "apply" && facts.length ? await insert(client, facts) : new Set<string>();
      const stored = await storedEvents(client, facts.map(({ eventId }) => eventId));
      for (const { record, fact } of candidates) {
        const row = stored.get(fact.eventId);
        if (!row && mode === "dry-run") count(record, "wouldInsert");
        else if (row?.erased) count(record, "erased");
        else if (row?.origin === "backfill" && row.event_name === fact.eventName
          && row.backfill_id === backfillId && row.surface === record.surface
          && row.user_id === userId.toLowerCase() && row.request_id === fact.requestId
          && row.occurred_at.getTime() === fact.occurredAt.getTime()) {
          count(record, inserted.has(fact.eventId) ? "inserted" : "existing");
        } else throw new Error("Missing or conflicting event after tool history reconciliation.");
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
