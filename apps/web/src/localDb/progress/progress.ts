import type {
  DailyReviewPoint,
  LocalPracticeProgress,
  ProgressLeaderboardLocalViewerCounts,
  ProgressLeaderboardWindowKey,
  ProgressPracticeCard,
  ProgressPracticeCardEntry,
  ProgressPracticeHistoryWatermark,
  ProgressPracticeOwner,
  ProgressSeriesInput,
  ProgressSummary,
  ProgressSummaryInput,
  ReviewRating,
  ReviewEvent,
  SyncPushOperation,
} from "../../types";
import {
  progressLeaderboardWindowKeys,
  progressLeaderboardWindowLowerBoundHours,
} from "../../types";
import type {
  CloudSettingsRecord,
  ProgressCacheStateRecord,
  ProgressDailyCountRecord,
  ReviewModeScope,
  StoredPracticeAnswer,
} from "../core/database";
import {
  closeDatabaseAfter,
  describeIndexedDbError,
  getAllFromStore,
  getFromStore,
  runReadonly,
  runReadwrite,
} from "../core/database";
import { requestStoredCard } from "../cards/cards";
import {
  requestPracticeAnswersByDate,
  requestPracticeHistoryCheckpoint,
  reviewModeScope,
} from "../reviews/reviewModes";
import { readReviewRequest, requestReviewSettings } from "../reviews/reviewSchedule";
import { SyncCacheOwnerChangedError } from "../sync/cloudSettings";
import { listOutboxRecordsForWorkspaces } from "../sync/outbox";
import {
  formatDateAsLocalDate,
} from "../../progress/progressDates";
import {
  createDefaultStreakFreeze,
  evaluateProgressStreakFreeze,
} from "../../progress/streakFreeze";

const progressCacheStateKey = "progress_cache_state";
const progressRecordKeyHighValue = "\uffff";
export const practiceDetailPageSize = 10;
const practicePageSize = 256;
const practiceCardIndex = "ownerKey_workspaceId_cardId_answeredAtClient_attemptId";
const practiceDateIndex = "ownerKey_workspaceId_localDate_answeredAtClient_attemptId";

const practiceSequenceIndex = "ownerKey_workspaceId_practiceSequenceId";

type PracticeCounts = Readonly<{
  answerCount: number;
  cards: ReadonlyArray<ProgressPracticeCardEntry>;
  additions: LocalPracticeProgress["workspaces"][number]["additions"];
}>;

// Jump over repeats. For a partially covered report, stop at the first included answer on each card.
function readPracticeGroups(
  index: IDBIndex,
  scope: ReviewModeScope,
  through: number | null,
): Promise<ReadonlyArray<Readonly<{ key: string; latest: string; included: boolean }>>> {
  const prefix = [scope.ownerKey, scope.workspaceId];
  return new Promise((resolve, reject) => {
    const groups: Array<{ key: string; latest: string; included: boolean }> = [];
    const range = IDBKeyRange.bound(prefix, [...prefix, []]);
    const request = through === null ? index.openKeyCursor(range, "prev") : index.openCursor(range, "prev");
    request.onerror = () => reject(describeIndexedDbError("IndexedDB practice grouping failed", request.error));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) {
        resolve(groups);
        return;
      }
      const [, , key, latest] = cursor.key as Array<string>;
      if (groups.at(-1)?.key !== key) groups.push({ key, latest, included: false });
      if (through !== null) {
        const { practiceSequenceId } = (cursor as IDBCursorWithValue).value as StoredPracticeAnswer;
        if (practiceSequenceId === null || practiceSequenceId > through) {
          cursor.continue();
          return;
        }
        groups[groups.length - 1].included = true;
      }
      cursor.continue([...prefix, key]);
    };
  });
}

