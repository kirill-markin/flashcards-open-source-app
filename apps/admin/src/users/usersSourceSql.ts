import type { AnalyticsDateRange } from "../filters/analyticsFilters";
import {
  buildConnectionCountrySamplesSql,
  buildInPredicateSql,
  buildTrustedActorRowsFilterSql,
} from "../filters/filterSql";
import { formatCalendarDate } from "../reports/reportValues";
import { isUuid } from "./userPage/userSubjectSql";
import { buildCurrentAccessColumnsSql, buildCurrentAccessSql } from "./accessTierSql";
import { buildExcludedUsersSql, buildUserExclusionReasonsSql } from "./usersExclusionsSql";
import { userSettingsFields, type UserSettingsField } from "./userSettingsFields";

export const actorIdSql = "pg_catalog.lower(settings.user_id)";

const currentAccessSql = buildCurrentAccessColumnsSql("current_access");

/**
 * The SQL each Users-list column's filter and sort read, keyed by the column ids `UsersPage` declares, over
 * the joins of `buildUsersSourceSql`. A date is the raw `timestamptz`, and a list a `text[]`, empty for no values.
 */
export const userColumnSql = {
  "user-id": "settings.user_id",
  email: "settings.email",
  kind: `CASE WHEN EXISTS (
        SELECT 1 FROM auth.user_identities AS identities WHERE identities.user_id = settings.user_id
      ) THEN 'account' ELSE 'guest' END`,
  "merged-guest": `${actorIdSql} IN (SELECT anonymous_id::text FROM analytics.identity_links WHERE source = 'server_derived')`,
  "merged-into": "merged_guests.account_user_id",
  "guests-merged-in": "COALESCE(guest_upgrades.merged_in_count, 0)",
  "guest-sessions": "COALESCE(guest_session_counts.session_count, 0)",
  excluded: "exclusions.actor_id IS NOT NULL",
  "exclusion-reason": "COALESCE(exclusions.reasons, ARRAY[]::text[])",
  // actor_id is the primary key. Restored entries still count.
  "exclusion-list-entries": "(exclusion_entries.actor_id IS NOT NULL)::int",
  created: "settings.created_at",
  "identity-created": "identities.created_at",
  "first-seen": "activity.first_seen_at",
  "last-active": "activity.last_active_at",
  "active-days": "COALESCE(activity.active_days, 0)",
  events: "COALESCE(activity.event_count, 0)",
  "first-seen-every-trust": "activity.every_trust_first_seen_at",
  "last-seen-every-trust": "activity.every_trust_last_seen_at",
  "active-days-every-trust": "COALESCE(activity.every_trust_active_days, 0)",
  "events-every-trust": "COALESCE(activity.every_trust_event_count, 0)",
  platforms: "COALESCE(activity.platforms, ARRAY[]::text[])",
  "app-version": "activity.app_version",
  countries: "COALESCE(countries.countries, ARRAY[]::text[])",
  "ui-locale": "activity.ui_locale",
  installations: "COALESCE(installations.installation_count, 0)",
  "automation-installation": "COALESCE(installations.has_automation, FALSE)",
  "installations-last-seen": "installations.last_seen_at",
  "analytics-installations": "COALESCE(installation_profiles.profile_count, 0)",
  "os-names": "COALESCE(installation_profiles.os_names, ARRAY[]::text[])",
  "os-versions": "COALESCE(installation_profiles.os_versions, ARRAY[]::text[])",
  "device-types": "COALESCE(installation_profiles.device_types, ARRAY[]::text[])",
  "device-models": "COALESCE(installation_profiles.device_models, ARRAY[]::text[])",
  "device-locales": "COALESCE(installation_profiles.device_locales, ARRAY[]::text[])",
  "device-time-zones": "COALESCE(installation_profiles.timezones, ARRAY[]::text[])",
  "first-countries": "COALESCE(installation_profiles.first_countries, ARRAY[]::text[])",
  "workspace-replicas": "COALESCE(replicas.replica_count, 0)",
  reviews: "COALESCE(answers.answer_count, 0)",
  cards: "COALESCE(workspace_content.card_count, 0)",
  decks: "COALESCE(workspace_content.deck_count, 0)",
  workspaces: "COALESCE(workspace_content.workspace_count, 0)",
  "workspace-name": "current_workspace.name",
  "workspace-role": "current_membership.role",
  "workspace-members": "CASE WHEN current_workspace.workspace_id IS NOT NULL THEN COALESCE(current_workspace_members.member_count, 0) END",
  "workspace-fsrs-algorithm": "current_workspace.fsrs_algorithm",
  "workspace-desired-retention": "current_workspace.fsrs_desired_retention",
  "workspace-learning-steps": "current_workspace.fsrs_learning_steps_minutes::text",
  "workspace-relearning-steps": "current_workspace.fsrs_relearning_steps_minutes::text",
  "workspace-maximum-interval": "current_workspace.fsrs_maximum_interval_days",
  "workspace-fuzz": "current_workspace.fsrs_enable_fuzz",
  "workspace-fsrs-updated": "current_workspace.fsrs_updated_at",
  "ai-messages": "COALESCE(chat.ai_user_messages, 0)",
  "ai-chars": "COALESCE(chat.ai_chars, 0)",
  "ai-calls": "COALESCE(ai_usage.call_count, 0)",
  "ai-input-tokens": "COALESCE(ai_usage.input_tokens, 0)",
  "ai-output-tokens": "COALESCE(ai_usage.output_tokens, 0)",
  "ai-cache-read-tokens": "COALESCE(ai_usage.cache_read_tokens, 0)",
  "ai-cache-write-tokens": "COALESCE(ai_usage.cache_write_tokens, 0)",
  "ai-reasoning-tokens": "COALESCE(ai_usage.reasoning_tokens, 0)",
  "access-tier": currentAccessSql.tier,
  "access-status": currentAccessSql.status,
  "access-trial": currentAccessSql.isTrial,
  "access-sandbox": currentAccessSql.fromSandbox,
  "ever-purchased": "billing_state.ever_purchased_at",
  "trial-consumed": "billing_state.trial_consumed_at",
  "trial-provider": "billing_state.trial_provider",
  purchases: "COALESCE(purchase_counts.purchase_count, 0)",
  "purchase-tier": "latest_purchases.tier",
  "purchase-status": "latest_purchases.status",
  "purchase-provider": "latest_purchases.provider",
  "purchase-kind": "latest_purchases.kind",
  "purchase-environment": "latest_purchases.environment",
  "purchase-trial": "latest_purchases.is_trial",
  "purchase-will-renew": "latest_purchases.will_renew",
  "purchase-until": "latest_purchases.until",
  "purchase-grace-until": "latest_purchases.grace_until",
  grants: "COALESCE(grant_totals.grant_count, 0)",
  "grant-tiers": "COALESCE(grant_totals.active_tiers, ARRAY[]::text[])",
  feedback: "COALESCE(feedback.feedback_count, 0)",
  friends: "COALESCE(friends.friend_count, 0)",
  "public-profile": "profiles.user_id IS NOT NULL",
  "invitations-created": "COALESCE(invitations_sent.created_count, 0)",
  "invitations-accepted-by-others": "COALESCE(invitations_sent.accepted_by_others_count, 0)",
  "invitations-accepted": "COALESCE(invitations_accepted.accepted_count, 0)",
  leaderboard: "profiles.leaderboard_participation",
} as const;

