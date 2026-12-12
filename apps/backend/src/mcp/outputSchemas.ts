import { z } from "zod";
import {
  GUIDE_TOPICS,
  SQL_EXECUTE_TOOL_NAME,
  SQL_QUERY_TOOL_NAME,
} from "../aiTools/toolContract/sqlToolContract";
import { USAGE_LIMITS_TOOL_NAME } from "../aiTools/toolContract/usageToolContract";
import { CARD_IMAGES_TOOL_NAME } from "../aiTools/toolRegistry/cardImageTools";
import {
  GET_GUIDE_TOOL_NAME,
  LIST_WORKSPACES_TOOL_NAME,
  NEXT_REVIEW_CARD_TOOL_NAME,
  REVEAL_ANSWER_TOOL_NAME,
  SUBMIT_REVIEW_TOOL_NAME,
} from "../aiTools/toolRegistry/specs";
import { UPLOAD_MEDIA_TOOL_NAME } from "../aiTools/toolRegistry/uploadMedia";

const count = z.number();
// SQL chooses its column names and JSON cell shapes at runtime.
const sqlRow = z.record(z.string(), z.json());
const sqlRows = z.array(z.looseObject({})
  .refine((row) => sqlRow.safeParse(row).success)
  .meta({ properties: undefined, additionalProperties: undefined }));
const sqlReadStatement = z.looseObject({
  statementType: z.enum(["show_tables", "describe", "select"]),
  resource: z.enum(["workspace", "cards", "decks", "review_events"]).nullable(),
  rows: sqlRows,
  rowCount: count,
  totalRowCount: count,
  rowsTruncated: z.boolean(),
  limit: count.nullable(),
  offset: count.nullable(),
  hasMore: z.boolean(),
// The `id` lists each statement schema once under `definitions` and references it from both the
// single-statement branch and the batch items, instead of inlining it twice in `tools/list`.
}).meta({ id: "sqlReadStatement" });
const sqlMutationStatement = z.looseObject({
  statementType: z.enum(["insert", "update", "delete"]),
  resource: z.enum(["cards", "decks"]),
  rows: sqlRows,
  affectedCount: count,
}).meta({ id: "sqlMutationStatement" });
const submittedSql = {
  sql: z.string(),
  normalizedSql: z.string(),
  workspaceId: z.string(),
};
const sqlOmissions = {
  rowsOmitted: z.boolean(),
  sqlOmitted: z.boolean(),
};
const sqlBatch = {
  statementType: z.literal("batch"),
  resource: z.null(),
  statementCount: count,
};

function envelope<Data extends z.ZodType>(data: Data): z.ZodObject<{ data: Data }> {
  return z.object({ data });
}

const uploadedImage = z.strictObject({
  mediaAssetId: z.string(),
  mimeType: z.literal("image/jpeg"),
  sizeBytes: count,
});
export const nativeImageUploadOutputSchema = envelope(uploadedImage);

const outputSchemas: Readonly<Record<string, z.ZodObject | undefined>> = {
  // Every action returns a different service result, so only the echoed action is declared; the
  // result types named by `AgentCardImageActions` in `cardImageTools.ts` own the shapes.
  [CARD_IMAGES_TOOL_NAME]: envelope(z.looseObject({ action: z.string() })),
  [SQL_QUERY_TOOL_NAME]: envelope(z.intersection(z.looseObject(submittedSql), z.union([
    sqlReadStatement,
    z.looseObject({
      ...sqlOmissions,
      ...sqlBatch,
      statements: z.array(sqlReadStatement),
      affectedCountTotal: z.null(),
    }),
  ]))),
  // Both execute branches carry the omission flags, so they sit beside the submitted SQL once.
  [SQL_EXECUTE_TOOL_NAME]: envelope(z.intersection(z.looseObject({
    ...submittedSql,
    ...sqlOmissions,
    reviewUrl: z.string().optional(),
  }), z.union([
    sqlMutationStatement,
    z.looseObject({
      ...sqlBatch,
      statements: z.array(sqlMutationStatement),
      affectedCountTotal: count,
    }),
  ]))),
  [LIST_WORKSPACES_TOOL_NAME]: envelope(z.object({
    workspaces: z.array(z.object({
      workspaceId: z.string(),
      name: z.string(),
      createdAt: z.string(),
      isSelected: z.boolean(),
      cardCount: count,
      lastActivityAt: z.string().nullable(),
    })),
  })),
  [UPLOAD_MEDIA_TOOL_NAME]: envelope(z.union([
    uploadedImage,
    z.strictObject({
      sessionId: z.string(),
      upload: z.strictObject({
        method: z.literal("PUT"),
        url: z.string(),
        expiresAt: z.string(),
        headers: z.record(z.string(), z.string()),
      }),
    }),
    z.strictObject({ sessionId: z.string(), status: z.literal("aborted") }),
  ])),
  [GET_GUIDE_TOOL_NAME]: envelope(z.object({
    topic: z.enum(GUIDE_TOPICS),
    guide: z.string(),
  })),
  [NEXT_REVIEW_CARD_TOOL_NAME]: envelope(z.object({
    workspaceId: z.string(),
    card: z.object({ cardId: z.string(), frontText: z.string() }).nullable(),
    nextDueAt: z.string().nullable(),
  })),
  [REVEAL_ANSWER_TOOL_NAME]: envelope(z.object({
    workspaceId: z.string(),
    cardId: z.string(),
    backText: z.string(),
  })),
  [SUBMIT_REVIEW_TOOL_NAME]: envelope(z.object({
    workspaceId: z.string(),
    cardId: z.string(),
    reviewId: z.string(),
    reviewEventId: z.string(),
    rating: z.enum(["Again", "Hard", "Good", "Easy"]),
    reviewedAt: z.string(),
    dueAt: z.string(),
    intervalSeconds: z.number(),
    scheduledDays: z.number(),
    state: z.enum(["new", "learning", "review", "relearning"]),
    reps: count,
    lapses: count,
  })),
  [USAGE_LIMITS_TOOL_NAME]: envelope(z.object({
    accountKind: z.enum(["account", "guest"]),
    entitlement: z.object({
      tier: z.enum(["free", "premium", "lifetime"]),
      tierRank: count,
      tierDisplayName: z.string(),
      status: z.enum(["none", "active", "in_grace"]),
      until: z.string().nullable(),
      isTrial: z.boolean(),
      willRenew: z.boolean(),
      limits: z.object({
        aiMonthlyMessages: count.nullable(),
        aiMonthlyWeightedTokens: z.null(),
      }),
    }),
    usage: z.object({
      monthStartsAt: z.string(),
      monthEndsAt: z.string(),
      usedMessages: count,
      remainingMessages: count.nullable(),
      ownKeyMessages: count,
      usedWeightedTokens: z.number(),
      remainingWeightedTokens: z.null(),
      weightedOutputTokenMultiplier: z.number(),
    }),
  })),
};

export function requireMcpToolOutputSchema(toolName: string): z.ZodObject {
  const schema = outputSchemas[toolName];
  if (schema === undefined) {
    throw new Error(`Tool ${toolName} is listed for MCP but has no output schema.`);
  }
  return schema;
}
