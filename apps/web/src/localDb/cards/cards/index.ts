import { requestReviewDeferral } from "../../reviews/reviewModes";
import { requestReviewSettings, reviewScopeForSettings } from "../../reviews/reviewSchedule";
import { requestStudyState, type StudyState } from "../../reviews/studyState";
import type { Card } from "../../../types";
import { matchesDeckFilterDefinition } from "../../../appData/domain";
import { deriveDueAtBucketMillis, deriveDueAtMillis } from "../../../appData/domain/dueAt";
import { putCardTagRecords, writeCardTagRecords } from "../tags";
import {
  closeDatabaseAfter,
  closeDatabaseAfterWrite,
  describeIndexedDbError,
  retryReadonlyOnLostCursor,
  runReadonly,
  runReadwrite,
  type CanonicalCardStatus,
  type ContinueReadwriteRequest,
  type StoredCard,
} from "../../core/database";
import { runSyncCacheWrite, type SyncCacheOwner } from "../../sync/cloudSettings";
import { enqueueCardOrStudyWrite, isPendingCardInactivation, type PersistedOutboxRecord } from "../../sync/outbox";
import { iterateCardsByIndex, makeWorkspaceKeyRange, toCard } from "./storedCardReads";

export type LocalStoredCard = Readonly<Card & {
  dueAtMillis: number | null;
  fsrsLastReviewedAtMillis: number | null;
}>;

function toStoredCard(workspaceId: string, card: Card, status: StoredCard["status"]): StoredCard {
  return {
    workspaceId,
    cardId: card.cardId,
    frontText: card.frontText,
    backText: card.backText,
    cardType: card.cardType,
    metadata: card.metadata,
    status,
    tags: card.tags,
    // TODO: Drop boundary-facing legacy dueAt after the domain/wire split.
    dueAt: card.dueAt,
    dueAtMillis: deriveDueAtMillis(card.dueAt),
    dueAtBucketMillis: deriveDueAtBucketMillis(card.dueAt),
    createdAt: card.createdAt,
    reps: card.reps,
    lapses: card.lapses,
    fsrsCardState: card.fsrsCardState,
    fsrsStepIndex: card.fsrsStepIndex,
    fsrsStability: card.fsrsStability,
    fsrsDifficulty: card.fsrsDifficulty,
    fsrsLastReviewedAt: card.fsrsLastReviewedAt,
    fsrsLastReviewedAtMillis: card.fsrsLastReviewedAt === null ? null : deriveDueAtMillis(card.fsrsLastReviewedAt),
    fsrsScheduledDays: card.fsrsScheduledDays,
    clientUpdatedAt: card.clientUpdatedAt,
    lastModifiedByReplicaId: card.lastModifiedByReplicaId,
    lastOperationId: card.lastOperationId,
    updatedAt: card.updatedAt,
    deletedAt: card.deletedAt,
  };
}

function readStoredDueAtMillis(record: StoredCard): number | null {
  if (typeof record.dueAtMillis === "number") {
    if (Number.isFinite(record.dueAtMillis) === false) {
      throw new Error(`Stored card dueAtMillis must be finite: workspaceId=${record.workspaceId}, cardId=${record.cardId}`);
    }

    return record.dueAtMillis;
  }

  return deriveDueAtMillis(record.dueAt ?? null);
}

function toLocalStoredCard(record: StoredCard): LocalStoredCard {
  return {
    ...toCard(record),
    dueAtMillis: readStoredDueAtMillis(record),
    fsrsLastReviewedAtMillis: record.fsrsLastReviewedAtMillis,
  };
}

function makeWorkspaceDueAtMillisBeforeRange(workspaceId: string, dueAtMillisExclusive: number): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId], [workspaceId, dueAtMillisExclusive], false, true);
}

function makeWorkspaceDueAtMillisBetweenInclusiveRange(
  workspaceId: string,
  lowerDueAtMillisInclusive: number,
  upperDueAtMillisInclusive: number,
): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, lowerDueAtMillisInclusive], [workspaceId, upperDueAtMillisInclusive, []]);
}

