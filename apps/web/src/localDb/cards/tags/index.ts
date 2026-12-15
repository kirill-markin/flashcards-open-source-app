import type { Card } from "../../../types";
import { normalizeTag, normalizeTagKey } from "../../../appData/domain";
import { describeIndexedDbError, type ContinueReadwriteRequest } from "../../core/database";

export type CardTagRecord = Readonly<{
  workspaceId: string;
  cardId: string;
  tag: string;
}>;

export type TagCardIdsLookup = Readonly<{
  cardIds: ReadonlySet<string>;
  canonicalTag: string | null;
}>;

export type ReviewTagFilterLookup = Readonly<{
  canonicalTags: ReadonlyArray<string>;
  includesEveryAvailableTag: boolean;
}>;

function putCardTags(cardTagsStore: IDBObjectStore, workspaceId: string, card: Card): void {
  if (card.deletedAt !== null) {
    return;
  }

  for (const tag of card.tags) {
    if (tag === "") {
      continue;
    }

    cardTagsStore.put({
      workspaceId,
      cardId: card.cardId,
      tag,
    } satisfies CardTagRecord);
  }
}

export function writeCardTagRecords(
  transaction: IDBTransaction,
  workspaceId: string,
  card: Card,
  continueRequest: ContinueReadwriteRequest,
): void {
  const cardTagsStore = transaction.objectStore("cardTags");
  const existingIndex = cardTagsStore.index("workspaceId_cardId_tag");
  const range = IDBKeyRange.bound(
    [workspaceId, card.cardId, ""],
    [workspaceId, card.cardId, "\uffff"],
  );
  continueRequest(existingIndex.openKeyCursor(range), (cursor) => {
    if (cursor === null) {
      putCardTags(cardTagsStore, workspaceId, card);
      return;
    }

    cardTagsStore.delete(cursor.primaryKey);
    cursor.continue();
  });
}

export function putCardTagRecords(cardTagsStore: IDBObjectStore, workspaceId: string, card: Card): void {
  putCardTags(cardTagsStore, workspaceId, card);
}

export async function iterateCardTagsByTag(
  database: IDBDatabase,
  workspaceId: string,
  tag: string,
  onRecord: (record: CardTagRecord) => boolean | void,
): Promise<void> {
  const requestedTagKey = normalizeTagKey(tag);
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(["cardTags"], "readonly");
    const cardTagsStore = transaction.objectStore("cardTags");
    const request = cardTagsStore.index("workspaceId_tag_cardId").openCursor(null, "next");
    let isResolved = false;

    const finish = (): void => {
      if (isResolved) {
        return;
      }

      isResolved = true;
      resolve();
    };

    request.onerror = () => {
      reject(describeIndexedDbError("IndexedDB card tag iteration failed", request.error));
    };

    transaction.onerror = () => {
      reject(describeIndexedDbError("IndexedDB transaction failed", transaction.error));
    };

    request.onsuccess = (event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (cursor === null) {
        finish();
        return;
      }

      const record = cursor.value as CardTagRecord;
      if (record.workspaceId !== workspaceId || normalizeTagKey(record.tag) !== requestedTagKey) {
        cursor.continue();
        return;
      }

      const shouldContinue = onRecord(record);
      if (shouldContinue === false) {
        finish();
        return;
      }

      cursor.continue();
    };
  });
}

export async function iterateAllCardTags(
  database: IDBDatabase,
  workspaceId: string,
  onRecord: (record: CardTagRecord) => boolean | void,
): Promise<void> {
  return iterateCardTagsInTransaction(database.transaction("cardTags", "readonly"), workspaceId, onRecord);
}

function iterateCardTagsInTransaction(
  transaction: IDBTransaction,
  workspaceId: string,
  onRecord: (record: CardTagRecord) => boolean | void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cardTagsStore = transaction.objectStore("cardTags");
    const request = cardTagsStore.index("workspaceId_tag_cardId").openCursor(null, "next");
    let isResolved = false;

    const finish = (): void => {
      if (isResolved) {
        return;
      }

      isResolved = true;
      resolve();
    };

    request.onerror = () => {
      reject(describeIndexedDbError("IndexedDB card tag iteration failed", request.error));
    };

    transaction.onerror = () => {
      reject(describeIndexedDbError("IndexedDB transaction failed", transaction.error));
    };

    request.onsuccess = (event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (cursor === null) {
        finish();
        return;
      }

      const record = cursor.value as CardTagRecord;
      if (record.workspaceId !== workspaceId) {
        cursor.continue();
        return;
      }

      const shouldContinue = onRecord(record);
      if (shouldContinue === false) {
        finish();
        return;
      }

      cursor.continue();
    };
  });
}

export async function loadAllowedCardIdsForTags(
  database: IDBDatabase,
  workspaceId: string,
  tags: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  const allowedCardIds = new Set<string>();
  const requestedTagKeys = new Set(tags.map(normalizeTagKey).filter((key) => key !== ""));
  await iterateAllCardTags(database, workspaceId, (record) => {
    if (requestedTagKeys.has(normalizeTagKey(record.tag))) allowedCardIds.add(record.cardId);
  });
  return allowedCardIds;
}

export async function loadReviewTagFilterLookupForTags(
  transaction: IDBTransaction,
  workspaceId: string,
  tags: ReadonlyArray<string>,
): Promise<ReviewTagFilterLookup> {
  const requestedTagKeys = new Set(tags.map(normalizeTagKey).filter((key) => key !== ""));
  if (requestedTagKeys.size === 0) return { canonicalTags: [], includesEveryAvailableTag: false };
  const canonicalTagsByKey = new Map<string, string>();
  let hasOtherTags = false;
  await new Promise<void>((resolve, reject) => {
    const index = transaction.objectStore("cardTags").index("workspaceId_tag_cardId");
    const request = index.openKeyCursor(IDBKeyRange.bound([workspaceId], [workspaceId, []]));
    request.onerror = () => reject(describeIndexedDbError("IndexedDB review tags read failed", request.error));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) return resolve();
      const [, tag] = cursor.key as [string, string, string];
      const tagKey = normalizeTagKey(tag);
      if (requestedTagKeys.has(tagKey)) {
        if (!canonicalTagsByKey.has(tagKey)) canonicalTagsByKey.set(tagKey, normalizeTag(tag));
      } else if (tagKey !== "") {
        hasOtherTags = true;
      }
      if (hasOtherTags && canonicalTagsByKey.size === requestedTagKeys.size) return resolve();
      // Review matches tags during the card pass. Skip the remaining card IDs for this spelling.
      cursor.continue([workspaceId, tag, []]);
    };
  });

  return {
    canonicalTags: [...canonicalTagsByKey.values()],
    includesEveryAvailableTag: !hasOtherTags && canonicalTagsByKey.size === requestedTagKeys.size,
  };
}

export async function loadAllowedCardIdsForTag(
  database: IDBDatabase,
  workspaceId: string,
  tag: string,
): Promise<TagCardIdsLookup> {
  const allowedCardIds = new Set<string>();
  const requestedTagKey = normalizeTagKey(tag);
  if (requestedTagKey === "") {
    return {
      cardIds: allowedCardIds,
      canonicalTag: null,
    };
  }

  let canonicalTag: string | null = null;
  await iterateAllCardTags(database, workspaceId, (record) => {
    if (normalizeTagKey(record.tag) !== requestedTagKey) {
      return true;
    }

    allowedCardIds.add(record.cardId);
    canonicalTag = canonicalTag ?? normalizeTag(record.tag);
    return true;
  });

  return {
    cardIds: allowedCardIds,
    canonicalTag,
  };
}
