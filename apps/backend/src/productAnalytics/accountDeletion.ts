import type { DatabaseExecutor } from "../database";
import { productAnalyticsBrowserRawSignalPropertyNames } from "./catalog";

type AnalyticsPersonUserIdRow = Readonly<{
  user_id: string;
}>;

// Client-chosen anonymous IDs must never enter the person namespace.
export async function loadAnalyticsUserIdsForPersonInExecutor(
  executor: DatabaseExecutor,
  appUserId: string,
): Promise<ReadonlyArray<string>> {
  const result = await executor.query<AnalyticsPersonUserIdRow>(
    [
      "WITH RECURSIVE identity_edges AS (",
      "SELECT source_guest_user_id AS source_user_id, target_user_id",
      "FROM auth.guest_upgrade_history",
      "UNION",
      "SELECT anonymous_id::text, user_id::text FROM analytics.identity_links",
      "WHERE source = 'server_derived'",
      "), person_user_ids AS (",
      "SELECT seed.user_id, ARRAY[seed.user_id] AS visited_user_ids",
      "FROM unnest(ARRAY[$1::text] || auth.account_retirement_aliases()) AS seed(user_id)",
      "UNION ALL",
      "SELECT edge.source_user_id,",
      "person_user_ids.visited_user_ids || edge.source_user_id",
      "FROM identity_edges AS edge",
      "JOIN person_user_ids ON edge.target_user_id = person_user_ids.user_id",
      "WHERE NOT edge.source_user_id = ANY(person_user_ids.visited_user_ids)",
      ")",
      "SELECT DISTINCT user_id FROM person_user_ids",
    ].join(" "),
    [appUserId],
  );
  const userIds = new Set<string>([appUserId]);

  for (const row of result.rows) {
    userIds.add(row.user_id);
  }

  return [...userIds];
}

/**
 * One pseudonym preserves the person's history across account and guest IDs.
 * Clear joinable identifiers and remove identity links in the same transaction
 * so the pseudonym cannot be resolved back to the person.
 */
export async function anonymizeProductAnalyticsInExecutor(
  executor: DatabaseExecutor,
  appUserId: string,
  anonymizedUserId: string,
): Promise<ReadonlyArray<string>> {
  const personUserIds = await loadAnalyticsUserIdsForPersonInExecutor(executor, appUserId);

  // Resolve installations before clearing event identities and links. Shared-device profiles are
  // removed in full: their first country and sparse history may predate the latest owner.
  await executor.query(
    [
      "DELETE FROM analytics.installation_profiles",
      "WHERE user_id = ANY($1::uuid[])",
      "OR (anonymous_id, platform) IN (",
      "SELECT anonymous_id, platform FROM analytics.product_events",
      "WHERE user_id = ANY($1::uuid[]) AND anonymous_id IS NOT NULL",
      ")",
      "OR anonymous_id IN (",
      "SELECT anonymous_id FROM analytics.identity_links",
      "WHERE user_id = ANY($1::uuid[]) AND source = 'authenticated_client'",
      ")",
    ].join(" "),
    [personUserIds],
  );

  await executor.query(
    [
      "UPDATE analytics.product_events SET",
      "user_id = $1::uuid,",
      "subject_user_id = $1::uuid,",
      "anonymous_id = NULL,",
      "session_id = NULL,",
      "guest_session_id = NULL,",
      "workspace_id = NULL,",
      "request_id = NULL,",
      "device_model = NULL,",
      "os_version = NULL,",
      "timezone = NULL,",
      "device_locale = NULL,",
      "ui_locale = NULL,",
      "country = NULL,",
      // automated_client stays: it is a verdict, and clearing it would return a deleted bot's
      // history to every report that excludes automated traffic.
      "network_asn = NULL,",
      "user_agent_chrome_major = NULL,",
      "client_hint_chromium_major = NULL,",
      // The raw browser values describe one device closely; the coarse automation and screen
      // width bucket stay, like the other coarse facts.
      "event_properties = event_properties - $3::text[],",
      "identity_state = 'anonymized'",
      "WHERE user_id = ANY($2::uuid[])",
    ].join(" "),
    [anonymizedUserId, personUserIds, productAnalyticsBrowserRawSignalPropertyNames],
  );
  await executor.query(
    [
      "UPDATE analytics.guest_browser_checks SET",
      "guest_user_id = $1::uuid,",
      "network_asn = NULL,",
      "user_agent_chrome_major = NULL,",
      "client_hint_chromium_major = NULL,",
      "user_agent_browser_major = NULL",
      "WHERE guest_user_id = ANY($2::uuid[])",
    ].join(" "),
    [anonymizedUserId, personUserIds],
  );
  await executor.query(
    "DELETE FROM analytics.identity_links WHERE user_id = ANY($1::uuid[])",
    [personUserIds],
  );

  return personUserIds;
}

/**
 * The role can update only restore fields, so erasure deletes the row keyed by actor_id.
 * Run only for permanent deletion after removing org.user_settings. The restore
 * guard rejects deleting a restored exclusion for a live account. A demo reset
 * keeps the row so the detector cannot re-exclude a restored account.
 */
export async function eraseAnalyticsExclusionsInExecutor(
  executor: DatabaseExecutor,
  personUserIds: ReadonlyArray<string>,
): Promise<void> {
  await executor.query(
    [
      "DELETE FROM analytics.excluded_actors",
      "WHERE actor_id IN (",
      "SELECT pg_catalog.lower(pg_catalog.btrim(person_user_id))",
      "FROM pg_catalog.unnest($1::text[]) AS person_user_id",
      ")",
    ].join(" "),
    [personUserIds],
  );
}
