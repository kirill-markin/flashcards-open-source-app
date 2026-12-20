import { nextCardWriteTimestamp } from "../cards/maintenanceSync";
import { reviewDeferralAdmissionSql, reviewDeferralBasisSql } from "../cards/reviewDeferralsSql";
import { toIsoString } from "../cards/shared";
import type { DatabaseExecutor } from "../database";
import { incomingLwwMetadataWins, normalizeIsoTimestamp, type LwwMetadata } from "./conflicts/lww";
import type { ReviewDeferralPayload } from "./contracts/input";
import { toReviewDeferralEntry } from "./contracts/snapshots";
import type { BootstrapProjectionRow, ReviewDeferralEntry, TimestampValue } from "./contracts/types";
import { insertSyncChange, type HotChangeWriteLock } from "./replication/changes";

export type ReviewDeferralUpsert = Readonly<{
  entityId: string;
  operationId: string;
  clientUpdatedAt: string;
  payload: Pick<Extract<ReviewDeferralPayload, { deletedAt: null }>,
    "cardId" | "deferredUntil" | "fsrsLastReviewedAt" | "maintenanceRevision">;
}>;

export type ReviewDeferralMutation =
  | Readonly<{ status: "rejected"; deferralId: null; resultingHotChangeId: null; error: string }>
  | Readonly<{ status: "ignored"; deferralId: string; resultingHotChangeId: number | null; error: null }>
  | Readonly<{ status: "applied"; deferralId: string; resultingHotChangeId: number; error: null }>;

type DeferralWriteRow = Readonly<{ matches_basis: boolean }> & (
  | Readonly<{ deferral_id: null }>
  | Readonly<{
    deferral_id: string;
    stored_matches_basis: boolean;
    published_at: TimestampValue;
    authored_at: TimestampValue;
    change_id: number | string | null;
    last_modified_by_replica_id: string;
    last_operation_id: string;
  }>
);

const activeCardSql = "cards.status = 'active' AND cards.deleted_at IS NULL";

// Another member cannot clear the owner's row. Publish a strictly newer
// tombstone for it, and reserve that same version when replacing a stale hold.
export const effectiveDeferralSql = `
  CROSS JOIN LATERAL (
    SELECT (${activeCardSql} AND ${reviewDeferralBasisSql("deferral")}) AS matches_basis,
           date_trunc('milliseconds', deferral.client_updated_at) + interval '1 millisecond' AS invalidated_at
  ) AS stored
  CROSS JOIN LATERAL (
    SELECT CASE WHEN deferral.deleted_at IS NOT NULL THEN deferral.deleted_at
                WHEN stored.matches_basis THEN NULL ELSE stored.invalidated_at END AS deleted_at,
           CASE WHEN deferral.deleted_at IS NULL AND NOT stored.matches_basis
                THEN stored.invalidated_at ELSE deferral.client_updated_at END AS published_at
  ) AS effective`;

function rejectDeferral(error: string): ReviewDeferralMutation {
  return { status: "rejected", deferralId: null, resultingHotChangeId: null, error };
}

