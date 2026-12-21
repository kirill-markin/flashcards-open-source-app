import { normalizeCardMetadata } from "../../../appData/domain/cardMetadata";
import type { Card } from "../../../types";
import { describeIndexedDbError, type StoredCard } from "../../core/database";

type CardCursorIndexName =
  | "workspaceId_createdAt_cardId"
  | "workspaceId_updatedAt_cardId"
  | "workspaceId_dueAt_cardId"
  | "workspaceId_dueAtMillis_cardId"
  | "workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_cardId";

type IndexedCardCursorOptions = Readonly<{
  indexName: CardCursorIndexName;
  direction: IDBCursorDirection;
  keyRange: IDBKeyRange | null;
}>;

export function toCard(record: StoredCard): Card {
  return {
    cardId: record.cardId,
    frontText: record.frontText,
    backText: record.backText,
    cardType: record.cardType,
    metadata: normalizeCardMetadata(record.metadata, record.createdAt),
    status: record.status ?? "active",
    tags: record.tags,
    dueAt: record.dueAt ?? null,
    createdAt: record.createdAt,
    reps: record.reps,
    lapses: record.lapses,
    fsrsCardState: record.fsrsCardState,
    fsrsStepIndex: record.fsrsStepIndex,
    fsrsStability: record.fsrsStability,
    fsrsDifficulty: record.fsrsDifficulty,
    fsrsLastReviewedAt: record.fsrsLastReviewedAt,
    fsrsScheduledDays: record.fsrsScheduledDays,
    clientUpdatedAt: record.clientUpdatedAt,
    lastModifiedByReplicaId: record.lastModifiedByReplicaId,
    lastOperationId: record.lastOperationId,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  };
}

/** Compound-key range matching every key prefixed by `workspaceId`: lower `[workspaceId]` is shorter than any real key, and upper `[workspaceId, []]` exploits IDB's type ordering (Array > String/Number) to sort above every primitive second component. */
export function makeWorkspaceKeyRange(workspaceId: string): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId], [workspaceId, []]);
}

export async function iterateCardsByIndex<CardValue extends Card>(
  transaction: IDBTransaction,
  workspaceId: string,
  options: IndexedCardCursorOptions,
  mapRecord: (record: StoredCard) => CardValue,
  onCard: (card: CardValue) => boolean | void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const store = transaction.objectStore("cards");
    const request = store.index(options.indexName).openCursor(options.keyRange, options.direction);
    let isResolved = false;

    const finish = (): void => {
      if (isResolved) {
        return;
      }

      isResolved = true;
      resolve();
    };

    request.onerror = () => {
      reject(describeIndexedDbError("IndexedDB cursor iteration failed", request.error));
    };

    transaction.onerror = (event) => {
      // Parallel scans see the request error before IndexedDB sets transaction.error on abort.
      const requestError = event.target instanceof IDBRequest ? event.target.error : transaction.error;
      reject(describeIndexedDbError("IndexedDB transaction failed", requestError));
    };

    request.onsuccess = (event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (cursor === null) {
        finish();
        return;
      }

      const record = cursor.value as StoredCard;
      if (record.workspaceId !== workspaceId) {
        cursor.continue();
        return;
      }

      const shouldContinue = onCard(mapRecord(record));
      if (shouldContinue === false) {
        finish();
        return;
      }

      cursor.continue();
    };
  });
}
