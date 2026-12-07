import { z } from "zod";
import { parseJsonBodyWithByteLimit } from "../server/requestParsing";
import { HttpError } from "../shared/errors";
import { chartAnnotationTargetKeys, type AdminChartAnnotationInput } from "./chartAnnotationContract";

const invalidInputCode = "ADMIN_CHART_ANNOTATION_INVALID";
const targetKeySchema = z.enum(chartAnnotationTargetKeys);
const utcTimestampSchema = z.iso.datetime({
  precision: 3,
  error: "Use a UTC timestamp in YYYY-MM-DDTHH:mm:ss.SSSZ format.",
}).refine((value) => !value.startsWith("0000"), "Use a year from 0001 to 9999.");

function plainTextSchema(maxLength: number): z.ZodString {
  return z.string().refine(
    (value) => value.trim() !== "" && !/[\u0000\p{Surrogate}]/u.test(value) && [...value].length <= maxLength,
    `Use nonblank text of at most ${maxLength} characters without invalid Unicode.`,
  );
}

const inputSchema = z.object({
  at: utcTimestampSchema,
  shortText: plainTextSchema(120),
  longText: plainTextSchema(2_000),
  sourceUrl: z.string()
    .refine((value) => /^https?:\/\/[^/?#]/iu.test(value) && !/[\s\\\p{Cc}\p{Surrogate}]/u.test(value)
      && [...value].length <= 2_048 && URL.canParse(value), "Use an absolute HTTP or HTTPS URL of at most 2048 characters.")
    .nullish().transform((value) => value ?? null),
  targetKeys: z.array(targetKeySchema).min(1, "Select at least one chart target.")
    .refine((keys) => new Set(keys).size === keys.length, "Select each chart target only once."),
});

const filtersSchema = z.object({
  from: utcTimestampSchema.optional(),
  to: utcTimestampSchema.optional(),
  target: targetKeySchema.optional(),
}).refine(({ from, to }) => (
  from === undefined && to === undefined || from !== undefined && to !== undefined && from < to
), "Provide both from and to for a range, with from before to.");

export type ChartAnnotationFilters = Readonly<z.infer<typeof filtersSchema>>;

function parseAnnotationValue<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0];
    throw new HttpError(400, path.length === 0 ? message : `${path.join(".")}: ${message}`, invalidInputCode);
  }
  return parsed.data;
}

export function parseChartAnnotationId(value: string): string {
  return parseAnnotationValue(z.guid({ error: "Provide a chart annotation UUID." }), value);
}

export function parseChartAnnotationFilters(query: Record<string, string>): ChartAnnotationFilters {
  return parseAnnotationValue(filtersSchema, query);
}

export async function readChartAnnotationInput(request: Request): Promise<AdminChartAnnotationInput> {
  const body = await parseJsonBodyWithByteLimit(
    request, 64_000, "Chart annotation body is too large.", "ADMIN_CHART_ANNOTATION_BODY_TOO_LARGE",
  );
  return parseAnnotationValue(inputSchema, body);
}