function buildUserSettingSql(field: UserSettingsField): string {
  return field.kind === "boolean"
    ? `CASE WHEN ${field.sql} IS NULL THEN 'unanswered' WHEN ${field.sql} THEN 'on' ELSE 'off' END`
    : field.sql;
}

export const columnSqlById: Readonly<Record<string, string>> = {
  ...userColumnSql,
  ...Object.fromEntries(userSettingsFields.map((field) => [field.id, buildUserSettingSql(field)])),
};

// Connection samples are retained for 90 days, so this window is everything a sample can still say.
const countrySampleLookbackDays = 90;

function buildCountrySampleRange(now: Date): AnalyticsDateRange {
  const from = new Date(now);
  from.setUTCDate(from.getUTCDate() - countrySampleLookbackDays);
  return { from: formatCalendarDate(from), to: formatCalendarDate(now) };
}

type UserColumnId = keyof typeof userColumnSql;
type AggregateColumns = Partial<Record<UserColumnId, string>>;

const trustedSql = buildTrustedActorRowsFilterSql("events.trust_level");

const activityColumns = {
  "first-seen": `min(events.occurred_at) FILTER (WHERE ${trustedSql}) AS first_seen_at`,
  "last-active": `max(events.occurred_at) FILTER (WHERE ${trustedSql}) AS last_active_at`,
  "active-days": `count(DISTINCT (events.occurred_at AT TIME ZONE 'UTC')::date) FILTER (WHERE ${trustedSql})::int AS active_days`,
  events: `count(*) FILTER (WHERE ${trustedSql})::int AS event_count`,
  platforms: `array_agg(DISTINCT COALESCE(events.platform, 'unattributed') ORDER BY COALESCE(events.platform, 'unattributed')) FILTER (WHERE ${trustedSql}) AS platforms`,
  "app-version": `(array_agg(events.app_version ORDER BY events.occurred_at DESC) FILTER (WHERE events.app_version IS NOT NULL AND ${trustedSql}))[1] AS app_version`,
  "ui-locale": `(array_agg(events.ui_locale ORDER BY events.occurred_at DESC) FILTER (WHERE events.ui_locale IS NOT NULL AND ${trustedSql}))[1] AS ui_locale`,
} satisfies AggregateColumns;

