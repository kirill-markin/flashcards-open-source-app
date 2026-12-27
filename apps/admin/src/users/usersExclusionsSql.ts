import {
  automatedActorIdsSqlLines,
  automationInstallationActorIdsSqlLines,
  excludedActorIdsSqlLines,
  excludedAdminActorIdsSqlLines,
  excludedListedActorIdsSqlLines,
  excludedTestEmailActorIdsSqlLines,
  probableAndroidBurstActorIdsSqlLines,
  probableScraperFleetActorIdsSqlLines,
  sandboxBillingActorIdsSqlLines,
  testDistributionInstallationActorIdsSqlLines,
} from "../../../backend/src/reviewMetricsSql";
import { buildInPredicateSql } from "../filters/filterSql";
import { escapeSqlStringLiteral } from "../sql";

// Keep the labels and order of buildExcludedActorReasonSql. Its per-row IN subplans rescan the
// automated-client set for every settings row once that set outgrows Postgres's hash budget.
const reasons = [
  ["test email", excludedTestEmailActorIdsSqlLines],
  ["admin", excludedAdminActorIdsSqlLines],
  ["exclusion list", excludedListedActorIdsSqlLines],
  ["automated client", automatedActorIdsSqlLines],
  ["automation guest install", automationInstallationActorIdsSqlLines],
  ["test distribution install", testDistributionInstallationActorIdsSqlLines],
  ["sandbox billing", sandboxBillingActorIdsSqlLines],
  ["probable Android test burst", probableAndroidBurstActorIdsSqlLines],
  ["scraper fleet", probableScraperFleetActorIdsSqlLines],
] as const;

export function buildExcludedUsersSql(): string {
  return `SELECT DISTINCT actor_id FROM (
    ${excludedActorIdsSqlLines.join("\n    ")}
  ) AS excluded(actor_id)`;
}

export function buildUserExclusionReasonsSql(visibleIds: ReadonlyArray<string> | null): string {
  const sources = reasons.map(([label, lines], ordinal) => `SELECT actor_id, ${ordinal} AS ordinal, ${escapeSqlStringLiteral(label)} AS reason
      FROM (
        ${lines.join("\n        ")}
      ) AS source(actor_id)`);
  // Several installations can supply the same reason. Keep only one copy per actor.
  return `SELECT actor_id, array_agg(reason ORDER BY ordinal) AS reasons
    FROM (
      SELECT DISTINCT actor_id, ordinal, reason
      FROM (
        ${sources.join("\n      UNION ALL\n      ")}
      ) AS matches
      WHERE actor_id IN (
        SELECT pg_catalog.lower(user_id) FROM org.user_settings
        ${visibleIds === null ? "" : `WHERE ${buildInPredicateSql("user_id", visibleIds)}`}
      )
    ) AS distinct_reasons
    GROUP BY actor_id`;
}