export async function upsertReviewDeferralInExecutor(
  executor: DatabaseExecutor,
  lock: HotChangeWriteLock,
  replicaId: string,
  operation: ReviewDeferralUpsert & { studyAction?: true },
): Promise<ReviewDeferralMutation> {
  const { cardId, deferredUntil, fsrsLastReviewedAt, maintenanceRevision } = operation.payload;
  if (operation.entityId !== cardId) {
    return rejectDeferral("review_deferral entityId must match payload.cardId");
  }
  const clientUpdatedAt = normalizeIsoTimestamp(operation.clientUpdatedAt, "clientUpdatedAt");
  const deadline = normalizeIsoTimestamp(deferredUntil, "deferredUntil");
  if (deadline <= clientUpdatedAt) {
    return rejectDeferral("review_deferral deferredUntil must be after the tap time");
  }
  const reviewedAt = fsrsLastReviewedAt === null ? null : normalizeIsoTimestamp(fsrsLastReviewedAt, "fsrsLastReviewedAt");
  const { workspaceId } = lock;
  // The hot log retains the original tap for LWW within one schedule. The
  // canonical timestamp may have advanced past a fast clock on an older one.
  const result = await executor.query<DeferralWriteRow>(
    `SELECT (${activeCardSql} AND ${reviewDeferralAdmissionSql}) AS matches_basis,
            deferral.deferral_id, stored.matches_basis AS stored_matches_basis, effective.published_at,
            COALESCE(latest.client_updated_at, deferral.client_updated_at) AS authored_at, latest.change_id,
            deferral.last_modified_by_replica_id, deferral.last_operation_id
     FROM content.cards AS cards
     CROSS JOIN (VALUES ($3::timestamptz, $4::bigint, $5::timestamptz, statement_timestamp()))
       AS incoming(observed_fsrs_last_reviewed_at, observed_maintenance_revision, client_updated_at, updated_at)
     LEFT JOIN content.review_deferrals AS deferral
       ON deferral.user_id = security.current_user_id()
       AND deferral.workspace_id = cards.workspace_id AND deferral.card_id = cards.card_id
     ${effectiveDeferralSql}
     LEFT JOIN LATERAL (
       SELECT change_id, client_updated_at FROM sync.hot_changes
       WHERE workspace_id = $1 AND entity_type = 'review_deferral' AND entity_id = deferral.deferral_id::text
       ORDER BY change_id DESC LIMIT 1
     ) AS latest ON true
     WHERE cards.workspace_id = $1 AND cards.card_id = $2`,
    [workspaceId, cardId, reviewedAt, maintenanceRevision, clientUpdatedAt],
  );
  const current = result.rows[0];
  if (current === undefined) {
    return rejectDeferral("review_deferral must reference a card in the authenticated workspace");
  }
  if (!current.matches_basis) {
    return rejectDeferral("review_deferral is stale because the card is inactive, reviewed or reset");
  }

  if (current.deferral_id !== null && current.stored_matches_basis && !incomingLwwMetadataWins(
    { clientUpdatedAt, lastModifiedByReplicaId: replicaId, lastOperationId: operation.operationId },
    {
      clientUpdatedAt: toIsoString(current.authored_at),
      lastModifiedByReplicaId: current.last_modified_by_replica_id,
      lastOperationId: current.last_operation_id,
    },
  )) {
    return {
      status: "ignored",
      deferralId: current.deferral_id,
      resultingHotChangeId: current.change_id === null ? null : Number(current.change_id),
      error: null,
    };
  }

  const publishedAt = current.deferral_id !== null
    && (!current.stored_matches_basis || toIsoString(current.published_at) !== toIsoString(current.authored_at))
    ? nextCardWriteTimestamp(clientUpdatedAt, current.published_at)
    : clientUpdatedAt;
  const write = await executor.query<{ deferral_id: string }>(
    `INSERT INTO content.review_deferrals (
       user_id, workspace_id, card_id, deferred_until, observed_fsrs_last_reviewed_at,
       observed_maintenance_revision, client_updated_at, last_modified_by_replica_id, last_operation_id
     ) VALUES (security.current_user_id(), $1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (user_id, workspace_id, card_id) DO UPDATE SET
       deferred_until = EXCLUDED.deferred_until, observed_fsrs_last_reviewed_at = EXCLUDED.observed_fsrs_last_reviewed_at,
       observed_maintenance_revision = EXCLUDED.observed_maintenance_revision, client_updated_at = EXCLUDED.client_updated_at,
       last_modified_by_replica_id = EXCLUDED.last_modified_by_replica_id, last_operation_id = EXCLUDED.last_operation_id,
       updated_at = now(), deleted_at = NULL
     RETURNING deferral_id`,
    [workspaceId, cardId, deadline, reviewedAt, maintenanceRevision, publishedAt, replicaId, operation.operationId],
  );
  const deferralId = write.rows[0]?.deferral_id;
  if (deferralId === undefined) {
    throw new Error(`Review deferral for card ${cardId} did not return a key`);
  }
  const resultingHotChangeId = await insertSyncChange(
    executor, workspaceId, lock, "review_deferral", deferralId, "upsert", replicaId, operation.operationId, clientUpdatedAt,
  );
  if (!operation.studyAction) {
    await executor.query("SELECT content.invalidate_study_actions($1, $2, 'external_hold')", [workspaceId, cardId]);
  }
  return { status: "applied", deferralId, resultingHotChangeId, error: null };
}

const clearOwnerDeferralsSql = `
  cleared_deferrals AS (
    UPDATE content.review_deferrals AS deferral
    SET deferred_until = NULL, deleted_at = now(), updated_at = now(),
        client_updated_at = GREATEST(card.client_updated_at,
          date_trunc('milliseconds', deferral.client_updated_at) + interval '1 millisecond'),
        last_modified_by_replica_id = card.replica_id, last_operation_id = card.operation_id
    FROM invalidated_cards AS card
    WHERE deferral.user_id = security.current_user_id() AND deferral.workspace_id = card.workspace_id
      AND deferral.card_id = card.card_id AND deferral.deleted_at IS NULL
    RETURNING deferral.workspace_id, deferral.card_id, deferral.deferral_id, deferral.last_modified_by_replica_id,
              deferral.last_operation_id, deferral.client_updated_at
  ),
  owner_deferral_changes AS (
    INSERT INTO sync.hot_changes (workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at)
    SELECT workspace_id, 'review_deferral', deferral_id::text, 'upsert', last_modified_by_replica_id,
           last_operation_id, client_updated_at FROM cleared_deferrals
  )`;

