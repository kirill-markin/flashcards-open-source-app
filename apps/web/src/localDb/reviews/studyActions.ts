import { computeReviewSchedule } from "../../../../backend/src/scheduling";
import {
  buildReviewedCard, buildReviewEvent, isCardEligibleForReview, matchesCardFilter,
  matchesDeckFilterDefinition, toReviewableCardState,
} from "../../appData/domain";
import { createBrowserUuidV4 } from "../../browserUuid";
import { buildClientWorkspaceReplicaId } from "../../media/mediaCrypto";
import type { Card, ReviewFilter, ReviewRating, WorkspaceSchedulerSettings } from "../../types";
import {
  studyPushOperationSchema, type StudyActionPayload, type StudyPushOperation, type StudyStackEntry,
} from "../../types/studyActions";
import { putCardInTransaction, readNonDeletedStoredCard, requestStoredCard } from "../cards/cards";
import {
  closeDatabaseAfter, runReadwrite, type ContinueReadwriteRequest, type ReviewModeScope,
  type CanonicalCardStatus, type StoredDeck, type StoredReviewDeferral, type WorkspaceSettingsRecord,
} from "../core/database";
import { mapReviewedAtClientToLocalDate, updateReviewHistory } from "../progress/dailyCounts";
import { SyncCacheOwnerChangedError, withSyncCacheOwner } from "../sync/cloudSettings";
import { requestPracticeRollback, type PracticeTimerChange } from "../sync/practiceRollback";
import { enqueueCardOrStudyWrite, type PersistedOutboxRecord } from "../sync/outbox";
import { putPracticeAnswersInTransaction, requestReviewDeferral, ReviewCardUnavailableError, reviewModeScope } from "./reviewModes";
import { applicableDeferralUntilMillis, canPresentReviewCard, type ReviewUndoPin } from "./reviewSchedule";
import { advanceLocalReviewSequence, putReviewEventWithProgressInTransaction } from "./reviews";
import {
  checkSchedule, emptyStudyState, projectStudyWrite, requestStudyCancellation, requestStudyState, studySchedule,
  topStudyAction, type StoredCancellation, type StudyOwner, type StudyState,
} from "./studyState";

export type StudyTap = Readonly<{
  card: Card;
  filter: ReviewFilter;
  tappedAtMillis: number;
}> & (
  | Readonly<{ kind: "review_rating"; rating: ReviewRating; timeZone: string; reviewPin?: ReviewUndoPin }>
  | Readonly<{ kind: "review_later"; delaySeconds: number; reviewPin?: ReviewUndoPin }>
  | Readonly<{
    kind: "practice_rating"; sessionId: string; delaySeconds: number; rating: ReviewRating;
    timeZone: string; shownEarly: boolean; pinnedActionId?: string; practiceTimer?: PracticeTimerChange;
  }>
  | Readonly<{
    kind: "practice_later"; sessionId: string; delaySeconds: number; pinnedActionId?: string; practiceTimer?: PracticeTimerChange;
  }>
);

export type StudyUndo = Readonly<{
  kind: "undo";
  targetActionId: string;
  tappedAtMillis: number;
  practiceTimer?: PracticeTimerChange;
}>;
export type StudyWriteOwner = StudyOwner & Readonly<{ guest: boolean; converting: boolean; requireCurrentWorkspace: () => void }>;

export type StudyCommit = Readonly<{
  operationId: string;
  deferredUntilMillis: number | null;
  card: Card;
  entry: StudyStackEntry;
  top: StudyStackEntry | null;
  undoTargetConfirmed: boolean;
  practiceTimer?: PracticeTimerChange;
  localReviewSequence: number;
  didChangeProgressHistory: boolean;
  didChangeReviewSchedule: boolean;
}>;