async function readPracticePeriod(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  period: ProgressSeriesInput,
  through: number | null,
): Promise<PracticeCounts> {
  const cards = new Map<string, ProgressPracticeCardEntry>();
  const includedCards = new Set<string>();
  let after: StoredPracticeAnswer | null = null;
  let answerCount = 0;
  let includedAnswers = 0;
  while (true) {
    const page: ReadonlyArray<StoredPracticeAnswer> = await readReviewRequest(
      requestPracticeAnswersByDate(transaction, scope, period.from, period.to, after, practicePageSize),
      "IndexedDB practice period read failed",
    );
    for (const { workspaceId, cardId, answeredAtClient, practiceSequenceId } of page) {
      if (through !== null && practiceSequenceId !== null && practiceSequenceId <= through) {
        includedAnswers += 1;
        includedCards.add(cardId);
      }
      const previous = cards.get(cardId);
      cards.set(cardId, {
        workspaceId, cardId,
        answerCount: (previous?.answerCount ?? 0) + 1,
        latest: previous !== undefined && previous.latest > answeredAtClient ? previous.latest : answeredAtClient,
      });
    }
    answerCount += page.length;
    if (page.length < practicePageSize) break;
    after = page[page.length - 1];
  }
  return {
    answerCount,
    cards: [...cards.values()],
    additions: through === null ? null : {
      afterSequenceId: through, answerCount: answerCount - includedAnswers, distinctCardCount: cards.size - includedCards.size,
    },
  };
}

async function readPracticeLifetime(
  store: IDBObjectStore,
  scope: ReviewModeScope,
  through: number | null,
): Promise<PracticeCounts> {
  const prefix = [scope.ownerKey, scope.workspaceId];
  const [answerCount, includedAnswers] = await Promise.all([
    readReviewRequest(store.count(IDBKeyRange.bound(prefix, [...prefix, []])), "IndexedDB practice count failed"),
    through === null || through === 0 ? 0 : readReviewRequest(
      store.index(practiceSequenceIndex).count(IDBKeyRange.bound(prefix, [...prefix, through])),
      "IndexedDB practice report count failed",
    ),
  ]);
  const needsCardOverlap = includedAnswers > 0 && includedAnswers < answerCount;
  const groups = await readPracticeGroups(store.index(practiceCardIndex), scope, needsCardOverlap ? through : null);
  return {
    answerCount,
    cards: groups.map(({ key, latest }) => ({ workspaceId: scope.workspaceId, cardId: key, latest, answerCount: null })),
    additions: through === null ? null : {
      afterSequenceId: through,
      answerCount: answerCount - includedAnswers,
      distinctCardCount: answerCount === includedAnswers ? 0 : groups.filter((group) => !group.included).length,
    },
  };
}

async function readPracticeCard(
  transaction: IDBTransaction,
  owner: ProgressPracticeOwner,
  entry: ProgressPracticeCardEntry,
): Promise<ProgressPracticeCard> {
  const { workspaceId, cardId } = entry;
  const prefix = [reviewModeScope(workspaceId, owner).ownerKey, workspaceId, cardId];
  const [card, answerCount] = await Promise.all([
    readReviewRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), "IndexedDB practice card read failed"),
    entry.answerCount ?? readReviewRequest(
      transaction.objectStore("practiceAnswers").index(practiceCardIndex).count(IDBKeyRange.bound(prefix, [...prefix, []])),
      "IndexedDB practice card count failed",
    ),
  ]);
  return {
    workspaceId, cardId, answerCount,
    frontText: card?.deletedAt === null ? card.frontText.slice(0, 120) : null,
  };
}

type PracticeOwnerInput = Omit<ProgressPracticeOwner, "canonicalAccountId"> & Readonly<{ canonicalAccountId?: string }>;

async function readPracticeOwner(transaction: IDBTransaction, expected: PracticeOwnerInput): Promise<ProgressPracticeOwner> {
  const record: (CloudSettingsRecord & { canonicalAccountId?: string }) | undefined = await readReviewRequest(
    requestReviewSettings(transaction), "IndexedDB practice owner read failed",
  );
  const canonicalAccountId = record?.canonicalAccountId ?? expected.userId;
  if (record?.settings.linkedUserId !== expected.userId || record.settings.installationId !== expected.installationId
    || (expected.canonicalAccountId !== undefined && expected.canonicalAccountId !== canonicalAccountId)) {
    throw new SyncCacheOwnerChangedError("Local practice history ownership changed. Reload the page.");
  }
  return { ...expected, canonicalAccountId };
}

