import type { DatabaseExecutor } from "../../database";
import { studyPullPageSchema, type StudyCancellation, type StudyPullPage, type StudyPullRequest } from "./contract";

// PostgreSQL can retain sub-millisecond instants in an imported before-state.
export const wirePayloadSql = `CASE WHEN kind = 'review_rating' THEN
  payload || jsonb_build_object('beforeSchedule', payload->'beforeSchedule' || jsonb_build_object(
    'dueAt', to_char((payload #>> '{beforeSchedule,dueAt}')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'fsrsLastReviewedAt', to_char((payload #>> '{beforeSchedule,fsrsLastReviewedAt}')::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )) ELSE payload END`;

export async function loadStudyPage(
  executor: DatabaseExecutor,
  workspaceId: string,
  study: StudyPullRequest,
  limit: number,
): Promise<StudyPullPage> {
  const { rows: [page] } = await executor.query<{ stack: unknown; cancellations: StudyCancellation[] }>(
    `SELECT ARRAY(
       SELECT jsonb_build_object(
         'position', position, 'actionId', action_id, 'payload', ${wirePayloadSql},
         'occurredAt', to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'previousDeferredUntil', to_char(previous_deferred_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       ) FROM content.study_action_stack ORDER BY position
     ) AS stack, ARRAY(
       SELECT jsonb_build_object('sequenceId', cancellation_sequence, 'kind', kind, 'actionId', action_id)
       FROM content.study_cancellations
       WHERE workspace_id = $1 AND cancellation_sequence > $2
         AND (private_user_id IS NULL OR private_user_id = security.current_user_id())
       ORDER BY cancellation_sequence LIMIT $3
     ) AS cancellations`,
    [workspaceId, study.afterCancellationSequenceId, limit + 1],
  );
  const cancellations = page.cancellations.slice(0, limit);
  return studyPullPageSchema({ study, limit }).parse({
    version: 1,
    stack: page.stack,
    cancellations,
    cancellationsHaveMore: page.cancellations.length > limit,
    nextCancellationSequenceId: cancellations.at(-1)?.sequenceId ?? study.afterCancellationSequenceId,
  });
}
