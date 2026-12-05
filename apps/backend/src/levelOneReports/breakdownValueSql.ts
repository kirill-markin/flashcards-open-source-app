import { escapeSqlStringLiteral } from "./sql";

export const breakdownUnknownValue = "Unknown";

/** A breakdown value read through `valueSql`, Unknown when it is NULL or empty. */
export function buildBreakdownValueSql(valueSql: string): string {
  return `COALESCE(NULLIF(${valueSql}, ''), ${escapeSqlStringLiteral(breakdownUnknownValue)})`;
}
