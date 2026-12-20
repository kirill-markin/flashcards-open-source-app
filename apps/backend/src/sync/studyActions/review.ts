import { scheduleFields, nextCardCorrectionTimestamp } from "../../cards/maintenanceSync";
import { reviewDeferralAdmissionSql } from "../../cards/reviewDeferralsSql";
import {
  appendReviewEventSnapshotInExecutor,
  toReviewableCardScheduleState,
  writeReviewScheduleInExecutor,
} from "../../cards/review/reviews";
import { mapCard, toIsoString, type CardSnapshotRow } from "../../cards/shared";
import { createCurrentUserPublicProfileResolver } from "../../community/reviewActivityFacts";
import type { DatabaseExecutor } from "../../database";
import type { collectReviewAnswer } from "../../productAnalytics/serverFacts/reviewAnswers";
import { computeReviewSchedule } from "../../scheduling";
import { getWorkspaceSchedulerConfig } from "../../scheduling/workspaceSettings";
import { HttpError } from "../../shared/errors";
import { insertSyncChange, type HotChangeWriteLock } from "../replication/changes";
import { effectiveDeferralSql, upsertReviewDeferralInExecutor } from "../reviewDeferrals";
import { studyScheduleSchema, type StudyActionPayload, type StudySchedule } from "./contract";

export type StudyWriter = Readonly<{
  executor: DatabaseExecutor;
  lock: HotChangeWriteLock;
  replicaId: string;
  operationId: string;
  clientUpdatedAt: string;
}>;

export function conflict(message: string): never {
  throw new HttpError(409, message, "STUDY_CONFLICT");
}

export function comparableSchedule<S extends StudySchedule>(schedule: S): S {
  if (schedule.fsrsCardState === "new") return schedule;
  return {
    ...schedule,
    fsrsDifficulty: Number(schedule.fsrsDifficulty.toFixed(8)),
    fsrsStability: Number(schedule.fsrsStability.toFixed(8)),
  };
}

function checkSchedule(
  cardId: string,
  label: string,
  expected: StudySchedule,
  actual: StudySchedule,
): void {
  const left = comparableSchedule(expected);
  const right = comparableSchedule(actual);
  const mismatches = scheduleFields.filter((field) => left[field] !== right[field]);
  if (mismatches.length > 0) conflict(`Card ${cardId} ${label} mismatch: ${mismatches.join(", ")}`);
}

type Hold = Readonly<{
  operation_id: string | null;
  deadline: string | null;
}>;

type ReviewPayload = Extract<StudyActionPayload, { kind: "review_rating" | "review_later" }>;

async function readReviewState(
  { executor, lock, clientUpdatedAt }: StudyWriter,
  card: CardSnapshotRow,
  basis: Readonly<{ reviewedAt: string | null; revision: number }> | null,
): Promise<Hold & { due_at: string | null; reviewed_at: string | null }> {
  // A restore publishes a fresh physical version while the logical hold returns to
  // its predecessor (possibly the absence of a hold before the very first Later).
  const { rows: [state] } = await executor.query<Hold & {
    admitted: boolean;
    due_at: string | null;
    reviewed_at: string | null;
  }>(
    `SELECT (${reviewDeferralAdmissionSql}) AS admitted,
            CASE WHEN restored.action_id IS NULL THEN deferral.last_operation_id
                 ELSE restored.previous_deferral_operation_id END AS operation_id,
            CASE WHEN effective.deleted_at IS NULL AND deferral.deferred_until > statement_timestamp()
                 THEN deferral.deferred_until::text END AS deadline,
            to_char(cards.due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS due_at,
            to_char(cards.fsrs_last_reviewed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS reviewed_at
     FROM content.cards AS cards
     CROSS JOIN (VALUES ($3::timestamptz, $4::bigint, $5::timestamptz, statement_timestamp()))
       AS incoming(observed_fsrs_last_reviewed_at, observed_maintenance_revision, client_updated_at, updated_at)
     LEFT JOIN content.review_deferrals AS deferral
       ON deferral.user_id = security.current_user_id()
       AND deferral.workspace_id = cards.workspace_id AND deferral.card_id = cards.card_id
     ${effectiveDeferralSql}
     LEFT JOIN content.study_cancellations AS undo
       ON undo.workspace_id = cards.workspace_id AND undo.undo_operation_id =
          CASE WHEN pg_input_is_valid(deferral.last_operation_id, 'uuid')
               THEN deferral.last_operation_id::uuid END
     LEFT JOIN content.study_actions AS restored
       ON restored.action_id = undo.action_id AND restored.card_id = cards.card_id
     WHERE cards.workspace_id = $1 AND cards.card_id = $2`,
    [lock.workspaceId, card.card_id, basis?.reviewedAt ?? null, basis?.revision ?? 0, clientUpdatedAt],
  );
  if (basis !== null && !state.admitted) {
    conflict(`Card ${card.card_id} has a stale review or maintenance basis at revision ${basis.revision}`);
  }
  return state;
}

