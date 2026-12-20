import type {
  DailyReviewPoint,
  LeaderboardGeneration,
  LocalPracticeProgress,
  PersonalProgressReview,
  ProgressCancellationCoverage,
  ProgressCancellationState,
  ProgressLeaderboardLocalViewerCounts,
  ProgressLeaderboardWindowKey,
  ProgressPracticeCard,
  ProgressPracticeCardEntry,
  ProgressPracticeHistoryWatermark,
  ProgressPracticeOwner,
  ProgressSeriesInput,
  ProgressSummary,
  ProgressSummaryInput,
  ReviewEvent,
} from "../../types";
import {
  leaderboardGenerationKey,
  progressLeaderboardWindowKeys,
  progressLeaderboardWindowLowerBoundHours,
} from "../../types";
import type { StudyStackEntry } from "../../types/studyActions";
import type {
  CloudSettingsRecord,
  ProgressCacheStateRecord,
  ProgressDailyCountRecord,
  ReviewModeScope,
  StoredPracticeAnswer,
  StoredProgressReview,
  WorkspaceSyncStateRecord,
} from "../core/database";
import {
  closeDatabaseAfter,
  describeIndexedDbError,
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
import { readReviewRequest, requestReviewSettings, reviewScopeForSettings } from "../reviews/reviewSchedule";
import { isPendingOutboxRecord, requestWorkspaceOutboxRecords } from "../sync/outbox";
import { SyncCacheOwnerChangedError } from "../sync/cloudSettings";
import { progressCacheStateKey } from "../core/databaseSchema";
import { requestStudyCancellation, requestStudyCancellations, requestStudyState, type StoredCancellation } from "../reviews/studyState";
import {
  cancelledIds, minimumReviewSequence, personalReviews, readLeaderboardReviews, readPendingReviews,
  readProgressReview, saveLeaderboardExclusions, type LeaderboardEvidence,
} from "./effectiveHistory";
import { adjustRating, emptyDailyCount, mapReviewedAtClientToLocalDate } from "./dailyCounts";
import { possibleReviewDates, shiftLocalDate } from "../../progress/progressDates";
import {
  createDefaultStreakFreeze,
  evaluateProgressStreakFreeze,
} from "../../progress/streakFreeze";

const progressRecordKeyHighValue = "\uffff";
export const practiceDetailPageSize = 10;
const practicePageSize = 256;
const practiceCardIndex = "ownerKey_workspaceId_cardId_answeredAtClient_attemptId";
const practiceDateIndex = "ownerKey_workspaceId_localDate_answeredAtClient_attemptId";

const practiceSequenceIndex = "ownerKey_workspaceId_practiceSequenceId";

type PracticeWorkspace = LocalPracticeProgress["workspaces"][number];
type PracticeWindow = Pick<ProgressSeriesInput, "from" | "to">;
type PracticeOverlap = Readonly<{ from?: string; to: string }>;
type PracticeCounts = Readonly<{
  answerCount: number;
  cards: ReadonlyArray<ProgressPracticeCardEntry>;
  reportPrefix?: PracticeWorkspace["reportPrefix"];
  dateOverlap: number;
}>;

// A badge also needs one witness outside the Undo stack before skipping the rest of a day.
function readPracticeGroups(
  index: IDBIndex,
  scope: ReviewModeScope,
  through: number | null,
  cancelled: ReadonlySet<string>,
  undoable?: ReadonlySet<string>,
): Promise<ReadonlyArray<Readonly<{ key: string; timestamp: string; included: boolean; outsideStack: boolean }>>> {
  const prefix = [scope.ownerKey, scope.workspaceId];
  return new Promise((resolve, reject) => {
    const groups: Array<{ key: string; timestamp: string; included: boolean; outsideStack: boolean }> = [];
    const range = IDBKeyRange.bound(prefix, [...prefix, []]);
    const direction = index.name === practiceDateIndex ? "next" : "prev";
    const request = through === null ? index.openKeyCursor(range, direction) : index.openCursor(range, direction);
    request.onerror = () => reject(describeIndexedDbError("IndexedDB practice grouping failed", request.error));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor === null) {
        resolve(groups);
        return;
      }
      const [, , key, timestamp, attemptId] = cursor.key as Array<string>;
      if (cancelled.has(attemptId)) {
        cursor.continue();
        return;
      }
      if (groups.at(-1)?.key !== key) groups.push({ key, timestamp, included: false, outsideStack: false });
      const group = groups[groups.length - 1];
      if (!undoable?.has(attemptId)) group.outsideStack = true;
      if (through !== null) {
        const { practiceSequenceId } = (cursor as IDBCursorWithValue).value as StoredPracticeAnswer;
        if (practiceSequenceId !== null && practiceSequenceId <= through) group.included = true;
      }
      if (!group.outsideStack || (through !== null && !group.included)) return cursor.continue();
      cursor.continue(direction === "next" ? [...prefix, key, []] : [...prefix, key]);
    };
  });
}

