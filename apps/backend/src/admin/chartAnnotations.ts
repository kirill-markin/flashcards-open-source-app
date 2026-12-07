import { unsafeQuery } from "../database/unsafe";
import { HttpError } from "../shared/errors";
import type {
  AdminChartAnnotation,
  AdminChartAnnotationInput,
  AdminChartAnnotationListResponse,
  ChartAnnotationTargetKey,
} from "./chartAnnotationContract";
import type { ChartAnnotationFilters } from "./chartAnnotationInput";

type ChartAnnotationRow = Readonly<{
  annotation_id: string;
  at_utc: string;
  short_text: string;
  long_text: string;
  source_url: string | null;
  target_keys: ReadonlyArray<ChartAnnotationTargetKey>;
  created_at_utc: string;
  created_by: string;
  updated_at_utc: string;
  updated_by: string;
}>;

const utcTimestampFormat = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';
const columns = `annotation_id, to_char(at AT TIME ZONE 'UTC', '${utcTimestampFormat}') AS at_utc,
  short_text, long_text, source_url, target_keys, created_by, updated_by,
  to_char(created_at AT TIME ZONE 'UTC', '${utcTimestampFormat}') AS created_at_utc,
  to_char(updated_at AT TIME ZONE 'UTC', '${utcTimestampFormat}') AS updated_at_utc`;

function toChartAnnotation(row: ChartAnnotationRow): AdminChartAnnotation {
  return {
    id: row.annotation_id,
    at: row.at_utc,
    shortText: row.short_text,
    longText: row.long_text,
    sourceUrl: row.source_url,
    targetKeys: row.target_keys,
    createdAt: row.created_at_utc,
    createdBy: row.created_by,
    updatedAt: row.updated_at_utc,
    updatedBy: row.updated_by,
  };
}

function chartAnnotationNotFound(id: string): HttpError {
  return new HttpError(404, `Chart annotation ${id} was not found.`, "ADMIN_CHART_ANNOTATION_NOT_FOUND");
}

export async function listChartAnnotations(filters: ChartAnnotationFilters): Promise<AdminChartAnnotationListResponse> {
  const result = await unsafeQuery<ChartAnnotationRow>(
    `SELECT ${columns}
     FROM analytics.chart_annotations
     WHERE ($1::timestamptz IS NULL OR at >= $1::timestamptz)
       AND ($2::timestamptz IS NULL OR at < $2::timestamptz)
       AND ($3::text IS NULL OR $3::text = ANY(target_keys))
     ORDER BY at, annotation_id`,
    [filters.from ?? null, filters.to ?? null, filters.target ?? null],
  );
  return { annotations: result.rows.map(toChartAnnotation) };
}

export async function createChartAnnotation(
  input: AdminChartAnnotationInput,
  adminEmail: string,
): Promise<AdminChartAnnotation> {
  const result = await unsafeQuery<ChartAnnotationRow>(
    `INSERT INTO analytics.chart_annotations (at, short_text, long_text, source_url, target_keys, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     RETURNING ${columns}`,
    [input.at, input.shortText, input.longText, input.sourceUrl, input.targetKeys, adminEmail],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("Creating a chart annotation returned no row.");
  }
  return toChartAnnotation(row);
}

export async function updateChartAnnotation(
  id: string,
  input: AdminChartAnnotationInput,
  adminEmail: string,
): Promise<AdminChartAnnotation> {
  const result = await unsafeQuery<ChartAnnotationRow>(
    `UPDATE analytics.chart_annotations
     SET at = $1, short_text = $2, long_text = $3, source_url = $4, target_keys = $5,
         updated_at = statement_timestamp(), updated_by = $6
     WHERE annotation_id = $7
     RETURNING ${columns}`,
    [input.at, input.shortText, input.longText, input.sourceUrl, input.targetKeys, adminEmail, id],
  );
  const row = result.rows[0];
  if (row === undefined) throw chartAnnotationNotFound(id);
  return toChartAnnotation(row);
}

export async function deleteChartAnnotation(id: string): Promise<void> {
  const result = await unsafeQuery(
    "DELETE FROM analytics.chart_annotations WHERE annotation_id = $1",
    [id],
  );
  if (result.rowCount === 0) throw chartAnnotationNotFound(id);
}