export async function loadLocalPracticeCardPage(
  progress: LocalPracticeProgress,
  offset: number,
): Promise<ReadonlyArray<ProgressPracticeCard>> {
  return closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(["meta", "practiceAnswers", "cards"], "readonly");
    const owner = await readPracticeOwner(transaction, progress.owner);
    return Promise.all(progress.cards.slice(offset, offset + practiceDetailPageSize).map((entry) =>
      readPracticeCard(transaction, owner, entry)));
  });
}

export async function loadLocalPracticeProgress(
  workspaceIds: ReadonlyArray<string>,
  expected: PracticeOwnerInput,
  period: ProgressSeriesInput | null,
  reports?: Readonly<{
    lifetime: ReadonlyArray<ProgressPracticeHistoryWatermark> | undefined;
    period: ReadonlyArray<ProgressPracticeHistoryWatermark> | undefined;
  }>,
): Promise<Readonly<{
  lifetime: LocalPracticeProgress;
  period: LocalPracticeProgress | null;
  reportedDates: ReadonlyArray<string>;
}>> {
  return closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(["meta", "practiceAnswers"], "readonly");
    const owner = await readPracticeOwner(transaction, expected);
    const store = transaction.objectStore("practiceAnswers");
    const results = await Promise.all(workspaceIds.map(async (workspaceId) => {
      const scope = reviewModeScope(workspaceId, owner);
      const checkpoint = await readReviewRequest(
        requestPracticeHistoryCheckpoint(transaction, scope), "IndexedDB practice checkpoint read failed",
      );
      const current = (checkpoint?.canonicalAccountId ?? owner.userId) === owner.canonicalAccountId;
      const practiceSequenceId = current ? checkpoint?.lastAppliedPracticeSequenceId ?? 0 : 0;
      // Once the cursor covers a report, every UUID in its prefix has a sequence in this store.
      function coveredThrough(watermarks: ReadonlyArray<ProgressPracticeHistoryWatermark> | undefined): number | null {
        const required = watermarks?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId;
        return required !== undefined && practiceSequenceId >= required ? required : null;
      }
      const through = coveredThrough(reports?.lifetime);
      const [days, lifetime, range] = await Promise.all([
        readPracticeGroups(store.index(practiceDateIndex), scope, through === 0 ? null : through),
        period === null ? null : readPracticeLifetime(store, scope, through),
        period === null ? null : readPracticePeriod(transaction, scope, period, coveredThrough(reports?.period)),
      ]);
      return {
        lifetime,
        range,
        days,
        checkpoint: {
          workspaceId,
          practiceSequenceId,
          hydrated: checkpoint === undefined ? null : current && checkpoint.hasHydratedPracticeHistory,
        },
      };
    }));
    const days = results.flatMap((result) => result.days);
    const activeDates = [...new Set(days.map((day) => day.key))].sort();
    const reportedDates = [...new Set(days.filter((day) => day.included).map((day) => day.key))].sort();
    function collect(key: "lifetime" | "range"): LocalPracticeProgress {
      const workspaces = results.map((result) => ({ ...result.checkpoint, additions: result[key]?.additions ?? null }));
      const cards = results.flatMap((result) => result[key]?.cards ?? []).sort((a, b) => b.latest.localeCompare(a.latest));
      const totals = period === null ? null : {
        answerCount: results.reduce((sum, result) => sum + (result[key]?.answerCount ?? 0), 0),
        distinctCardCount: cards.length,
      };
      const revision = JSON.stringify([owner, workspaces, activeDates, reportedDates, totals]);
      return { owner, revision, activeDates, totals, cards, workspaces };
    }
    return { lifetime: collect("lifetime"), period: period === null ? null : collect("range"), reportedDates };
  });
}

export function mapReviewedAtClientToLocalDate(reviewedAtClient: string, timeZone: string): string {
  const reviewedAt = new Date(reviewedAtClient);

  if (Number.isNaN(reviewedAt.getTime())) {
    throw new Error(`Invalid reviewedAtClient timestamp: ${reviewedAtClient}`);
  }

  return formatDateAsLocalDate(reviewedAt, timeZone);
}

function isDateWithinRange(date: string, input: ProgressSeriesInput): boolean {
  return date >= input.from && date <= input.to;
}