function makeWorkspaceDueAtMillisAfterRange(workspaceId: string, dueAtMillisExclusive: number): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, dueAtMillisExclusive, []], [workspaceId, []]);
}

function makeWorkspaceFsrsLastReviewedAtMillisBetweenInclusiveRange(
  workspaceId: string,
  lowerFsrsLastReviewedAtMillisInclusive: number,
  upperFsrsLastReviewedAtMillisInclusive: number,
): IDBKeyRange {
  return IDBKeyRange.bound(
    [workspaceId, lowerFsrsLastReviewedAtMillisInclusive],
    [workspaceId, upperFsrsLastReviewedAtMillisInclusive, []],
  );
}

async function iterateCardsByCreatedAtDescMapped<CardValue extends Card>(
  transaction: IDBTransaction,
  workspaceId: string,
  mapRecord: (record: StoredCard) => CardValue,
  onCard: (card: CardValue) => boolean | void,
): Promise<void> {
  let currentCreatedAt: string | null | undefined;
  let currentGroup: Array<CardValue> = [];
  let shouldStop = false;

  function flushCurrentGroup(): boolean {
    const sortedGroup = [...currentGroup].sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    currentGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
  }

  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_createdAt_cardId",
      direction: "prev",
      keyRange: makeWorkspaceKeyRange(workspaceId),
    },
    mapRecord,
    (card) => {
      if (shouldStop) {
        return false;
      }

      if (currentCreatedAt === undefined) {
        currentCreatedAt = card.createdAt;
        currentGroup = [card];
        return true;
      }

      if (currentCreatedAt === card.createdAt) {
        currentGroup.push(card);
        return true;
      }

      if (flushCurrentGroup() === false) {
        return false;
      }

      currentCreatedAt = card.createdAt;
      currentGroup = [card];
      return true;
    },
  );

  if (shouldStop === false && currentGroup.length > 0) {
    flushCurrentGroup();
  }
}

export async function iterateCardsByCreatedAtDesc(
  database: IDBDatabase,
  workspaceId: string,
  onCard: (card: Card) => boolean | void,
): Promise<void> {
  await iterateCardsByCreatedAtDescMapped(database.transaction("cards", "readonly"), workspaceId, toCard, onCard);
}

export async function iterateLocalStoredCardsByCreatedAtDesc(
  transaction: IDBTransaction,
  workspaceId: string,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByCreatedAtDescMapped(transaction, workspaceId, toLocalStoredCard, onCard);
}

export async function iterateLocalStoredCardsByCreatedAtAsc(
  transaction: IDBTransaction,
  workspaceId: string,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  let currentCreatedAt: string | null | undefined;
  let currentGroup: Array<LocalStoredCard> = [];
  let shouldStop = false;

  function flushCurrentGroup(): boolean {
    const sortedGroup = [...currentGroup].sort((leftCard, rightCard) => leftCard.cardId.localeCompare(rightCard.cardId));
    currentGroup = [];

    for (const card of sortedGroup) {
      if (onCard(card) === false) {
        shouldStop = true;
        return false;
      }
    }

    return true;
  }

  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_createdAt_cardId",
      direction: "next",
      keyRange: makeWorkspaceKeyRange(workspaceId),
    },
    toLocalStoredCard,
    (card) => {
      if (shouldStop) {
        return false;
      }

      if (currentCreatedAt === undefined) {
        currentCreatedAt = card.createdAt;
        currentGroup = [card];
        return true;
      }

      if (currentCreatedAt === card.createdAt) {
        currentGroup.push(card);
        return true;
      }

      if (flushCurrentGroup() === false) {
        return false;
      }

      currentCreatedAt = card.createdAt;
      currentGroup = [card];
      return true;
    },
  );

  if (shouldStop === false && currentGroup.length > 0) {
    flushCurrentGroup();
  }
}