function buildPayload(
  tap: StudyTap,
  card: Card,
  settings: WorkspaceSchedulerSettings | undefined,
  occurredAt: string,
  replicaId: string,
  actionId: string,
  echo: CanonicalCardStatus["undoEcho"],
): StudyActionPayload {
  const { kind, filter } = tap;
  const base = {
    version: 1 as const, cardId: card.cardId,
    filter: filter.kind === "tags" ? { kind: filter.kind, tags: [...filter.tags] } : filter,
  };
  if (kind === "practice_rating" || kind === "practice_later") {
    const practice = { ...base, sessionId: tap.sessionId, delaySeconds: tap.delaySeconds };
    return kind === "practice_later" ? { ...practice, kind }
      : { ...practice, kind, rating: tap.rating, timeZone: tap.timeZone, shownEarly: tap.shownEarly };
  }
  const maintenanceRevision = card.metadata.maintenanceRevision ?? 0;
  const preparedRevision = tap.card.metadata.maintenanceRevision ?? 0;
  // A later Undo can pin a different action on the same unchanged schedule.
  if (maintenanceRevision !== preparedRevision && !(echo?.revision === maintenanceRevision
    && echo.presentations.some((basis) => basis.revision === preparedRevision && basis.operationId === tap.card.lastOperationId))) {
    throw new ReviewCardUnavailableError(`Maintenance revision changed for card ${card.cardId}`);
  }
  const beforeSchedule = studySchedule(card);
  checkSchedule(tap.card, beforeSchedule);
  if (kind === "review_later") {
    return {
      ...base, kind, maintenanceRevision, fsrsLastReviewedAt: beforeSchedule.fsrsLastReviewedAt,
      deferredUntil: new Date(tap.tappedAtMillis + tap.delaySeconds * 1000).toISOString(),
    };
  }
  if (!settings) throw new Error(`Scheduler settings unavailable for card ${card.cardId}`);
  const schedule = computeReviewSchedule(toReviewableCardState(card), settings, tap.rating, new Date(occurredAt));
  const result = studySchedule(buildReviewedCard(card, schedule, occurredAt, replicaId, actionId));
  if (result.fsrsCardState === "new" || result.dueAt === null) throw new Error(`Invalid grade result for card ${card.cardId}`);
  return {
    ...base, kind, maintenanceRevision, rating: tap.rating, timeZone: tap.timeZone, beforeSchedule,
    afterSchedule: { ...result, dueAt: result.dueAt },
  };
}

function checkTarget(
  card: Card,
  entry: StudyStackEntry,
  hold: StoredReviewDeferral | undefined,
  state: StudyState,
  now: number,
): void {
  const { payload } = entry;
  if (payload.kind === "review_rating") {
    checkSchedule(card, payload.afterSchedule);
    if (hold?.deletedAt === null) throw new ReviewCardUnavailableError(`Review hold changed for card ${card.cardId}`);
  }
  if (payload.kind === "review_later") {
    const original = hold?.deletedAt === null && hold.deferredUntil === payload.deferredUntil
      && hold.lastOperationId === entry.actionId;
    // A synced tombstone has a fresh write ID. The personal stack carries its logical target.
    const localLineage = hold?.restoredLaterActionId === entry.actionId;
    const restored = hold !== undefined && (localLineage
      || (hold.lastSyncHotChangeId !== undefined && state.confirmedActionIds?.includes(entry.actionId)))
      && (hold.deletedAt === null ? hold.deferredUntil === payload.deferredUntil
        : localLineage || Date.parse(payload.deferredUntil) <= now);
    if ((!original && !restored) || studySchedule(card).fsrsLastReviewedAt !== payload.fsrsLastReviewedAt) {
      throw new ReviewCardUnavailableError(`Review Later changed for card ${card.cardId}, target ${entry.actionId}`);
    }
  }
}

