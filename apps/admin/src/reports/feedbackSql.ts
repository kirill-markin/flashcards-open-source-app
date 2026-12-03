// Resolve support-table user IDs with the same first server-derived link as product_events_resolved.
export const guestUpgradesCteBodySql = `SELECT DISTINCT ON (identity_links.anonymous_id)
    identity_links.anonymous_id AS guest_user_id,
    identity_links.user_id AS account_user_id
  FROM analytics.identity_links AS identity_links
  WHERE identity_links.source = 'server_derived'
  ORDER BY identity_links.anonymous_id, identity_links.linked_at, identity_links.link_id`;

export function buildFeedbackActorIdSql(alias: string): string {
  return `COALESCE(guest_upgrade.account_user_id::text, pg_catalog.lower(${alias}.user_id))`;
}

export function buildFeedbackGuestUpgradeJoinSql(alias: string): string {
  return `LEFT JOIN guest_upgrades AS guest_upgrade
    ON guest_upgrade.guest_user_id::text = pg_catalog.lower(${alias}.user_id)`;
}
