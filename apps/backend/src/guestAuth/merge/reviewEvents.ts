import { mapReviewHistoryItem } from "../../cards/shared";
import type { ReviewEvent, ReviewHistoryRow } from "../../cards/types";
import type { DatabaseExecutor } from "../../database";

type ReviewConflict = Readonly<{
  review_event_id: string;
  conflicting_workspace_id: string | null;
  stored_review_event_id: string | null;
}>;

async function loadReviewConflictsInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  skipped: ReadonlyArray<ReviewEvent>,
): Promise<ReadonlyMap<string, ReviewConflict>> {
  if (skipped.length === 0) {
    return new Map();
  }

  // A fresh statement sees winners of concurrent inserts and earlier rows of this batch.
  const result = await executor.query<ReviewConflict>(
    `SELECT incoming."reviewEventId" AS review_event_id,
       NULLIF(owner.workspace_id, $1::uuid) AS conflicting_workspace_id,
       stored.review_event_id AS stored_review_event_id
     FROM jsonb_to_recordset($2::jsonb) AS incoming("reviewEventId" uuid, "replicaId" uuid, "clientEventId" text)
     LEFT JOIN LATERAL sync.find_conflicting_workspace_id('review_event', incoming."reviewEventId"::text) AS owner ON true
     LEFT JOIN LATERAL (
       SELECT review_event_id FROM content.review_events
       WHERE workspace_id = $1 AND (review_event_id = incoming."reviewEventId"
         OR (replica_id = incoming."replicaId" AND client_event_id = incoming."clientEventId"))
       ORDER BY reviewed_at_server DESC LIMIT 1 FOR UPDATE
     ) AS stored ON true`,
    [workspaceId, JSON.stringify(skipped)],
  );
  return new Map(result.rows.map((row) => [row.review_event_id, row]));
}

export async function insertGuestReviewBatchInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  events: ReadonlyArray<ReviewEvent>,
): Promise<Readonly<{
  inserted: ReadonlyArray<ReviewEvent>;
  conflicts: ReadonlyMap<string, ReviewConflict>;
}>> {
  if (events.length === 0) {
    return { inserted: [], conflicts: new Map() };
  }

  // Assign fresh review_sequence values in the source cursor order, even for backdated answers.
  const result = await executor.query<ReviewHistoryRow>(
    `INSERT INTO content.review_events (
       review_event_id, workspace_id, card_id, replica_id, client_event_id, rating,
       reviewed_at_client, reviewed_at_server, reviewed_by_user_id
     )
     SELECT "reviewEventId", $1, "cardId", "replicaId", "clientEventId", rating,
       "reviewedAtClient", "reviewedAtServer", security.current_user_id()
     FROM jsonb_to_recordset($2::jsonb) AS incoming(
       position int, "reviewEventId" uuid, "cardId" uuid, "replicaId" uuid, "clientEventId" text,
       rating smallint, "reviewedAtClient" timestamptz, "reviewedAtServer" timestamptz
     )
     ORDER BY position
     ON CONFLICT DO NOTHING
     RETURNING review_event_id, workspace_id, card_id, replica_id, client_event_id, rating,
       reviewed_at_client, reviewed_at_server, reviewed_time_zone`,
    [workspaceId, JSON.stringify(events.map((event, position) => ({ ...event, position })))],
  );

  const rows = new Map(result.rows.map((row) => [row.review_event_id, row]));
  const inserted: Array<ReviewEvent> = [];
  const skipped: Array<ReviewEvent> = [];
  for (const event of events) {
    const row = rows.get(event.reviewEventId);
    if (row === undefined) {
      skipped.push(event);
    } else {
      inserted.push({ ...mapReviewHistoryItem(row), reviewedTimeZone: event.reviewedTimeZone });
    }
  }

  return { inserted, conflicts: await loadReviewConflictsInExecutor(executor, workspaceId, skipped) };
}
