import type { DatabaseExecutor, SqlValue, WorkspaceDatabaseScope } from "../database";
import { upsertUserActiveReviewDayInExecutor } from "../progress/activeReviewDays/activeReviewDays";
import { formatDateAsTimeZoneLocalDate } from "../progress/timeZone";
import { practiceAnswerPayloadSchema, type PracticeAnswerInput } from "./contracts/input";
import type { TimestampValue } from "./contracts/types";
import type { HotChangeWriteLock } from "./replication/changes";

export type PracticeAnswerAppendResult =
  | Readonly<{ status: "applied"; answeredAtServer: string }>
  | Readonly<{ status: "duplicate" }>
  | Readonly<{ status: "rejected"; error: string }>;

type PracticeAppendRow = Readonly<{
  answered_at_server: TimestampValue | null;
  same_answer: boolean | null;
  has_card: boolean;
}>;

const existingPracticeAnswerSql = `
  SELECT card_id = $4 AND session_id = $5 AND rating = $6 AND answered_at_client = $7
         AND time_zone = $8 AND delay_seconds = $9 AND shown_early = $10 AS same_answer
  FROM content.practice_answers
  WHERE user_id = $1 AND workspace_id = $2 AND attempt_id = $3`;

function practiceAnswerParameters(
  { userId, workspaceId }: WorkspaceDatabaseScope,
  answer: PracticeAnswerInput,
): ReadonlyArray<SqlValue> {
  return [
    userId, workspaceId, answer.attemptId, answer.cardId, answer.sessionId, answer.rating,
    new Date(answer.answeredAtClient), answer.timeZone, answer.delaySeconds, answer.shownEarly,
  ];
}

export async function matchesPracticeAnswerInExecutor(
  executor: DatabaseExecutor,
  scope: WorkspaceDatabaseScope,
  answer: PracticeAnswerInput,
): Promise<boolean> {
  const result = await executor.query<{ same_answer: boolean }>(
    existingPracticeAnswerSql, practiceAnswerParameters(scope, answer),
  );
  return result.rows[0]?.same_answer === true;
}

// Allocate the identity under the push transaction's workspace lock. A later
// sequence must never become visible while an earlier one can still commit.
export async function appendPracticeAnswerInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  lock: HotChangeWriteLock,
  replicaId: string,
  input: PracticeAnswerInput,
): Promise<PracticeAnswerAppendResult> {
  const parsed = practiceAnswerPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { status: "rejected", error: `practice_answer ${issue.path.join(".")}: ${issue.message}` };
  }

  const answer = parsed.data;
  const answeredAtClient = new Date(answer.answeredAtClient);
  const localDate = formatDateAsTimeZoneLocalDate(answeredAtClient, answer.timeZone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    return { status: "rejected", error: "practice_answer must have a four-digit local year" };
  }

  // An exact retry is valid even after the card is gone or a different replica resends it.
  const result = await executor.query<PracticeAppendRow>(
    `WITH existing AS (${existingPracticeAnswerSql}), scoped_card AS (
       SELECT card_id FROM content.cards WHERE workspace_id = $2 AND card_id = $4
     ), inserted AS (
       INSERT INTO content.practice_answers (
         user_id, workspace_id, attempt_id, card_id, session_id, rating, answered_at_client,
         time_zone, delay_seconds, shown_early, local_date, replica_id
       )
       SELECT $1, $2, $3, card_id, $5, $6, $7, $8, $9, $10, $11, $12
       FROM scoped_card WHERE NOT EXISTS (SELECT 1 FROM existing)
       ON CONFLICT (attempt_id) DO NOTHING
       RETURNING answered_at_server
     )
     SELECT (SELECT answered_at_server FROM inserted) AS answered_at_server,
            (SELECT same_answer FROM existing) AS same_answer,
            EXISTS (SELECT 1 FROM scoped_card) AS has_card`,
    [...practiceAnswerParameters({ userId, workspaceId: lock.workspaceId }, answer), localDate, replicaId],
  );
  const row = result.rows[0];
  if (row.same_answer) {
    return { status: "duplicate" };
  }
  if (row.answered_at_server === null) {
    return {
      status: "rejected",
      error: row.has_card
        ? "practice_answer attemptId is already in use for a different answer"
        : "practice_answer cardId must reference a card in the authenticated workspace",
    };
  }

  await upsertUserActiveReviewDayInExecutor(executor, {
    userId, localDate, answeredAtClient, timeZone: answer.timeZone, timeZoneSource: "client",
    reviewCount: 0, practiceCount: 1,
  });
  return { status: "applied", answeredAtServer: new Date(row.answered_at_server).toISOString() };
}