function isPendingReviewEventOperation(
  operation: SyncPushOperation,
): operation is Extract<SyncPushOperation, Readonly<{ entityType: "review_event" }>> {
  return operation.entityType === "review_event" && operation.action === "append";
}

function createEmptyProgressSummary(): ProgressSummary {
  return {
    currentStreakDays: 0,
    longestStreakDays: 0,
    hasReviewedToday: false,
    lastReviewedOn: null,
    activeReviewDays: 0,
    streakFreeze: createDefaultStreakFreeze(),
  };
}

function createEmptyDailyReviewPoint(date: string): DailyReviewPoint {
  return {
    date,
    reviewCount: 0,
    againCount: 0,
    hardCount: 0,
    goodCount: 0,
    easyCount: 0,
  };
}

export function createEmptyProgressDailyCountRecord(
  workspaceId: string,
  localDate: string,
): ProgressDailyCountRecord {
  return {
    workspaceId,
    localDate,
    reviewCount: 0,
    againCount: 0,
    hardCount: 0,
    goodCount: 0,
    easyCount: 0,
  };
}

function addReviewRatingToDailyReviewPoint(
  dailyReviewPoint: DailyReviewPoint,
  rating: ReviewRating,
): DailyReviewPoint {
  if (rating === 0) {
    return {
      ...dailyReviewPoint,
      reviewCount: dailyReviewPoint.reviewCount + 1,
      againCount: dailyReviewPoint.againCount + 1,
    };
  }

  if (rating === 1) {
    return {
      ...dailyReviewPoint,
      reviewCount: dailyReviewPoint.reviewCount + 1,
      hardCount: dailyReviewPoint.hardCount + 1,
    };
  }

  if (rating === 2) {
    return {
      ...dailyReviewPoint,
      reviewCount: dailyReviewPoint.reviewCount + 1,
      goodCount: dailyReviewPoint.goodCount + 1,
    };
  }

  if (rating === 3) {
    return {
      ...dailyReviewPoint,
      reviewCount: dailyReviewPoint.reviewCount + 1,
      easyCount: dailyReviewPoint.easyCount + 1,
    };
  }

  throw new Error(`Invalid review rating for progress aggregation: ${String(rating)}`);
}

export function addReviewRatingToProgressDailyCountRecord(
  progressDailyCount: ProgressDailyCountRecord,
  rating: ReviewRating,
): ProgressDailyCountRecord {
  const dailyReviewPoint = addReviewRatingToDailyReviewPoint({
    date: progressDailyCount.localDate,
    reviewCount: progressDailyCount.reviewCount,
    againCount: progressDailyCount.againCount,
    hardCount: progressDailyCount.hardCount,
    goodCount: progressDailyCount.goodCount,
    easyCount: progressDailyCount.easyCount,
  }, rating);

  return {
    workspaceId: progressDailyCount.workspaceId,
    localDate: progressDailyCount.localDate,
    reviewCount: dailyReviewPoint.reviewCount,
    againCount: dailyReviewPoint.againCount,
    hardCount: dailyReviewPoint.hardCount,
    goodCount: dailyReviewPoint.goodCount,
    easyCount: dailyReviewPoint.easyCount,
  };
}

function buildProgressActiveDates(
  dailyReviewCounts: ReadonlyMap<string, DailyReviewPoint>,
): ReadonlyArray<string> {
  return [...dailyReviewCounts.entries()]
    .filter(([, dailyReviewPoint]) => dailyReviewPoint.reviewCount > 0)
    .map(([date]) => date)
    .sort((leftDate, rightDate) => leftDate.localeCompare(rightDate));
}

function buildProgressSummary(
  today: string,
  dailyReviewCounts: ReadonlyMap<string, DailyReviewPoint>,
): ProgressSummary {
  const reviewDates = buildProgressActiveDates(dailyReviewCounts);

  if (reviewDates.length === 0) {
    return createEmptyProgressSummary();
  }

  const reviewDateSet = new Set(reviewDates);
  const streakFreezeEvaluation = evaluateProgressStreakFreeze(reviewDates, today);
  const hasReviewedToday = reviewDateSet.has(today);

  return {
    currentStreakDays: streakFreezeEvaluation.currentStreakDays,
    longestStreakDays: streakFreezeEvaluation.longestStreakDays,
    hasReviewedToday,
    lastReviewedOn: reviewDates.at(-1) ?? null,
    activeReviewDays: reviewDates.length,
    streakFreeze: streakFreezeEvaluation.streakFreeze,
  };
}