// Append to the locked card writer's invalidated_cards CTE. A shared card
// needs a separate cursor position even when the actor cannot see any holds.
export const reviewDeferralInvalidationCtes = `${clearOwnerDeferralsSql},
  shared_deferral_changes AS (
    INSERT INTO sync.hot_changes (workspace_id, entity_type, entity_id, action, replica_id, operation_id, client_updated_at)
    SELECT card.workspace_id, 'review_deferral', 'card:' || card.card_id::text, 'upsert',
           card.replica_id, card.operation_id, card.client_updated_at
    FROM invalidated_cards AS card
    WHERE EXISTS (
      SELECT 1 FROM org.workspace_memberships AS member
      WHERE member.workspace_id = card.workspace_id AND member.user_id <> security.current_user_id()
    )
  )`;

// Map shared invalidations to the reader's opaque key before deduplication.
// Physical tombstones already have their own owner change.
export const visibleReviewDeferralChangesSql = `(
  WITH deferral_changes AS (
    SELECT change_id, entity_type, entity_id LIKE 'card:%' AS by_card,
           split_part(entity_id, ':', -1)::uuid AS key_id
    FROM sync.hot_changes
    WHERE workspace_id = $1 AND change_id > $2 AND entity_type = 'review_deferral'
  )
  SELECT hot.change_id, hot.entity_type, deferral.deferral_id::text AS entity_id
  FROM deferral_changes AS hot
  JOIN content.review_deferrals AS deferral ON deferral.deferral_id = hot.key_id
  WHERE NOT hot.by_card AND deferral.workspace_id = $1 AND deferral.user_id = security.current_user_id()
  UNION ALL
  SELECT hot.change_id, hot.entity_type, deferral.deferral_id::text AS entity_id
  FROM deferral_changes AS hot
  JOIN content.review_deferrals AS deferral ON deferral.card_id = hot.key_id
  WHERE hot.by_card AND deferral.workspace_id = $1 AND deferral.user_id = security.current_user_id()
    AND deferral.deleted_at IS NULL
)`;

export async function clearReviewDeferralsInExecutor(
  executor: DatabaseExecutor,
  lock: HotChangeWriteLock,
  cardIds: ReadonlyArray<string>,
  metadata: LwwMetadata,
): Promise<number> {
  if (cardIds.length === 0) return 0;
  const result = await executor.query<{ cleared: number }>(
    `WITH invalidated_cards AS (
       SELECT $1::uuid AS workspace_id, card_id, $3::timestamptz AS client_updated_at,
              $4::uuid AS replica_id, $5::text AS operation_id
       FROM unnest($2::uuid[]) AS ids(card_id)
     ), ${clearOwnerDeferralsSql}
     SELECT count(*)::int AS cleared, count(content.invalidate_study_actions(workspace_id, card_id, 'external_hold'))
     FROM cleared_deferrals`,
    [lock.workspaceId, cardIds, normalizeIsoTimestamp(metadata.clientUpdatedAt, "clientUpdatedAt"),
      metadata.lastModifiedByReplicaId, metadata.lastOperationId],
  );
  return result.rows[0].cleared;
}

function utcTimestampSql(expression: string): string {
  return `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

export const reviewDeferralSnapshotSql = `
  SELECT deferral.deferral_id::text AS entity_id,
         jsonb_build_object(
           'deferralId', deferral.deferral_id, 'workspaceId', deferral.workspace_id, 'cardId', deferral.card_id,
           'deferredUntil', CASE WHEN effective.deleted_at IS NULL THEN ${utcTimestampSql("deferral.deferred_until")} END,
           'fsrsLastReviewedAt', ${utcTimestampSql("deferral.observed_fsrs_last_reviewed_at")},
           'maintenanceRevision', deferral.observed_maintenance_revision,
           'clientUpdatedAt', ${utcTimestampSql("effective.published_at")},
           'lastModifiedByReplicaId', deferral.last_modified_by_replica_id, 'lastOperationId', deferral.last_operation_id,
           'updatedAt', ${utcTimestampSql("GREATEST(deferral.updated_at, effective.deleted_at)")},
           'deletedAt', ${utcTimestampSql("effective.deleted_at")}
         ) AS payload
  FROM content.review_deferrals AS deferral
  JOIN content.cards AS cards ON cards.workspace_id = deferral.workspace_id AND cards.card_id = deferral.card_id
  ${effectiveDeferralSql}
  WHERE deferral.workspace_id = $1 AND deferral.user_id = security.current_user_id()`;

export async function loadReviewDeferralsByIdsInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  deferralIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, ReviewDeferralEntry>> {
  if (deferralIds.length === 0) return new Map();
  const result = await executor.query<Pick<BootstrapProjectionRow, "entity_id" | "payload">>(
    `${reviewDeferralSnapshotSql} AND deferral.deferral_id = ANY($2::uuid[])`,
    [workspaceId, deferralIds],
  );
  return new Map(result.rows.map((row) => [row.entity_id, toReviewDeferralEntry(row)]));
}
