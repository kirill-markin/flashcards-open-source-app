export const liveReviewDeferralSql = [
  "deferral.user_id = security.current_user_id() AND deferral.workspace_id = $1",
  "AND deferral.deleted_at IS NULL AND deferral.deferred_until > now()",
].join(" ");

export function reviewDeferralBasisSql(basis: "deferral" | "incoming"): string {
  return `
    date_trunc('milliseconds', ${basis}.observed_fsrs_last_reviewed_at)
      IS NOT DISTINCT FROM date_trunc('milliseconds', cards.fsrs_last_reviewed_at)
    AND ${basis}.observed_maintenance_revision
      BETWEEN cards.review_deferral_invalidated_revision AND cards.maintenance_revision
    AND (cards.maintenance_reset_at IS NULL
      OR (cards.maintenance_reset_at < ${basis}.client_updated_at
        AND (cards.review_deferral_invalidated_revision > 0 OR cards.maintenance_reset_at < ${basis}.updated_at)))`;
}

// Before the watermark, a missing revision could be a reset or a repeated
// removal of the same tag. Require proof only at admission, never on reread.
export const reviewDeferralAdmissionSql = `
  ${reviewDeferralBasisSql("incoming")}
  AND (cards.maintenance_reset_at IS NULL
    OR cards.review_deferral_invalidated_revision > 0
    OR incoming.observed_maintenance_revision = cards.maintenance_revision
    OR (deferral.deferral_id IS NOT NULL AND deferral.deleted_at IS NULL AND stored.matches_basis
      AND incoming.observed_maintenance_revision >= deferral.observed_maintenance_revision)
    OR cards.maintenance_revision - incoming.observed_maintenance_revision = (
      SELECT count(DISTINCT removal.revision::bigint)
      FROM jsonb_each_text(cards.maintenance_tag_removals) AS removal(tag, revision)
      WHERE removal.revision::bigint > incoming.observed_maintenance_revision
        AND removal.revision::bigint <= cards.maintenance_revision
    ))`;

const matchesCardSql = [
  "deferral.workspace_id = cards.workspace_id AND deferral.card_id = cards.card_id",
  `AND ${reviewDeferralBasisSql("deferral")}`,
].join(" ");

export const excludeDeferredCardsSql = [
  "AND NOT EXISTS (SELECT 1 FROM content.review_deferrals AS deferral",
  `WHERE ${liveReviewDeferralSql} AND ${matchesCardSql})`,
].join(" ");

export const deferredReviewCardsSql = [
  "FROM content.review_deferrals AS deferral",
  `JOIN content.cards AS cards ON ${matchesCardSql}`,
  `WHERE ${liveReviewDeferralSql} AND cards.deleted_at IS NULL AND cards.status = 'active'`,
].join(" ");
