import { escapeSqlStringLiteral } from "../../sql";
import { eventDeviceLabels } from "../../../../backend/src/levelOneReports/eventDeviceSql";
import { buildBreakdownResultsSql } from "./breakdownQuery";

export { buildEventDeviceSql } from "../../../../backend/src/levelOneReports/eventDeviceSql";

/** Keep every observed device category in a fixed order. */
export function buildDeviceBreakdownSql(ctesSql: string): string {
  const rankCases = eventDeviceLabels.map((label, index) => `WHEN ${escapeSqlStringLiteral(label)} THEN ${index + 1}`);
  return buildBreakdownResultsSql(`${ctesSql}, series_counts AS (
  SELECT bucket_date, dimension_value AS series_value, value_count,
    CASE dimension_value ${rankCases.join(" ")} END AS series_rank
  FROM measured_values
)`);
}