async function readPracticePeriod(
  transaction: IDBTransaction,
  scope: ReviewModeScope,
  period: ProgressSeriesInput,
  series: PracticeWindow,
  through: number | null,
  cancelled: ReadonlySet<string>,
): Promise<PracticeCounts> {
  const cards = new Map<string, ProgressPracticeCardEntry>();
  const includedCards = new Set<string>();
  let after: StoredPracticeAnswer | null = null;
  let answerCount = 0;
  let includedAnswers = 0;
  let dateOverlap = 0;
  // Include expired report days for lifetime overlap, without adding them to the current card list.
  const from = series.from < period.from ? series.from : period.from;
  while (true) {
    const page: ReadonlyArray<StoredPracticeAnswer> = await readReviewRequest(
      requestPracticeAnswersByDate(transaction, scope, from, period.to, after, practicePageSize),
      "IndexedDB practice period read failed",
    );
    for (const { workspaceId, cardId, answeredAtClient, practiceSequenceId, attemptId, localDate } of page) {
      if (cancelled.has(attemptId)) continue;
      if (isDateWithinRange(localDate, series)) {
        dateOverlap += 1;
        if (through !== null && practiceSequenceId !== null && practiceSequenceId <= through) {
          includedAnswers += 1;
          includedCards.add(cardId);
        }
      }
      if (localDate < period.from) continue;
      answerCount += 1;
      const previous = cards.get(cardId);
      cards.set(cardId, {
        workspaceId, cardId,
        answerCount: (previous?.answerCount ?? 0) + 1,
        latest: previous !== undefined && previous.latest > answeredAtClient ? previous.latest : answeredAtClient,
      });
    }
    if (page.length < practicePageSize) break;
    after = page[page.length - 1];
  }
  return {
    answerCount,
    cards: [...cards.values()],
    dateOverlap,
    reportPrefix: { answerCount: includedAnswers, cardIds: [...includedCards] },
  };
}

async function readPracticeLifetime(
  store: IDBObjectStore,
  scope: ReviewModeScope,
  summaryWindow: PracticeOverlap | null,
  through: number | null,
  cancelled: ReadonlySet<string>,
): Promise<PracticeCounts> {
  const prefix = [scope.ownerKey, scope.workspaceId];
  const [rawCount, reportedCount, overlapCount, removed] = await Promise.all([
    readReviewRequest(store.count(IDBKeyRange.bound(prefix, [...prefix, []])), "IndexedDB practice count failed"),
    through === null || through === 0 ? 0 : readReviewRequest(
      store.index(practiceSequenceIndex).count(IDBKeyRange.bound(prefix, [...prefix, through])),
      "IndexedDB practice report count failed",
    ),
    summaryWindow === null ? null : readReviewRequest(
      store.index(practiceDateIndex).count(IDBKeyRange.bound(
        summaryWindow.from ? [...prefix, summaryWindow.from] : prefix, [...prefix, summaryWindow.to, []],
      )),
      "IndexedDB practice date overlap count failed",
    ),
    Promise.all([...cancelled].map((id) => {
      const request: IDBRequest<StoredPracticeAnswer | undefined> = store.get([...prefix, id]);
      return readReviewRequest(request, "IndexedDB cancelled practice answer read failed");
    })),
  ]);
  let answerCount = rawCount;
  let includedAnswers = reportedCount;
  let dateOverlap = overlapCount ?? rawCount;
  for (const answer of removed) {
    if (!answer) continue;
    answerCount -= 1;
    if (summaryWindow === null || isDateWithinRange(answer.localDate, summaryWindow)) dateOverlap -= 1;
    if (through !== null && answer.practiceSequenceId !== null && answer.practiceSequenceId <= through) includedAnswers -= 1;
  }
  const needsCardOverlap = includedAnswers > 0 && includedAnswers < answerCount;
  const groups = await readPracticeGroups(store.index(practiceCardIndex), scope, needsCardOverlap ? through : null, cancelled);
  return {
    answerCount,
    cards: groups.map(({ key, timestamp }) => ({
      workspaceId: scope.workspaceId, cardId: key, latest: timestamp, answerCount: null,
    })),
    dateOverlap,
    reportPrefix: {
      answerCount: includedAnswers,
      cardIds: groups.filter((group) => group.included || answerCount === includedAnswers).map((group) => group.key),
    },
  };
}

