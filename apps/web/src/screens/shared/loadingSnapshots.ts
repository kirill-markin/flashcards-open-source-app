import type { Card, ReviewCounts, ReviewFilter } from "../../types";
import type { LegacyEffortLevel } from "../../types/sync";
import { appendLegacyEffortTag } from "../../legacyEffort";
import { normalizeReviewFilterTags, normalizeTagKey } from "../../appData/domain";

const SNAPSHOT_VERSION = 1;
const REVIEW_LOADING_SNAPSHOT_KEY_PREFIX = "flashcards-review-loading-snapshot";
const CARDS_LOADING_SNAPSHOT_KEY_PREFIX = "flashcards-cards-loading-snapshot";

type ReviewLoadingCardPreview = Readonly<{
  cardId: string;
  frontText: string;
  tags: ReadonlyArray<string>;
  dueAt: string | null;
}>;

export type ReviewLoadingSnapshot = Readonly<{
  version: 1;
  ownerKey: string | null;
  workspaceId: string;
  selectedReviewFilterKey: string;
  resolvedReviewFilterTitle: string;
  reviewCounts: ReviewCounts;
  currentCard: ReviewLoadingCardPreview | null;
  queuePreview: ReadonlyArray<ReviewLoadingCardPreview>;
  savedAt: string;
}>;

export type CardsLoadingRowPreview = Readonly<{
  cardId: string;
  frontText: string;
  backText: string;
  status?: Card["status"];
  tags: ReadonlyArray<string>;
  dueAt: string | null;
  reps: number;
  lapses: number;
  updatedAt: string;
}>;

export type CardsLoadingSnapshot = Readonly<{
  version: 1;
  workspaceId: string;
  totalCount: number;
  rows: ReadonlyArray<CardsLoadingRowPreview>;
  savedAt: string;
}>;

type LocalStorageLike = Storage & Record<string, string | undefined> & Readonly<{
  getItem?: (key: string) => string | null;
  setItem?: (key: string, value: string) => void;
}>;

const fallbackLocalStorageState = new Map<string, string>();

function buildReviewLoadingSnapshotStorageKey(
  workspaceId: string,
  selectedReviewFilterKey: string,
): string {
  return `${REVIEW_LOADING_SNAPSHOT_KEY_PREFIX}:${workspaceId}:${selectedReviewFilterKey}`;
}

function buildCardsLoadingSnapshotStorageKey(workspaceId: string): string {
  return `${CARDS_LOADING_SNAPSHOT_KEY_PREFIX}:${workspaceId}`;
}

function buildLegacyEffortReviewFilterKey(reviewFilter: ReviewFilter): string | null {
  const tag = reviewFilter.kind === "tags" && reviewFilter.tags.length === 1
    ? reviewFilter.tags[0] ?? null
    : null;
  if (tag !== "medium" && tag !== "long") {
    return null;
  }

  return `effort:${tag}`;
}