const everyTrustColumns = {
  "first-seen-every-trust": "min(events.occurred_at) AS every_trust_first_seen_at",
  "last-seen-every-trust": "max(events.occurred_at) AS every_trust_last_seen_at",
  "active-days-every-trust": "count(DISTINCT (events.occurred_at AT TIME ZONE 'UTC')::date)::int AS every_trust_active_days",
  "events-every-trust": "count(*)::int AS every_trust_event_count",
} satisfies AggregateColumns;

function buildWorkspaceContentSql(required: ReadonlySet<string>): string {
  const values = ["memberships.user_id"];
  const joins: Array<string> = [];
  if (required.has("workspaces")) values.push("count(*)::int AS workspace_count");
  for (const [table, count] of [["cards", "card_count"], ["decks", "deck_count"]]) {
    if (!required.has(table)) continue;
    values.push(`COALESCE(sum(${table}.${count}), 0)::int AS ${count}`);
    joins.push(`LEFT JOIN (
      SELECT workspace_id, count(*) AS ${count}
      FROM content.${table}
      WHERE deleted_at IS NULL
      GROUP BY workspace_id
    ) AS ${table} ON ${table}.workspace_id = memberships.workspace_id`);
  }
  return `SELECT ${values.join(", ")}
    FROM org.workspace_memberships AS memberships
    ${joins.join("\n    ")}
    GROUP BY memberships.user_id`;
}

type UsersSourceSql = Readonly<{ ctes: ReadonlyArray<string>; fromSql: string }>;