function persistEffects(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  scope: ReviewModeScope,
  replicaId: string,
  card: Card,
  hold: StoredReviewDeferral | undefined,
  entry: StudyStackEntry,
  operation: StudyPushOperation,
  stack: StudyState["stack"],
): Pick<StudyCommit, "card" | "deferredUntilMillis"> {
  const { payload, actionId } = entry;
  const { cardId } = payload;
  const { operationId, clientUpdatedAt } = operation;
  const undo = operation.entityType === "study_undo";
  if (undo) {
    const cancellation = { ...scope, actionId, kind: payload.kind, sequenceId: 0 } satisfies StoredCancellation;
    function requireNotCancelled(previous: StoredCancellation | undefined): void {
      if (previous) throw new ReviewCardUnavailableError(`Study action ${actionId} already cancelled in ${scope.workspaceId}`);
    }
    if (payload.kind === "review_rating") {
      updateReviewHistory(transaction, next, scope, new Map([[actionId, cancellation]]), (previous, row) => {
        requireNotCancelled(previous.cancellation);
        return { ...previous, cancellation: row };
      });
    } else {
      next(requestStudyCancellation(transaction, scope, actionId), (previous) => {
        requireNotCancelled(previous);
        transaction.objectStore("studyCancellations").add(cancellation);
      });
    }
  } else if (payload.kind === "review_rating") {
    const event = buildReviewEvent(scope.workspaceId, cardId, replicaId, payload.rating, clientUpdatedAt,
      payload.timeZone, actionId, actionId);
    const provisional = { ...event, provisionalStudy: true as const };
    putReviewEventWithProgressInTransaction(transaction, provisional, next);
  } else if (payload.kind === "practice_rating") {
    putPracticeAnswersInTransaction(transaction, next, scope, [{
      attemptId: actionId, cardId, sessionId: payload.sessionId, rating: payload.rating,
      answeredAtClient: clientUpdatedAt, timeZone: payload.timeZone, delaySeconds: payload.delaySeconds,
      localDate: mapReviewedAtClientToLocalDate(clientUpdatedAt, payload.timeZone), shownEarly: payload.shownEarly,
      answeredAtServer: null, practiceSequenceId: null,
    }]);
  }

  if (payload.kind !== "review_rating" && payload.kind !== "review_later") return { card, deferredUntilMillis: null };
  const result = payload.kind === "review_rating"
    ? { ...card, ...(undo ? payload.beforeSchedule : payload.afterSchedule) } : card;
  const previous = undo ? stack.find((row) => row.position > entry.position && row.payload.cardId === cardId
    && "maintenanceRevision" in row.payload) : undefined;
  const restoredLaterActionId = previous?.payload.kind === "review_later"
    && (entry.previousDeferredUntil === null || entry.previousDeferredUntil === previous.payload.deferredUntil)
    ? previous.actionId : undefined;
  // The server captures live holds on its own clock, which can trail the device's tap time.
  const prior = entry.previousDeferredUntil;
  const restoredDeadline = prior !== null && prior > clientUpdatedAt ? prior : null;
  const deadline = undo ? restoredDeadline : payload.kind === "review_later" ? payload.deferredUntil : null;
  const deferredUntilMillis = deadline === null ? null : Date.parse(deadline);
  transaction.objectStore("reviewDeferrals").put({
    ...scope, provisionalStudy: true, restoredLaterActionId, cardId, deferralId: hold?.deferralId ?? null, deferredUntil: deadline,
    activeUntilMillis: deferredUntilMillis,
    fsrsLastReviewedAt: result.fsrsLastReviewedAt, maintenanceRevision: result.metadata.maintenanceRevision ?? 0,
    clientUpdatedAt, lastModifiedByReplicaId: replicaId, lastOperationId: operationId, updatedAt: clientUpdatedAt,
    deletedAt: deadline === null ? clientUpdatedAt : null,
  } satisfies StoredReviewDeferral);
  return { card: result, deferredUntilMillis };
}