async function readPracticeCard(
  transaction: IDBTransaction,
  owner: ProgressPracticeOwner,
  entry: ProgressPracticeCardEntry,
  cancelled: ReadonlySet<string>,
): Promise<ProgressPracticeCard> {
  const { workspaceId, cardId } = entry;
  const prefix = [reviewModeScope(workspaceId, owner).ownerKey, workspaceId, cardId];
  const index = transaction.objectStore("practiceAnswers").index(practiceCardIndex);
  const range = IDBKeyRange.bound(prefix, [...prefix, []]);
  async function countAnswers(): Promise<number> {
    if (cancelled.size === 0) return readReviewRequest(index.count(range), "IndexedDB practice card count failed");
    const keys = await readReviewRequest(index.getAllKeys(range), "IndexedDB practice card keys failed");
    return keys.filter((key) => !cancelled.has((key as [string, string, string])[2])).length;
  }
  const [card, answerCount] = await Promise.all([
    readReviewRequest(requestStoredCard(transaction.objectStore("cards"), workspaceId, cardId), "IndexedDB practice card read failed"),
    entry.answerCount ?? countAnswers(),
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
    const transaction = database.transaction(["meta", "practiceAnswers", "cards", "studyCancellations"], "readonly");
    const owner = await readPracticeOwner(transaction, progress.owner);
    const page = progress.cards.slice(offset, offset + practiceDetailPageSize);
    const workspaceIds = new Set(page.map((entry) => entry.workspaceId));
    const byWorkspace = new Map(await Promise.all([...workspaceIds].map(async (workspaceId) => {
      const scope = reviewModeScope(workspaceId, owner);
      const rows = await readReviewRequest(requestStudyCancellations(transaction, scope), "IndexedDB practice cancellations read failed");
      return [workspaceId, cancelledIds(rows, "practice_rating")] as const;
    })));
    return Promise.all(page.map((entry) => {
      const cancelled = byWorkspace.get(entry.workspaceId);
      if (!cancelled) throw new Error(`Missing Practice cancellation scope for workspace ${entry.workspaceId}`);
      return readPracticeCard(transaction, owner, entry, cancelled);
    }));
  });
}

export async function loadProgressOwner(expected: PracticeOwnerInput): Promise<ProgressPracticeOwner> {
  return closeDatabaseAfter((database) => readPracticeOwner(database.transaction("meta", "readonly"), expected));
}

async function cancelledRating(
  transaction: IDBTransaction,
  row: StoredCancellation,
  reviewSequenceId: number,
  practiceSequenceId: number,
  target: StudyStackEntry | undefined,
): Promise<ProgressCancellationState["changes"][number]> {
  const { workspaceId, ownerKey, actionId, sequenceId } = row;
  if (row.kind === "practice_rating") {
    const request: IDBRequest<StoredPracticeAnswer | undefined> = transaction.objectStore("practiceAnswers")
      .get([ownerKey, workspaceId, actionId]);
    const answer = await readReviewRequest(request, "IndexedDB cancelled practice date read failed");
    const tap = target?.payload.kind === "practice_rating" ? target.payload : undefined;
    return {
      mode: "practice", actionId, sequenceId, cardId: answer?.cardId ?? tap?.cardId ?? null,
      date: answer?.localDate ?? (target && tap ? mapReviewedAtClientToLocalDate(target.occurredAt, tap.timeZone) : null),
      rating: answer?.rating ?? tap?.rating ?? null,
      minimumAnswerSequenceId: answer?.practiceSequenceId ?? practiceSequenceId + 1,
    };
  }
  const event = await readProgressReview(transaction, workspaceId, actionId);
  const date = event && "reviewedAtClient" in event && event.reviewedTimeZone
    ? mapReviewedAtClientToLocalDate(event.reviewedAtClient, event.reviewedTimeZone) : event?.personal?.date ?? null;
  return {
    mode: "review", actionId, sequenceId, cardId: null, date, rating: event?.rating ?? null,
    minimumAnswerSequenceId: minimumReviewSequence(event, reviewSequenceId),
  };
}

function pendingPracticeCounts(
  answers: ReadonlyArray<StoredPracticeAnswer>,
  target: PracticeWindow | null,
  report: PracticeOverlap | null,
  history: PracticeCounts | null,
): PracticeCounts {
  const cards = new Map<string, ProgressPracticeCardEntry>();
  let dateOverlap = 0;
  let answerCount = 0;
  for (const { workspaceId, cardId, answeredAtClient, localDate } of answers) {
    if (!report || isDateWithinRange(localDate, report)) dateOverlap += 1;
    if (target && !isDateWithinRange(localDate, target)) continue;
    answerCount += 1;
    const previous = cards.get(cardId);
    cards.set(cardId, {
      workspaceId, cardId, answerCount: (previous?.answerCount ?? 0) + 1,
      latest: previous && previous.latest > answeredAtClient ? previous.latest : answeredAtClient,
    });
  }
  return {
    cards: [...cards.values()], answerCount, dateOverlap, reportPrefix: history?.reportPrefix,
  };
}