export async function iterateLocalStoredCardsByDueAtMillisAscBefore(
  transaction: IDBTransaction,
  workspaceId: string,
  dueAtMillisExclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceDueAtMillisBeforeRange(workspaceId, dueAtMillisExclusive),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function iterateLocalStoredCardsByDueAtMillisAscBetweenInclusive(
  database: IDBDatabase,
  workspaceId: string,
  lowerDueAtMillisInclusive: number,
  upperDueAtMillisInclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    database.transaction("cards", "readonly"),
    workspaceId,
    {
      indexName: "workspaceId_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceDueAtMillisBetweenInclusiveRange(
        workspaceId,
        lowerDueAtMillisInclusive,
        upperDueAtMillisInclusive,
      ),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function iterateLocalStoredCardsByDueAtMillisAscAfter(
  transaction: IDBTransaction,
  workspaceId: string,
  dueAtMillisExclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceDueAtMillisAfterRange(workspaceId, dueAtMillisExclusive),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function iterateLocalStoredCardsByFsrsLastReviewedAtMillisBetweenInclusive(
  transaction: IDBTransaction,
  workspaceId: string,
  lowerFsrsLastReviewedAtMillisInclusive: number,
  upperFsrsLastReviewedAtMillisInclusive: number,
  onCard: (card: LocalStoredCard) => boolean | void,
): Promise<void> {
  await iterateCardsByIndex(
    transaction,
    workspaceId,
    {
      indexName: "workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_cardId",
      direction: "next",
      keyRange: makeWorkspaceFsrsLastReviewedAtMillisBetweenInclusiveRange(
        workspaceId,
        lowerFsrsLastReviewedAtMillisInclusive,
        upperFsrsLastReviewedAtMillisInclusive,
      ),
    },
    toLocalStoredCard,
    onCard,
  );
}

export async function loadActiveCardCountWithDatabase(database: IDBDatabase, workspaceId: string): Promise<number> {
  let count = 0;
  await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => {
    if (card.deletedAt === null) {
      count += 1;
    }
    return true;
  });
  return count;
}

export async function loadActiveCardsForSqlWithDatabase(database: IDBDatabase, workspaceId: string): Promise<ReadonlyArray<Card>> {
  const cards: Array<Card> = [];
  await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => {
    if (card.deletedAt === null) {
      cards.push(card);
    }
    return true;
  });
  return cards;
}

export async function loadActiveCardCount(workspaceId: string): Promise<number> {
  return retryReadonlyOnLostCursor(
    "active_card_count_refresh",
    (database) => loadActiveCardCountWithDatabase(database, workspaceId),
  );
}

export async function loadCardsIncludingDeleted(workspaceId: string): Promise<ReadonlyArray<Card>> {
  return closeDatabaseAfter(async (database) => {
    const cards: Array<Card> = [];
    await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => { cards.push(card); });
    return cards;
  });
}

export async function loadAllActiveCardsForSql(workspaceId: string): Promise<ReadonlyArray<Card>> {
  return closeDatabaseAfter((database) => loadActiveCardsForSqlWithDatabase(database, workspaceId));
}

export function requestStoredCard(
  store: IDBObjectStore,
  workspaceId: string,
  cardId: string,
): IDBRequest<StoredCard | undefined> {
  return store.get([workspaceId, cardId]) as IDBRequest<StoredCard | undefined>;
}

export function readNonDeletedStoredCard(card: StoredCard | undefined): Card | null {
  if (card === undefined || card.deletedAt !== null) {
    return null;
  }

  return toCard(card);
}

export async function loadCardById(workspaceId: string, cardId: string): Promise<Card | null> {
  const card = await closeDatabaseAfter((database) => (
    runReadonly(database, "cards", (store) => requestStoredCard(store, workspaceId, cardId))
  ));
  return readNonDeletedStoredCard(card);
}

