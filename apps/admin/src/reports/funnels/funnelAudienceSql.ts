import type { AnalyticsDateRange, AnalyticsFilterState } from "../../filters/analyticsFilters";
import { buildEventPlatformsFilterSql } from "../../filters/filterSql";
import { escapeSqlStringLiteral } from "../../sql";
import { buildHashedVisitorDaySql } from "../../../../backend/src/levelOneReports/hashedVisitorSql";
export * from "../../../../backend/src/levelOneReports/hashedVisitorSql";

// Who counts as a person beyond an identified actor - a registered account, a cookieless hashed
// visitor - expressed once against `analytics.product_events_resolved` for every report that asks.

/**
 * The first UTC day a cookieless row's ingest-time `country` is tested from under a country
 * selection. The collector began storing it partway through 2026-09-25
 * (`db/migrations/0158_anonymous_event_country.sql`), and earlier rows carry NULL.
 */
export const hashedVisitorCountryStartDate = "2026-09-26";

/** A funnel section's range note for `hashedVisitorCountryStartDate`, or `null`. */
export function buildHashedVisitorCountryStartDateNote(
  connectionCountries: AnalyticsFilterState["connectionCountries"],
  dateRange: AnalyticsDateRange,
): string | null {
  return connectionCountries.length > 0 && dateRange.from < hashedVisitorCountryStartDate
    ? `With a country selected, cookieless visitors count from ${hashedVisitorCountryStartDate}, the first full UTC day their rows carry a country, so none are counted before that day.`
    : null;
}

/**
 * A REAL, NON-GUEST ACCOUNT, as one SQL boolean expression over one actor, and the one place that
 * rule is written.
 *
 * The signal is a `auth.user_identities` row for the actor. That table accepts only
 * `provider_type = 'cognito'` by its own CHECK (`db/migrations/0031_guest_ai_identity_and_quota.sql`),
 * so a row exists exactly when a Cognito sign-in has bound that app user id, and
 * `db/migrations/0066_reporting_readonly_operational_analytics.sql` grants `reporting_readonly`
 * SELECT on its `provider_type`, `user_id` and `created_at`. A one-time backfill in migration 0031
 * gave every account that predates the table an identity row, so old accounts are covered too.
 *
 * IT ANSWERS "EVER REGISTERED", and it does so through both conversion shapes rather than only the
 * visible one:
 *   - a bound completion, the ordinary first-ever conversion, keeps the guest's own user id and binds
 *     the Cognito subject to it (`bindCognitoIdentityMappingInExecutor` in
 *     `apps/backend/src/guestAuth/upgrade/index.ts`). No upgrade-history row and no identity link are
 *     written, and `actor_id` never changes, so the new `auth.user_identities` row is the only
 *     evidence in the database that this person stopped being a guest;
 *   - a merge, or a web sign-in link, writes an `analytics.identity_links` row and the view's
 *     `first_guest_upgrade_link` arm rewrites `actor_id` to the target account's user id, which has an
 *     identity row of its own.
 * Either way the person's whole history, including the steps they took while still a guest, resolves
 * to an actor this test keeps, which is exactly the decision: a guest who later registered is in.
 *
 * NEITHER `org.user_settings` NOR `auth.guest_sessions` CAN STAND IN FOR IT. A guest gets an
 * `org.user_settings` row at session creation with a NULL email
 * (`ensureUserSettingsRowInExecutor` in `apps/backend/src/workspaces/create.ts`), so the presence of a
 * row proves nothing; the email is a usable proxy but a leakier one, because a Cognito token with no
 * email claim leaves a genuine account's email NULL. And a bound completion deliberately leaves the
 * guest session live under what is now the account's id, so an existing guest session is not evidence
 * of a guest.
 *
 * THE STORED SIDE IS FOLDED AND THE ACTOR SIDE IS NOT, for the reason `buildExcludedActorSqlLines`
 * gives in full: `auth.user_identities.user_id` is an unconstrained TEXT key, while every caller
 * passes `actor_id::text`, which renders canonical lowercase hex. The stored side is deliberately not
 * cast to `uuid` either, because the `'local'` id seeded by `db/migrations/0001_initial_schema.sql`
 * is not one and the cast would abort the statement rather than fail to match.
 *
 * A PERSON WHO DELETED THEIR ACCOUNT READS AS NOT SIGNED IN. Account deletion removes the
 * `org.user_settings` row and the identity row cascades with it
 * (`apps/backend/src/auth/accountDeletion.ts`), while their events survive under a per-deletion
 * pseudonym. It therefore names who is still a registered account rather than who ever
 * completed a registration, and it is the one case where those two differ.
 */
export function buildSignedInActorSql(actorIdSqlExpression: string): string {
  return [
    "EXISTS (",
    "    SELECT 1",
    "    FROM auth.user_identities AS signed_in_identities",
    "    WHERE signed_in_identities.provider_type = 'cognito'",
    `      AND pg_catalog.lower(signed_in_identities.user_id) = ${actorIdSqlExpression}`,
    "  )",
  ].join("\n");
}

/**
 * The selection a hashed page view answers itself, as `AND` lines.
 *
 * The platform is read off the row through `platformSqlExpression`, which the caller passes so that
 * the hashed arm asks its funnel's own platform question rather than a second one: the blog funnel
 * compares the bare column, where a NULL platform matches nothing, and the deck funnel compares
 * `COALESCE(..., 'unattributed')`, where a NULL platform is a selectable value. Deriving it
 * here instead would let a cookieless row with a NULL platform enter a cohort the identical
 * identified row is dropped from, under the default selection. The public collector stamps every
 * anonymous site row as web and no client can override it, so a selection without web empties the
 * hashed cohort either way, which is the same thing it does to the identified one.
 *
 * The app interface language and the connection country are the row's own `ui_locale` and
 * ingest-time `country`, rather than the person-level tests `buildAppUiLanguagesFilterSql` and
 * `buildConnectionCountriesFilterSql` apply to an actor: a hashed person is one page view's worth of
 * evidence, with no history and no installation to ask. A country selection also starts the
 * person-day at `hashedVisitorCountryStartDate`.
 */
export function buildHashedPageViewFilterSqlLines(
  rowAlias: string,
  platformSqlExpression: string,
  filters: AnalyticsFilterState,
): ReadonlyArray<string> {
  return [
    `${buildEventPlatformsFilterSql(platformSqlExpression, filters.eventPlatforms)}`,
    ...(filters.appUiLanguages.length === 0 ? [] : [
      `${rowAlias}.ui_locale IN (${filters.appUiLanguages.map(escapeSqlStringLiteral).join(", ")})`,
    ]),
    ...(filters.connectionCountries.length === 0 ? [] : [
      `${rowAlias}.country IN (${filters.connectionCountries.map(escapeSqlStringLiteral).join(", ")})`,
      `${buildHashedVisitorDaySql(rowAlias)} >= ${escapeSqlStringLiteral(hashedVisitorCountryStartDate)}::date`,
    ]),
  ];
}
