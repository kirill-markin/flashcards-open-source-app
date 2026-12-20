import { studyStackLimit } from "../../types/studyActions";
import type { ReviewModeScope } from "../core/database";
import type { PersistedOutboxRecord } from "./outbox";

export type PracticeRepeat = Readonly<{ cardId: string; returnAtMillis: number; turn: number }>;

export type PracticeTimerChange = Readonly<{
  runId: string;
  turn: number;
  prior: PracticeRepeat | undefined;
  reconciledGeneration: number;
  priorUndoTurn?: number;
}>;

type PracticeRollback = Readonly<{
  cardId: string;
  generation: number;
  firstTurn: number;
  lastTurn: number;
  prior: PracticeRepeat | undefined;
}>;

export type PracticeRollbacks = Readonly<{
  runId: string;
  generation: number;
  cards: ReadonlyMap<string, PracticeRollback>;
}>;
export type ConfirmedPracticeTimers = ReadonlyMap<string, Readonly<{
  runId: string;
  prior: PracticeRepeat | undefined;
  repeat: PracticeRepeat;
}>>;

// Keep only the latest generation per run in StudyState. An ordinary tap reads at most
// its own card, even when a suspended tab has thousands of outstanding rollbacks.
const retainedRuns = 20;

function rollbackPrefix(scope: ReviewModeScope, runId: string): Array<string> {
  return ["practiceRollback", scope.ownerKey, scope.workspaceId, runId];
}

function runRange(scope: ReviewModeScope, runId: string): IDBKeyRange {
  const prefix = rollbackPrefix(scope, runId);
  return IDBKeyRange.bound(prefix, [...prefix, []]);
}

export function requestPracticeRollback(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  runId: string,
  cardId: string,
): IDBRequest<PracticeRollback | undefined> {
  return transaction.objectStore("meta").get([...rollbackPrefix(scope, runId), cardId]);
}

export function requestPracticeRollbacks(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  runId: string,
): IDBRequest<Array<PracticeRollback>> {
  return transaction.objectStore("meta").getAll(runRange(scope, runId));
}

export function deletePracticeRollbacks(transaction: IDBTransaction, scope: ReviewModeScope, runId: string): void {
  transaction.objectStore("meta").delete(runRange(scope, runId));
}

export function recordPracticeRollbacks(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  previous: ReadonlyMap<string, number> | undefined,
  rejected: ReadonlyArray<PersistedOutboxRecord>,
  generation: number,
): ReadonlyMap<string, number> | undefined {
  if (!rejected.length) return previous;
  const runs = new Map(previous);
  const changes = new Map<string, Map<string, PracticeRollback>>();
  for (const { practiceTimer, studyCardId: cardId } of rejected) {
    if (!practiceTimer || !cardId) continue;
    const { runId, turn, prior } = practiceTimer;
    let cards = changes.get(runId);
    if (!cards) {
      cards = new Map();
      changes.set(runId, cards);
      runs.delete(runId);
      runs.set(runId, generation);
    }
    const first = cards.get(cardId);
    cards.set(cardId, first ? { ...first, lastTurn: turn } : { cardId, generation, firstTurn: turn, lastTurn: turn, prior });
  }
  while (runs.size > retainedRuns) {
    const oldest = runs.keys().next().value!;
    runs.delete(oldest);
    deletePracticeRollbacks(transaction, scope, oldest);
  }
  const store = transaction.objectStore("meta");
  for (const [runId, cards] of changes) {
    if (!runs.has(runId)) continue;
    const prefix = rollbackPrefix(scope, runId);
    for (const row of cards.values()) store.put({ key: [...prefix, row.cardId], ...row });
  }
  return runs.size ? runs : undefined;
}

export function confirmPracticeTimers(
  previous: ConfirmedPracticeTimers | undefined,
  acknowledged: ReadonlyMap<string, PersistedOutboxRecord>,
): ConfirmedPracticeTimers | undefined {
  const timers = new Map(previous);
  for (const { operationId, practiceTimer, studyEntry } of acknowledged.values()) {
    if (!practiceTimer || !studyEntry || !("sessionId" in studyEntry.payload)) continue;
    const { cardId, delaySeconds } = studyEntry.payload;
    const repeat = { cardId, turn: practiceTimer.turn, returnAtMillis: Date.parse(studyEntry.occurredAt) + delaySeconds * 1000 };
    timers.set(operationId, { runId: practiceTimer.runId, prior: practiceTimer.prior, repeat });
    if (timers.size > studyStackLimit) timers.delete(timers.keys().next().value!);
  }
  return timers.size ? timers : undefined;
}
