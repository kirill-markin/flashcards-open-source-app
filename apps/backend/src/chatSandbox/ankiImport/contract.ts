import { z } from "zod";
import { findLiteralCardTextEscape } from "../../aiTools/agentSql/cardTextEscapes";
import { ankiSourceScheduleSchema } from "../../scheduling/ankiImport";

export const ankiImportBridgeSuffix = "/anki-import";
export const maximumAnkiImportBodyBytes = 1_000_000;
export const maximumAnkiImportBatchCards = 100;

const invalidCardTextEscapeMessage = "Use real line breaks and plain quotes outside code and math";

function hasValidCardTextEscapes(text: string): boolean {
  return findLiteralCardTextEscape(text) === null;
}

const nulFreeStringSchema = z.string().refine(
  (text) => !text.includes("\u0000"),
  "Remove NUL characters (U+0000) from this field and retry the batch",
);

const renderedAnkiCardSchema = z.object({
  sourceCardId: z.number().int().positive(),
  frontText: nulFreeStringSchema.trim().min(1).refine(hasValidCardTextEscapes, invalidCardTextEscapeMessage),
  backText: nulFreeStringSchema.refine(hasValidCardTextEscapes, invalidCardTextEscapeMessage),
  tags: z.array(nulFreeStringSchema),
}).strict();

function hasUniqueSourceCardIds(cards: ReadonlyArray<{ sourceCardId: number }>): boolean {
  return new Set(cards.map((card) => card.sourceCardId)).size === cards.length;
}

const duplicateSourceCardMessage = "A batch must name each Anki card only once";
export const renderedAnkiCardBatchSchema = z.array(renderedAnkiCardSchema)
  .min(1).max(maximumAnkiImportBatchCards).refine(hasUniqueSourceCardIds, duplicateSourceCardMessage);

export const ankiCollectionPathPattern = /^\/files\/[^/\\\0]+\.d\/collection\.sqlite$/u;
export const ankiImportModeSchema = z.enum(["fresh", "keep"]);
const ankiCollectionSchema = z.object({
  collectionPath: z.string().regex(ankiCollectionPathPattern),
  collectionSha256: z.string().regex(/^[0-9a-f]{64}$/u),
});

const ankiInspectRequestSchema = ankiCollectionSchema.extend({
  operation: z.literal("inspect"),
  hasStudyProgress: z.boolean(),
}).strict();

const ankiOfferRequestSchema = ankiCollectionSchema.extend({
  operation: z.literal("offer"),
}).strict();

const ankiWriteRequestSchema = ankiCollectionSchema.extend({
  operation: z.literal("write"),
  mode: ankiImportModeSchema,
  cards: z.array(renderedAnkiCardSchema.extend({
    suspended: z.boolean(),
    schedule: ankiSourceScheduleSchema.nullable(),
  })).min(1).max(maximumAnkiImportBatchCards).refine(hasUniqueSourceCardIds, duplicateSourceCardMessage),
}).strict().refine(
  ({ mode, cards }) => mode === "keep" || cards.every(({ schedule }) => schedule === null),
  "Starting fresh cannot carry a schedule",
);

export const ankiImportRequestSchema = z.discriminatedUnion("operation", [
  ankiInspectRequestSchema, ankiOfferRequestSchema, ankiWriteRequestSchema,
]);

export type AnkiImportRequest = z.infer<typeof ankiImportRequestSchema>;
export type AnkiWriteRequest = z.infer<typeof ankiWriteRequestSchema>;
export type AnkiImportMode = z.infer<typeof ankiImportModeSchema>;
export type RenderedAnkiCard = z.infer<typeof renderedAnkiCardSchema>;
