import { loadCardSnapshotRowForMutation } from "../../cards/shared";
import { collectPracticeAnswer } from "../../productAnalytics/serverFacts/practiceAnswers";
import { collectReviewAnswer, type ReviewAnswer } from "../../productAnalytics/serverFacts/reviewAnswers";
import { HttpError } from "../../shared/errors";
import { SYNC_WORKSPACE_FORK_REQUIRED } from "../conflicts/fork";
import type { AppliedOperationRow } from "../contracts/types";
import { appendPracticeAnswerInExecutor } from "../practiceAnswers";
import { studyTapTimeSchema, type StudyPushOperation, type StudyPushResult } from "./contract";
import { dependencyRevision, loadTarget, recordAction, recordCancellation, replayStudy } from "./ledger";
import { applyReview, conflict, undoReview, type StudyWriter } from "./review";

async function applyStudy(
  writer: StudyWriter,
  userId: string,
  operation: StudyPushOperation,
): Promise<number | null> {
  const { executor, lock, replicaId, operationId, clientUpdatedAt } = writer;
  const action = operation.entityType === "study_undo" ? await loadTarget(writer, operation.entityId) : operation;
  const { payload } = action;
  const { cardId, kind } = payload;
  const revision = await dependencyRevision(writer, cardId, operation.dependsOnOperationId);
  const card = await loadCardSnapshotRowForMutation(executor, lock.workspaceId, cardId);
  if (!card || card.status !== "active" || card.deleted_at !== null) {
    conflict(`Card ${cardId} is missing, suspended or deleted`);
  }

  if ("previous_deferred_until" in action) {
    const changeId = kind === "review_rating" || kind === "review_later"
      ? await undoReview(writer, card, payload, action.previous_deferred_until, action.result_deferral_operation_id)
      : null;
    await recordCancellation(writer, operation, kind, {
      revision: kind === "review_rating" ? Number(card.maintenance_revision) + 1 : revision,
      changeId,
    });
    return changeId;
  }

  // A non-scheduling action can carry forward a proven basis through an
  // offline chain. It must never grant the current server revision on its own.
  const dependency = operation.dependsOnOperationId;
  if (kind === "review_rating" || kind === "review_later") {
    const pending: ReviewAnswer[] = [];
    const result = await applyReview(writer, card, payload, revision, (_, answer) => pending.push(answer));
    await recordAction(writer, dependency, result);
    for (const answer of pending) collectReviewAnswer(executor, answer);
    return result.changeId;
  }
  if (kind === "practice_rating") {
    const answer = { ...payload, attemptId: operationId, answeredAtClient: clientUpdatedAt };
    const mutation = await appendPracticeAnswerInExecutor(executor, userId, lock, replicaId, answer);
    if (mutation.status === "rejected") conflict(mutation.error);
    if (mutation.status === "duplicate") conflict(`Practice attempt ${operationId} already exists`);
    await recordAction(writer, dependency, { payload, revision, changeId: null });
    collectPracticeAnswer(executor, replicaId, answer, mutation.answeredAtServer);
  } else {
    await recordAction(writer, dependency, { payload, revision, changeId: null });
  }
  return null;
}

export async function processStudyOperation(
  writer: StudyWriter,
  userId: string,
  operation: StudyPushOperation,
  receipt: AppliedOperationRow | undefined,
): Promise<StudyPushResult> {
  const { executor } = writer;
  const { operationId, entityId, entityType } = operation;
  const identity = { operationId, entityId, entityType };
  // RLS can hide a UUID collision until the final ledger insert. Keep the
  // normal history, activity and hot writes inside this operation's savepoint.
  await executor.query("SAVEPOINT study_operation", []);
  let result: StudyPushResult;
  try {
    const replay = await replayStudy(writer, operation);
    if (replay !== undefined) {
      result = { ...identity, status: "duplicate", resultingHotChangeId: replay, error: null };
    } else {
      if (receipt) conflict(`Operation ID ${operationId} already has an incompatible receipt`);
      const tap = studyTapTimeSchema(new Date()).safeParse(operation.clientUpdatedAt);
      if (!tap.success) conflict(tap.error.issues[0].message);
      const resultingHotChangeId = await applyStudy(writer, userId, operation);
      result = { ...identity, status: "applied", resultingHotChangeId, error: null };
    }
  } catch (error) {
    if (!(error instanceof HttpError)
      || (error.code !== "STUDY_CONFLICT" && error.code !== SYNC_WORKSPACE_FORK_REQUIRED)) throw error;
    await executor.query("ROLLBACK TO SAVEPOINT study_operation", []);
    const message = error.code === SYNC_WORKSPACE_FORK_REQUIRED ? `Review event ID ${operationId} is already in use` : error.message;
    result = { ...identity, status: "rejected", resultingHotChangeId: null, error: message };
  }
  await executor.query("RELEASE SAVEPOINT study_operation", []);
  return result;
}