function practiceAdditions(
  target: PracticeCounts | null,
  report: PracticeCounts | null,
  through: number | null,
  behind: boolean,
): PracticeWorkspace["additions"] {
  if (!target || !report || through === null) return null;
  // While cancellation history lags, only pending answers are in the local totals.
  const prefix = behind ? undefined : report.reportPrefix;
  return {
    afterSequenceId: through,
    answerCount: Math.max(0, target.answerCount - (prefix?.answerCount ?? 0)),
    distinctCardCount: behind && through > 0 ? 0 : Math.max(0, target.cards.length - (prefix?.cardIds.length ?? 0)),
    dateDisjointAnswerCount: Math.max(0, target.answerCount - report.dateOverlap),
  };
}

export async function loadLocalPracticeProgress(
  workspaceIds: ReadonlyArray<string>,
  expected: PracticeOwnerInput,
  period: ProgressSeriesInput | null,
  reports?: Readonly<{
    badge?: Readonly<{ workspaceId: string; today: string }>;
    coverage?: ReadonlyArray<ProgressCancellationCoverage>;
    reviewPeriod?: ProgressSeriesInput;
    lifetime: ReadonlyArray<ProgressPracticeHistoryWatermark> | undefined;
    period: ReadonlyArray<ProgressPracticeHistoryWatermark> | undefined;
    series?: PracticeWindow;
    summaryWindow?: PracticeOverlap | null;
  }>,
): Promise<Readonly<{
  lifetime: LocalPracticeProgress;
  period: LocalPracticeProgress | null;
  badgeRatings: ReadonlyArray<ProgressCancellationState["changes"][number] & { readonly requiresReport: boolean }>;
  otherPracticeDates: ReadonlyArray<string>;
  reportedDates: ReadonlyArray<string>;
  reviewDates: ReadonlyArray<string>;
  practiceDays: ReadonlyArray<Readonly<{ date: string; occurredAt: number; behind: boolean }>>;
  reviews: ReadonlyArray<PersonalProgressReview>;
}>> {
  return closeDatabaseAfter(async (database) => {
    const transaction = database.transaction([
      "meta", "practiceAnswers", "reviewEvents", "studyCancellations", "studyState", "outbox", "workspaceSyncState",
    ], "readonly");
    const owner = await readPracticeOwner(transaction, expected);
    const store = transaction.objectStore("practiceAnswers");
    const results = await Promise.all(workspaceIds.map(async (workspaceId) => {
      const scope = reviewModeScope(workspaceId, owner);
      const sync: IDBRequest<WorkspaceSyncStateRecord | undefined> = transaction.objectStore("workspaceSyncState").get(workspaceId);
      const [checkpoint, cancellations, study, records, history] = await Promise.all([
        readReviewRequest(requestPracticeHistoryCheckpoint(transaction, scope), "IndexedDB practice checkpoint read failed"),
        readReviewRequest(requestStudyCancellations(transaction, scope), "IndexedDB progress cancellations read failed"),
        readReviewRequest(requestStudyState(transaction, scope), "IndexedDB progress study state read failed"),
        readReviewRequest(requestWorkspaceOutboxRecords(transaction.objectStore("outbox"), workspaceId),
          "IndexedDB pending progress read failed"),
        readReviewRequest(sync, "IndexedDB review history checkpoint read failed"),
      ]);
      const cancelled = cancelledIds(cancellations, "practice_rating");
      const ratings = cancellations.filter((row) => row.kind === "review_rating" || row.kind === "practice_rating");
      const cancelledReviews = cancelledIds(cancellations, "review_rating");
      const coverage = reports?.coverage?.find((row) => row.workspaceId === workspaceId);
      const behind = (coverage?.latest ?? 0) > (study?.cursor ?? 0);
      const current = (checkpoint?.canonicalAccountId ?? owner.userId) === owner.canonicalAccountId;
      const practiceSequenceId = current ? checkpoint?.lastAppliedPracticeSequenceId ?? 0 : 0;
      const pending = new Set<string>();
      if (behind) {
        // Practice has no dispatch marker. A missing echo proves a new grade only beyond the reported prefix.
        const required = Math.max(
          reports?.lifetime?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId ?? -1,
          reports?.period?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId ?? -1,
        );
        const creditPending = !reports?.badge || (required >= 0 && practiceSequenceId >= required);
        for (const record of records) {
          if (record.reviewModeOwnerKey !== scope.ownerKey || !isPendingOutboxRecord(record)) continue;
          if (record.operation.entityType === "practice_answer"
            || (creditPending && record.operation.entityType === "study_action" && record.operation.payload.kind === "practice_rating")) {
            pending.add(record.operation.entityId);
          }
        }
      }
      const pendingAnswers = behind ? await Promise.all([...pending].filter((id) => !cancelled.has(id)).map((id) => {
        const request: IDBRequest<StoredPracticeAnswer | undefined> = store.get([scope.ownerKey, workspaceId, id]);
        return readReviewRequest(request, "IndexedDB pending practice answer read failed");
      })).then((rows) => rows.filter((answer): answer is StoredPracticeAnswer => answer?.practiceSequenceId === null)) : null;
      const reviewSequenceId = history?.lastAppliedReviewSequenceId ?? 0;
      // A 24-hour Undo window can cross three calendar boundaries between UTC+14 and UTC−12.
      const oldest = workspaceId === reports?.badge?.workspaceId ? shiftLocalDate(reports.badge.today, -3) : null;
      const stack = oldest === null ? [] : study?.stack.filter(({ actionId, occurredAt, payload }) =>
        "rating" in payload && !cancelled.has(actionId) && !cancelledReviews.has(actionId)
        && mapReviewedAtClientToLocalDate(occurredAt, payload.timeZone) >= oldest) ?? [];
      const undoable = new Set(stack.map((entry) => entry.actionId));
      const { reviews, readSkipped } = await personalReviews(
        transaction, records, scope, cancelledReviews, reviewSequenceId, period, reports?.reviewPeriod ?? period, behind, undoable,
      );
      function coveredThrough(watermarks: ReadonlyArray<ProgressPracticeHistoryWatermark> | undefined): number | null {
        const required = watermarks?.find((row) => row.workspaceId === workspaceId)?.practiceSequenceId;
        return required === undefined ? null : Math.min(required, practiceSequenceId);
      }
      const through = coveredThrough(reports?.lifetime);
      const rangeThrough = coveredThrough(reports?.period);
      const summaryWindow = reports?.summaryWindow ?? null;
      const series = reports?.series ?? period;
      const gap = behind && coverage && coverage.oldest < coverage.latest;
      const targets = new Map<string, StudyStackEntry>();
      for (const record of records) {
        if (record.reviewModeOwnerKey === scope.ownerKey && record.operation.entityType === "study_undo" && record.studyEntry) {
          targets.set(record.studyEntry.actionId, record.studyEntry);
        }
      }
      const reportedThrough = coverage?.oldest ?? 0;
      const unsent = new Set(records.filter((record) => record.reviewModeOwnerKey === scope.ownerKey
        && record.operation.entityType === "study_action" && record.reviewDispatched === false
        && !record.studyAcknowledged && record.attemptCount === 0).map((record) => record.operationId));
      const unreported = ratings.filter((row) => row.sequenceId === 0 ? !unsent.has(row.actionId) : row.sequenceId > reportedThrough);
      // During a cursor gap the stack alone cannot prove that a rating still exists.
      const pendingRatings = stack.length && pendingAnswers ? new Set([
        ...reviews.filter((review) => review.unsubmitted).map((review) => review.actionId),
        ...pendingAnswers.map((answer) => answer.attemptId),
      ]) : null;
      const badgeStack = pendingRatings ? stack.filter(({ actionId }) => pendingRatings.has(actionId)
        || study?.confirmedActionIds?.includes(actionId) || study?.acknowledgedActionIds?.includes(actionId)) : stack;
      const [badgeRatings, changes, days, lifetime, range] = await Promise.all([
        Promise.all(badgeStack.map(async (entry) => ({
          ...await cancelledRating(transaction, {
            ...scope, actionId: entry.actionId, kind: entry.payload.kind, sequenceId: 0,
          }, reviewSequenceId, practiceSequenceId, entry),
          requiresReport: pendingRatings !== null && !pendingRatings.has(entry.actionId),
        }))),
        Promise.all(unreported.map((row) =>
          cancelledRating(transaction, row, reviewSequenceId, practiceSequenceId, targets.get(row.actionId)))),
        pendingAnswers?.map((row) => ({
          key: row.localDate, timestamp: row.answeredAtClient, included: false, outsideStack: !undoable.has(row.attemptId),
        }))
          ?? readPracticeGroups(store.index(practiceDateIndex), scope, through === 0 ? null : through, cancelled, undoable),
        period && (!behind || (gap && through)) ? readPracticeLifetime(store, scope, summaryWindow, through, cancelled) : null,
        period && series && (!behind || (gap && rangeThrough))
          ? readPracticePeriod(transaction, scope, period, series, rangeThrough, cancelled) : null,
      ]);
      return {
        through, rangeThrough, behind,
        lifetime: period && pendingAnswers
          ? pendingPracticeCounts(pendingAnswers, null, summaryWindow, lifetime)
          : lifetime,
        range: period && pendingAnswers
          ? pendingPracticeCounts(pendingAnswers, period, series, range)
          : range,
        days,
        badgeRatings,
        reviews,
        readSkipped,
        checkpoint: {
          cancellationSequenceId: study?.cursor ?? 0,
          reportedThrough,
          changes,
          lastReviewCancellation: ratings.reduce((max, row) => row.kind === "review_rating" ? Math.max(max, row.sequenceId) : max, 0),
          workspaceId,
          practiceSequenceId,
          hydrated: behind ? false : checkpoint === undefined ? null : current && checkpoint.hasHydratedPracticeHistory,
        },
      };
    }));
    const reviews = results.flatMap((result) => result.reviews);
    // Rating buckets are shared across workspaces. Only unresolved legacy dates need the skipped grades.
    const competingDates = new Set<string>();
    const activeReviewDates = new Set<string>();
    for (const review of reviews) {
      activeReviewDates.add(review.date);
      if (review.unresolvedTimeZone && !review.unsubmitted) {
        for (const date of possibleReviewDates(review)) competingDates.add(date);
      }
    }
    if (competingDates.size > 0) {
      const additional = await Promise.all(results.map((result) => result.readSkipped(competingDates)));
      for (const rows of additional) {
        for (const row of rows) reviews.push(row);
      }
    }
    const reviewDates = [...activeReviewDates].sort();
    const days = results.flatMap((result) => result.days);
    const badgeRatings = results.flatMap((result) => result.badgeRatings);
    const otherPracticeDates = badgeRatings.length ? [...new Set(days.filter((day) => day.outsideStack).map((day) => day.key))] : [];
    const practiceDays = results.flatMap(({ days, behind }) => days.map((day) => ({
      date: day.key, occurredAt: Date.parse(day.timestamp), behind,
    })));
    const activeDates = [...new Set(days.map((day) => day.key))].sort();
    const reportedDates = [...new Set(days.filter((day) => day.included).map((day) => day.key))].sort();
    function collect(key: "lifetime" | "range"): LocalPracticeProgress {
      const workspaces = results.map((result) => {
        const { lifetime, range, through, rangeThrough, behind } = result;
        const summary = practiceAdditions(result[key], lifetime, through, behind);
        const series = practiceAdditions(result[key], range, rangeThrough, behind);
        return {
          ...result.checkpoint, reportPrefix: result[key]?.reportPrefix,
          additions: key === "lifetime" ? summary : series,
          summaryAdditions: key === "range" && reports?.summaryWindow?.from ? summary ?? undefined : undefined,
          seriesAdditions: key === "lifetime" ? series ?? undefined : undefined,
        };
      });
      const cards = results.flatMap((result) => result[key]?.cards ?? []).sort((a, b) => b.latest.localeCompare(a.latest));
      const totals = period === null ? null : {
        answerCount: results.reduce((sum, result) => sum + (result[key]?.answerCount ?? 0), 0),
        distinctCardCount: cards.length,
      };
      const revision = JSON.stringify([owner, workspaces, practiceDays, reportedDates, reviews, totals, cards, badgeRatings, otherPracticeDates]);
      return { owner, revision, activeDates, totals, cards, workspaces };
    }
    return {
      lifetime: collect("lifetime"), period: period === null ? null : collect("range"),
      reportedDates, reviewDates, reviews, practiceDays, badgeRatings, otherPracticeDates,
    };
  });
}

