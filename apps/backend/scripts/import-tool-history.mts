import { parseArgs } from "node:util";
import { extractToolHistory, timestamp } from "../../../scripts/analytics/extract-tool-history.mts";
import type { ToolHistoryRecord } from "../../../scripts/analytics/tool-history.mts";
import { classifyAgentUserAgent } from "../src/productAnalytics/agentClient.ts";
import { productAnalyticsUuidPattern } from "../src/productAnalytics/catalog.ts";
import { deriveServerDerivedProductAnalyticsEventId } from "../src/productAnalytics/serverFacts/serverEvents.ts";
import {
  checkTarget, database, processBatch, reconcileMarkers, type Mode, type Observation,
} from "./toolHistoryDatabase.mts";

const batchSize = 500;
const usage = "import-tool-history.mts --account AWS_ACCOUNT --cutoff UTC --until UTC [--stack NAME] [--apply]";
type Options = Readonly<{ stack: string; account: string; cutoff: string; until: string; mode: Mode }>;

function options(): Options {
  const { values } = parseArgs({ options: {
    account: { type: "string" }, cutoff: { type: "string" }, until: { type: "string" },
    stack: { type: "string", default: "FlashcardsOpenSourceApp" }, apply: { type: "boolean" },
  } });
  const { account, stack, cutoff, until } = values;
  if (!account || !stack || !cutoff || !until) throw new Error(usage);
  if (timestamp(cutoff) >= timestamp(until) || timestamp(until) > Date.now()) {
    throw new Error("Require --cutoff < --until <= now.");
  }
  return { account, stack, cutoff, until, mode: values.apply ? "apply" : "dry-run" };
}

function coverage() {
  return {
    records: 0, smoke: 0, notExecuted: 0, executionUnproven: 0, duplicateSource: 0, duplicateMarker: 0,
    unmarkedTransition: 0, liveMatched: 0, liveMissing: 0, liveErased: 0, erased: 0, deleted: 0, retired: 0,
    linkedGuest: 0, guest: 0, unmapped: 0, beforeBinding: 0, unprovenChat: 0,
    existing: 0, inserted: 0, wouldInsert: 0,
  };
}

async function main({ account, stack, cutoff, until, mode }: Options): Promise<void> {
  const connectionString = process.env.TOOL_HISTORY_DATABASE_URL;
  if (!connectionString) throw new Error("Supply TOOL_HISTORY_DATABASE_URL for backend_app.");
  const boundary = new Date(cutoff);
  const backfillId = deriveServerDerivedProductAnalyticsEventId("agent_tool_called", [
    "cloudwatch-history-v1", account, stack, boundary.toISOString(),
  ]);
  const totals = coverage();
  const byGroup: Record<string, ReturnType<typeof coverage>> = {};
  const count = (record: ToolHistoryRecord, key: keyof typeof totals): void => {
    totals[key]++;
    const group = record.sourceLogGroup + "/" + record.surface;
    (byGroup[group] ??= coverage())[key]++;
  };
  const seen = new Set<string>();
  const marked = new Map<string, ToolHistoryRecord>();
  const historical: Observation[] = [];
  const extraction = await extractToolHistory({
    account, stack, from: "1970-01-01T00:00:00Z", until,
  }, async (record, caller, evidence) => {
    count(record, "records");
    if (seen.has(record.sourceEventId)) return count(record, "duplicateSource");
    seen.add(record.sourceEventId);
    const before = Date.parse(record.occurredAt) < boundary.getTime();
    const id = record.agentToolCallId;
    if (id && (before || !productAnalyticsUuidPattern.test(id))) {
      throw new Error("Invalid marker or live invocation before --cutoff. Check the rollout.");
    }
    if (record.surface === "mcp" && caller === "nibomo-mcp-smoke/1") return count(record, "smoke");
    if (record.sourceAction === "mcp_request") {
      if (evidence.handlerExecuted === false) return count(record, "notExecuted");
      if (evidence.handlerExecuted === null && (!before || record.sqlSourceEventId === null)) {
        return count(record, "executionUnproven");
      }
    }
    if (id) {
      const prior = marked.get(id);
      if (prior && (prior.surface !== record.surface || prior.userId !== record.userId)) {
        throw new Error("Conflicting owners or surfaces for the same live invocation.");
      }
      if (prior) return count(record, "duplicateMarker");
      marked.set(id, record);
    } else if (!before) {
      count(record, "unmarkedTransition");
    } else {
      historical.push({
        record, client: classifyAgentUserAgent(caller),
        runId: evidence.runId, sessionWorkspaceId: evidence.sessionWorkspaceId,
      });
    }
  });
  if (Object.values(extraction.firstMarkerByGroup).some((time) => Date.parse(time) < boundary.getTime())) {
    throw new Error("Live telemetry before --cutoff. Check the rollout.");
  }
  if (!historical.length) throw new Error("No historical candidates. Check groups, dates and retention.");

  const client = database(connectionString);
  await client.connect();
  try {
    if (mode === "dry-run") await client.query("SET default_transaction_read_only = on");
    await checkTarget(client, boundary, backfillId);
    const live = [...marked.values()];
    for (let i = 0; i < live.length; i += batchSize) {
      await reconcileMarkers(client, live.slice(i, i + batchSize), count);
    }
    for (const calls of Map.groupBy(historical, ({ record }) => record.userId).values()) {
      for (let i = 0; i < calls.length; i += batchSize) {
        await processBatch(client, calls.slice(i, i + batchSize), mode, backfillId, count);
      }
    }
    const { rows: audit } = await client.query(
      `SELECT origin, event_properties->>'surface' AS surface, identity_state, count(*)::int AS records,
         min(occurred_at) AS earliest, max(occurred_at) AS latest,
         count(*) FILTER (WHERE event_properties->>'tool' = 'unknown')::int AS unknown_tool,
         count(*) FILTER (WHERE event_properties->>'client' = 'unknown')::int AS unknown_client,
         count(*) FILTER (WHERE event_properties->>'outcome' = 'unknown')::int AS unknown_outcome,
         count(request_id)::int AS invocation_ids
       FROM analytics.product_events
       WHERE event_name IN ('mcp_tool_called', 'agent_tool_called')
         AND (backfill_id = $1 OR (origin = 'server' AND occurred_at >= $2 AND occurred_at < $3))
       GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
      [backfillId, boundary, until],
    );
    const { records, ...results } = totals;
    if (records !== extraction.records || records !== Object.values(results).reduce((a, b) => a + b, 0)) {
      throw new Error("Source counts do not reconcile.");
    }
    console.log(JSON.stringify({ mode, cutoff, backfillId, extraction, totals, byGroup, audit }));
  } finally {
    await client.end();
  }
}

await main(options());
