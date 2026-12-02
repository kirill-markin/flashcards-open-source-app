import { funnelConversionWindowDays } from "../reports/funnels/funnelConversionWindow";
import type { AnalyticsFilterState } from "./analyticsFilters";
import {
  buildExcludedActorSqlLines,
  buildInPredicateSql,
  buildNonAutomatedClientRowsFilterSql,
  buildSubqueryMembershipSql,
} from "./filterSql";

/**
 * Every completed catalog install, as one row per install carrying the deck version the install
 * itself recorded. The installed-deck predicate below and the deck option list both read this one
 * fragment, so an installed deck always means the same evidence.
 *
 * THIS DELIBERATELY ASKS NOTHING ABOUT A CLICK. `package_version_id` is a property of
 * `catalog_deck_installed` itself, and both it and `install_journey_id` are optional on that event
 * (`docs/catalog-install-funnel.md`, whose acceptance keeps a legacy confirm carrying no journey id
 * valid). An install whose click was never recorded - a legacy one, or one whose click never reached
 * the public collector that must never block an install - still names the deck it installed, so
 * requiring a click here would drop those people and never even offer their deck version.
 *
 * There is deliberately no date bound: this answers what a person ever installed, over that person's
 * whole history.
 */
export function buildCatalogInstalledDeckVersionsSql(): string {
  return [
    "SELECT",
    "  installs.actor_id,",
    "  installs.event_properties ->> 'package_version_id' AS package_version_id,",
    "  installs.event_properties ->> 'package_slug' AS package_slug",
    "FROM analytics.product_events_resolved AS installs",
    "WHERE installs.event_name = 'catalog_deck_installed'",
    "  AND installs.origin = 'server'",
    "  AND installs.actor_id IS NOT NULL",
  ].join("\n");
}

/**
 * Picking no deck keeps every user, as on the users field.
 *
 * This restricts people rather than rows, and it restricts them on their whole history rather than
 * inside the selected range, so what it keeps is "users who ever completed an install of one of these
 * deck versions" - whether or not the click that led there was ever recorded. Its own option list is
 * a strict subset of what this matches, because the list restates the shared actor exclusions and the
 * delisted `test` one on purpose and this restates none of them.
 */
function buildInstalledDecksFilterSql(
  actorIdSqlExpression: string,
  installedDecks: ReadonlyArray<string>,
): string {
  if (installedDecks.length === 0) {
    return "TRUE";
  }

  return buildSubqueryMembershipSql(actorIdSqlExpression, [
    "  SELECT installed_decks.actor_id::text",
    "  FROM (",
    buildCatalogInstalledDeckVersionsSql(),
    "  ) AS installed_decks",
    `  WHERE ${buildInPredicateSql("installed_decks.package_version_id", installedDecks)}`,
  ]);
}

/**
 * Every completed catalog install attributed to one originating site click, as one row per install
 * carrying the properties of that click. The four click-dimension predicates below and their four
 * option lists all read this one fragment, so an attribution value always means the same evidence.
 *
 * TWO BRIDGES, ONE CLICK PER INSTALL. `catalog_install_clicked` is sent before sign-in, so only the
 * server-origin `catalog_deck_installed` names the person, and a click reaches it in one of two ways,
 * both also requiring the same `package_version_id`:
 *   - the shared identity: the click resolves to the install's own `actor_id` through the
 *     `analytics_visitor` cookie, and the install falls within `funnelConversionWindowDays`
 *     of it. Of the clicks in those days before the install, the install takes the earliest by
 *     `occurred_at` then `event_id`.
 *   - the per-attempt `install_journey_id`, which only rows written before the producers dropped it
 *     carry, on the first click of that journey. It stays because those clicks share no identity with
 *     anything: a click that claimed no visitor cookie is stored under its journey id
 *     (`readAnonymousId` in `apps/backend/src/productAnalytics/anonymousEvent.ts`), so without this
 *     bridge every pre-move install would lose its attribution. Where an install is reached both
 *     ways, the journey click wins, because that key was written by the one attempt that installed.
 * `DISTINCT ON` the install's `event_id` is what keeps an install reached both ways a single row.
 *
 * A click that never became an install names nobody and can therefore never match, and an install
 * with no qualifying click carries no attribution at all - which is why the installed-deck fragment
 * above reads the install alone. There is deliberately no date bound: the window only relates a click
 * to its install, the journey bridge needs none because its key names one attempt, and this answers
 * what a person's installs were ever attributed to.
 *
 * The install side drops the delisted `test` deck by the install's own slug and applies
 * `buildExcludedActorSqlLines` to the installing actor, so a value only such an install carried is
 * neither offered nor matched. The click side drops a row marked as an automated client's, which is
 * the one exclusion the install's actor cannot make for it on the journey bridge, where the click
 * shares no identity with the install; on the actor bridge the install's own actor already carries it.
 *
 * Each side is read in one `MATERIALIZED` pass and both bridges are hash-joinable equalities on it,
 * because an equality on `actor_id` can never become an index qual on the view (see
 * `buildActorMembershipSql` in the funnel query) and this sits on the critical path of every General
 * and Audience load.
 *
 * `placement`, `source` and `device_category` are properties of the click event, while `device_locale`
 * is a view column on the click row. An empty locale is the absence of a reported browser language
 * rather than a value, so it is folded to NULL and can then be neither offered nor matched.
 */
