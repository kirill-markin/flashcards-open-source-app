import type { AdminQueryRow } from "../admin/queryContract";

export type ReportQueryResultSet = Readonly<{ rows: ReadonlyArray<AdminQueryRow> }>;
export type ReportQueryResponse = Readonly<{
  executedAtUtc: string;
  resultSets: ReadonlyArray<ReportQueryResultSet>;
}>;
