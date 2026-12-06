import { createHash } from "node:crypto";
import {
  readActiveChatRunClaimWithoutRowLocksWithExecutor,
  lockActiveChatRunClaimNowaitWithExecutor,
  type ChatRunClaimFenceParams,
} from "../../chat/runs/claimFence";
import { transactionWithWorkspaceScope, type DatabaseExecutor } from "../../database";
import { HttpError } from "../../shared/errors";
import { lockWorkspaceAccessLifecycleInExecutor } from "../../workspaces/accessLocks";
import { executeWithinAgentSqlDatabaseTimeBudget } from "./databaseTimeBudget";
import {
  buildBatchMutationInstructions,
  makeBatchNormalizedSql,
  type AgentSqlBatchExecutionResult,
  type AgentSqlMutationStatement,
  type AgentSqlMutationStatementPayload,
} from "./shared";

export type ChatSqlWriteClaim = Readonly<{ claim: ChatRunClaimFenceParams }>;

export type ChatSqlBatchReceipt = ChatSqlWriteClaim & Readonly<{
  batchKey: string;
  sqlFingerprint: string;
}>;

export type SqlMutationBatchResult = Readonly<{
  data: Omit<AgentSqlBatchExecutionResult["data"], "statements" | "affectedCountTotal"> & Readonly<{
    statements: ReadonlyArray<AgentSqlMutationStatementPayload>;
    affectedCountTotal: number;
  }>;
  instructions: string;
  replayed?: true;
}>;

type BatchReceiptRow = Readonly<{
  sql_fingerprint: string;
  affected_counts: ReadonlyArray<number>;
}>;

export function createChatSqlBatchFingerprint(workspaceId: string, sql: string): string {
  return createHash("sha256").update(JSON.stringify([workspaceId, sql])).digest("hex");
}

async function lockChatSqlBatchKey(executor: DatabaseExecutor, sessionId: string, batchKey: string): Promise<void> {
  await executor.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `ai.chat_sql_batch_receipts:${sessionId}:${batchKey}`,
  ]);
}

async function readMatchingChatSqlBatchReceipt(
  executor: DatabaseExecutor,
  { claim: { sessionId }, batchKey, sqlFingerprint }: ChatSqlBatchReceipt,
): Promise<BatchReceiptRow | undefined> {
  const { rows } = await executor.query<BatchReceiptRow>(
    `SELECT sql_fingerprint, affected_counts FROM ai.chat_sql_batch_receipts
     WHERE session_id = $1 AND batch_key = $2`,
    [sessionId, batchKey],
  );
  const saved = rows[0];
  if (saved !== undefined && saved.sql_fingerprint !== sqlFingerprint) {
    throw new HttpError(
      409,
      `Batch key '${batchKey}' already committed different SQL in this chat. Use the original SQL from the saved plan.`,
      "CHAT_SANDBOX_SQL_BATCH_KEY_CONFLICT",
    );
  }
  return saved;
}

function countAffectedRows(receipt: BatchReceiptRow): number {
  return receipt.affected_counts.reduce((sum, count) => sum + count, 0);
}

type ChatSqlBatchStatus =
  | Readonly<{ status: "committed"; affectedCount: number }>
  | Readonly<{ status: "no_receipt" }>;

export async function readChatSqlBatchStatus(
  claim: ChatRunClaimFenceParams,
  batchKey: string,
  sql: string,
): Promise<ChatSqlBatchStatus> {
  const sqlFingerprint = createChatSqlBatchFingerprint(claim.workspaceId, sql);
  return executeWithinAgentSqlDatabaseTimeBudget(() => transactionWithWorkspaceScope(claim, async (executor) => {
    await lockChatSqlBatchKey(executor, claim.sessionId, batchKey);
    await lockActiveChatRunClaimNowaitWithExecutor(executor, claim);
    // Earlier runs that reach the key lock later will fail the claim fence. Commands from this run can still start.
    const saved = await readMatchingChatSqlBatchReceipt(executor, { claim, batchKey, sqlFingerprint });
    return saved === undefined
      ? { status: "no_receipt" }
      : { status: "committed", affectedCount: countAffectedRows(saved) };
  }));
}

export async function executeChatSqlBatchWithReceipt(
  executor: DatabaseExecutor,
  receipt: ChatSqlBatchReceipt,
  sql: string,
  statements: ReadonlyArray<AgentSqlMutationStatement>,
  execute: (executor: DatabaseExecutor) => Promise<SqlMutationBatchResult>,
): Promise<SqlMutationBatchResult> {
  const { claim, batchKey, sqlFingerprint } = receipt;
  const { sessionId, userId, workspaceId } = claim;
  // Read after taking the lock so a concurrent replay sees the first writer's committed receipt.
  await lockChatSqlBatchKey(executor, sessionId, batchKey);
  await readActiveChatRunClaimWithoutRowLocksWithExecutor(executor, claim);
  const saved = await readMatchingChatSqlBatchReceipt(executor, receipt);
  if (saved === undefined) {
    // Workspace deletion takes this lifecycle lock before touching chat rows.
    await lockWorkspaceAccessLifecycleInExecutor(executor, userId, workspaceId);
    await readActiveChatRunClaimWithoutRowLocksWithExecutor(executor, claim);
    const result = await execute(executor);
    // Let Stop win during the batch, then fence its writes and receipt together at commit.
    await lockActiveChatRunClaimNowaitWithExecutor(executor, claim);
    await executor.query(
      `INSERT INTO ai.chat_sql_batch_receipts (session_id, batch_key, sql_fingerprint, affected_counts)
       VALUES ($1, $2, $3, $4)`,
      [sessionId, batchKey, sqlFingerprint, result.data.statements.map((statement) => statement.affectedCount)],
    );
    return result;
  }

  return {
    data: {
      statementType: "batch",
      resource: null,
      sql,
      normalizedSql: makeBatchNormalizedSql(statements),
      statements: statements.map((statement, index) => ({
        statementType: statement.type,
        resource: statement.resourceName,
        rows: [],
        affectedCount: saved.affected_counts[index],
      })),
      statementCount: statements.length,
      affectedCountTotal: countAffectedRows(saved),
      rowsOmitted: true,
      sqlOmitted: false,
    },
    instructions: buildBatchMutationInstructions(),
    replayed: true,
  };
}