/** Raw ids key application rows. Analytics actors are folded ids, with merged history on the account. */
export function buildUsersSourceSql(required: ReadonlySet<string>, visibleIds: ReadonlyArray<string> | null): UsersSourceSql {
  const ctes: Array<string> = [];
  const joins: Array<string> = [];
  const needs = (...ids: ReadonlyArray<UserColumnId>): boolean => ids.some((id) => required.has(id));
  const aggregates = (columns: AggregateColumns): string => Object.entries(columns)
    .filter(([id]) => required.has(id))
    .map(([, sql]) => sql)
    .join(",\n      ");

  function joinUsers(name: string, sql: string): void {
    ctes.push(`${name} AS (\n    ${sql}\n  )`);
    joins.push(`LEFT JOIN ${name} ON ${name}.user_id = settings.user_id`);
  }

  if (needs("merged-into")) {
    ctes.push(`merged_guests AS (
      SELECT DISTINCT ON (anonymous_id) anonymous_id::text AS guest_user_id, user_id::text AS account_user_id
      FROM analytics.identity_links
      WHERE source = 'server_derived'
      ORDER BY anonymous_id, linked_at, link_id
    )`);
    joins.push(`LEFT JOIN merged_guests ON merged_guests.guest_user_id = ${actorIdSql}`);
  }
  if (needs("identity-created")) {
    joinUsers("identities", "SELECT user_id, min(created_at) AS created_at FROM auth.user_identities GROUP BY user_id");
  }

  const actorIds = visibleIds === null ? null : visibleIds.filter(isUuid);
  const everyTrust = aggregates(everyTrustColumns);
  const activity = [aggregates(activityColumns), everyTrust].filter((sql) => sql !== "").join(",\n      ");
  if (activity !== "") {
    ctes.push(`activity AS (
      SELECT events.actor_id::text AS actor_id, ${activity}
      FROM analytics.product_events_resolved AS events
      WHERE ${actorIds === null ? "events.actor_id IS NOT NULL" : buildInPredicateSql("events.actor_id", actorIds)}
        ${everyTrust === "" ? `AND ${trustedSql}` : ""}
      GROUP BY events.actor_id
    )`);
    joins.push(`LEFT JOIN activity ON activity.actor_id = ${actorIdSql}`);
  }
  if (needs("countries")) {
    // Materialize the underestimated sample set so Postgres can hash it instead of rescanning it per user.
    ctes.push(`countries AS MATERIALIZED (
      SELECT country_samples.actor_id::text AS actor_id,
        array_agg(DISTINCT country_samples.country ORDER BY country_samples.country) AS countries
      FROM (
${buildConnectionCountrySamplesSql(buildCountrySampleRange(new Date()), null)}
      ) AS country_samples
      WHERE country_samples.country IS NOT NULL
        ${actorIds === null ? "" : `AND ${buildInPredicateSql("country_samples.actor_id", actorIds)}`}
      GROUP BY country_samples.actor_id
    )`);
    joins.push(`LEFT JOIN countries ON countries.actor_id = ${actorIdSql}`);
  }
  if (needs("excluded", "exclusion-reason")) {
    const exclusions = needs("exclusion-reason") ? buildUserExclusionReasonsSql(visibleIds) : buildExcludedUsersSql();
    ctes.push(`exclusions AS MATERIALIZED (
    ${exclusions}
  )`);
    joins.push(`LEFT JOIN exclusions ON exclusions.actor_id = ${actorIdSql}`);
  }
  if (needs("exclusion-list-entries")) {
    joins.push(`LEFT JOIN analytics.excluded_actors AS exclusion_entries ON exclusion_entries.actor_id = ${actorIdSql}`);
  }

  const installations = aggregates({
    installations: "count(*)::int AS installation_count",
    "automation-installation": "bool_or(is_automation) AS has_automation",
    "installations-last-seen": "max(last_seen_at) AS last_seen_at",
  });
  if (installations !== "") {
    joinUsers("installations", `SELECT user_id, ${installations} FROM sync.installations GROUP BY user_id`);
  }
  const profiles = aggregates({
    "analytics-installations": "count(*)::int AS profile_count",
    "os-names": "array_agg(DISTINCT os_name ORDER BY os_name) FILTER (WHERE os_name IS NOT NULL) AS os_names",
    "os-versions": "array_agg(DISTINCT os_version ORDER BY os_version) FILTER (WHERE os_version IS NOT NULL) AS os_versions",
    "device-types": "array_agg(DISTINCT device_type ORDER BY device_type) FILTER (WHERE device_type IS NOT NULL) AS device_types",
    "device-models": "array_agg(DISTINCT device_model ORDER BY device_model) FILTER (WHERE device_model IS NOT NULL) AS device_models",
    "device-locales": "array_agg(DISTINCT device_locale ORDER BY device_locale) FILTER (WHERE device_locale IS NOT NULL) AS device_locales",
    "device-time-zones": "array_agg(DISTINCT timezone ORDER BY timezone) FILTER (WHERE timezone IS NOT NULL) AS timezones",
    "first-countries": "array_agg(DISTINCT first_country ORDER BY first_country) FILTER (WHERE first_country IS NOT NULL) AS first_countries",
  });
  if (profiles !== "") {
    ctes.push(`installation_profiles AS (
      SELECT user_id::text AS user_id, ${profiles}
      FROM analytics.installation_profiles
      GROUP BY user_id
    )`);
    joins.push(`LEFT JOIN installation_profiles ON installation_profiles.user_id = ${actorIdSql}`);
  }
  if (needs("workspace-replicas")) {
    joinUsers("replicas", `SELECT user_id, count(*)::int AS replica_count
    FROM sync.workspace_replicas
    GROUP BY user_id`);
  }
  if (needs("reviews")) {
    joinUsers("answers", `SELECT user_id, sum(answer_count)::int AS answer_count
    FROM (
      SELECT reviewed_by_user_id AS user_id, count(*) AS answer_count
      FROM content.effective_review_events
      GROUP BY reviewed_by_user_id
      UNION ALL
      SELECT user_id, count(*) AS answer_count
      FROM analytics.effective_practice_answers
      GROUP BY user_id
    ) AS mode_counts
    GROUP BY user_id`);
  }
  if (needs("cards", "decks", "workspaces")) {
    joinUsers("workspace_content", buildWorkspaceContentSql(required));
  }
  if (needs(
    "workspace-name", "workspace-members", "workspace-fsrs-algorithm", "workspace-desired-retention",
    "workspace-learning-steps", "workspace-relearning-steps", "workspace-maximum-interval",
    "workspace-fuzz", "workspace-fsrs-updated",
  )) {
    joins.push("LEFT JOIN org.workspaces AS current_workspace ON current_workspace.workspace_id = settings.workspace_id");
  }
  if (needs("workspace-role")) {
    joins.push(`LEFT JOIN org.workspace_memberships AS current_membership
      ON current_membership.workspace_id = settings.workspace_id AND current_membership.user_id = settings.user_id`);
  }
  if (needs("workspace-members")) {
    ctes.push(`current_workspace_members AS (
      SELECT workspace_id, count(*)::int AS member_count
      FROM org.workspace_memberships
      GROUP BY workspace_id
    )`);
    joins.push("LEFT JOIN current_workspace_members ON current_workspace_members.workspace_id = current_workspace.workspace_id");
  }
  const chat = aggregates({
    "ai-messages": "count(*) FILTER (WHERE chat_items.role = 'user')::int AS ai_user_messages",
    "ai-chars": "COALESCE(sum(chat_items.content_char_count), 0)::int AS ai_chars",
  });
  if (chat !== "") {
    joinUsers("chat", `SELECT chat_sessions.user_id, ${chat}
    FROM ai.chat_items AS chat_items
    JOIN ai.chat_sessions AS chat_sessions ON chat_sessions.session_id = chat_items.session_id
    WHERE chat_items.role IN ('user', 'assistant')
    GROUP BY chat_sessions.user_id`);
  }
  const usage = aggregates({
    "ai-calls": "count(*)::int AS call_count",
    "ai-input-tokens": "COALESCE(sum(input_tokens), 0)::bigint AS input_tokens",
    "ai-output-tokens": "COALESCE(sum(output_tokens), 0)::bigint AS output_tokens",
    "ai-cache-read-tokens": "COALESCE(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens",
    "ai-cache-write-tokens": "COALESCE(sum(cache_write_tokens), 0)::bigint AS cache_write_tokens",
    "ai-reasoning-tokens": "COALESCE(sum(reasoning_tokens), 0)::bigint AS reasoning_tokens",
  });
  if (usage !== "") {
    joinUsers("ai_usage", `SELECT user_id, ${usage} FROM ai.usage_events GROUP BY user_id`);
  }
  if (needs("access-tier", "access-status", "access-trial", "access-sandbox")) {
    joinUsers("current_access", buildCurrentAccessSql());
  }
  if (needs("ever-purchased", "trial-consumed", "trial-provider")) {
    joins.push("LEFT JOIN billing.user_billing_state AS billing_state ON billing_state.user_id = settings.user_id");
  }
  if (needs(
    "purchase-tier", "purchase-status", "purchase-provider", "purchase-kind", "purchase-environment",
    "purchase-trial", "purchase-will-renew", "purchase-until", "purchase-grace-until",
  )) {
    joinUsers("latest_purchases", `SELECT DISTINCT ON (user_id) user_id, tier, status, provider, kind, environment, is_trial, will_renew, until, grace_until
    FROM billing.purchases
    ORDER BY user_id, created_at DESC, purchase_id`);
  }
  if (needs("purchases")) {
    joinUsers("purchase_counts", `SELECT holders.user_id, count(DISTINCT purchases.purchase_id)::int AS purchase_count
    FROM billing.purchases AS purchases
    CROSS JOIN LATERAL (VALUES (purchases.user_id), (purchases.previous_user_id)) AS holders (user_id)
    WHERE holders.user_id IS NOT NULL
    GROUP BY holders.user_id`);
  }
  const grants = aggregates({
    grants: "count(*)::int AS grant_count",
    "grant-tiers": "array_agg(DISTINCT tier ORDER BY tier) FILTER (WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())) AS active_tiers",
  });
  if (grants !== "") {
    joinUsers("grant_totals", `SELECT user_id, ${grants} FROM billing.grants GROUP BY user_id`);
  }
  if (needs("feedback")) {
    joinUsers("feedback", `SELECT user_id, count(*)::int AS feedback_count
    FROM support.feedback_submissions
    WHERE user_id IS NOT NULL
    GROUP BY user_id`);
  }
  if (needs("friends")) {
    joinUsers("friends", `SELECT viewer_user_id AS user_id, count(*)::int AS friend_count
    FROM community.friendships
    GROUP BY viewer_user_id`);
  }
  const invitations = aggregates({
    "invitations-created": "count(*)::int AS created_count",
    "invitations-accepted-by-others": "count(*) FILTER (WHERE accepted_at IS NOT NULL)::int AS accepted_by_others_count",
  });
  if (invitations !== "") {
    joinUsers("invitations_sent", `SELECT inviter_user_id AS user_id, ${invitations}
    FROM community.friend_invitations
    GROUP BY inviter_user_id`);
  }
  if (needs("invitations-accepted")) {
    joinUsers("invitations_accepted", `SELECT accepted_by_user_id AS user_id, count(*)::int AS accepted_count
    FROM community.friend_invitations
    WHERE accepted_by_user_id IS NOT NULL
    GROUP BY accepted_by_user_id`);
  }
  if (needs("public-profile", "leaderboard")) {
    const leaderboard = needs("leaderboard") ? ", bool_or(leaderboard_participation_enabled) AS leaderboard_participation" : "";
    joinUsers("profiles", `SELECT user_id${leaderboard} FROM community.public_profiles GROUP BY user_id`);
  }
  if (needs("guests-merged-in")) {
    joinUsers("guest_upgrades", `SELECT target_user_id AS user_id, count(*)::int AS merged_in_count
    FROM auth.guest_upgrade_history
    GROUP BY target_user_id`);
  }
  if (needs("guest-sessions")) {
    joinUsers("guest_session_counts", `SELECT user_id, count(*)::int AS session_count
    FROM auth.guest_sessions
    GROUP BY user_id`);
  }
  return { ctes, fromSql: ["FROM org.user_settings AS settings", ...joins].join("\n  ") };
}
