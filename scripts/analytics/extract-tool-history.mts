import { once } from "node:events";
import { parseArgs } from "node:util";
import { discoverWorkers, historyWindows } from "./cloudwatch.mts";
import { toolCalls, type ToolHistoryEvidence, type ToolHistoryRecord } from "./tool-history.mts";

type Options = Readonly<{ stack: string; account: string; from: string; until: string }>;
type Consumer = (record: ToolHistoryRecord, privateCaller: string | null, evidence: ToolHistoryEvidence) => Promise<void>;

export function timestamp(value: string): number {
  const ms = Date.parse(value);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(value) || !Number.isSafeInteger(ms)
    || ms < 0 || new Date(ms).toISOString() !== value.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
    throw new Error("Use UTC timestamps YYYY-MM-DDTHH:mm:ss[.SSS]Z");
  }
  return ms;
}

export async function extractToolHistory(options: Options, consume: Consumer) {
  const from = timestamp(options.from);
  const until = timestamp(options.until);
  if (from >= until || until > Date.now()) throw new Error("Require --from < --until <= now");
  const workers = discoverWorkers(options.stack, options.account);
  const counts = {
    unexecutedMcpAttempts: 0, firstMarkerByGroup: {} as Record<string, string>,
    records: 0, joined: 0, missingUser: 0, unknownTool: 0,
    bySurface: { mcp: 0, agent_rest: 0, ai_chat: 0 },
    byOutcome: { success: 0, error: 0, refused: 0, unknown: 0 },
  };
  for await (const { start, end, rows } of historyWindows(workers, from, until)) {
    for (const row of rows) {
      if (row.time < start || row.time >= end) continue;
      if (row.action === "mcp_request" && row.unexecutedToolCount !== undefined) {
        const count = Number(row.unexecutedToolCount);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error(`Invalid MCP attempt count on ${row.id}`);
        counts.unexecutedMcpAttempts += count;
      } else if (!row.agentToolCallId) continue;
      const time = new Date(row.time).toISOString();
      const first = counts.firstMarkerByGroup[row.log];
      if (!first || time < first) counts.firstMarkerByGroup[row.log] = time;
    }
    for (const call of toolCalls(rows, start, end)) {
      if (call === null) {
        counts.missingUser++;
        continue;
      }
      const { record, caller } = call;
      await consume(record, caller, call.evidence);
      counts.records++;
      if (record.sqlSourceEventId) counts.joined++;
      if (record.tool === "unknown") counts.unknownTool++;
      counts.bySurface[record.surface]++;
      counts.byOutcome[record.outcome]++;
    }
  }
  return { ...options, groups: workers.map((worker) => worker.name), ...counts };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    from: { type: "string" }, until: { type: "string" }, account: { type: "string" },
    stack: { type: "string", default: "FlashcardsOpenSourceApp" }, jsonl: { type: "boolean" },
  } });
  const { from, until, account, stack } = values;
  if (!from || !until || !account) throw new Error("Required flags are --account, --from and --until");
  const summary = await extractToolHistory({ from, until, account, stack }, async (record) => {
    if (values.jsonl && !process.stdout.write(JSON.stringify(record) + "\n")) await once(process.stdout, "drain");
  });
  if (values.jsonl) console.error(JSON.stringify(summary));
  else console.log(JSON.stringify(summary));
}

if (import.meta.main) await main();