function buildProgressCacheState(
  timeZone: string,
  needsRebuild: boolean,
): ProgressCacheStateRecord {
  return {
    key: "progress_cache_state",
    timeZone,
    needsRebuild,
    updatedAt: new Date().toISOString(),
  };
}

function aggregateReviewEventsByWorkspaceAndLocalDate(
  reviewEvents: ReadonlyArray<ReviewEvent>,
  timeZone: string,
): ReadonlyArray<ProgressDailyCountRecord> {
  const counts = new Map<string, ProgressDailyCountRecord>();

  for (const reviewEvent of reviewEvents) {
    const localDate = mapReviewedAtClientToLocalDate(
      reviewEvent.reviewedAtClient,
      reviewEvent.reviewedTimeZone ?? timeZone,
    );
    const countKey = `${reviewEvent.workspaceId}::${localDate}`;
    const currentCount = counts.get(countKey) ?? createEmptyProgressDailyCountRecord(
      reviewEvent.workspaceId,
      localDate,
    );
    counts.set(countKey, addReviewRatingToProgressDailyCountRecord(currentCount, reviewEvent.rating));
  }

  return [...counts.entries()]
    .map(([countKey, progressDailyCount]): ProgressDailyCountRecord => {
      const separatorIndex = countKey.indexOf("::");

      if (separatorIndex === -1) {
        throw new Error(`Invalid progress aggregate key: ${countKey}`);
      }

      return progressDailyCount;
    })
    .sort((leftRecord, rightRecord) => {
      const workspaceDifference = leftRecord.workspaceId.localeCompare(rightRecord.workspaceId);
      if (workspaceDifference !== 0) {
        return workspaceDifference;
      }

      return leftRecord.localDate.localeCompare(rightRecord.localDate);
    });
}

export async function loadProgressCacheState(database: IDBDatabase): Promise<ProgressCacheStateRecord | null> {
  return (await getFromStore<ProgressCacheStateRecord>(database, "meta", progressCacheStateKey)) ?? null;
}

async function ensureLocalProgressCacheReady(
  database: IDBDatabase,
  timeZone: string,
): Promise<void> {
  const cacheState = await loadProgressCacheState(database);

  if (cacheState !== null && cacheState.timeZone === timeZone && cacheState.needsRebuild === false) {
    return;
  }

  const reviewEvents = await getAllFromStore<ReviewEvent>(database, "reviewEvents");
  const progressDailyCounts = aggregateReviewEventsByWorkspaceAndLocalDate(reviewEvents, timeZone);

  await runReadwrite(database, ["progressDailyCounts", "meta"], (transaction) => {
    const progressDailyCountsStore = transaction.objectStore("progressDailyCounts");
    progressDailyCountsStore.clear();

    for (const progressDailyCount of progressDailyCounts) {
      progressDailyCountsStore.put(progressDailyCount);
    }

    transaction.objectStore("meta").put(buildProgressCacheState(timeZone, false));
    return null;
  });
}

function buildMergedDailyReviewMap(
  progressDailyCounts: ReadonlyArray<ProgressDailyCountRecord>,
): Map<string, DailyReviewPoint> {
  const counts = new Map<string, DailyReviewPoint>();

  for (const progressDailyCount of progressDailyCounts) {
    const currentCount = counts.get(progressDailyCount.localDate) ?? createEmptyDailyReviewPoint(progressDailyCount.localDate);
    counts.set(progressDailyCount.localDate, {
      date: progressDailyCount.localDate,
      reviewCount: currentCount.reviewCount + progressDailyCount.reviewCount,
      againCount: currentCount.againCount + progressDailyCount.againCount,
      hardCount: currentCount.hardCount + progressDailyCount.hardCount,
      goodCount: currentCount.goodCount + progressDailyCount.goodCount,
      easyCount: currentCount.easyCount + progressDailyCount.easyCount,
    });
  }

  return counts;
}