export async function loadCardsByIds(
  workspaceId: string,
  cardIds: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, Card>> {
  if (cardIds.length === 0) {
    return new Map();
  }

  const uniqueCardIds = [...new Set(cardIds)];

  return closeDatabaseAfter((database) => new Promise<ReadonlyMap<string, Card>>((resolve, reject) => {
    const transaction = database.transaction(["cards"], "readonly");
    const cardsStore = transaction.objectStore("cards");
    const cardsByCardId = new Map<string, Card>();
    let firstRequestError: Error | null = null;

    function rememberRequestError(error: Error): void {
      if (firstRequestError === null) {
        firstRequestError = error;
      }
    }

    transaction.onerror = () => {
      reject(firstRequestError ?? describeIndexedDbError("IndexedDB cards batch read failed", transaction.error));
    };

    transaction.onabort = () => {
      reject(firstRequestError ?? describeIndexedDbError("IndexedDB cards batch read aborted", transaction.error));
    };

    transaction.oncomplete = () => {
      resolve(cardsByCardId);
    };

    for (const cardId of uniqueCardIds) {
      const request = cardsStore.get([workspaceId, cardId]);
      request.onerror = () => {
        rememberRequestError(describeIndexedDbError(
          `IndexedDB cards batch get failed: workspaceId=${workspaceId}, cardId=${cardId}`,
          request.error,
        ));
      };
      request.onsuccess = () => {
        const record = request.result as StoredCard | undefined;
        if (record === undefined || record.deletedAt !== null) {
          return;
        }

        cardsByCardId.set(cardId, toCard(record));
      };
    }
  }));
}

export async function loadCardsMatchingDeck(
  workspaceId: string,
  filterDefinition: Readonly<{
    version: 2;
    tags: ReadonlyArray<string>;
  }>,
): Promise<ReadonlyArray<Card>> {
  return closeDatabaseAfter(async (database) => {
    const cards: Array<Card> = [];
    await iterateCardsByCreatedAtDesc(database, workspaceId, (card) => {
      if (card.deletedAt !== null) {
        return true;
      }
      if (matchesDeckFilterDefinition(filterDefinition, card)) {
        cards.push(card);
      }
      return true;
    });
    return cards;
  });
}

export async function replaceCards(workspaceId: string, cards: ReadonlyArray<Card>): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["cards", "cardTags"], (transaction) => {
      const cardsStore = transaction.objectStore("cards");
      const cardTagsStore = transaction.objectStore("cardTags");
      const workspaceKeyRange = makeWorkspaceKeyRange(workspaceId);

      const deleteCardsRequest = cardsStore.delete(workspaceKeyRange);
      cardTagsStore.delete(workspaceKeyRange);

      for (const card of cards) {
        cardsStore.put(toStoredCard(workspaceId, card, card.status));
        putCardTagRecords(cardTagsStore, workspaceId, card);
      }

      return deleteCardsRequest;
    });
  });
}

export function putCardInTransaction(
  transaction: IDBTransaction,
  workspaceId: string,
  card: Card,
  status: StoredCard["status"],
  canonicalStatus: CanonicalCardStatus | undefined,
  continueRequest: ContinueReadwriteRequest,
): void {
  transaction.objectStore("cards").put({ ...toStoredCard(workspaceId, card, status), canonicalStatus });
  writeCardTagRecords(transaction, workspaceId, card, continueRequest);
}

export async function putCard(workspaceId: string, card: Card): Promise<void> {
  await closeDatabaseAfterWrite(async (database) => {
    await runReadwrite(database, ["cards", "cardTags"], (transaction, continueRequest) => {
      putCardInTransaction(transaction, workspaceId, card, card.status, undefined, continueRequest);
      return null;
    });
  });
}

export async function putCardWithOutboxRecord(
  card: Card,
  record: PersistedOutboxRecord,
  owner: SyncCacheOwner | undefined,
): Promise<void> {
  await closeDatabaseAfterWrite((database) => (
    runSyncCacheWrite(database, ["cards", "cardTags", "outbox"], owner, (transaction, continueRequest) => {
      putCardInTransaction(transaction, record.workspaceId, card, card.status, undefined, continueRequest);
      enqueueCardOrStudyWrite(transaction, continueRequest, record);
    })
  ));
}