function requireFilter(
  transaction: IDBTransaction,
  next: ContinueReadwriteRequest,
  workspaceId: string,
  filter: ReviewFilter,
  card: Card,
  pinned: boolean,
  write: () => void,
): void {
  const unavailable = new ReviewCardUnavailableError(`Study scope unavailable for card ${card.cardId}: ${JSON.stringify(filter)}`);
  if (filter.kind === "deck") {
    const request: IDBRequest<StoredDeck | undefined> = transaction.objectStore("decks").get([workspaceId, filter.deckId]);
    next(request, (deck) => {
      if (deck?.deletedAt !== null || (!pinned && !matchesDeckFilterDefinition(deck.filterDefinition, card))) throw unavailable;
      write();
    });
    return;
  }
  if ((filter.kind === "catalogImport" && card.metadata.source?.importId !== filter.importId)
    || (!pinned && filter.kind === "tags" && (filter.tags.length === 0 || !matchesCardFilter(filter, card)))) throw unavailable;
  write();
}

function requestPredecessor(transaction: IDBTransaction, scope: ReviewModeScope, cardId: string): IDBRequest<IDBCursorWithValue | null> {
  const prefix = [scope.ownerKey, scope.workspaceId, cardId];
  return transaction.objectStore("outbox").index("studyByCard").openCursor(IDBKeyRange.bound(prefix, [...prefix, []]), "prev");
}