async function loadWorkspaceProgressDailyCounts(
  database: IDBDatabase,
  workspaceId: string,
  range: Readonly<{ from: string; to: string }> | null,
): Promise<ReadonlyArray<ProgressDailyCountRecord>> {
  const keyRange = range === null
    ? IDBKeyRange.bound([workspaceId, ""], [workspaceId, progressRecordKeyHighValue])
    : IDBKeyRange.bound([workspaceId, range.from], [workspaceId, range.to]);

  return runReadonly(
    database,
    "progressDailyCounts",
    (store) => store.getAll(keyRange),
  ) as Promise<ReadonlyArray<ProgressDailyCountRecord>>;
}

export async function loadLocalProgressSummary(
  workspaceIds: ReadonlyArray<string>,
  input: ProgressSummaryInput,
): Promise<ProgressSummary> {
  if (workspaceIds.length === 0) {
    return createEmptyProgressSummary();
  }

  return closeDatabaseAfter(async (database) => {
    await ensureLocalProgressCacheReady(database, input.timeZone);
    const progressDailyCounts = (
      await Promise.all(
        workspaceIds.map((workspaceId) => loadWorkspaceProgressDailyCounts(database, workspaceId, null)),
      )
    ).flat();

    return buildProgressSummary(input.today, buildMergedDailyReviewMap(progressDailyCounts));
  });
}

export async function loadLocalProgressActiveDates(
  workspaceIds: ReadonlyArray<string>,
  timeZone: string,
): Promise<ReadonlyArray<string>> {
  if (workspaceIds.length === 0) {
    return [];
  }

  return closeDatabaseAfter(async (database) => {
    await ensureLocalProgressCacheReady(database, timeZone);
    const progressDailyCounts = (
      await Promise.all(
        workspaceIds.map((workspaceId) => loadWorkspaceProgressDailyCounts(database, workspaceId, null)),
      )
    ).flat();

    return buildProgressActiveDates(buildMergedDailyReviewMap(progressDailyCounts));
  });
}

export async function loadLocalProgressDailyReviews(
  workspaceIds: ReadonlyArray<string>,
  input: ProgressSeriesInput,
): Promise<ReadonlyArray<DailyReviewPoint>> {
  if (workspaceIds.length === 0) {
    return [];
  }

  return closeDatabaseAfter(async (database) => {
    await ensureLocalProgressCacheReady(database, input.timeZone);
    const progressDailyCounts = (
      await Promise.all(
        workspaceIds.map((workspaceId) => loadWorkspaceProgressDailyCounts(database, workspaceId, input)),
      )
    ).flat();
    const mergedDailyReviewMap = buildMergedDailyReviewMap(progressDailyCounts);

    return [...mergedDailyReviewMap.entries()]
      .filter(([date]) => isDateWithinRange(date, input))
      .map(([, dailyReviewPoint]): DailyReviewPoint => dailyReviewPoint)
      .sort((leftDay, rightDay) => leftDay.date.localeCompare(rightDay.date));
  });
}

async function loadPendingProgressReviewCounts(
  workspaceIds: ReadonlyArray<string>,
  timeZone: string,
): Promise<ReadonlyMap<string, DailyReviewPoint>> {
  const outboxRecords = await listOutboxRecordsForWorkspaces(workspaceIds);
  const counts = new Map<string, DailyReviewPoint>();

  for (const outboxRecord of outboxRecords) {
    if (isPendingReviewEventOperation(outboxRecord.operation) === false) {
      continue;
    }

    const payload = outboxRecord.operation.payload;
    const localDate = mapReviewedAtClientToLocalDate(
      payload.reviewedAtClient,
      payload.reviewedTimeZone ?? timeZone,
    );

    const currentCount = counts.get(localDate) ?? createEmptyDailyReviewPoint(localDate);
    counts.set(localDate, addReviewRatingToDailyReviewPoint(currentCount, payload.rating));
  }

  return counts;
}

export async function loadPendingProgressActiveDates(
  workspaceIds: ReadonlyArray<string>,
  timeZone: string,
): Promise<ReadonlyArray<string>> {
  return buildProgressActiveDates(await loadPendingProgressReviewCounts(workspaceIds, timeZone));
}

