import { buildNonAutomatedClientRowsFilterSql } from "./filterSql";
import { laterCalendarDate } from "./reportValues";
import { escapeSqlStringLiteral } from "./sql";

/**
 * The first UTC day a cookieless visitor can be counted from, whatever range is selected.
 *
 * `analytics.product_events_resolved.daily_visitor_hash` reached production at 18:25 UTC on
 * 2026-09-22 (`db/migrations/0144_anonymous_client_daily_visitor_hash.sql`), so that day is partial
 * and this is the first whole one.
 */
const funnelDailyVisitorHashStartDate = "2026-09-23";

/**
 * The days a hashed row may be counted in, as `AND`-joined predicates on `rowAlias`: the caller's
 * selected range, its start raised to the hash's own start date.
 *
 * THE BOUND IS THE SALT DAY, `buildHashedVisitorDaySql`'s own column, and not the `occurred_at` every
 * other report bounds on. It has to be the column the person is keyed on, because the two name
 * different days around midnight: `occurred_at` is `server_received_at` minus the send delay, so a
 * row of a salt-day inside the range can carry an `occurred_at` outside it. Bounding on `occurred_at`
 * would then keep part of a person's day and drop the rest; on this bound a person-day is whole or
 * absent.
 */
export function buildHashedVisitorDayRangeSqlLines(
  rowAlias: string,
  from: string,
  to: string,
): ReadonlyArray<string> {
  const hashedFrom = laterCalendarDate(from, funnelDailyVisitorHashStartDate);
  const visitorDaySql = buildHashedVisitorDaySql(rowAlias);
  return [
    `${visitorDaySql} >= ${escapeSqlStringLiteral(hashedFrom)}::date`,
    `${visitorDaySql} <= ${escapeSqlStringLiteral(to)}::date`,
  ];
}

/** Every marketing-site row of a cookieless visitor, before the cleanup `buildHashedSiteVisitorRowSqlLines` adds. */
export function buildHashedSiteRowSqlLines(rowAlias: string): ReadonlyArray<string> {
  return [
    `${rowAlias}.origin = 'client'`,
    `${rowAlias}.trust_level = 'anonymous_client'`,
    `${rowAlias}.daily_visitor_hash IS NOT NULL`,
  ];
}

/**
 * A marketing-site row of a cookieless visitor, as `AND`-joined predicates on `rowAlias`.
 *
 * `daily_visitor_hash` is non-NULL only on the credential-free site rows of a browser that carries no
 * visitor cookie, and never on a consent fact, so it is both the person key and the test for
 * belonging to this cohort. Such a row has a NULL `actor_id` by construction: it has no cookie and no
 * account to resolve to, and the hash is deliberately never made one
 * (`db/migrations/0144_anonymous_client_daily_visitor_hash.sql`).
 *
 * THE SHARED EXCLUSION RULE CANNOT REACH THIS COHORT, and that is a property of the data rather than
 * an omission here. `buildExcludedActorSqlLines` drops a person by their actor - a test address, an
 * ever-admin address, an entry on the exclusion list - and these rows have no actor to test, so an
 * admin browsing the site without consenting is counted among the hashed people.
 *
 * TWO ARMS OF THAT RULE DO REACH THEM, because each names a row or a hash rather than a person, so
 * neither needs an actor. The automated verdict is written onto the row: a browser-day reported by a
 * bot, a crawler, a headless browser or a request carrying no `User-Agent` never becomes a hashed
 * person at all. `buildNonAutomatedClientRowsFilterSql` owns that predicate and the reason it keeps
 * NULL, which on these rows is one stored before the marker shipped and is a real visitor. The
 * scraper fleet lists its browser-days by hash
 * (`db/migrations/0245_probable_scraper_fleet_check_bursts.sql`), as one uncorrelated
 * `NOT IN` set.
 */
export function buildHashedSiteVisitorRowSqlLines(rowAlias: string): ReadonlyArray<string> {
  return [
    ...buildHashedSiteRowSqlLines(rowAlias),
    buildNonAutomatedClientRowsFilterSql(`${rowAlias}.automated_client`),
    [
      `${rowAlias}.daily_visitor_hash NOT IN (`,
      "  SELECT probable_scraper_fleet.subject_id",
      "  FROM analytics.probable_scraper_fleet_visitors AS probable_scraper_fleet",
      "  WHERE probable_scraper_fleet.subject_kind = 'daily_visitor_hash'",
      ")",
    ].join("\n"),
  ];
}

/**
 * The UTC day of a hashed row, which is half of that cohort's person key.
 *
 * A hash is rotated daily against a salt the reporting role cannot read, so it names one browser for
 * one UTC day and nothing beyond it. Keying on the pair rather than on the hash alone makes two days
 * two people without depending on the hash's construction never colliding across days.
 *
 * THE DAY IS `server_received_at`'s, NOT `occurred_at`'s, because that is the day whose salt made
 * the hash: the backend picks the salt by `toUtcDay(row.serverReceivedAt)`
 * (`apps/backend/src/productAnalytics/dailyVisitorHash.ts`), as the column comment in
 * `db/migrations/0144_anonymous_client_daily_visitor_hash.sql` states. `occurred_at` is the
 * skew-corrected `server_received_at - (client_sent_at - client_occurred_at)`
 * (`db/migrations/0114_product_analytics_storage.sql`), so the two differ by the send delay and
 * around midnight they name different days. Keying on `occurred_at` would let one browser's single
 * salt-day split across two person keys, or put a click on the other side of the day from the view
 * it followed; keying on the salt's own day cannot, because a hash value exists for exactly one of
 * these days by construction. The view is `analytics.product_events_resolved`, which projects
 * `server_received_at` and grants it to `reporting_readonly` in that same migration. The range
 * bounds are this same day rather than `occurred_at`, for the reason
 * `buildHashedVisitorDayRangeSqlLines` gives: only a bound on the key's own column can keep a
 * person-day whole at the edges of the range.
 */
export function buildHashedVisitorDaySql(rowAlias: string): string {
  return `(${rowAlias}.server_received_at AT TIME ZONE 'UTC')::date`;
}