export async function commitStudyAction(owner: StudyWriteOwner, tap: StudyTap | StudyUndo): Promise<StudyCommit> {
  const { workspaceId } = owner;
  const scope = reviewModeScope(workspaceId, owner);
  const replicaId = await buildClientWorkspaceReplicaId(workspaceId, owner.installationId);
  const operationId = createBrowserUuidV4();
  const clientUpdatedAt = new Date(tap.tappedAtMillis).toISOString();
  let committed: StudyCommit | undefined;
  await closeDatabaseAfter((database) => runReadwrite(database, [
    "meta", "cards", "cardTags", "decks", "workspaceSettings", "studyState", "studyCancellations",
    "reviewEvents", "progressDailyCounts", "practiceAnswers", "reviewDeferrals", "outbox",
  ], (transaction, next) => {
    withSyncCacheOwner(transaction, next, owner, ({ settings }) => {
      if ((settings.cloudState === "guest") !== owner.guest || ((owner.guest || owner.converting)
        && settings.linkedWorkspaceId !== workspaceId)) {
        throw new SyncCacheOwnerChangedError("Local study workspace ownership changed. Reload the page.");
      }
      next(requestStudyState(transaction, scope), (stored) => prepare(stored ?? emptyStudyState(scope)));
    });

    function prepare(state: StudyState): void {
      const target = tap.kind === "undo" ? topStudyAction(state, tap.tappedAtMillis) : null;
      if (tap.kind === "undo" && target?.actionId !== tap.targetActionId) {
        throw new ReviewCardUnavailableError(`Undo target changed: expected ${tap.targetActionId}, current ${target?.actionId ?? "none"}`);
      }
      const { cardId, filter } = tap.kind === "undo" ? target!.payload : { cardId: tap.card.cardId, filter: tap.filter };
      if ((tap.kind === "review_rating" || tap.kind === "review_later") && state.recoveryCardIds?.includes(cardId)) {
        throw new ReviewCardUnavailableError(`Review state for card ${cardId} needs sync after a conflict.`);
      }
      next(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), (stored) => {
        const card = readNonDeletedStoredCard(stored);
        if (!stored || !card || !isCardEligibleForReview(card)) throw new ReviewCardUnavailableError(`Unavailable card ${cardId}`);
        const pinned = tap.kind === "undo" || ("sessionId" in tap
          ? tap.pinnedActionId !== undefined : tap.reviewPin?.cardId === cardId);
        requireFilter(transaction, next, workspaceId, filter, card, pinned, () => {
          const settings: IDBRequest<WorkspaceSettingsRecord | undefined> = transaction.objectStore("workspaceSettings").get(workspaceId);
          const deferral = requestReviewDeferral(transaction, scope, cardId);
          const timer = tap.kind === "undo" || "sessionId" in tap ? tap.practiceTimer : undefined;
          const rollback = timer && (state.practiceRollbackRuns?.get(timer.runId) ?? 0) > timer.reconciledGeneration
            ? requestPracticeRollback(transaction, scope, timer.runId, cardId) : undefined;
          const predecessor = requestPredecessor(transaction, scope, cardId);
          next(predecessor, (cursor) => {
            owner.signal?.throwIfAborted();
            owner.requireCurrentWorkspace();
            const previous = cursor?.value as PersistedOutboxRecord | undefined;
            const hold = deferral.result;
            const until = applicableDeferralUntilMillis(stored, hold);
            if ((tap.kind === "review_rating" || tap.kind === "review_later")
              && !canPresentReviewCard(card, tap.tappedAtMillis, until, hold?.lastOperationId, tap.reviewPin)) {
              throw new ReviewCardUnavailableError(`Card is no longer due: ${cardId}`);
            }
            if (target !== null) checkTarget(card, target, hold, state, tap.tappedAtMillis);
            const base = { operationId, action: "append", clientUpdatedAt, dependsOnOperationId: previous?.operationId ?? null };
            const operation = studyPushOperationSchema.parse(tap.kind === "undo" ? {
              ...base, entityId: tap.targetActionId, entityType: "study_undo", payload: { version: 1, targetActionId: tap.targetActionId },
            } : {
              ...base, entityId: operationId, entityType: "study_action",
              payload: buildPayload(tap, card, settings.result?.settings, clientUpdatedAt, replicaId, operationId,
                stored.canonicalStatus?.undoEcho?.ownerKey === scope.ownerKey ? stored.canonicalStatus.undoEcho : undefined),
            });
            const entry = operation.entityType === "study_action" ? {
              position: 1, actionId: operationId, occurredAt: clientUpdatedAt, payload: operation.payload,
              // A later clock correction must not revive a hold already expired at this tap.
              previousDeferredUntil: "maintenanceRevision" in operation.payload && until !== null && until > tap.tappedAtMillis
                ? new Date(until).toISOString() : null,
            } : target!;
            // Settlement in another tab can precede both this commit and its notification.
            const missed = rollback?.result;
            const practiceTimer = timer && missed && missed.generation > timer.reconciledGeneration
              && Math.max(timer.prior?.turn ?? 0, timer.priorUndoTurn ?? 0) <= missed.lastTurn
              ? { ...timer, prior: missed.prior } : timer;
            const record: PersistedOutboxRecord = {
              workspaceId, operationId, operation, createdAt: clientUpdatedAt, attemptCount: 0, lastError: "",
              reviewModeOwnerKey: scope.ownerKey, studyCardId: cardId, studyEntry: entry, previousDeferral: hold,
              ...(operation.entityType === "study_action" && entry.payload.kind === "review_rating" && { reviewDispatched: false }),
              ...(practiceTimer && { practiceTimer }),
              affectsReviewSchedule: entry.payload.kind === "review_rating",
            };
            const { card: result, deferredUntilMillis } = persistEffects(
              transaction, next, scope, replicaId, card, hold, entry, operation, state.stack,
            );
            if (result !== card) putCardInTransaction(transaction, workspaceId, result, stored.status, stored.canonicalStatus, next);
            enqueueCardOrStudyWrite(transaction, next, record);
            const updated = { ...state, stack: projectStudyWrite(state.stack, record) };
            transaction.objectStore("studyState").put(updated);
            advanceLocalReviewSequence(transaction, next, workspaceId, (localReviewSequence) => {
              committed = {
                operationId, deferredUntilMillis, entry, card: result, practiceTimer, localReviewSequence,
                top: topStudyAction(updated, tap.tappedAtMillis),
                undoTargetConfirmed: target !== null && state.confirmedActionIds?.includes(target.actionId) === true,
                didChangeProgressHistory: "rating" in entry.payload, didChangeReviewSchedule: result !== card,
              };
            });
          });
        });
      });
    }
    return null;
  }));
  if (!committed) throw new Error(`Study transaction did not save operation ${operationId}`);
  return committed;
}