export function buildCatalogInstallAttributionSql(): string {
  const clickColumnsSql = [
    "    clicks.placement,",
    "    clicks.source,",
    "    clicks.device_category,",
    "    clicks.device_locale",
  ];

  return [
    "WITH attribution_installs AS MATERIALIZED (",
    "  SELECT",
    "    installs.event_id,",
    "    installs.actor_id,",
    "    installs.occurred_at,",
    "    installs.event_properties ->> 'package_version_id' AS package_version_id,",
    "    installs.event_properties ->> 'install_journey_id' AS install_journey_id",
    "  FROM analytics.product_events_resolved AS installs",
    "  WHERE installs.event_name = 'catalog_deck_installed'",
    "    AND installs.origin = 'server'",
    "    AND installs.actor_id IS NOT NULL",
    "    AND installs.event_properties ->> 'package_slug' IS DISTINCT FROM 'test'",
    ...buildExcludedActorSqlLines("installs.actor_id::text"),
    "), attribution_clicks AS MATERIALIZED (",
    "  SELECT",
    "    candidate_clicks.event_id,",
    "    candidate_clicks.actor_id,",
    "    candidate_clicks.occurred_at,",
    "    candidate_clicks.event_properties ->> 'package_version_id' AS package_version_id,",
    "    candidate_clicks.event_properties ->> 'install_journey_id' AS install_journey_id,",
    "    candidate_clicks.event_properties ->> 'placement' AS placement,",
    "    candidate_clicks.event_properties ->> 'source' AS source,",
    "    candidate_clicks.event_properties ->> 'device_category' AS device_category,",
    "    NULLIF(candidate_clicks.device_locale, '') AS device_locale",
    "  FROM analytics.product_events_resolved AS candidate_clicks",
    "  WHERE candidate_clicks.event_name = 'catalog_install_clicked'",
    "    AND candidate_clicks.origin = 'client'",
    "    AND candidate_clicks.trust_level = 'anonymous_client'",
    // Load-bearing on the journey bridge alone, and kept for it. That bridge matches a click that
    // claimed no visitor, whose actor is its own journey id and so is never the install's, so the
    // exclusion rule the install side applies to the installing actor never reads that click: this
    // predicate is the only thing that can drop it. Only rows written before the producers dropped
    // `install_journey_id` reach it, and the query is deliberately unbounded in time, so that window
    // is still read. On the actor bridge below it is redundant - a marked click actor equals the
    // install's actor there, which `buildExcludedActorSqlLines` has already dropped above.
    // See `buildNonAutomatedClientRowsFilterSql`.
    `    AND ${buildNonAutomatedClientRowsFilterSql("candidate_clicks.automated_client")}`,
    ")",
    "SELECT DISTINCT ON (attributed.install_event_id)",
    "  attributed.actor_id,",
    "  attributed.placement,",
    "  attributed.source,",
    "  attributed.device_category,",
    "  attributed.device_locale",
    "FROM (",
    "  SELECT",
    "    installs.event_id AS install_event_id,",
    "    1 AS bridge_rank,",
    "    installs.actor_id,",
    ...clickColumnsSql,
    "  FROM attribution_installs AS installs",
    "  JOIN (",
    "    SELECT DISTINCT ON (journey_clicks.install_journey_id) journey_clicks.*",
    "    FROM attribution_clicks AS journey_clicks",
    "    WHERE journey_clicks.install_journey_id IS NOT NULL",
    "    ORDER BY",
    "      journey_clicks.install_journey_id,",
    "      journey_clicks.occurred_at,",
    "      journey_clicks.event_id",
    "  ) AS clicks",
    "    ON clicks.install_journey_id = installs.install_journey_id",
    "    AND clicks.package_version_id = installs.package_version_id",
    "  UNION ALL",
    // Parenthesized so this `ORDER BY` picks this branch's first click rather than sorting the union.
    "  (",
    "    SELECT DISTINCT ON (installs.event_id)",
    "      installs.event_id AS install_event_id,",
    "      2 AS bridge_rank,",
    "      installs.actor_id,",
    ...clickColumnsSql.map((line) => `  ${line}`),
    "    FROM attribution_installs AS installs",
    "    JOIN attribution_clicks AS clicks",
    "      ON clicks.actor_id = installs.actor_id",
    "      AND clicks.package_version_id = installs.package_version_id",
    "      AND clicks.occurred_at <= installs.occurred_at",
    `      AND installs.occurred_at <= clicks.occurred_at + INTERVAL '${funnelConversionWindowDays} days'`,
    "    ORDER BY installs.event_id, clicks.occurred_at, clicks.event_id",
    "  )",
    ") AS attributed",
    "ORDER BY attributed.install_event_id, attributed.bridge_rank",
  ].join("\n");
}

