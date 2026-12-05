import type { ProductEventDeviceType, ReviewEventPlatform } from "../../adminApi";
import type { AnalyticsDateRange } from "../../filters/analyticsFilters";
import { escapeSqlStringLiteral } from "../../sql";
import { buildEventDeviceSql } from "../levelOneMetrics/deviceBreakdownQuery";
import { buildReportBucketSql, type ReportPeriod } from "../levelOneMetrics/reportPeriod";
import { appOpenRowsFromSql, buildAppOpenRangeRowsFromSql } from "../../../../backend/src/levelOneReports/appOpenActivitySql";
export {
  appOpenActivitySource,
  buildAppOpenActivityCtesSql,
  buildAppOpenLastOpensCteSql,
  buildLastAppOpenVersionPeopleCtesSql,
} from "../../../../backend/src/levelOneReports/appOpenActivitySql";

/**
 * The `app_open_first_use_platform` CTE, composed after `buildAppOpenActivityCtesSql`: for each person
 * whose first open falls in `range`, the `platform` of the `app_opened` that is that first open
 * (earliest `occurred_at`, then `event_id`).
 */
export function buildAppOpenFirstUsePlatformCteSql(range: AnalyticsDateRange): string {
  return `app_open_first_use_platform AS (
  SELECT DISTINCT ON (range_opens.actor_id) range_opens.actor_id, range_opens.platform
  FROM (
    SELECT events.actor_id::text AS actor_id, events.occurred_at, events.event_id, events.platform
    ${appOpenRowsFromSql}
      AND events.occurred_at >= (${escapeSqlStringLiteral(range.from)}::date)::timestamp AT TIME ZONE 'UTC'
      AND events.occurred_at < (${escapeSqlStringLiteral(range.to)}::date + 1)::timestamp AT TIME ZONE 'UTC'
  ) AS range_opens
  JOIN app_open_first_use ON app_open_first_use.actor_id = range_opens.actor_id
    AND app_open_first_use.first_use_date = (range_opens.occurred_at AT TIME ZONE 'UTC')::date
  ORDER BY range_opens.actor_id, range_opens.occurred_at, range_opens.event_id
)`;
}

export function buildAppOpenRangeDevicesCteSql(
  period: ReportPeriod,
  range: AnalyticsDateRange,
  eventPlatforms: ReadonlyArray<ReviewEventPlatform>,
  eventDeviceTypes: ReadonlyArray<ProductEventDeviceType>,
  appVersions: ReadonlyArray<string>,
): string {
  return `app_open_range_devices AS (
  SELECT range_opens.bucket_date, range_opens.actor_id, range_opens.device
  FROM (
    SELECT events.actor_id::text AS actor_id,
      (events.occurred_at AT TIME ZONE 'UTC')::date AS activity_date,
      ${buildReportBucketSql(period, "(events.occurred_at AT TIME ZONE 'UTC')::date")} AS bucket_date,
      ${buildEventDeviceSql("events", "events.device_model")} AS device
    ${buildAppOpenRangeRowsFromSql(range, eventPlatforms, eventDeviceTypes, appVersions)}
  ) AS range_opens
  JOIN app_open_activity USING (actor_id, activity_date)
  WHERE range_opens.device IS NOT NULL
)`;
}
