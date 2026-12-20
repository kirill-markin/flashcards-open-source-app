// @vitest-environment jsdom

import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { buildReviewEvent, buildReviewEventAppendOperation } from "../../appData/domain";
import { malformedDueAtBucketMillis, nullDueAtBucketMillis, parseDueAtMillis } from "../../appData/domain/dueAt";
import { buildLocalFallbackSeries, personalReviewDays } from "../../appData/progress/snapshots/progressSeriesSnapshots";
import { buildProgressDateContext } from "../../progress/progressDates";
import { applyReviewHistorySyncPage } from "../cards/workspace";
import { settleOutboxBatch } from "../cards/workspace/cardStatusSync";
import { clearWebSyncCache } from "./cache";
import { upgradeDatabase } from "./databaseMigrations";
import {
  closeDatabaseAfter,
  deleteDatabase,
  getAllFromStore,
  openDatabase,
  readIndexedDbOpenLifecycleSnapshotForDiagnostics,
  readLastIndexedDbOpenLifecycleSnapshot,
  runReadwrite,
  type CloudSettingsRecord,
  type DatabaseStores,
  type StoredCard,
  type WorkspaceSyncStateRecord,
} from "./database";
import { loadLocalLeaderboardViewerCounts, loadLocalPracticeProgress, loadPendingProgressDailyReviews } from "../progress/progress";
import { putCloudSettings } from "../sync/cloudSettings";
import { claimOutboxPushBatch, listOutboxRecords, type PersistedOutboxRecord } from "../sync/outbox";
import {
  clearReviewModeScopeInTransaction,
  invalidateReviewDeferralInTransaction,
  putPracticeAnswersInTransaction,
  putPracticeHistoryCheckpointInTransaction,
  putReviewDeferralSnapshotInTransaction,
  requestActiveReviewDeferrals,
  requestCardPracticeAnswers,
  requestPracticeAnswersAfterSequence,
  requestPracticeAnswersByDate,
  requestPracticeHistoryCheckpoint,
  requestReviewDeferral,
  requestReviewDeferralById,
  requestReviewDeferralSnapshot,
  reviewModeScope,
  upsertReviewDeferralsInTransaction,
  type PracticeAnswer,
  type ReviewDeferral,
} from "../reviews/reviewModes";
import { loadReviewQueueSnapshot } from "../reviews/reviews";
import { makeCard, workspaceId } from "./testSupport";
import type { Card, Deck, LegacyEffortLevel, SyncPushOperation } from "../../types";

const observabilityMocks = vi.hoisted(() => ({
  addWebBreadcrumbMock: vi.fn(),
}));

vi.mock("../../observability/webObservability", () => ({
  addWebBreadcrumb: observabilityMocks.addWebBreadcrumbMock,
}));

type LegacyStoredCard = Omit<
  StoredCard,
  "dueAt" | "dueAtMillis" | "dueAtBucketMillis" | "fsrsLastReviewedAtMillis" | "cardType" | "metadata"
> & Readonly<{
  dueAt?: string | null;
  effortLevel?: LegacyEffortLevel;
}>;

const webSyncDatabaseName = "flashcards-web-sync";
const currentWebSyncDatabaseVersion = 22;
const legacyNullDueAtBucketMillis = -1;
const legacyMalformedDueAtBucketMillis = -2;

type LegacyStoredCardWithDueFields = LegacyStoredCard & Readonly<{
  dueAt: string | null;
  dueAtMillis: number | null;
  dueAtBucketMillis: number;
  fsrsLastReviewedAtMillis: number | null;
}>;

type LegacyStoredDeck = Omit<Deck, "filterDefinition"> & Readonly<{
  filterDefinition: Readonly<{
    version: 2;
    effortLevels: ReadonlyArray<LegacyEffortLevel>;
    tags: ReadonlyArray<string>;
  }>;
}>;

type CardUpsertOperation = Extract<
  SyncPushOperation,
  Readonly<{ entityType: "card"; action: "upsert" }>
>;

type LegacyCardUpsertOperation = Omit<CardUpsertOperation, "payload"> & Readonly<{
  payload: Omit<CardUpsertOperation["payload"], "cardType" | "metadata">;
}>;

type LegacyPersistedOutboxRecord = Omit<PersistedOutboxRecord, "operation"> & Readonly<{
  operation: SyncPushOperation | LegacyCardUpsertOperation;
}>;

type DeferredVoid = Readonly<{
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}>;

