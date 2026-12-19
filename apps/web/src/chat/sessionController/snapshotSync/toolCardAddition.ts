import { recentTagDurationMs } from "../../../localDb/cards/tags/recentTagBadges";
import type { ChatFileUploadAccount } from "../../../api/endpoints/chatFileUploads";
import type { ChatRunResult, ToolCallContentPart } from "../../../types";

type SqlToolResult = Readonly<{
  ok?: boolean;
  data?: Readonly<{ reviewUrl?: string }>;
}>;

export function toolConfirmedCardAddition(tool: ToolCallContentPart): boolean {
  if (tool.status !== "completed" || tool.output === null) return false;
  if (tool.name !== "sql_execute") return false;
  try {
    const result = JSON.parse(tool.output) as SqlToolResult | null;
    // The SQL tool includes the review URL only when it inserted cards, including capped output.
    return result?.ok === true && typeof result.data?.reviewUrl === "string";
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export type ReadyChatCards = ChatRunResult & Readonly<{
  userId: string;
  accountId: string;
  sessionId: string;
  assistantItemId: string;
}>;

export type ChatTagBadgeRun = Readonly<{
  readyCards?: ReadyChatCards;
  account: ChatFileUploadAccount;
  workspaceId: string;
  sessionId: string;
  runId: string;
  outputs: Map<string, Readonly<{ json: string; confirmedAtMs: number }>>;
}>;

export function completedChatRun(
  run: ChatTagBadgeRun, result: ChatRunResult | undefined, assistantItemId: string | null,
): ChatTagBadgeRun | null {
  if (result !== undefined && result.runId === run.runId && result.workspaceId === run.workspaceId
    && result.createdCardCount >= 5 && assistantItemId !== null && assistantItemId !== "") {
    return { ...run, readyCards: { ...result, assistantItemId, sessionId: run.sessionId,
      userId: run.account.userId, accountId: run.account.accountId } };
  }
  return run.outputs.size === 0 ? null : run;
}

export function hasUnexpiredChatTagBadgeOutputs(run: ChatTagBadgeRun): boolean {
  const now = Date.now();
  return [...run.outputs.values()].some((output) => output.confirmedAtMs + recentTagDurationMs > now);
}

const cardIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readConfirmedCardInserts(
  output: string,
  workspaceId: string,
): ReadonlySet<string> {
  const cardIds = new Set<string>();
  if (output === "Interrupted before output was captured.") return cardIds;
  const result: unknown = JSON.parse(output);
  if (!isRecord(result) || result.ok !== true || result.tool !== "sql_execute" || !isRecord(result.data)) {
    return cardIds;
  }
  const payload = result.data;
  if (payload.workspaceId !== workspaceId || payload.rowsOmitted === true) return cardIds;
  const statements: ReadonlyArray<unknown> = payload.statementType === "batch"
    ? Array.isArray(payload.statements) ? payload.statements : []
    : [payload];
  for (const statement of statements) {
    if (!isRecord(statement) || statement.statementType !== "insert" || statement.resource !== "cards" || statement.rowsOmitted === true
      || !Array.isArray(statement.rows)) continue;
    for (const row of statement.rows as ReadonlyArray<unknown>) {
      if (isRecord(row) && typeof row.card_id === "string" && cardIdPattern.test(row.card_id)) {
        cardIds.add(row.card_id.toLowerCase());
      }
    }
  }
  return cardIds;
}