export async function loadPendingProgressDailyReviews(
  workspaceIds: ReadonlyArray<string>,
  input: ProgressSeriesInput,
): Promise<ReadonlyArray<DailyReviewPoint>> {
  const counts = await loadPendingProgressReviewCounts(workspaceIds, input.timeZone);
  return [...counts.values()]
    .filter((point) => isDateWithinRange(point.date, input))
    .sort((leftDay, rightDay) => leftDay.date.localeCompare(rightDay.date));
}

const millisecondsPerHour = 3_600_000;

function parseReviewedAtClientTimestamp(reviewedAtClient: string): number {
  const reviewedAtTimestamp = new Date(reviewedAtClient).getTime();

  if (Number.isNaN(reviewedAtTimestamp)) {
    throw new Error(`Invalid reviewedAtClient timestamp: ${reviewedAtClient}`);
  }

  return reviewedAtTimestamp;
}

function createEmptyLeaderboardViewerCounts(): Record<ProgressLeaderboardWindowKey, number> {
  return {
    last_24_hours: 0,
    last_3_days: 0,
    last_7_days: 0,
    last_30_days: 0,
    all_time: 0,
  };
}

function addQualifiedReviewToViewerCounts(
  viewerCounts: Record<ProgressLeaderboardWindowKey, number>,
  reviewedAtClient: string,
  nowTimestamp: number,
): void {
  const reviewedAtTimestamp = parseReviewedAtClientTimestamp(reviewedAtClient);

  if (reviewedAtTimestamp > nowTimestamp) {
    return;
  }

  for (const windowKey of progressLeaderboardWindowKeys) {
    const lowerBoundHours = progressLeaderboardWindowLowerBoundHours[windowKey];

    if (lowerBoundHours === null || reviewedAtTimestamp > nowTimestamp - lowerBoundHours * millisecondsPerHour) {
      viewerCounts[windowKey] += 1;
    }
  }
}

async function loadWorkspaceReviewEvents(
  database: IDBDatabase,
  workspaceId: string,
): Promise<ReadonlyArray<ReviewEvent>> {
  const keyRange = IDBKeyRange.bound([workspaceId, ""], [workspaceId, progressRecordKeyHighValue]);

  return runReadonly(
    database,
    "reviewEvents",
    (store) => store.getAll(keyRange),
  ) as Promise<ReadonlyArray<ReviewEvent>>;
}

const reviewEventsTimeIndexName = "workspaceId_reviewedAtClient_reviewEventId";

// `reviewedAtClient` is stored as `Date.toISOString()` output, so key order is time order.
export async function countLocalReviewEventsReviewedBetween(
  workspaceIds: ReadonlyArray<string>,
  fromReviewedAtClient: string,
  toReviewedAtClientExclusive: string,
): Promise<number> {
  if (workspaceIds.length === 0) {
    return 0;
  }

  return closeDatabaseAfter(async (database) => {
    const workspaceCounts = await Promise.all(workspaceIds.map((workspaceId) => runReadonly(
      database,
      "reviewEvents",
      (store) => store.index(reviewEventsTimeIndexName).count(IDBKeyRange.bound(
        [workspaceId, fromReviewedAtClient],
        [workspaceId, toReviewedAtClientExclusive],
        false,
        true,
      )),
    )));

    return workspaceCounts.reduce((total, workspaceCount) => total + workspaceCount, 0);
  });
}

function loadWorkspacesRecentReviewDays(
  database: IDBDatabase,
  workspaceIds: ReadonlyArray<string>,
  mapReviewEventToDay: (reviewEvent: ReviewEvent) => string,
  dayLimit: number,
): Promise<ReadonlySet<string>> {
  return new Promise((resolve, reject) => {
    const reviewDays = new Set<string>();
    let mappingError: Error | null = null;
    const transaction = database.transaction("reviewEvents", "readonly");
    const timeIndex = transaction.objectStore("reviewEvents").index(reviewEventsTimeIndexName);

    transaction.oncomplete = () => {
      resolve(reviewDays);
    };
    transaction.onabort = () => {
      reject(mappingError ?? describeIndexedDbError("IndexedDB recent review days read failed", transaction.error));
    };

    for (const workspaceId of workspaceIds) {
      const workspaceDays = new Set<string>();
      const request = timeIndex.openCursor(
        IDBKeyRange.bound([workspaceId, ""], [workspaceId, progressRecordKeyHighValue]),
        "prev",
      );
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor === null) {
          return;
        }

        let reviewDay: string;
        try {
          reviewDay = mapReviewEventToDay(cursor.value as ReviewEvent);
        } catch (error: unknown) {
          mappingError = error instanceof Error ? error : new Error(String(error));
          transaction.abort();
          return;
        }

        workspaceDays.add(reviewDay);
        reviewDays.add(reviewDay);
        if (workspaceDays.size < dayLimit) {
          cursor.continue();
        }
      };
    }
  });
}