function createDeferredVoid(): DeferredVoid {
  let resolvePromise: (() => void) | null = null;
  let rejectPromise: ((error: Error) => void) | null = null;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  if (resolvePromise === null || rejectPromise === null) {
    throw new Error("Failed to create deferred promise");
  }

  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

function createLegacyCardsStore(database: IDBDatabase): void {
  const cardsStore = database.createObjectStore("cards", { keyPath: ["workspaceId", "cardId"] });
  cardsStore.createIndex("workspaceId_createdAt_cardId", ["workspaceId", "createdAt", "cardId"], { unique: false });
  cardsStore.createIndex("workspaceId_dueAt_cardId", ["workspaceId", "dueAt", "cardId"], { unique: false });
  cardsStore.createIndex("workspaceId_effort_createdAt_cardId", ["workspaceId", "effortLevel", "createdAt", "cardId"], { unique: false });
  cardsStore.createIndex("workspaceId_updatedAt_cardId", ["workspaceId", "updatedAt", "cardId"], { unique: false });
  cardsStore.createIndex("workspaceId_effort_updatedAt_cardId", ["workspaceId", "effortLevel", "updatedAt", "cardId"], { unique: false });
}

function createLegacyCardTagsStore(database: IDBDatabase): void {
  const cardTagsStore = database.createObjectStore("cardTags", { keyPath: ["workspaceId", "cardId", "tag"] });
  cardTagsStore.createIndex("workspaceId_tag_cardId", ["workspaceId", "tag", "cardId"], { unique: false });
  cardTagsStore.createIndex("workspaceId_cardId_tag", ["workspaceId", "cardId", "tag"], { unique: false });
}

function createLegacyReviewEventsStore(database: IDBDatabase): void {
  const reviewEventsStore = database.createObjectStore("reviewEvents", { keyPath: ["workspaceId", "reviewEventId"] });
  reviewEventsStore.createIndex(
    "workspaceId_reviewedAtClient_reviewEventId",
    ["workspaceId", "reviewedAtClient", "reviewEventId"],
    { unique: false },
  );
}

function createLegacyVersion9Schema(database: IDBDatabase): void {
  createLegacyCardsStore(database);
  createLegacyCardTagsStore(database);
  database.createObjectStore("decks", { keyPath: ["workspaceId", "deckId"] })
    .createIndex("workspaceId_createdAt_deckId", ["workspaceId", "createdAt", "deckId"], { unique: false });
  database.createObjectStore("progressDailyCounts", { keyPath: ["workspaceId", "localDate"] });
  createLegacyReviewEventsStore(database);
  database.createObjectStore("workspaceSettings", { keyPath: "workspaceId" });
  database.createObjectStore("workspaceSyncState", { keyPath: "workspaceId" });
  database.createObjectStore("outbox", { keyPath: ["workspaceId", "operationId"] })
    .createIndex("workspaceId_createdAt", ["workspaceId", "createdAt"], { unique: false });
  database.createObjectStore("meta", { keyPath: "key" });
}

function createLegacyDueAtIndexes(transaction: IDBTransaction): void {
  const cardsStore = transaction.objectStore("cards");
  cardsStore.createIndex("workspaceId_dueAtMillis_cardId", ["workspaceId", "dueAtMillis", "cardId"], { unique: false });
  cardsStore.createIndex("workspaceId_dueAtBucketMillis_cardId", ["workspaceId", "dueAtBucketMillis", "cardId"], { unique: false });
}

function makeLegacyStoredCard(card: Card, effortLevel: LegacyEffortLevel): LegacyStoredCard {
  return {
    workspaceId,
    cardId: card.cardId,
    frontText: card.frontText,
    backText: card.backText,
    tags: card.tags,
    effortLevel,
    dueAt: card.dueAt,
    createdAt: card.createdAt,
    reps: card.reps,
    lapses: card.lapses,
    fsrsCardState: card.fsrsCardState,
    fsrsStepIndex: card.fsrsStepIndex,
    fsrsStability: card.fsrsStability,
    fsrsDifficulty: card.fsrsDifficulty,
    fsrsLastReviewedAt: card.fsrsLastReviewedAt,
    fsrsScheduledDays: card.fsrsScheduledDays,
    clientUpdatedAt: card.clientUpdatedAt,
    lastModifiedByReplicaId: card.lastModifiedByReplicaId,
    lastOperationId: card.lastOperationId,
    updatedAt: card.updatedAt,
    deletedAt: card.deletedAt,
  };
}

function makeLegacyVersion11StoredCard(
  card: Card,
  effortLevel: LegacyEffortLevel,
  dueAtMillis: number | null,
  dueAtBucketMillis: number,
): LegacyStoredCardWithDueFields {
  return {
    ...makeLegacyStoredCard(card, effortLevel),
    dueAt: card.dueAt,
    dueAtMillis,
    dueAtBucketMillis,
    fsrsLastReviewedAtMillis: card.fsrsLastReviewedAt === null ? null : parseDueAtMillis(card.fsrsLastReviewedAt),
  };
}

function makeLegacyStoredDeck(input: Readonly<{
  deckId: string;
  name: string;
  effortLevels: ReadonlyArray<LegacyEffortLevel>;
  tags: ReadonlyArray<string>;
  createdAt: string;
}>): LegacyStoredDeck {
  return {
    deckId: input.deckId,
    workspaceId,
    name: input.name,
    filterDefinition: {
      version: 2,
      effortLevels: input.effortLevels,
      tags: input.tags,
    },
    createdAt: input.createdAt,
    clientUpdatedAt: input.createdAt,
    lastModifiedByReplicaId: "device-1",
    lastOperationId: `op-${input.deckId}`,
    updatedAt: input.createdAt,
    deletedAt: null,
  };
}

function putLegacyRecords(
  database: IDBDatabase,
  cards: ReadonlyArray<LegacyStoredCard>,
  decks: ReadonlyArray<LegacyStoredDeck>,
  outboxRecords: ReadonlyArray<LegacyPersistedOutboxRecord>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(["cards", "decks", "outbox"], "readwrite");
    const cardsStore = transaction.objectStore("cards");
    const decksStore = transaction.objectStore("decks");
    const outboxStore = transaction.objectStore("outbox");

    for (const card of cards) {
      cardsStore.put(card);
    }

    for (const deck of decks) {
      decksStore.put(deck);
    }

    for (const outboxRecord of outboxRecords) {
      outboxStore.put(outboxRecord);
    }

    transaction.onerror = () => {
      reject(new Error(`Legacy IndexedDB seed failed: ${transaction.error?.message ?? "unknown error"}`));
    };
    transaction.oncomplete = () => {
      resolve();
    };
  });
}

async function seedLegacyVersion9Database(
  cards: ReadonlyArray<LegacyStoredCard>,
  decks: ReadonlyArray<LegacyStoredDeck>,
  outboxRecords: ReadonlyArray<LegacyPersistedOutboxRecord>,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(webSyncDatabaseName, 9);
    request.onerror = () => {
      reject(new Error(`Legacy IndexedDB open failed: ${request.error?.message ?? "unknown error"}`));
    };
    request.onupgradeneeded = () => {
      createLegacyVersion9Schema(request.result);
    };
    request.onsuccess = () => {
      const database = request.result;
      putLegacyRecords(database, cards, decks, outboxRecords)
        .then(() => {
          database.close();
          resolve();
        })
        .catch((error: unknown) => {
          database.close();
          reject(error);
        });
    };
  });
}

async function seedLegacyVersion11Database(
  cards: ReadonlyArray<LegacyStoredCardWithDueFields>,
  decks: ReadonlyArray<LegacyStoredDeck>,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(webSyncDatabaseName, 11);
    request.onerror = () => {
      reject(new Error(`Legacy IndexedDB open failed: ${request.error?.message ?? "unknown error"}`));
    };
    request.onupgradeneeded = () => {
      createLegacyVersion9Schema(request.result);
      const transaction = request.transaction;
      if (transaction === null) {
        throw new Error("Legacy IndexedDB upgrade transaction is unavailable");
      }
      createLegacyDueAtIndexes(transaction);
    };
    request.onsuccess = () => {
      const database = request.result;
      putLegacyRecords(database, cards, decks, [])
        .then(() => {
          database.close();
          resolve();
        })
        .catch((error: unknown) => {
          database.close();
          reject(error);
        });
    };
  });
}