type CardEditWrite = Readonly<{
  card: Card;
  record: PersistedOutboxRecord & Readonly<{
    affectsReviewSchedule: boolean;
    operation: Extract<PersistedOutboxRecord["operation"], { entityType: "card"; action: "upsert" }>;
  }>;
}>;

export async function updateCardWithOutboxRecord(
  workspaceId: string,
  cardId: string,
  buildWrite: (existingCard: Card) => CardEditWrite,
): Promise<CardEditWrite & Readonly<{ previousTags: Card["tags"] }>> {
  return closeDatabaseAfter(async (database) => {
    let savedWrite: (CardEditWrite & Readonly<{ previousTags: Card["tags"] }>) | undefined;
    await runReadwrite(database, ["cards", "cardTags", "outbox", "meta", "studyState", "reviewDeferrals"], (transaction, continueRequest) => {
      continueRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), (storedCard) => {
        const existingCard = readNonDeletedStoredCard(storedCard);
        if (storedCard === undefined || existingCard === null) {
          throw new Error(`Card not found: ${cardId}`);
        }

        const write = buildWrite(existingCard);
        const { card } = write;
        const record = card.tags === existingCard.tags ? write.record : { ...write.record, previousTags: existingCard.tags };
        const status = record.operation.payload.status ?? storedCard.status;
        putCardInTransaction(transaction, workspaceId, card, status, storedCard.canonicalStatus, continueRequest);
        continueRequest(requestReviewSettings(transaction), (settings) => {
          if (!settings) throw new Error(`Card edit lost its local owner: ${cardId}`);
          const scope = reviewScopeForSettings(workspaceId, settings.settings);
          const prefix = [scope.ownerKey, workspaceId, cardId];
          const invalidated = isPendingCardInactivation(record) ? requestReviewDeferral(transaction, scope, cardId) : undefined;
          const study: IDBRequest<Array<PersistedOutboxRecord>> = transaction.objectStore("outbox").index("studyByCard")
            .getAll(IDBKeyRange.bound(prefix, [...prefix, []]));
          continueRequest(study, (writes) => {
            const pending = invalidated?.result?.deletedAt === null ? { ...record, previousDeferral: invalidated.result } : record;
            const first = writes.find((row) => row.studyEntry?.payload.kind === "review_rating");
            const payload = first?.studyEntry?.payload;
            if (first && payload?.kind === "review_rating") {
              // Keep provisional FSRS fields out of snapshots, even across a lost push reply and server downgrade.
              const basis = first.operation.entityType === "study_undo" ? payload.afterSchedule : payload.beforeSchedule;
              const operation = record.operation;
              const snapshot = { ...operation.payload, ...basis };
              enqueueCardOrStudyWrite(transaction, continueRequest, {
                ...pending, requiresStudySupport: true, operation: operation.statusOnly
                  ? { ...operation, payload: { ...snapshot, status: operation.payload.status } }
                  : { ...operation, payload: snapshot },
              });
            } else {
              enqueueCardOrStudyWrite(transaction, continueRequest, pending);
            }
          });
          if (invalidated) {
            transaction.objectStore("reviewDeferrals").delete(prefix);
            continueRequest(requestStudyState(transaction, scope), (state) => {
              if (!state) return;
              const stack = state.stack.filter((entry) => entry.payload.cardId !== cardId);
              if (stack.length !== state.stack.length) transaction.objectStore("studyState").put({
                ...state, stack, generation: state.generation + 1,
              } satisfies StudyState);
            });
          }
        });
        savedWrite = { ...write, previousTags: existingCard.tags };
      });
      return null;
    });
    if (savedWrite === undefined) {
      throw new Error("IndexedDB committed without saving the card edit");
    }
    return savedWrite;
  });
}