function buildLegacyTagReviewFilterKey(reviewFilter: ReviewFilter): string | null {
  if (reviewFilter.kind !== "tags" || reviewFilter.tags.length !== 1) {
    return null;
  }

  return `tag:${reviewFilter.tags[0] ?? ""}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseLegacySnapshotEffortLevel(value: unknown): LegacyEffortLevel | undefined {
  if (value === "fast" || value === "medium" || value === "long") {
    return value;
  }

  return undefined;
}

function readLocalStorageValue(key: string): string | null {
  const storage = window.localStorage as LocalStorageLike;
  if (typeof storage.getItem === "function") {
    return storage.getItem(key);
  }

  return fallbackLocalStorageState.get(key) ?? null;
}

function writeLocalStorageValue(key: string, value: string): void {
  const storage = window.localStorage as LocalStorageLike;
  if (typeof storage.setItem === "function") {
    storage.setItem(key, value);
    return;
  }

  fallbackLocalStorageState.set(key, value);
}

function removeLocalStorageValue(key: string): void {
  const storage = window.localStorage as LocalStorageLike;
  if (typeof storage.removeItem === "function") {
    storage.removeItem(key);
    return;
  }

  fallbackLocalStorageState.delete(key);
}

function listLocalStorageKeys(): ReadonlyArray<string> {
  const storage = window.localStorage as LocalStorageLike;
  if (typeof storage.key === "function" && typeof storage.length === "number") {
    const keys: Array<string> = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key !== null) {
        keys.push(key);
      }
    }
    return keys;
  }

  return [...fallbackLocalStorageState.keys()];
}

export function clearLoadingSnapshotFallbackStorage(): void {
  fallbackLocalStorageState.clear();
}

function parseReviewCounts(value: unknown): ReviewCounts | null {
  if (!isRecord(value) || typeof value.dueCount !== "number" || typeof value.totalCount !== "number") {
    return null;
  }

  return {
    dueCount: value.dueCount,
    totalCount: value.totalCount,
  };
}

function parseReviewLoadingCardPreview(value: unknown): ReviewLoadingCardPreview | null {
  if (
    !isRecord(value)
    || typeof value.cardId !== "string"
    || typeof value.frontText !== "string"
    || !isStringArray(value.tags)
    || (value.dueAt !== null && typeof value.dueAt !== "string")
  ) {
    return null;
  }

  const tags = appendLegacyEffortTag(value.tags, parseLegacySnapshotEffortLevel(value.effortLevel));

  return {
    cardId: value.cardId,
    frontText: value.frontText,
    tags,
    dueAt: value.dueAt,
  };
}

function parseCardsLoadingRowPreview(value: unknown): CardsLoadingRowPreview | null {
  if (
    !isRecord(value)
    || typeof value.cardId !== "string"
    || typeof value.frontText !== "string"
    || typeof value.backText !== "string"
    || (value.status !== undefined && value.status !== "active" && value.status !== "suspended")
    || !isStringArray(value.tags)
    || (value.dueAt !== null && typeof value.dueAt !== "string")
    || typeof value.reps !== "number"
    || typeof value.lapses !== "number"
    || typeof value.updatedAt !== "string"
  ) {
    return null;
  }

  const tags = appendLegacyEffortTag(value.tags, parseLegacySnapshotEffortLevel(value.effortLevel));

  return {
    cardId: value.cardId,
    frontText: value.frontText,
    backText: value.backText,
    status: value.status,
    tags,
    dueAt: value.dueAt,
    reps: value.reps,
    lapses: value.lapses,
    updatedAt: value.updatedAt,
  };
}

function parseReviewLoadingSnapshot(
  rawValue: string | null,
): ReviewLoadingSnapshot | null {
  if (rawValue === null) {
    return null;
  }

  try {
    const parsedValue = JSON.parse(rawValue) as unknown;
    if (
      !isRecord(parsedValue)
      || parsedValue.version !== SNAPSHOT_VERSION
      || typeof parsedValue.workspaceId !== "string"
      || (parsedValue.ownerKey !== null && typeof parsedValue.ownerKey !== "string")
      || typeof parsedValue.selectedReviewFilterKey !== "string"
      || typeof parsedValue.resolvedReviewFilterTitle !== "string"
      || typeof parsedValue.savedAt !== "string"
      || !Array.isArray(parsedValue.queuePreview)
    ) {
      return null;
    }

    const reviewCounts = parseReviewCounts(parsedValue.reviewCounts);
    if (reviewCounts === null) {
      return null;
    }

    const currentCard = parsedValue.currentCard === null
      ? null
      : parseReviewLoadingCardPreview(parsedValue.currentCard);
    if (parsedValue.currentCard !== null && currentCard === null) {
      return null;
    }

    const queuePreview = parsedValue.queuePreview
      .map((item) => parseReviewLoadingCardPreview(item))
      .filter((item): item is ReviewLoadingCardPreview => item !== null);
    if (queuePreview.length !== parsedValue.queuePreview.length) {
      return null;
    }

    return {
      version: 1,
      workspaceId: parsedValue.workspaceId,
      ownerKey: parsedValue.ownerKey,
      selectedReviewFilterKey: parsedValue.selectedReviewFilterKey,
      resolvedReviewFilterTitle: parsedValue.resolvedReviewFilterTitle,
      reviewCounts,
      currentCard,
      queuePreview,
      savedAt: parsedValue.savedAt,
    };
  } catch {
    return null;
  }
}

function parseCardsLoadingSnapshot(rawValue: string | null): CardsLoadingSnapshot | null {
  if (rawValue === null) {
    return null;
  }

  try {
    const parsedValue = JSON.parse(rawValue) as unknown;
    if (
      !isRecord(parsedValue)
      || parsedValue.version !== SNAPSHOT_VERSION
      || typeof parsedValue.workspaceId !== "string"
      || typeof parsedValue.totalCount !== "number"
      || typeof parsedValue.savedAt !== "string"
      || !Array.isArray(parsedValue.rows)
    ) {
      return null;
    }

    const rows = parsedValue.rows
      .map((item) => parseCardsLoadingRowPreview(item))
      .filter((item): item is CardsLoadingRowPreview => item !== null);
    if (rows.length !== parsedValue.rows.length) {
      return null;
    }

    return {
      version: 1,
      workspaceId: parsedValue.workspaceId,
      totalCount: parsedValue.totalCount,
      rows,
      savedAt: parsedValue.savedAt,
    };
  } catch {
    return null;
  }
}

export function serializeReviewFilterKey(reviewFilter: ReviewFilter): string {
  if (reviewFilter.kind === "allCards") {
    return "allCards";
  }

  if (reviewFilter.kind === "deck") {
    return `deck:${reviewFilter.deckId}`;
  }

  if (reviewFilter.kind === "catalogImport") {
    return `catalogImport:${encodeURIComponent(reviewFilter.importId)}`;
  }

  return `tags:${normalizeReviewFilterTags(reviewFilter.tags)
    .map((tag) => encodeURIComponent(normalizeTagKey(tag)))
    .join(",")}`;
}

function canonicalizeStoredTagsReviewFilterKey(storedReviewFilterKey: string): string | null {
  if (storedReviewFilterKey.startsWith("tags:") === false) {
    return null;
  }

  const encodedTags = storedReviewFilterKey.slice("tags:".length);
  try {
    const tags = encodedTags === ""
      ? []
      : encodedTags.split(",").map((tag) => decodeURIComponent(tag));
    return serializeReviewFilterKey({ kind: "tags", tags });
  } catch {
    return null;
  }
}

function listCanonicalLegacyTagsReviewFilterKeys(
  workspaceId: string,
  selectedReviewFilterKey: string,
): ReadonlyArray<string> {
  const workspaceStorageKeyPrefix = `${REVIEW_LOADING_SNAPSHOT_KEY_PREFIX}:${workspaceId}:`;
  const tagsStorageKeyPrefix = `${workspaceStorageKeyPrefix}tags:`;

  return listLocalStorageKeys()
    .filter((storageKey) => storageKey.startsWith(tagsStorageKeyPrefix))
    .map((storageKey) => storageKey.slice(workspaceStorageKeyPrefix.length))
    .filter((storedReviewFilterKey) => storedReviewFilterKey !== selectedReviewFilterKey)
    .filter(
      (storedReviewFilterKey) => canonicalizeStoredTagsReviewFilterKey(storedReviewFilterKey)
        === selectedReviewFilterKey,
    )
    .sort((leftKey, rightKey) => leftKey.localeCompare(rightKey));
}

export function buildReviewLoadingCardPreview(card: Card): ReviewLoadingCardPreview {
  return {
    cardId: card.cardId,
    frontText: card.frontText,
    tags: card.tags,
    dueAt: card.dueAt,
  };
}

export function buildCardsLoadingRowPreview(card: Card): CardsLoadingRowPreview {
  return {
    cardId: card.cardId,
    frontText: card.frontText,
    backText: card.backText,
    status: card.status,
    tags: card.tags,
    dueAt: card.dueAt,
    reps: card.reps,
    lapses: card.lapses,
    updatedAt: card.updatedAt,
  };
}

export function readReviewLoadingSnapshot(
  workspaceId: string,
  reviewFilter: ReviewFilter,
): ReviewLoadingSnapshot | null {
  const selectedReviewFilterKey = serializeReviewFilterKey(reviewFilter);
  const snapshot = readReviewLoadingSnapshotForStoredKey(
    workspaceId,
    selectedReviewFilterKey,
    selectedReviewFilterKey,
  );

  if (snapshot !== null) {
    return snapshot;
  }

  if (reviewFilter.kind === "tags") {
    const canonicalLegacyReviewFilterKeys = listCanonicalLegacyTagsReviewFilterKeys(
      workspaceId,
      selectedReviewFilterKey,
    );
    for (const canonicalLegacyReviewFilterKey of canonicalLegacyReviewFilterKeys) {
      const canonicalLegacySnapshot = readReviewLoadingSnapshotForStoredKey(
        workspaceId,
        selectedReviewFilterKey,
        canonicalLegacyReviewFilterKey,
      );
      if (canonicalLegacySnapshot !== null) {
        return canonicalLegacySnapshot;
      }
    }
  }

  const legacyTagReviewFilterKey = buildLegacyTagReviewFilterKey(reviewFilter);
  if (legacyTagReviewFilterKey !== null) {
    const legacyTagSnapshot = readReviewLoadingSnapshotForStoredKey(
      workspaceId,
      selectedReviewFilterKey,
      legacyTagReviewFilterKey,
    );
    if (legacyTagSnapshot !== null) {
      return legacyTagSnapshot;
    }
  }

  const legacyEffortReviewFilterKey = buildLegacyEffortReviewFilterKey(reviewFilter);
  if (legacyEffortReviewFilterKey === null) {
    return null;
  }

  // TODO: Remove this lookup when final client shim cleanup drops legacy effort filters.
  return readReviewLoadingSnapshotForStoredKey(
    workspaceId,
    selectedReviewFilterKey,
    legacyEffortReviewFilterKey,
  );
}

function readReviewLoadingSnapshotForStoredKey(
  workspaceId: string,
  selectedReviewFilterKey: string,
  storedReviewFilterKey: string,
): ReviewLoadingSnapshot | null {
  const storageKey = buildReviewLoadingSnapshotStorageKey(workspaceId, storedReviewFilterKey);
  const snapshot = parseReviewLoadingSnapshot(readLocalStorageValue(storageKey));

  if (
    snapshot === null
    || snapshot.workspaceId !== workspaceId
    || snapshot.selectedReviewFilterKey !== storedReviewFilterKey
  ) {
    return null;
  }

  if (snapshot.selectedReviewFilterKey === selectedReviewFilterKey) {
    return snapshot;
  }

  const migratedSnapshot: ReviewLoadingSnapshot = {
    ...snapshot,
    selectedReviewFilterKey,
  };
  writeReviewLoadingSnapshot(migratedSnapshot);
  removeLocalStorageValue(storageKey);
  return migratedSnapshot;
}

export function invalidateReviewLoadingSnapshots(
  workspaceId: string,
  ownerKey: string,
  cardIds: ReadonlySet<string>,
): void {
  const prefix = buildReviewLoadingSnapshotStorageKey(workspaceId, "");
  try {
    for (const key of listLocalStorageKeys()) {
      if (!key.startsWith(prefix)) continue;
      const snapshot = parseReviewLoadingSnapshot(readLocalStorageValue(key));
      if (snapshot?.ownerKey !== ownerKey || snapshot.workspaceId !== workspaceId) continue;
      if ((snapshot.currentCard !== null && cardIds.has(snapshot.currentCard.cardId))
        || snapshot.queuePreview.some(({ cardId }) => cardIds.has(cardId))) removeLocalStorageValue(key);
    }
  } catch (error) {
    console.warn("Review loading snapshot invalidation failed", { workspaceId, error });
  }
}

export function writeReviewLoadingSnapshot(snapshot: ReviewLoadingSnapshot): void {
  const storageKey = buildReviewLoadingSnapshotStorageKey(snapshot.workspaceId, snapshot.selectedReviewFilterKey);
  try {
    writeLocalStorageValue(storageKey, JSON.stringify(snapshot));
  } catch (error) {
    console.warn("Review loading snapshot write failed", { workspaceId: snapshot.workspaceId, error });
    // Quota can prevent replacement while leaving an evicted card in the previous preview.
    try {
      if (parseReviewLoadingSnapshot(readLocalStorageValue(storageKey))?.ownerKey === snapshot.ownerKey) {
        removeLocalStorageValue(storageKey);
      }
    } catch (removeError) {
      console.warn("Review loading snapshot removal failed", { workspaceId: snapshot.workspaceId, error: removeError });
    }
  }
}

export function readCardsLoadingSnapshot(workspaceId: string): CardsLoadingSnapshot | null {
  const storageKey = buildCardsLoadingSnapshotStorageKey(workspaceId);
  const snapshot = parseCardsLoadingSnapshot(readLocalStorageValue(storageKey));

  if (snapshot === null || snapshot.workspaceId !== workspaceId) {
    return null;
  }

  return snapshot;
}

export function writeCardsLoadingSnapshot(snapshot: CardsLoadingSnapshot): void {
  const storageKey = buildCardsLoadingSnapshotStorageKey(snapshot.workspaceId);
  writeLocalStorageValue(storageKey, JSON.stringify(snapshot));
}