function openPreviousDatabase(version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(webSyncDatabaseName, version);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = (event) => upgradeDatabase(request.result, event.oldVersion, version, request.transaction);
    request.onsuccess = () => resolve(request.result);
  });
}

async function loadStoredCardsForTest(): Promise<ReadonlyArray<StoredCard>> {
  const database = await openDatabase();
  try {
    return await getAllFromStore<StoredCard>(database, "cards");
  } finally {
    database.close();
  }
}

async function loadStoredDecksForTest(): Promise<ReadonlyArray<Deck>> {
  const database = await openDatabase();
  try {
    return await getAllFromStore<Deck>(database, "decks");
  } finally {
    database.close();
  }
}

async function loadCardsStoreIndexNamesForTest(): Promise<ReadonlyArray<string>> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(["cards"], "readonly");
    const indexNames = transaction.objectStore("cards").indexNames;
    const result: Array<string> = [];
    for (let index = 0; index < indexNames.length; index += 1) {
      const indexName = indexNames.item(index);
      if (indexName === null) {
        throw new Error(`IndexedDB cards index name is missing at position ${index}`);
      }
      result.push(indexName);
    }
    return result;
  } finally {
    database.close();
  }
}

async function loadStoreIndexNamesForTest(storeName: DatabaseStores): Promise<ReadonlyArray<string>> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction([storeName], "readonly");
    const indexNames = transaction.objectStore(storeName).indexNames;
    const result: Array<string> = [];
    for (let index = 0; index < indexNames.length; index += 1) {
      const indexName = indexNames.item(index);
      if (indexName === null) {
        throw new Error(`IndexedDB ${storeName} index name is missing at position ${index}`);
      }
      result.push(indexName);
    }
    return result;
  } finally {
    database.close();
  }
}

async function loadObjectStoreNamesForTest(): Promise<ReadonlyArray<string>> {
  const database = await openDatabase();
  try {
    const result: Array<string> = [];
    for (let index = 0; index < database.objectStoreNames.length; index += 1) {
      const storeName = database.objectStoreNames.item(index);
      if (storeName === null) {
        throw new Error(`IndexedDB object store name is missing at position ${index}`);
      }
      result.push(storeName);
    }
    return result;
  } finally {
    database.close();
  }
}

