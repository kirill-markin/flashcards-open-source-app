import { z } from "zod";
import {
  GUIDE_TOPICS,
  SQL_EXECUTE_TOOL_NAME,
  SQL_QUERY_TOOL_NAME,
} from "../aiTools/toolContract/sqlToolContract";
import { USAGE_LIMITS_TOOL_NAME } from "../aiTools/toolContract/usageToolContract";
import {
  GET_GUIDE_TOOL_NAME,
  LIST_WORKSPACES_TOOL_NAME,
  NEXT_REVIEW_CARD_TOOL_NAME,
  REVEAL_ANSWER_TOOL_NAME,
  SUBMIT_REVIEW_TOOL_NAME,
} from "../aiTools/toolRegistry/specs";
import { UPLOAD_MEDIA_TOOL_NAME } from "../aiTools/toolRegistry/uploadMedia";
import { entitlementTiers } from "../billing/tiers";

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
});
const sqlMutationStatement = z.looseObject({
  statementType: z.enum(["insert", "update", "delete"]),
  resource: z.enum(["cards", "decks"]),
  rows: sqlRows,
  affectedCount: count,
});
const submittedSql = {
  sql: z.string(),
  normalizedSql: z.string(),
  workspaceId: z.string(),
};
const sqlOmissions = {
  rowsOmitted: z.boolean(),
  sqlOmitted: z.boolean(),
};
const sqlBatch = z.looseObject({
  ...sqlOmissions,
  statementType: z.literal("batch"),
  resource: z.null(),
  statementCount: count,
});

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
  [SQL_QUERY_TOOL_NAME]: envelope(z.intersection(z.looseObject(submittedSql), z.union([
    sqlReadStatement,
    sqlBatch.extend({
      statements: z.array(sqlReadStatement),
      affectedCountTotal: z.null(),
    }),
  ]))),
  [SQL_EXECUTE_TOOL_NAME]: envelope(z.intersection(z.looseObject({
    ...submittedSql,
    reviewUrl: z.string().optional(),
  }), z.union([
    sqlMutationStatement.extend(sqlOmissions),
    sqlBatch.extend({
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
      tier: z.enum(entitlementTiers),
      tierRank: count,
      tierDisplayName: z.string(),
      ownsStyles: z.boolean().optional(),
      hasPremiumAi: z.boolean().optional(),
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