async function publishSchedule(
  { executor, lock, replicaId, operationId, clientUpdatedAt }: StudyWriter,
  card: CardSnapshotRow,
  schedule: StudySchedule,
): Promise<number> {
  const result = await writeReviewScheduleInExecutor(
    executor, lock, card, schedule,
    {
      clientUpdatedAt: nextCardCorrectionTimestamp(toIsoString(card.client_updated_at), clientUpdatedAt),
      lastModifiedByReplicaId: card.last_modified_by_replica_id,
      lastOperationId: card.last_operation_id,
    },
    card.maintenance_snapshot_lww_at ?? card.client_updated_at,
    { lastModifiedByReplicaId: replicaId, lastOperationId: operationId, studyReason: "other_reviewer" },
  );
  await executor.query(
    `INSERT INTO content.study_card_fences AS fence (workspace_id, card_id, fenced_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (card_id) DO UPDATE SET fenced_at = GREATEST(fence.fenced_at, EXCLUDED.fenced_at)`,
    [lock.workspaceId, card.card_id, clientUpdatedAt],
  );
  return result.changeId;
}

export async function applyReview(
  writer: StudyWriter,
  card: CardSnapshotRow,
  payload: ReviewPayload,
  dependencyRevision: number,
  collect: typeof collectReviewAnswer,
): Promise<Readonly<{
  payload: ReviewPayload;
  previous: Hold;
  resultOperationId: string | null;
  revision: number;
  changeId: number;
}>> {
  const { executor, lock, clientUpdatedAt, operationId, replicaId } = writer;
  const { cardId } = payload;
  const revision = Math.max(payload.maintenanceRevision, dependencyRevision);
  const reviewedAt = payload.kind === "review_rating"
    ? payload.beforeSchedule.fsrsLastReviewedAt : payload.fsrsLastReviewedAt;
  const before = studyScheduleSchema.safeParse(mapCard(card));
  if (!before.success) conflict(`Card ${cardId} has an unsupported schedule: ${before.error.message}`);
  if (payload.kind === "review_rating") {
    checkSchedule(cardId, "beforeSchedule", payload.beforeSchedule, before.data);
    const lastReviewedAt = before.data.fsrsLastReviewedAt;
    if (lastReviewedAt !== null && clientUpdatedAt < lastReviewedAt) {
      conflict(`Card ${cardId} rating time ${clientUpdatedAt} precedes last review ${lastReviewedAt}`);
    }
  }
  const previous = await readReviewState(writer, card, { reviewedAt, revision });
  if (payload.kind === "review_later") {
    const mutation = await upsertReviewDeferralInExecutor(executor, lock, replicaId, {
      entityId: cardId, operationId, clientUpdatedAt, studyAction: true,
      payload: { ...payload, maintenanceRevision: revision },
    });
    if (mutation.status !== "applied") conflict(mutation.error ?? `Card ${cardId} has a newer Review hold`);
    return { payload, previous, resultOperationId: operationId, revision, changeId: mutation.resultingHotChangeId };
  }

  const schedule = computeReviewSchedule(
    toReviewableCardScheduleState(card), await getWorkspaceSchedulerConfig(executor, lock.workspaceId),
    payload.rating, new Date(clientUpdatedAt),
  );
  const after = studyScheduleSchema.safeParse({
    ...schedule, dueAt: schedule.dueAt.toISOString(), fsrsLastReviewedAt: schedule.fsrsLastReviewedAt.toISOString(),
  });
  if (!after.success || after.data.fsrsCardState === "new" || after.data.dueAt === null) {
    conflict(`Card ${cardId} cannot produce a supported afterSchedule`);
  }
  checkSchedule(cardId, "afterSchedule", payload.afterSchedule, after.data);
  const appended = await appendReviewEventSnapshotInExecutor(
    executor, lock.workspaceId, {
      workspaceId: lock.workspaceId, cardId, replicaId, reviewEventId: operationId, clientEventId: operationId,
      rating: payload.rating, reviewedAtClient: clientUpdatedAt, reviewedAtServer: new Date().toISOString(),
      reviewedTimeZone: payload.timeZone,
    }, operationId, createCurrentUserPublicProfileResolver(executor), "server_stamped",
    collect,
  );
  if (!appended.applied) conflict(`Review event ${operationId} already exists`);
  const changeId = await publishSchedule(writer, card, after.data);
  const result = await readReviewState(writer, card, null);
  if (before.data.fsrsCardState !== "new" && previous.reviewed_at === null) {
    conflict(`Card ${cardId} is missing the previous review instant`);
  }
  const beforeSchedule = before.data.fsrsCardState === "new" ? before.data : {
    ...before.data,
    dueAt: previous.due_at?.replace(/000Z$/, "Z") ?? null,
    fsrsLastReviewedAt: previous.reviewed_at!.replace(/000Z$/, "Z"),
  };
  return {
    payload: { ...payload, beforeSchedule, afterSchedule: { ...after.data, dueAt: after.data.dueAt } },
    previous, resultOperationId: result.operation_id, revision: Number(card.maintenance_revision) + 1, changeId,
  };
}