/**
 * The whole catalog selection at once: picking nothing in every one of the five fields is the absence
 * of a filter, as on the users field.
 *
 * This restricts people rather than rows, and it restricts them on their whole history rather than
 * inside the selected range. The four click dimensions are all applied to the same attributed
 * install, so narrowing two of them asks for one install whose own click carried both values rather
 * than for two unrelated installs. A narrowed deck stands next to them as its own condition, because
 * it is read from the install event itself and therefore also holds for the installs whose click was
 * never recorded.
 */
export function buildCatalogAttributionFiltersSql(
  actorIdSqlExpression: string,
  filters: AnalyticsFilterState,
): string {
  const clickSelections: ReadonlyArray<Readonly<{
    columnSqlName: string;
    values: ReadonlyArray<string>;
  }>> = [
    { columnSqlName: "placement", values: filters.catalogPlacements },
    { columnSqlName: "source", values: filters.catalogSources },
    { columnSqlName: "device_category", values: filters.catalogDeviceCategories },
    { columnSqlName: "device_locale", values: filters.catalogClickBrowserLanguages },
  ];
  const narrowedSelections = clickSelections.filter((selection) => selection.values.length > 0);
  const clickAttributionSql = narrowedSelections.length === 0
    ? "TRUE"
    : buildSubqueryMembershipSql(actorIdSqlExpression, [
      "  SELECT install_attribution.actor_id::text",
      "  FROM (",
      buildCatalogInstallAttributionSql(),
      "  ) AS install_attribution",
      `  WHERE ${narrowedSelections
        .map((selection) => buildInPredicateSql(
          `install_attribution.${selection.columnSqlName}`,
          selection.values,
        ))
        .join("\n    AND ")}`,
    ]);
  const narrowedPredicateSql = [
    buildInstalledDecksFilterSql(actorIdSqlExpression, filters.installedDecks),
    clickAttributionSql,
  ].filter((predicateSql) => predicateSql !== "TRUE");

  if (narrowedPredicateSql.length === 0) {
    return "TRUE";
  }

  // Parenthesized as a whole, so a caller can drop it into an `OR` branch as safely as into an
  // `AND` chain.
  return `(${narrowedPredicateSql.join("\n  AND ")})`;
}
