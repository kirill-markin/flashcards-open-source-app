import { isDeepStrictEqual } from "node:util";
import { toIsoString } from "../../cards/shared";
import type { TimestampValue } from "../../cards/types";
import { studyActionPayloadSchema, type StudyActionPayload, type StudyPushOperation } from "./contract";
import { wirePayloadSql } from "./pull";
import { comparableSchedule, conflict, type StudyWriter } from "./review";

type StoredOperation = Readonly<{
  action_id: string;
  is_undo: boolean;
  replica_id: string;
  occurred_at: TimestampValue;
  depends_on_operation_id: string | null;
  payload: StudyActionPayload;
  resulting_hot_change_id: string | null;
  result_revision: string;
}>;

function normalizedPayload(payload: StudyActionPayload): StudyActionPayload {
  if (payload.kind !== "review_rating") return payload;
  return {
    ...payload,
    beforeSchedule: comparableSchedule(payload.beforeSchedule),
    afterSchedule: comparableSchedule(payload.afterSchedule),
  };
}

// A cancellation is shared for Review ratings, but only its owner's action can
// prove a retry or dependency. The cancelling replica can differ from the author.
async function lookup(writer: StudyWriter, id: string): Promise<StoredOperation | undefined> {
  const { rows } = await writer.executor.query<StoredOperation>(
    `SELECT action_id, false AS is_undo, replica_id, occurred_at, depends_on_operation_id,
            ${wirePayloadSql} AS payload, resulting_hot_change_id, result_revision
     FROM content.study_actions WHERE action_id = $1 AND workspace_id = $2 AND user_id = security.current_user_id()
     UNION ALL
     SELECT c.action_id, true, c.replica_id, c.client_updated_at, c.depends_on_operation_id,
            a.payload, c.resulting_hot_change_id, c.result_revision
     FROM content.study_cancellations c JOIN content.study_actions a USING (action_id, workspace_id)
     WHERE c.undo_operation_id = $1 AND c.workspace_id = $2 AND a.user_id = security.current_user_id()`,
    [id, writer.lock.workspaceId],
  );
  if (rows.length > 1) conflict(`Ambiguous study operation ${id}`);
  return rows[0];
}

export async function replayStudy(
  writer: StudyWriter,
  operation: StudyPushOperation,
): Promise<number | null | undefined> {
  const stored = await lookup(writer, operation.operationId);
  if (!stored) return undefined;
  if (stored.is_undo !== (operation.entityType === "study_undo") || stored.replica_id !== writer.replicaId
    || stored.action_id !== operation.entityId || toIsoString(stored.occurred_at) !== operation.clientUpdatedAt
    || stored.depends_on_operation_id !== operation.dependsOnOperationId
    || (operation.entityType === "study_action" && !isDeepStrictEqual(
      normalizedPayload(studyActionPayloadSchema.parse(stored.payload)), normalizedPayload(operation.payload),
    ))) {
    conflict(`Operation ID ${operation.operationId} already belongs to a different study operation`);
  }
  return stored.resulting_hot_change_id === null ? null : Number(stored.resulting_hot_change_id);
}

export async function dependencyRevision(
  writer: StudyWriter,
  cardId: string,
  dependency: string | null,
): Promise<number> {
  if (dependency === null) return 0;
  const stored = await lookup(writer, dependency);
  if (!stored || stored.replica_id !== writer.replicaId || stored.payload.cardId.toLowerCase() !== cardId.toLowerCase()) {
    conflict(`Card ${cardId} requires a successful study operation ${dependency} on this replica`);
  }
  return Number(stored.result_revision);
}

type Target = Readonly<{
  payload: StudyActionPayload;
  previous_deferred_until: string | null;
  result_deferral_operation_id: string | null;
}>;

export async function loadTarget(writer: StudyWriter, targetId: string): Promise<Target> {
  const { rows: [target] } = await writer.executor.query<Target & { action_id: string }>(
    `SELECT action_id, payload, previous_deferred_until::text, result_deferral_operation_id
     FROM content.study_action_stack ORDER BY position LIMIT 1`, [],
  );
  if (target?.action_id === targetId) return target;

  const { rows: [reason] } = await writer.executor.query<{ reason: string }>(
    `SELECT CASE
       WHEN c.action_id IS NOT NULL THEN 'already cancelled'
       WHEN a.invalidated_at IS NOT NULL THEN 'invalidated by ' || a.invalidation_reason
       WHEN a.occurred_at <= statement_timestamp() - interval '24 hours' THEN 'expired'
       ELSE 'not the latest eligible action' END AS reason
     FROM content.study_actions a LEFT JOIN content.study_cancellations c USING (action_id, workspace_id)
     WHERE a.action_id = $1 AND a.workspace_id = $2 AND a.user_id = security.current_user_id()`,
    [targetId, writer.lock.workspaceId],
  );
  conflict(`Target ${targetId} is ${reason?.reason ?? "unavailable for this user and workspace"}`);
}

type Effect = Readonly<{
  revision: number;
  changeId: number | null;
}>;

export async function recordAction(
  { executor, lock, replicaId, operationId, clientUpdatedAt }: StudyWriter,
  dependency: string | null,
  result: Effect & Readonly<{
    payload: StudyActionPayload;
    previous?: Readonly<{ deadline: string | null; operation_id: string | null }>;
    resultOperationId?: string | null;
  }>,
): Promise<void> {
  const { payload, previous } = result;
  const inserted = await executor.query(
    `INSERT INTO content.study_actions (
       action_id, user_id, workspace_id, replica_id, card_id, kind, occurred_at, depends_on_operation_id,
       payload, previous_deferred_until, previous_deferral_operation_id, result_deferral_operation_id,
       result_revision, resulting_hot_change_id
     ) VALUES ($1, security.current_user_id(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT DO NOTHING`,
    [operationId, lock.workspaceId, replicaId, payload.cardId, payload.kind, clientUpdatedAt, dependency,
      JSON.stringify(payload), previous?.deadline ?? null, previous?.operation_id ?? null,
      result.resultOperationId ?? null, result.revision, result.changeId],
  );
  if (inserted.rowCount !== 1) conflict(`Study action ID ${operationId} is already in use`);
}

export async function recordCancellation(
  { executor, lock, replicaId, operationId, clientUpdatedAt }: StudyWriter,
  operation: StudyPushOperation,
  kind: StudyActionPayload["kind"],
  result: Effect,
): Promise<void> {
  const inserted = await executor.query(
    `INSERT INTO content.study_cancellations (
       action_id, kind, workspace_id, private_user_id, replica_id, undo_operation_id, depends_on_operation_id,
       client_updated_at, result_revision, resulting_hot_change_id
     ) VALUES ($1, $2, $3, CASE WHEN $2 = 'review_rating' THEN NULL ELSE security.current_user_id() END,
               $4, $5, $6, $7, $8, $9)
     ON CONFLICT DO NOTHING`,
    [operation.entityId, kind, lock.workspaceId, replicaId, operationId, operation.dependsOnOperationId,
      clientUpdatedAt, result.revision, result.changeId],
  );
  if (inserted.rowCount !== 1) conflict(`Target ${operation.entityId} or Undo ID ${operationId} is already cancelled or in use`);
}