describe("localDb core migrations", () => {
  it("adds IndexedDB open metadata and breadcrumb when opening database fails", async () => {
    const sourceError = new DOMException("Open failed", "InvalidStateError");
    const openRequest = {
      error: sourceError,
      onerror: null,
      onsuccess: null,
      onupgradeneeded: null,
    } as unknown as IDBOpenDBRequest;
    const openDatabaseSpy = vi.spyOn(indexedDB, "open").mockReturnValue(openRequest);
    observabilityMocks.addWebBreadcrumbMock.mockReset();

    try {
      const openTask = openDatabase();
      if (openRequest.onerror === null) {
        throw new Error("IndexedDB open error handler was not registered");
      }

      openRequest.onerror.call(openRequest, new Event("error"));

      await expect(openTask).rejects.toMatchObject({
        indexedDbOperation: "open",
        databaseName: webSyncDatabaseName,
        databaseVersion: currentWebSyncDatabaseVersion,
        indexedDbErrorName: "InvalidStateError",
      });
      expect(observabilityMocks.addWebBreadcrumbMock).toHaveBeenCalledWith(expect.objectContaining({
        action: "indexed_db_operation",
        details: expect.objectContaining({
          eventName: "indexed_db_operation_failed",
          indexedDbOperation: "open",
          databaseName: webSyncDatabaseName,
          databaseVersion: currentWebSyncDatabaseVersion,
          indexedDbErrorName: "InvalidStateError",
        }),
      }));
    } finally {
      openDatabaseSpy.mockRestore();
    }
  });

  it("records IndexedDB open lifecycle for a newly created database", async () => {
    await clearWebSyncCache();
    observabilityMocks.addWebBreadcrumbMock.mockReset();

    const database = await openDatabase();
    database.close();

    expect(readLastIndexedDbOpenLifecycleSnapshot()).toEqual(expect.objectContaining({
      observedAt: expect.any(String),
      databaseName: webSyncDatabaseName,
      databaseVersion: currentWebSyncDatabaseVersion,
      oldVersion: 0,
      newVersion: currentWebSyncDatabaseVersion,
      databaseCreated: true,
      databaseUpgraded: false,
    }));
    expect(observabilityMocks.addWebBreadcrumbMock).toHaveBeenCalledWith(expect.objectContaining({
      action: "indexed_db_operation",
      details: expect.objectContaining({
        eventName: "indexed_db_open_lifecycle",
        databaseName: webSyncDatabaseName,
        databaseVersion: currentWebSyncDatabaseVersion,
        indexedDbOldVersion: 0,
        indexedDbNewVersion: currentWebSyncDatabaseVersion,
        indexedDbDatabaseCreated: true,
        indexedDbDatabaseUpgraded: false,
      }),
    }));

    const reopenedDatabase = await openDatabase();
    reopenedDatabase.close();

    expect(readLastIndexedDbOpenLifecycleSnapshot()).toEqual(expect.objectContaining({
      databaseName: webSyncDatabaseName,
      databaseVersion: currentWebSyncDatabaseVersion,
      oldVersion: null,
      newVersion: currentWebSyncDatabaseVersion,
      databaseCreated: false,
      databaseUpgraded: false,
    }));
    expect(readIndexedDbOpenLifecycleSnapshotForDiagnostics()).toEqual(expect.objectContaining({
      databaseName: webSyncDatabaseName,
      databaseVersion: currentWebSyncDatabaseVersion,
      oldVersion: 0,
      newVersion: currentWebSyncDatabaseVersion,
      databaseCreated: true,
      databaseUpgraded: false,
    }));

    await clearWebSyncCache();
  });

  it("creates the media asset registry metadata store", async () => {
    await clearWebSyncCache();

    const storeNames = await loadObjectStoreNamesForTest();

    expect(storeNames).toContain("mediaAssets");
    await clearWebSyncCache();
  });

  it("creates the managed media cache, transfer queue and outbox indexes", async () => {
    await clearWebSyncCache();

    const storeNames = await loadObjectStoreNamesForTest();
    const transferQueueIndexNames = await loadStoreIndexNamesForTest("mediaTransferQueue");
    const outboxIndexNames = await loadStoreIndexNamesForTest("outbox");

    expect(storeNames).toEqual(expect.arrayContaining([
      "mediaBlobCache",
      "mediaTransferQueue",
    ]));
    expect(transferQueueIndexNames).toEqual(expect.arrayContaining([
      "workspaceId_status_nextAttemptAt",
      "workspaceId_status_nextAttemptAt_createdAt_transferId",
      "workspaceId_mediaAssetId",
      "sha256",
    ]));
    expect(outboxIndexNames).toEqual(["studyByCard", "workspaceId_createdAt"]);
    await clearWebSyncCache();
  });

  it.each([
    [0, null], [14, "replica"], [19, "replica"], [20, "replica"], [21, "replica"], [21, "other"], [21, null],
  ] as const)("keeps personal review data independent across upgrade from v%i and reopen with installation %s", async (version, installationId) => {
    await clearWebSyncCache();
    const now = "2026-03-10T12:00:00.000Z";
    const cardId = "card-1";
    const card: StoredCard = {
      ...makeCard({ cardId, frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt: now }),
      workspaceId, dueAtMillis: null, dueAtBucketMillis: nullDueAtBucketMillis, fsrsLastReviewedAtMillis: null,
    };
    const browser = buildProgressDateContext(new Date(now));
    const capturedZone = version === 14 || version === 20 ? undefined : "UTC";
    const serverZone = capturedZone ?? (browser.today === "2026-03-10" ? "Pacific/Kiritimati" : "UTC");
    const serverDate = serverZone === "UTC" ? "2026-03-10" : "2026-03-11";
    const review = buildReviewEvent(workspaceId, cardId, "replica", 2, now, capturedZone, "review", "client-event");
    const pending: PersistedOutboxRecord = {
      workspaceId, operationId: review.reviewEventId, createdAt: now,
      attemptCount: version === 21 ? 0 : 2, lastError: version === 21 ? "" : "offline",
      operation: buildReviewEventAppendOperation(review),
    };
    const sync: WorkspaceSyncStateRecord = {
      workspaceId, lastAppliedHotChangeId: 95, lastAppliedReviewSequenceId: 81,
      hasHydratedHotState: true, hasHydratedReviewHistory: true, hasHydratedCardStatuses: true,
      hotStateHydratedAt: now, reviewHistoryHydratedAt: now, updatedAt: now,
    };
    if (version !== 0) {
      const previous = await openPreviousDatabase(version);
      try {
        expect(previous.objectStoreNames.contains("reviewDeferrals")).toBe(version >= 20);
        expect(previous.objectStoreNames.contains("practiceAnswers")).toBe(version >= 20);
        expect(previous.objectStoreNames.contains("studyState")).toBe(version >= 21);
        await runReadwrite(previous, ["cards", "reviewEvents", "workspaceSyncState", "outbox", "meta"], (transaction) => {
          if (installationId) transaction.objectStore("meta").add({
            key: "cloud_settings",
            settings: {
              installationId, cloudState: version === 21 ? "linking-ready" : "linked",
              linkedUserId: "owner", linkedWorkspaceId: workspaceId,
              linkedEmail: null, onboardingCompleted: true, updatedAt: now,
            },
          } satisfies CloudSettingsRecord);
          transaction.objectStore("cards").add(card);
          transaction.objectStore("reviewEvents").add(review);
          transaction.objectStore("workspaceSyncState").add(sync);
          return transaction.objectStore("outbox").add(pending);
        });
      } finally {
        previous.close();
      }
    }

    const stores = ["reviewDeferrals", "practiceAnswers", "meta", "studyState", "studyCancellations"] as const;
    const scope = reviewModeScope(workspaceId, { userId: "owner" });
    const offline = reviewModeScope(workspaceId, { replicaId: "owner" });
    const otherWorkspace = reviewModeScope("workspace-2", { userId: "owner" });
    const hold: ReviewDeferral = {
      cardId, deferralId: null, deferredUntil: "2026-03-10T15:00:00+01:00", deletedAt: null,
      fsrsLastReviewedAt: null, maintenanceRevision: 7, clientUpdatedAt: now,
      lastModifiedByReplicaId: "replica", lastOperationId: "later", updatedAt: now,
    };
    const replacement = { ...hold, lastOperationId: "later-again", deferredUntil: "2026-03-10T16:00:00.000Z" };
    const answer: PracticeAnswer = {
      cardId, attemptId: "7538d666-e566-4017-a340-a6026aaa0001", sessionId: "6c30fac7-2650-46c5-a0c7-ea9be74d921e",
      rating: 0, answeredAtClient: now, timeZone: "Pacific/Auckland", localDate: "2026-03-11",
      delaySeconds: 60, shownEarly: true, answeredAtServer: null, practiceSequenceId: null,
    };
    const repeat = { ...answer, attemptId: "7538d666-e566-4017-a340-a6026aaa0002" };
    const later = { ...answer, attemptId: "7538d666-e566-4017-a340-a6026aaa0003", answeredAtClient: "2026-03-10T12:00:00.500Z" };
    const equivalentAnswer = { ...answer, attemptId: answer.attemptId.toUpperCase(), answeredAtClient: "2026-03-10T12:00:00Z" };
    const confirmed = { ...answer, answeredAtServer: "2026-03-10T12:00:05.000Z", practiceSequenceId: 42 };
    const checkpoint = { lastAppliedPracticeSequenceId: 42, hasHydratedPracticeHistory: true };
    await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, next) => {
      expect(readLastIndexedDbOpenLifecycleSnapshot()?.oldVersion).toBe(version);
      next(transaction.objectStore("reviewDeferrals").count(), (count) => expect(count).toBe(0));
      next(transaction.objectStore("practiceAnswers").count(), (count) => expect(count).toBe(0));
      next(requestPracticeHistoryCheckpoint(transaction, scope), (record) => expect(record).toBeUndefined());
      next(requestReviewDeferralSnapshot(transaction, scope), (record) => expect(record).toBeUndefined());
      for (const owner of [scope, offline, otherWorkspace]) {
        upsertReviewDeferralsInTransaction(transaction, next, owner, [hold]);
        putPracticeAnswersInTransaction(transaction, next, owner, [answer]);
      }
      return null;
    }));

    await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, next) => {
      next(requestActiveReviewDeferrals(transaction, scope, Date.parse(now)), (rows) => {
        expect(rows).toEqual([{ ...scope, ...hold, deferredUntil: "2026-03-10T14:00:00.000Z",
          activeUntilMillis: Date.parse("2026-03-10T14:00:00Z") }]);
      });
      next(requestActiveReviewDeferrals(transaction, scope, Date.parse("2026-03-10T14:00:00Z")), (rows) => expect(rows).toEqual([]));
      next(requestCardPracticeAnswers(transaction, scope, cardId, null, 2), (rows) => expect(rows).toEqual([{ ...scope, ...answer }]));
      next(requestPracticeAnswersAfterSequence(transaction, scope, 0, 2), (rows) => expect(rows).toEqual([]));
      upsertReviewDeferralsInTransaction(transaction, next, scope, [
        { ...hold, deferralId: "opaque" }, { ...hold, lastOperationId: "earlier", deletedAt: now },
      ]);
      upsertReviewDeferralsInTransaction(transaction, next, scope, [replacement]);
      invalidateReviewDeferralInTransaction(transaction, next, scope, cardId, hold.lastOperationId, now);
      putPracticeAnswersInTransaction(transaction, next, scope, [repeat]);
      putPracticeAnswersInTransaction(transaction, next, scope, [repeat, confirmed, equivalentAnswer, later, later]);
      putPracticeHistoryCheckpointInTransaction(transaction, scope, checkpoint);
      putReviewDeferralSnapshotInTransaction(transaction, scope, { bootstrapHotChangeId: 93 });
      return null;
    }));

    await expect(closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, next) => {
      putPracticeAnswersInTransaction(transaction, next, scope, [{ ...confirmed, rating: 3 }]);
      putPracticeHistoryCheckpointInTransaction(transaction, scope, { ...checkpoint, lastAppliedPracticeSequenceId: 43 });
      return null;
    }))).rejects.toThrow("Conflicting practice answer");

    await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, next) => {
      next(requestPracticeHistoryCheckpoint(transaction, scope), (record) => expect(record).toMatchObject(checkpoint));
      next(requestReviewDeferralSnapshot(transaction, scope), (record) => expect(record).toMatchObject({ bootstrapHotChangeId: 93 }));
      for (const other of [offline, otherWorkspace]) {
        next(requestPracticeHistoryCheckpoint(transaction, other), (record) => expect(record).toBeUndefined());
        next(requestReviewDeferralSnapshot(transaction, other), (record) => expect(record).toBeUndefined());
      }
      next(requestReviewDeferralById(transaction, scope, "opaque"), (row) => {
        expect(row).toMatchObject({ ...replacement, deferralId: "opaque" });
      });
      next(requestPracticeAnswersAfterSequence(transaction, scope, 0, 5), (rows) => expect(rows).toEqual([{ ...scope, ...confirmed }]));
      next(requestPracticeAnswersAfterSequence(transaction, scope, 42, 5), (rows) => expect(rows).toEqual([]));
      next(requestPracticeAnswersByDate(transaction, scope, answer.localDate, answer.localDate, null, 1),
        (rows) => expect(rows).toEqual([{ ...scope, ...confirmed }]));
      const remaining = [{ ...scope, ...repeat }, { ...scope, ...later }];
      for (const cursor of [answer, equivalentAnswer]) {
        next(requestPracticeAnswersByDate(transaction, scope, answer.localDate, answer.localDate, cursor, 5),
          (rows) => expect(rows).toEqual(remaining));
        next(requestCardPracticeAnswers(transaction, scope, cardId, cursor, 5), (rows) => expect(rows).toEqual(remaining));
      }
      invalidateReviewDeferralInTransaction(transaction, next, scope, cardId, replacement.lastOperationId, now);
      return null;
    }));

    await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, next) => {
      next(requestActiveReviewDeferrals(transaction, scope, Date.parse(now)), (rows) => expect(rows).toEqual([]));
      next(requestReviewDeferral(transaction, scope, cardId), (row) => expect(row?.deletedAt).toBe(now));
      upsertReviewDeferralsInTransaction(transaction, next, scope, [{ ...hold, clientUpdatedAt: "2026-03-10T12:00:02.000Z" }]);
      putPracticeAnswersInTransaction(transaction, next, scope, [{ ...repeat, practiceSequenceId: 43 }]);
      clearReviewModeScopeInTransaction(transaction, scope);
      return null;
    }));

    await closeDatabaseAfter((database) => runReadwrite(database, stores, (transaction, next) => {
      next(requestReviewDeferral(transaction, scope, cardId), (row) => expect(row).toBeUndefined());
      next(requestPracticeHistoryCheckpoint(transaction, scope), (record) => expect(record).toBeUndefined());
      next(requestReviewDeferralSnapshot(transaction, scope), (record) => expect(record).toBeUndefined());
      next(requestCardPracticeAnswers(transaction, scope, cardId, null, 5), (rows) => expect(rows).toEqual([]));
      for (const other of [offline, otherWorkspace]) {
        next(requestActiveReviewDeferrals(transaction, other, Date.parse(now)), (rows) => expect(rows).toHaveLength(1));
        next(requestCardPracticeAnswers(transaction, other, cardId, null, 5), (rows) => expect(rows).toEqual([{ ...other, ...answer }]));
      }
      return null;
    }));
    await closeDatabaseAfter(async (database) => {
      expect(await getAllFromStore(database, "cards")).toEqual(version !== 0 ? [card] : []);
      expect(await getAllFromStore(database, "reviewEvents")).toEqual(version !== 0 ? [review] : []);
      expect(await getAllFromStore(database, "workspaceSyncState")).toEqual(version !== 0 ? [sync] : []);
      const expected = installationId === "replica" ? { ...pending, reviewModeOwnerKey: scope.ownerKey } : pending;
      expect(await getAllFromStore(database, "outbox")).toEqual(version !== 0 ? [expected] : []);
    });
    if (installationId) {
      const expected = { userId: "owner", installationId };
      await putCloudSettings({
        installationId, cloudState: "linked", linkedUserId: expected.userId, linkedWorkspaceId: workspaceId,
        linkedEmail: null, onboardingCompleted: true, updatedAt: now,
      });
      const period = { from: "2026-03-10", to: "2026-03-11", timeZone: browser.timeZone };
      const localDate = capturedZone ? serverDate : browser.today;
      const owned = installationId === review.replicaId;
      const progress = await loadLocalPracticeProgress([workspaceId], expected, period);
      expect(progress.reviewDates).toEqual(owned ? [localDate] : []);
      expect(progress.reviews.map((row) => row.actionId)).toEqual(owned ? [review.reviewEventId] : []);
      expect(await loadPendingProgressDailyReviews([workspaceId], period)).toHaveLength(owned ? 1 : 0);
      expect((await loadLocalLeaderboardViewerCounts([workspaceId], new Date(now), undefined, expected)).all_time).toBe(owned ? 1 : 0);
      const interrupted = () => loadLocalPracticeProgress([workspaceId], expected, period, {
        coverage: [{ workspaceId, oldest: 0, latest: 2 }], lifetime: undefined, period: undefined,
      });
      expect((await interrupted()).reviewDates).toEqual(owned ? [localDate] : []);
      function checkDays(rows: typeof progress.reviews, date: string): void {
        const day = { date, reviewCount: 1, againCount: 0, hardCount: 0, goodCount: 1, easyCount: 0 };
        const covered = { ...day, date: serverDate };
        const report = (reviewSequenceId: number, point: typeof day) => ({
          ...buildLocalFallbackSeries(period, [point], [point.date]),
          reviewHistoryWatermarks: [{ workspaceId, reviewSequenceId, cancellationSequenceId: 2 }],
        });
        expect(personalReviewDays([day], report(81, day), rows)).toEqual(owned ? [{ ...day, reviewCount: 2, goodCount: 2 }] : [day]);
        expect(personalReviewDays([covered], report(82, covered), rows)).toEqual([covered]);
      }
      expect(progress.reviews[0]?.unresolvedTimeZone).toBe(owned && !capturedZone ? true : undefined);
      checkDays(progress.reviews, localDate);
      const { batch } = await claimOutboxPushBatch(workspaceId, 10, new Set(), expected, {
        canClaimGuestDemoCleanup: false, canPushReviewModes: true,
      }, () => {});
      expect(batch).toMatchObject([{ operationId: pending.operationId, reviewDispatched: true }]);
      const echo = () => applyReviewHistorySyncPage(workspaceId, [{
        ...review, replicaId: "server-replica", reviewedTimeZone: serverZone,
      }], {
        owner: expected, lastAppliedReviewSequenceId: 82, markReviewHistoryHydrated: true,
      });
      if (version === 20) await echo();
      const reviews = (await interrupted()).reviews;
      expect(reviews).toMatchObject(owned ? [{ actionId: review.reviewEventId, pending: true, unsubmitted: false }] : []);
      const expectedDate = version === 20 ? serverDate : localDate;
      checkDays(reviews, expectedDate);
      const outcomes = new Map([[pending.operationId, null]]);
      await expect(settleOutboxBatch(workspaceId, outcomes, { ...expected, userId: "another-user" }, () => {}))
        .rejects.toThrow(/ownership/);
      expect(await listOutboxRecords(workspaceId)).toEqual(batch);
      await settleOutboxBatch(workspaceId, outcomes, expected, () => {});
      expect(await listOutboxRecords(workspaceId)).toEqual([]);
      const settled = await interrupted();
      expect(settled.reviews).toEqual(reviews.map((row) => ({ ...row, pending: false })));
      checkDays(settled.reviews, expectedDate);
      await echo();
      const reopened = await interrupted();
      expect(reopened.reviews).toMatchObject(owned
        ? [{ actionId: review.reviewEventId, pending: false, minimumAnswerSequenceId: 82 }] : []);
      expect((await loadLocalPracticeProgress([workspaceId], expected, period)).reviews).toEqual(reopened.reviews);
      expect(reopened.reviewDates).toEqual(owned ? [serverDate] : []);
      expect(reopened.reviews[0]?.unresolvedTimeZone).toBeUndefined();
      checkDays(reopened.reviews, serverDate);
      await putCloudSettings({
        installationId, cloudState: "linked", linkedUserId: "another-user", linkedWorkspaceId: workspaceId,
        linkedEmail: null, onboardingCompleted: true, updatedAt: now,
      });
      const other = { userId: "another-user", installationId };
      expect((await loadLocalPracticeProgress([workspaceId], other, period)).reviews).toEqual([]);
      expect((await loadLocalLeaderboardViewerCounts([workspaceId], new Date(now), undefined, other)).all_time).toBe(0);
    }
    await clearWebSyncCache();
  });

  it("waits for managed IndexedDB operations before deleting browser data", async () => {
    await clearWebSyncCache();
    const readStarted = createDeferredVoid();
    const releaseRead = createDeferredVoid();
    const readTask = closeDatabaseAfter(async () => {
      readStarted.resolve();
      await releaseRead.promise;
    });
    await readStarted.promise;

    const deleteDatabaseSpy = vi.spyOn(indexedDB, "deleteDatabase");
    const deleteTask = deleteDatabase();

    try {
      expect(deleteDatabaseSpy).not.toHaveBeenCalled();
      await expect(closeDatabaseAfter(async () => undefined)).rejects.toThrow(
        "IndexedDB is unavailable while browser data is being reset",
      );

      releaseRead.resolve();
      await readTask;
      await deleteTask;
      expect(deleteDatabaseSpy).toHaveBeenCalledTimes(1);
    } finally {
      releaseRead.resolve();
      await Promise.allSettled([readTask, deleteTask]);
      deleteDatabaseSpy.mockRestore();
    }
  });

  it("migrates legacy dueAt into numeric due fields and keeps pending card upserts uploadable", async () => {
    await clearWebSyncCache();
    const nowTimestamp = Date.parse("2026-03-10T12:00:00.100Z");
    const originalNow = Date.now;
    Date.now = () => nowTimestamp;

    try {
      const missingDueAtBase = makeLegacyStoredCard(makeCard({
        cardId: "missing-due-at",
        frontText: "Missing dueAt",
        backText: "back",
        tags: ["grammar"],
        dueAt: null,
        createdAt: "2026-03-10T09:00:00.000Z",
      }), "fast");
      const { dueAt, ...missingDueAtRecord } = missingDueAtBase;
      void dueAt;

      await seedLegacyVersion9Database(
        [
          makeLegacyStoredCard(makeCard({
            cardId: "canonical-due",
            frontText: "Canonical due",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
            fsrsLastReviewedAt: "2026-03-10T12:00:00.000Z",
          }), "fast"),
          makeLegacyStoredCard(makeCard({
            cardId: "short-fraction-due",
            frontText: "Short fraction due",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-10T12:00:00.1Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }), "fast"),
          makeLegacyStoredCard(makeCard({
            cardId: "calendar-invalid-due",
            frontText: "Calendar invalid due",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-02-31T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }), "fast"),
          makeLegacyStoredCard(makeCard({
            cardId: "legacy-medium-effort",
            frontText: "Legacy medium effort",
            backText: "back",
            tags: ["grammar"],
            dueAt: "2026-03-11T12:00:00.000Z",
            createdAt: "2026-03-10T09:00:00.000Z",
          }), "medium"),
          missingDueAtRecord,
        ],
        [
          makeLegacyStoredDeck({
            deckId: "legacy-medium-effort-deck",
            name: "Legacy medium effort",
            effortLevels: ["medium"],
            tags: [],
            createdAt: "2026-03-10T08:00:00.000Z",
          }),
          makeLegacyStoredDeck({
            deckId: "legacy-mixed-effort-deck",
            name: "Legacy mixed effort",
            effortLevels: ["fast", "medium", "long"],
            tags: ["Medium"],
            createdAt: "2026-03-10T08:05:00.000Z",
          }),
        ],
        [
          {
            operationId: "pending-card-upsert",
            workspaceId,
            createdAt: "2026-03-10T12:00:00.000Z",
            attemptCount: 0,
            lastError: "",
            operation: {
              operationId: "pending-card-upsert",
              entityType: "card",
              entityId: "canonical-due",
              action: "upsert",
              clientUpdatedAt: "2026-03-10T12:00:00.000Z",
              payload: {
                cardId: "canonical-due",
                frontText: "Canonical due",
                backText: "back",
                tags: ["grammar"],
                effortLevel: "medium",
                dueAt: "2026-03-10T12:00:00.000Z",
                createdAt: "2026-03-10T09:00:00.000Z",
                reps: 1,
                lapses: 0,
                fsrsCardState: "review",
                fsrsStepIndex: null,
                fsrsStability: 1,
                fsrsDifficulty: 5,
                fsrsLastReviewedAt: "2026-03-10T12:00:00.000Z",
                fsrsScheduledDays: 1,
                deletedAt: null,
              },
            },
          },
          {
            operationId: "pending-deck-upsert",
            workspaceId,
            createdAt: "2026-03-10T12:05:00.000Z",
            attemptCount: 0,
            lastError: "",
            operation: {
              operationId: "pending-deck-upsert",
              entityType: "deck",
              entityId: "legacy-medium-effort-deck",
              action: "upsert",
              clientUpdatedAt: "2026-03-10T12:05:00.000Z",
              payload: {
                deckId: "legacy-medium-effort-deck",
                name: "Legacy medium effort",
                filterDefinition: {
                  version: 2,
                  effortLevels: ["fast", "medium", "long"],
                  tags: ["Medium"],
                },
                createdAt: "2026-03-10T08:00:00.000Z",
                deletedAt: null,
              },
            },
          },
        ],
      );

      const storedCards = await loadStoredCardsForTest();
      const storedDecks = await loadStoredDecksForTest();
      const cardsStoreIndexNames = await loadCardsStoreIndexNamesForTest();
      const dueAtMillisByCardId = new Map(storedCards.map((card) => [card.cardId, card.dueAtMillis]));
      const dueAtBucketMillisByCardId = new Map(storedCards.map((card) => [card.cardId, card.dueAtBucketMillis]));
      const fsrsLastReviewedAtMillisByCardId = new Map(storedCards.map((card) => [card.cardId, card.fsrsLastReviewedAtMillis]));
      const tagsByCardId = new Map(storedCards.map((card) => [card.cardId, card.tags]));
      const cardTypeByCardId = new Map(storedCards.map((card) => [card.cardId, card.cardType]));
      const metadataByCardId = new Map(storedCards.map((card) => [card.cardId, card.metadata]));
      const filterDefinitionByDeckId = new Map(storedDecks.map((deck) => [deck.deckId, deck.filterDefinition]));
      const migratedCalendarInvalidDueAt = storedCards.find((card) => card.cardId === "calendar-invalid-due");
      const migratedMissingDueAt = storedCards.find((card) => card.cardId === "missing-due-at");

      expect(cardsStoreIndexNames).toContain("workspaceId_dueAtMillis_cardId");
      expect(cardsStoreIndexNames).toContain("workspaceId_dueAtBucketMillis_cardId");
      expect(cardsStoreIndexNames).toContain("workspaceId_fsrsLastReviewedAtMillis_dueAtMillis_cardId");
      expect(cardsStoreIndexNames).not.toContain("workspaceId_fsrsLastReviewedAt_dueAtMillis_cardId");
      expect(cardsStoreIndexNames).not.toContain("workspaceId_effort_createdAt_cardId");
      expect(cardsStoreIndexNames).not.toContain("workspaceId_effort_updatedAt_cardId");
      expect(dueAtMillisByCardId.get("canonical-due")).toBe(Date.parse("2026-03-10T12:00:00.000Z"));
      expect(dueAtBucketMillisByCardId.get("canonical-due")).toBe(Date.parse("2026-03-10T12:00:00.000Z"));
      expect(fsrsLastReviewedAtMillisByCardId.get("canonical-due")).toBe(Date.parse("2026-03-10T12:00:00.000Z"));
      expect(dueAtMillisByCardId.get("short-fraction-due")).toBe(Date.parse("2026-03-10T12:00:00.100Z"));
      expect(dueAtBucketMillisByCardId.get("short-fraction-due")).toBe(Date.parse("2026-03-10T12:00:00.100Z"));
      expect(migratedCalendarInvalidDueAt?.dueAt).toBe("2026-02-31T12:00:00.000Z");
      expect(dueAtMillisByCardId.get("calendar-invalid-due")).toBeNull();
      expect(dueAtBucketMillisByCardId.get("calendar-invalid-due")).toBe(malformedDueAtBucketMillis);
      expect(migratedMissingDueAt?.dueAt).toBeNull();
      expect(migratedMissingDueAt?.dueAtMillis).toBeNull();
      expect(migratedMissingDueAt?.dueAtBucketMillis).toBe(nullDueAtBucketMillis);
      expect(cardTypeByCardId.get("canonical-due")).toBe("basic");
      expect(metadataByCardId.get("canonical-due")).toEqual({
        version: 1,
        source: {
          label: null,
          author: null,
          comment: null,
          createdAt: "2026-03-10T09:00:00.000Z",
          importedAt: null,
          importId: null,
        },
      });
      expect(cardTypeByCardId.get("missing-due-at")).toBe("basic");
      expect(metadataByCardId.get("missing-due-at")?.source?.createdAt).toBe("2026-03-10T09:00:00.000Z");
      expect(tagsByCardId.get("legacy-medium-effort")).toEqual(["grammar", "medium"]);
      expect(filterDefinitionByDeckId.get("legacy-medium-effort-deck")).toEqual({
        version: 2,
        tags: ["medium"],
      });
      expect(filterDefinitionByDeckId.get("legacy-medium-effort-deck")).not.toHaveProperty("effortLevels");
      expect(filterDefinitionByDeckId.get("legacy-mixed-effort-deck")).toEqual({
        version: 2,
        tags: ["Medium", "long"],
      });
      expect(filterDefinitionByDeckId.get("legacy-mixed-effort-deck")).not.toHaveProperty("effortLevels");

      const queueSnapshot = await loadReviewQueueSnapshot(workspaceId, { kind: "allCards" }, 10);
      expect(queueSnapshot.cards.map((card) => card.cardId)).toEqual([
        "canonical-due",
        "short-fraction-due",
        "missing-due-at",
      ]);

      const pendingOutboxRecords = await listOutboxRecords(workspaceId);
      expect(pendingOutboxRecords).toHaveLength(2);
      const pendingCardOutboxRecord = pendingOutboxRecords.find((record) => record.operationId === "pending-card-upsert");
      if (pendingCardOutboxRecord === undefined) {
        throw new Error("Expected migrated card outbox record to exist");
      }
      const pendingCardOperation = pendingCardOutboxRecord.operation;
      expect(pendingCardOperation.entityType).toBe("card");
      if (pendingCardOperation.entityType !== "card") {
        throw new Error("Expected migrated card outbox record to remain a card upsert");
      }
      expect(pendingCardOperation.payload.tags).toEqual(["grammar", "medium"]);
      expect(pendingCardOperation.payload.effortLevel).toBe("fast");
      expect(pendingCardOperation.payload).not.toHaveProperty("cardType");
      expect(pendingCardOperation.payload).not.toHaveProperty("metadata");
      expect(pendingCardOperation.payload.dueAt).toBe("2026-03-10T12:00:00.000Z");

      const pendingDeckOutboxRecord = pendingOutboxRecords.find((record) => record.operationId === "pending-deck-upsert");
      if (pendingDeckOutboxRecord === undefined) {
        throw new Error("Expected migrated deck outbox record to exist");
      }
      const pendingDeckOperation = pendingDeckOutboxRecord.operation;
      expect(pendingDeckOperation.entityType).toBe("deck");
      if (pendingDeckOperation.entityType !== "deck") {
        throw new Error("Expected migrated deck outbox record to remain a deck upsert");
      }
      expect(pendingDeckOperation.payload.filterDefinition).toEqual({
        version: 2,
        effortLevels: [],
        tags: ["Medium", "long"],
      });
    } finally {
      Date.now = originalNow;
    }
  });

  it("migrates legacy due bucket sentinels without colliding with pre-1970 due dates", async () => {
    await clearWebSyncCache();
    const pre1970DueAt = "1969-12-31T23:59:59.999Z";
    const canonicalDueAt = "2026-03-10T12:00:00.000Z";

    await seedLegacyVersion11Database([
      makeLegacyVersion11StoredCard(
        makeCard({
          cardId: "legacy-null-due",
          frontText: "Legacy null due",
          backText: "back",
          tags: ["grammar"],
          dueAt: null,
          createdAt: "2026-03-10T09:00:00.000Z",
        }),
        "fast",
        legacyNullDueAtBucketMillis,
        legacyNullDueAtBucketMillis,
      ),
      makeLegacyVersion11StoredCard(
        makeCard({
          cardId: "legacy-malformed-due",
          frontText: "Legacy malformed due",
          backText: "back",
          tags: ["grammar"],
          dueAt: "2026-02-31T12:00:00.000Z",
          createdAt: "2026-03-10T09:00:00.000Z",
        }),
        "fast",
        legacyMalformedDueAtBucketMillis,
        legacyMalformedDueAtBucketMillis,
      ),
      makeLegacyVersion11StoredCard(
        makeCard({
          cardId: "pre-1970-due",
          frontText: "Pre 1970 due",
          backText: "back",
          tags: ["grammar"],
          dueAt: pre1970DueAt,
          createdAt: "2026-03-10T09:00:00.000Z",
        }),
        "fast",
        legacyNullDueAtBucketMillis,
        legacyNullDueAtBucketMillis,
      ),
      makeLegacyVersion11StoredCard(
        makeCard({
          cardId: "canonical-due",
          frontText: "Canonical due",
          backText: "back",
          tags: ["grammar"],
          dueAt: canonicalDueAt,
          createdAt: "2026-03-10T09:00:00.000Z",
        }),
        "fast",
        legacyNullDueAtBucketMillis,
        legacyNullDueAtBucketMillis,
      ),
    ], []);

    const storedCards = await loadStoredCardsForTest();
    const dueAtMillisByCardId = new Map(storedCards.map((card) => [card.cardId, card.dueAtMillis]));
    const dueAtBucketMillisByCardId = new Map(storedCards.map((card) => [card.cardId, card.dueAtBucketMillis]));

    expect(dueAtMillisByCardId.get("legacy-null-due")).toBeNull();
    expect(dueAtBucketMillisByCardId.get("legacy-null-due")).toBe(nullDueAtBucketMillis);
    expect(dueAtMillisByCardId.get("legacy-malformed-due")).toBeNull();
    expect(dueAtBucketMillisByCardId.get("legacy-malformed-due")).toBe(malformedDueAtBucketMillis);
    expect(dueAtMillisByCardId.get("pre-1970-due")).toBe(Date.parse(pre1970DueAt));
    expect(dueAtBucketMillisByCardId.get("pre-1970-due")).toBe(Date.parse(pre1970DueAt));
    expect(dueAtMillisByCardId.get("canonical-due")).toBe(Date.parse(canonicalDueAt));
    expect(dueAtBucketMillisByCardId.get("canonical-due")).toBe(Date.parse(canonicalDueAt));
  });
});
