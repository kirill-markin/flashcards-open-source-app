export const liveReviewDeferralSql = [
  "deferral.user_id = security.current_user_id() AND deferral.workspace_id = $1",
  "AND deferral.deleted_at IS NULL AND deferral.deferred_until > now()",
].join(" ");

// Tag removal advances the revision, while resetting a new card may only
// stamp it. Both the tap and its receipt must postdate a reset, even with clock skew.
const matchesCardSql = [
  "deferral.workspace_id = cards.workspace_id AND deferral.card_id = cards.card_id",
  "AND deferral.observed_fsrs_last_reviewed_at IS NOT DISTINCT FROM cards.fsrs_last_reviewed_at",
  "AND deferral.observed_maintenance_revision <= cards.maintenance_revision",
  "AND (cards.maintenance_reset_at IS NULL",
  "OR cards.maintenance_reset_at < LEAST(deferral.client_updated_at, deferral.updated_at))",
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