async function restoreHold(
  { executor, lock, clientUpdatedAt, replicaId, operationId }: StudyWriter,
  cardId: string,
  deadline: string | null,
): Promise<number | null> {
  const { rows: [hold] } = await executor.query<{ deferral_id: string }>(
    `UPDATE content.review_deferrals AS deferral
     SET deferred_until = CASE WHEN $3::timestamptz > statement_timestamp() THEN $3 END,
         deleted_at = CASE WHEN $3::timestamptz > statement_timestamp() THEN NULL ELSE statement_timestamp() END,
         observed_fsrs_last_reviewed_at = cards.fsrs_last_reviewed_at,
         observed_maintenance_revision = cards.maintenance_revision,
         client_updated_at = GREATEST($4::timestamptz,
            date_trunc('milliseconds', deferral.client_updated_at) + interval '1 millisecond',
            date_trunc('milliseconds', cards.maintenance_reset_at) + interval '1 millisecond'),
         last_modified_by_replica_id = $5, last_operation_id = $6, updated_at = statement_timestamp()
     FROM content.cards AS cards
     WHERE cards.workspace_id = $1 AND cards.card_id = $2 AND deferral.workspace_id = cards.workspace_id
       AND deferral.card_id = cards.card_id AND deferral.user_id = security.current_user_id()
     RETURNING deferral.deferral_id`,
    [lock.workspaceId, cardId, deadline, clientUpdatedAt, replicaId, operationId],
  );
  if (hold === undefined) return null;
  return insertSyncChange(executor, lock.workspaceId, lock, "review_deferral", hold.deferral_id, "upsert",
    replicaId, operationId, clientUpdatedAt);
}

export async function undoReview(
  writer: StudyWriter,
  card: CardSnapshotRow,
  payload: ReviewPayload,
  previousDeadline: string | null,
  resultOperationId: string | null,
): Promise<number> {
  const { cardId } = payload;
  const state = await readReviewState(writer, card, null);
  if (state.operation_id !== resultOperationId) conflict(`Card ${cardId} has a different Review hold`);
  if (payload.kind === "review_later") {
    const changeId = await restoreHold(writer, cardId, previousDeadline);
    if (changeId === null) conflict(`Card ${cardId} is missing the Review hold`);
    return changeId;
  }
  const current = studyScheduleSchema.safeParse(mapCard(card));
  if (!current.success) conflict(`Card ${cardId} has an unsupported schedule: ${current.error.message}`);
  checkSchedule(cardId, "afterSchedule", payload.afterSchedule, current.data);
  const changeId = await publishSchedule(writer, card, payload.beforeSchedule);
  const holdChange = await restoreHold(writer, cardId, previousDeadline);
  if (previousDeadline !== null && holdChange === null) conflict(`Card ${cardId} is missing the previous Review hold`);
  return changeId;
}