function isDateWithinRange(date: string, input: PracticeOverlap): boolean {
  return (input.from === undefined || date >= input.from) && date <= input.to;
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
    const currentCount = counts.get(countKey) ?? emptyDailyCount(
      reviewEvent.workspaceId,
      localDate,
    );
    counts.set(countKey, adjustRating(currentCount, reviewEvent.rating, 1));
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
  workspaceId: string,
  timeZone: string,
): Promise<void> {
  await runReadwrite(database, ["meta", "reviewEvents", "studyCancellations", "progressDailyCounts"], (transaction, next) => {
    const meta = transaction.objectStore("meta");
    const cache: IDBRequest<ProgressCacheStateRecord | undefined> = meta.get(progressCacheStateKey);
    next(requestReviewSettings(transaction), (record) => {
      const ownerKey = record === undefined ? null : reviewScopeForSettings(workspaceId, record.settings).ownerKey;
      if (cache.result?.effectiveOwnerKey === ownerKey && cache.result.timeZone === timeZone && !cache.result.needsRebuild) return;

      const events: IDBRequest<Array<StoredProgressReview>> = transaction.objectStore("reviewEvents").getAll();
      next(events, (rows) => {
        const daily = transaction.objectStore("progressDailyCounts");
        daily.clear();
        const byWorkspace = new Map<string, Array<ReviewEvent>>();
        for (const row of rows) {
          if (!("reviewedAtClient" in row)) continue;
          const history = byWorkspace.get(row.workspaceId);
          if (history) history.push(row);
          else byWorkspace.set(row.workspaceId, [row]);
        }
        for (const [workspaceId, history] of byWorkspace) {
          function writeCounts(cancelled: ReadonlySet<string>): void {
            const effective = history.filter((row) => !cancelled.has(row.reviewEventId));
            for (const count of aggregateReviewEventsByWorkspaceAndLocalDate(effective, timeZone)) daily.put(count);
          }
          if (ownerKey === null) writeCounts(new Set());
          else next(requestStudyCancellations(transaction, { ownerKey, workspaceId }), (cancellations) => {
            writeCounts(cancelledIds(cancellations, "review_rating"));
          });
        }
        meta.put({ ...buildProgressCacheState(timeZone, false), effectiveOwnerKey: ownerKey } satisfies ProgressCacheStateRecord);
      });
    });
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
    await ensureLocalProgressCacheReady(database, workspaceIds[0], input.timeZone);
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
    await ensureLocalProgressCacheReady(database, workspaceIds[0], timeZone);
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
  reviewLimit?: number,
): Promise<ReadonlyArray<DailyReviewPoint>> {
  if (workspaceIds.length === 0 || reviewLimit === 0) return [];
  if (reviewLimit !== undefined) {
    const days = new Map<string, DailyReviewPoint>();
    let total = 0;
    await visitRecentReviews(workspaceIds, null, (event) => {
      const date = mapReviewedAtClientToLocalDate(event.reviewedAtClient, event.reviewedTimeZone ?? input.timeZone);
      if (!isDateWithinRange(date, input)) return true;
      days.set(date, adjustRating(days.get(date) ?? createEmptyDailyReviewPoint(date), event.rating, 1));
      total += 1;
      return total < reviewLimit;
    });
    return [...days.values()].sort((left, right) => left.date.localeCompare(right.date));
  }

  return closeDatabaseAfter(async (database) => {
    await ensureLocalProgressCacheReady(database, workspaceIds[0], input.timeZone);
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
  const counts = new Map<string, DailyReviewPoint>();
  if (workspaceIds.length === 0) return counts;
  await closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(["meta", "outbox", "studyCancellations"], "readonly");
    const reviews = await Promise.all(workspaceIds.map((id) => readPendingReviews(transaction, id)));
    for (const review of reviews.flat()) {
      const date = mapReviewedAtClientToLocalDate(review.reviewedAtClient, review.reviewedTimeZone ?? timeZone);
      const current = counts.get(date) ?? createEmptyDailyReviewPoint(date);
      counts.set(date, adjustRating(current, review.rating, 1));
    }
  });
  return counts;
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

function createEmptyLeaderboardViewerCounts(): Record<ProgressLeaderboardWindowKey, number> {
  return {
    last_24_hours: 0,
    last_3_days: 0,
    last_7_days: 0,
    last_30_days: 0,
    all_time: 0,
  };
}

const reviewEventsTimeIndexName = "workspaceId_reviewedAtClient_reviewEventId";

// Release the read lock between pages even for a long run of cancelled or same-day answers.
async function visitRecentReviews(
  workspaceIds: ReadonlyArray<string>,
  range: Readonly<{ from: string; toExclusive: string }> | null,
  visit: (event: ReviewEvent) => boolean,
): Promise<void> {
  const pageSize = 128;
  await closeDatabaseAfter(async (database) => {
    let owner: ReviewModeScope["ownerKey"] | null | undefined;
    for (const workspaceId of workspaceIds) {
      const lower = range ? [workspaceId, range.from] : [workspaceId];
      let upper: IDBValidKey = range ? [workspaceId, range.toExclusive] : [workspaceId, []];
      while (true) {
        const transaction = database.transaction(["meta", "reviewEvents", "studyCancellations"], "readonly");
        const record = await readReviewRequest(requestReviewSettings(transaction), "IndexedDB progress owner read failed");
        const scope = record && reviewScopeForSettings(workspaceId, record.settings);
        const ownerKey = scope?.ownerKey ?? null;
        if (owner !== undefined && ownerKey !== owner) throw new SyncCacheOwnerChangedError("Review owner changed during prompt read");
        owner = ownerKey;
        const index = transaction.objectStore("reviewEvents").index(reviewEventsTimeIndexName);
        const request = index.openCursor(IDBKeyRange.bound(lower, upper, false, true), "prev");
        let read = 0;
        while (true) {
          const cursor = await readReviewRequest(request, "IndexedDB recent review read failed");
          if (!cursor) break;
          const event = cursor.value as ReviewEvent;
          const cancellation = scope && await readReviewRequest(requestStudyCancellation(transaction, scope, event.reviewEventId),
            "IndexedDB review cancellation read failed");
          if (cancellation?.kind !== "review_rating" && !visit(event)) return;
          if (++read === pageSize) {
            upper = cursor.key;
            break;
          }
          cursor.continue();
        }
        if (read < pageSize) break;
      }
    }
  });
}

export async function countLocalReviewEventsReviewedBetween(
  workspaceIds: ReadonlyArray<string>,
  fromReviewedAtClient: string,
  toReviewedAtClientExclusive: string,
  reviewLimit?: number,
): Promise<number> {
  if (workspaceIds.length === 0 || reviewLimit === 0) return 0;
  let count = 0;
  await visitRecentReviews(workspaceIds, { from: fromReviewedAtClient, toExclusive: toReviewedAtClientExclusive }, () => {
    count += 1;
    return reviewLimit === undefined || count < reviewLimit;
  });
  return count;
}

export async function loadLocalRecentReviewDays(
  workspaceIds: ReadonlyArray<string>,
  mapReviewEventToDay: (reviewEvent: ReviewEvent) => string,
  dayLimit: number,
): Promise<ReadonlySet<string>> {
  const days = new Set<string>();
  if (workspaceIds.length === 0 || dayLimit === 0) return days;
  await visitRecentReviews(workspaceIds, null, (event) => {
    days.add(mapReviewEventToDay(event));
    return days.size < dayLimit;
  });
  return days;
}

export type MountedLeaderboardEvidence = ReadonlyMap<string, LeaderboardEvidence>;

export async function loadLocalLeaderboardViewerCounts(
  workspaceIds: ReadonlyArray<string>,
  now: Date,
  windows?: ReadonlyArray<LeaderboardGeneration>,
  expected?: PracticeOwnerInput,
  coverage?: ReadonlyArray<ProgressCancellationCoverage>,
  mounted?: Readonly<{ revision: string; previous?: MountedLeaderboardEvidence }>,
): Promise<ProgressLeaderboardLocalViewerCounts & { evidence?: MountedLeaderboardEvidence }> {
  const viewerCounts = createEmptyLeaderboardViewerCounts();
  if (workspaceIds.length === 0) return viewerCounts;

  const nowTimestamp = now.getTime();
  const bounds = new Map<number, { duration: number | null; visible: boolean }>();
  const ranges = progressLeaderboardWindowKeys.map((key) => {
    const hours = progressLeaderboardWindowLowerBoundHours[key];
    const duration = hours === null ? null : hours * millisecondsPerHour;
    const start = duration === null ? -Infinity : nowTimestamp - duration;
    const window = windows?.find((row) => row.windowKey === key);
    const cutoff = Date.parse(window?.asOfServerHour ?? "");
    bounds.set(start, { duration, visible: window !== undefined });
    if (cutoff > start && !bounds.has(cutoff)) bounds.set(cutoff, { duration: null, visible: false });
    return { key, start, cutoff, duration, window };
  });
  const activeWindows = ranges.flatMap(({ window, cutoff, start }) => window && cutoff > start ? [{ window, start, cutoff }] : []);
  const uniqueIds = [...new Set(workspaceIds)];
  const results = await closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(["meta", "outbox", "studyCancellations", "studyState", "reviewEvents"], "readonly");
    const owner = expected && await readPracticeOwner(transaction, expected);
    const workspaces = await Promise.all(uniqueIds.map((id) => readLeaderboardReviews(
      transaction, id, bounds, nowTimestamp, coverage?.find((row) => row.workspaceId === id)?.latest ?? 0,
      activeWindows, owner?.canonicalAccountId, mounted?.revision, mounted?.previous?.get(id),
    )));
    await saveLeaderboardExclusions(database, workspaces.flatMap((result) => result.updates));
    return workspaces;
  });
  const additions: Partial<Record<ProgressLeaderboardWindowKey, { generation: string; count: number; expired: boolean }>> = {};
  const count = (after: number) => results.reduce((sum, result) => sum + (result.counts.get(after) ?? 0), 0);
  let nextExpiryAt = results.reduce((earliest, result) => Math.min(earliest, result.nextExpiryAt), Infinity);
  for (const { key, start, cutoff, duration, window } of ranges) {
    viewerCounts[key] = count(start);
    if (!window || !Number.isFinite(cutoff)) continue;
    const expired = cutoff <= start;
    if (!expired && duration !== null) nextExpiryAt = Math.min(nextExpiryAt, cutoff + duration);
    const excluded = results.reduce((sum, result) => sum + (result.exclusions.get(key) ?? 0), 0);
    additions[key] = {
      generation: leaderboardGenerationKey(window), expired, count: expired ? viewerCounts[key] : count(cutoff) + excluded,
    };
  }
  const evidence = mounted && new Map(results.map((result, index) => [uniqueIds[index], result.evidence]));
  return { ...viewerCounts, additions, evidence, nextExpiryAt: Number.isFinite(nextExpiryAt) ? nextExpiryAt : undefined };
}

export async function hasPendingProgressReviewEvents(
  workspaceIds: ReadonlyArray<string>,
): Promise<boolean> {
  if (workspaceIds.length === 0) {
    return false;
  }

  return closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(["meta", "outbox", "studyCancellations"], "readonly");
    const pending = await Promise.all(workspaceIds.map((id) => readPendingReviews(transaction, id)));
    return pending.some((reviews) => reviews.length > 0);
  });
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
