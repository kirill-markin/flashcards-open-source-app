export type AdminQueryScalar = string | number | boolean | null;

export interface AdminQueryObject {
  readonly [key: string]: AdminQueryValue;
}

export interface AdminQueryArray extends ReadonlyArray<AdminQueryValue> {}

export type AdminQueryValue = AdminQueryScalar | AdminQueryArray | AdminQueryObject;

export type AdminQueryRow = Readonly<Record<string, AdminQueryValue>>;

export type AdminQueryResultSet = Readonly<{
  statementIndex: number;
  columns: ReadonlyArray<string>;
  rowCount: number;
  rows: ReadonlyArray<AdminQueryRow>;
}>;

export type AdminQueryResponse = Readonly<{
  executedAtUtc: string;
  funnelGeneratedAtUtc?: string;
  resultSets: ReadonlyArray<AdminQueryResultSet>;
}>;
