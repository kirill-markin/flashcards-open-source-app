import { reviewDeferralBasisSql } from "../../cards/reviewDeferralsSql";
import {
  applyWorkspaceDatabaseScopeInExecutor,
  type DatabaseExecutor,
} from "../../database";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import { requireMappedReplicaId } from "../store/replicas";
import type { GuestUpgradeHistoryWrite } from "../types";

type GuestReviewDeferral = Readonly<{
  card_id: string;
  deferred_until: string | null;
  observed_fsrs_last_reviewed_at: string | null;
  source_reviewed_at: string | null;
  cleared_revision: string | null;
  client_updated_at: string;
  authored_at: string;
  last_modified_by_replica_id: string;
  last_operation_id: string;
  deleted_at: string | null;
}>;

// A grade clears a hold on its old basis. Undo still needs that operation ID,
// even though the deadline can no longer compete on the new schedule.
export async function loadGuestReviewDeferralsInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
): Promise<ReadonlyArray<GuestReviewDeferral>> {
  await applyWorkspaceDatabaseScopeInExecutor(executor, { userId, workspaceId });
  const result = await executor.query<GuestReviewDeferral>(
    `SELECT deferral.card_id, deferral.deferred_until::text, deferral.observed_fsrs_last_reviewed_at::text,
      cards.fsrs_last_reviewed_at::text AS source_reviewed_at,
      CASE WHEN NOT basis.matches THEN deferral.observed_maintenance_revision END AS cleared_revision,
      COALESCE(latest.client_updated_at, deferral.client_updated_at)::text AS authored_at,
      deferral.client_updated_at::text, deferral.last_modified_by_replica_id, deferral.last_operation_id, deferral.deleted_at::text
    FROM content.cards AS cards JOIN content.review_deferrals AS deferral USING (workspace_id, card_id)
    CROSS JOIN LATERAL (SELECT (${reviewDeferralBasisSql("deferral")}) AS matches) AS basis
    LEFT JOIN LATERAL (
      SELECT client_updated_at FROM sync.hot_changes
      WHERE workspace_id = $2 AND entity_type = 'review_deferral' AND entity_id = deferral.deferral_id::text
      ORDER BY change_id DESC LIMIT 1
    ) AS latest ON true
    WHERE deferral.user_id = $1 AND deferral.workspace_id = $2
      AND cards.status = 'active' AND cards.deleted_at IS NULL
      AND (basis.matches OR (deferral.deleted_at IS NOT NULL AND deferral.card_id IN (
        SELECT card_id FROM content.study_action_stack WHERE kind = 'review_rating'
      )))`,
    [userId, workspaceId],
  );
  return result.rows;
}

export async function restoreGuestReviewDeferralsInExecutor(
  executor: DatabaseExecutor,
  history: GuestUpgradeHistoryWrite,
  holds: ReadonlyArray<GuestReviewDeferral>,
): Promise<void> {
  const dropped = new Set(history.droppedEntities?.cardIds);
  const retained = holds.filter((hold) => !dropped.has(hold.card_id)).map((hold) => ({
    ...hold,
    last_modified_by_replica_id: requireMappedReplicaId(history.replicaIdMap, hold.last_modified_by_replica_id),
  }));
  if (retained.length === 0) return;

  const { targetUserId: userId, targetWorkspaceId: workspaceId } = history;
  await applyWorkspaceDatabaseScopeInExecutor(executor, { userId, workspaceId });
  await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  await executor.query(
    `WITH holds AS (
      SELECT * FROM jsonb_to_recordset($3::jsonb) AS hold(
        card_id uuid, deferred_until timestamptz, observed_fsrs_last_reviewed_at timestamptz,
        client_updated_at timestamptz, authored_at timestamptz, last_modified_by_replica_id uuid,
        last_operation_id text, deleted_at timestamptz, source_reviewed_at timestamptz, cleared_revision bigint
      )
    ), restored AS (
      INSERT INTO content.review_deferrals (
        user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
        observed_maintenance_revision, client_updated_at, last_modified_by_replica_id, last_operation_id, deleted_at
      )
      SELECT $1, $2, hold.card_id, hold.deferred_until, hold.observed_fsrs_last_reviewed_at,
        COALESCE(hold.cleared_revision, card.maintenance_revision), hold.client_updated_at,
        hold.last_modified_by_replica_id, hold.last_operation_id, hold.deleted_at
      FROM holds AS hold
      JOIN content.cards AS card ON card.workspace_id = $2 AND card.card_id = hold.card_id
      WHERE card.status = 'active' AND card.deleted_at IS NULL
        AND date_trunc('milliseconds', hold.source_reviewed_at)
          IS NOT DISTINCT FROM date_trunc('milliseconds', card.fsrs_last_reviewed_at)
      RETURNING workspace_id, card_id, deferral_id
    )
    INSERT INTO sync.hot_changes (workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at)
    SELECT workspace_id, 'review_deferral', deferral_id::text, 'upsert', last_modified_by_replica_id,
      last_operation_id, authored_at FROM restored JOIN holds USING (card_id)`,
    [userId, workspaceId, JSON.stringify(retained)],
  );
}
