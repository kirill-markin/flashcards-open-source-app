import type { ToolCallContentPart } from "../../../types";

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