/**
 * Walks each workspace's review events newest first and stops once that workspace has yielded
 * `dayLimit` distinct days; returns the union of those days across workspaces.
 */
export async function loadLocalRecentReviewDays(
  workspaceIds: ReadonlyArray<string>,
  mapReviewEventToDay: (reviewEvent: ReviewEvent) => string,
  dayLimit: number,
): Promise<ReadonlySet<string>> {
  if (workspaceIds.length === 0 || dayLimit === 0) {
    return new Set();
  }

  return closeDatabaseAfter((database) => loadWorkspacesRecentReviewDays(
    database,
    workspaceIds,
    mapReviewEventToDay,
    dayLimit,
  ));
}

/**
 * Counts the viewer's local qualified reviews (rating !== 0, Again excluded) per
 * leaderboard window using rolling `(now - lowerBoundHours, now]` bounds on
 * `reviewedAtClient`, mirroring apps/backend/src/community/leaderboard/progress/leaderboardWindows.ts.
 * Pending outbox review events are deduplicated against the local review event
 * store by `(workspaceId, reviewEventId)` because review submission writes both.
 */
export async function loadLocalLeaderboardViewerCounts(
  workspaceIds: ReadonlyArray<string>,
  now: Date,
): Promise<ProgressLeaderboardLocalViewerCounts> {
  const viewerCounts = createEmptyLeaderboardViewerCounts();

  if (workspaceIds.length === 0) {
    return viewerCounts;
  }

  const nowTimestamp = now.getTime();
  const storedQualifiedEventKeys = new Set<string>();

  await closeDatabaseAfter(async (database) => {
    const reviewEvents = (
      await Promise.all(
        workspaceIds.map((workspaceId) => loadWorkspaceReviewEvents(database, workspaceId)),
      )
    ).flat();

    for (const reviewEvent of reviewEvents) {
      if (reviewEvent.rating === 0) {
        continue;
      }

      storedQualifiedEventKeys.add(`${reviewEvent.workspaceId}::${reviewEvent.reviewEventId}`);
      addQualifiedReviewToViewerCounts(viewerCounts, reviewEvent.reviewedAtClient, nowTimestamp);
    }

    return null;
  });

  const outboxRecords = await listOutboxRecordsForWorkspaces(workspaceIds);

  for (const outboxRecord of outboxRecords) {
    if (isPendingReviewEventOperation(outboxRecord.operation) === false) {
      continue;
    }

    const pendingPayload = outboxRecord.operation.payload;
    if (pendingPayload.rating === 0) {
      continue;
    }

    if (storedQualifiedEventKeys.has(`${outboxRecord.workspaceId}::${pendingPayload.reviewEventId}`)) {
      continue;
    }

    addQualifiedReviewToViewerCounts(viewerCounts, pendingPayload.reviewedAtClient, nowTimestamp);
  }

  return viewerCounts;
}

export async function hasPendingProgressReviewEvents(
  workspaceIds: ReadonlyArray<string>,
): Promise<boolean> {
  if (workspaceIds.length === 0) {
    return false;
  }

  const outboxRecords = await listOutboxRecordsForWorkspaces(workspaceIds);
  return outboxRecords.some((outboxRecord) => isPendingReviewEventOperation(outboxRecord.operation));
}

export function markProgressCacheDirtyInTransaction(
  transaction: IDBTransaction,
  progressCacheTimeZone: string | null,
): void {
  if (progressCacheTimeZone === null) {
    return;
  }

  transaction.objectStore("meta").put(buildProgressCacheState(progressCacheTimeZone, true));
}
