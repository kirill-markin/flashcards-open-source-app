import type {
  ProgressLeaderboard,
  ProgressLeaderboardMetric,
  ProgressLeaderboardProfile,
  ProgressLeaderboardProfileBestRatingPlacement,
  ProgressLeaderboardProfileMetrics,
  ProgressLeaderboardProfileReady,
  ProgressLeaderboardProfileReviewActivity,
  ProgressLeaderboardProfileReviewActivityDay,
  ProgressLeaderboardProfileStats,
  ProgressLeaderboardProfileStatus,
  ProgressLeaderboardRankingRow,
  ProgressLeaderboardRow,
  ProgressLeaderboardViewer,
  ProgressLeaderboardWindow,
  ProgressLeaderboardWindowKey,
  ProgressPracticeHistoryWatermark,
  ProgressPracticePayload,
  ProgressReviewHistoryWatermark,
  ProgressReviewSchedule,
  ProgressSeries,
  ProgressStreakLeaderboard,
  ProgressStreakLeaderboardMetric,
  ProgressStreakLeaderboardRankingRow,
  ProgressStreakLeaderboardRow,
  ProgressStreakLeaderboardStatus,
  ProgressStreakLeaderboardViewer,
  ProgressInsights,
  ProgressSummaryPayload,
} from "../types";
import {
  progressLeaderboardParticipantRowKinds,
  progressLeaderboardProfileStatuses,
  progressLeaderboardRankingRowKinds,
  progressLeaderboardStatuses,
  progressLeaderboardWindowKeys,
  progressReviewScheduleBucketKeys,
  progressStreakLeaderboardParticipantRowKinds,
  progressStreakLeaderboardRankingRowKinds,
  progressStreakLeaderboardStatuses,
  streakDayStates,
} from "../types";
import { findProgressReviewScheduleValidationIssue } from "../progress/progressReviewScheduleValidation";
import { isCoherentStreakFreeze } from "../progress/streakFreeze";
import {
  ApiContractError,
  describePath,
  joinIndexPath,
  joinPath,
  type JsonObject,
  parseArray,
  parseBoolean,
  parseEnum,
  parseLiteral,
  parseNullableString,
  parseNullableNumber,
  parseNumber,
  parseObject,
  parseOptionalField,
  parseRequiredField,
  parseString,
} from "./core";

function parseNonNegativeSafeInteger(value: unknown, endpoint: string, path: string): number {
  const numberValue = parseNumber(value, endpoint, path);

  if (Number.isSafeInteger(numberValue) === false || numberValue < 0) {
    throw new ApiContractError(endpoint, describePath(path), "a non-negative safe integer");
  }

  return numberValue;
}

function parseIsoTimestampString(value: unknown, endpoint: string, path: string): string {
  const stringValue = parseString(value, endpoint, path);
  const timestamp = Date.parse(stringValue);

  if (stringValue.includes("T") === false || Number.isNaN(timestamp)) {
    throw new ApiContractError(endpoint, describePath(path), "ISO timestamp string");
  }

  return stringValue;
}

function parseIsoLocalDateString(value: unknown, endpoint: string, path: string): string {
  const stringValue = parseString(value, endpoint, path);
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(stringValue);

  if (dateMatch === null) {
    throw new ApiContractError(endpoint, describePath(path), "ISO local date string");
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const dateValue = new Date(Date.UTC(year, month - 1, day));
  if (
    dateValue.getUTCFullYear() !== year
    || dateValue.getUTCMonth() !== month - 1
    || dateValue.getUTCDate() !== day
  ) {
    throw new ApiContractError(endpoint, describePath(path), "ISO local date string");
  }

  return stringValue;
}

function parseDailyReviewPoint(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSeries["dailyReviews"][number] {
  const objectValue = parseObject(value, endpoint, path);
  const dailyReviewPoint = {
    date: parseRequiredField(objectValue, "date", endpoint, path, parseString),
    reviewCount: parseRequiredField(objectValue, "reviewCount", endpoint, path, parseNonNegativeSafeInteger),
    againCount: parseRequiredField(objectValue, "againCount", endpoint, path, parseNonNegativeSafeInteger),
    hardCount: parseRequiredField(objectValue, "hardCount", endpoint, path, parseNonNegativeSafeInteger),
    goodCount: parseRequiredField(objectValue, "goodCount", endpoint, path, parseNonNegativeSafeInteger),
    easyCount: parseRequiredField(objectValue, "easyCount", endpoint, path, parseNonNegativeSafeInteger),
  };
  const ratingCountSum = dailyReviewPoint.againCount
    + dailyReviewPoint.hardCount
    + dailyReviewPoint.goodCount
    + dailyReviewPoint.easyCount;

  if (dailyReviewPoint.reviewCount !== ratingCountSum) {
    throw new ApiContractError(endpoint, describePath(joinPath(path, "reviewCount")), `rating count sum (${ratingCountSum})`);
  }

  return dailyReviewPoint;
}

function parseProgressReviewHistoryWatermarkSequenceId(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressReviewHistoryWatermark["reviewSequenceId"] {
  const reviewSequenceId = parseNumber(value, endpoint, path);

  if (Number.isSafeInteger(reviewSequenceId) === false || reviewSequenceId < 0) {
    throw new ApiContractError(endpoint, describePath(path), "a non-negative safe integer");
  }

  return reviewSequenceId;
}

function parseProgressReviewHistoryWatermark(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressReviewHistoryWatermark {
  const objectValue = parseObject(value, endpoint, path);
  return {
    workspaceId: parseRequiredField(objectValue, "workspaceId", endpoint, path, parseString),
    ...(Object.hasOwn(objectValue, "cancellationSequenceId") ? {
      cancellationSequenceId: parseRequiredField(
        objectValue, "cancellationSequenceId", endpoint, path, parseProgressReviewHistoryWatermarkSequenceId,
      ),
    } : {}),
    reviewSequenceId: parseRequiredField(
      objectValue,
      "reviewSequenceId",
      endpoint,
      path,
      parseProgressReviewHistoryWatermarkSequenceId,
    ),
  };
}

function parseProgressReviewScheduleBucketKey(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressReviewSchedule["buckets"][number]["key"] {
  return parseEnum(value, endpoint, path, progressReviewScheduleBucketKeys);
}

function parseProgressReviewScheduleBucket(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressReviewSchedule["buckets"][number] {
  const objectValue = parseObject(value, endpoint, path);
  return {
    key: parseRequiredField(objectValue, "key", endpoint, path, parseProgressReviewScheduleBucketKey),
    count: parseRequiredField(objectValue, "count", endpoint, path, parseNumber),
  };
}

function parseDailyReviewPointArray(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSeries["dailyReviews"] {
  return parseArray(value, endpoint, path, parseDailyReviewPoint);
}

function parseProgressReviewHistoryWatermarkArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ProgressReviewHistoryWatermark> {
  return parseArray(value, endpoint, path, parseProgressReviewHistoryWatermark);
}

function parseOptionalProgressReviewHistoryWatermarkArray(
  objectValue: JsonObject,
  endpoint: string,
  parentPath: string,
): ReadonlyArray<ProgressReviewHistoryWatermark> {
  return parseOptionalField(
    objectValue,
    "reviewHistoryWatermarks",
    endpoint,
    parentPath,
    parseProgressReviewHistoryWatermarkArray,
  ) ?? [];
}

function parsePracticeWatermark(value: unknown, endpoint: string, path: string): ProgressPracticeHistoryWatermark {
  const row = parseObject(value, endpoint, path);
  return {
    workspaceId: parseRequiredField(row, "workspaceId", endpoint, path, parseString),
    practiceSequenceId: parseRequiredField(row, "practiceSequenceId", endpoint, path, parseNonNegativeSafeInteger),
  };
}

export function parseProgressPractice(
  report: JsonObject,
  endpoint: string,
): Partial<ProgressPracticePayload> {
  if (!("practice" in report) && !("practiceHistoryWatermarks" in report)) return {};

  const totals = parseRequiredField(report, "practice", endpoint, "", parseObject);
  const answerCount = parseRequiredField(totals, "answerCount", endpoint, "practice", parseNonNegativeSafeInteger);
  const distinctCardCount = parseRequiredField(totals, "distinctCardCount", endpoint, "practice", parseNonNegativeSafeInteger);
  if (distinctCardCount > answerCount || (answerCount > 0 && distinctCardCount === 0)) {
    throw new ApiContractError(endpoint, "practice.distinctCardCount", "a distinct card count consistent with answerCount");
  }
  const practiceHistoryWatermarks = parseArray(
    report.practiceHistoryWatermarks, endpoint, "practiceHistoryWatermarks", parsePracticeWatermark,
  );
  const workspaceIds = new Set(practiceHistoryWatermarks.map((row) => row.workspaceId));
  if (workspaceIds.size !== practiceHistoryWatermarks.length || workspaceIds.has("")) {
    throw new ApiContractError(endpoint, "practiceHistoryWatermarks", "one watermark per workspace");
  }
  return { practice: { answerCount, distinctCardCount }, practiceHistoryWatermarks };
}

function parseProgressReviewScheduleBucketArray(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressReviewSchedule["buckets"] {
  return parseArray(value, endpoint, path, parseProgressReviewScheduleBucket);
}

function parseProgressStreakFreeze(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSummaryPayload["summary"]["streakFreeze"] {
  const objectValue = parseObject(value, endpoint, path);
  const streakFreeze = {
    availableCredits: parseRequiredField(objectValue, "availableCredits", endpoint, path, parseNonNegativeSafeInteger),
    capacity: parseRequiredField(objectValue, "capacity", endpoint, path, parseNonNegativeSafeInteger),
    balanceUnits: parseRequiredField(objectValue, "balanceUnits", endpoint, path, parseNonNegativeSafeInteger),
    unitsPerCredit: parseRequiredField(objectValue, "unitsPerCredit", endpoint, path, parseNonNegativeSafeInteger),
    earnedUnitsPerStreakDay: parseRequiredField(objectValue, "earnedUnitsPerStreakDay", endpoint, path, parseNonNegativeSafeInteger),
    nextCreditProgressUnits: parseRequiredField(objectValue, "nextCreditProgressUnits", endpoint, path, parseNonNegativeSafeInteger),
    nextCreditRequiredUnits: parseRequiredField(objectValue, "nextCreditRequiredUnits", endpoint, path, parseNonNegativeSafeInteger),
  };

  if (isCoherentStreakFreeze(streakFreeze) === false) {
    throw new ApiContractError(endpoint, describePath(path), "a coherent streak freeze object");
  }

  return streakFreeze;
}

function parseProgressSummary(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSummaryPayload["summary"] {
  const objectValue = parseObject(value, endpoint, path);
  const summary: ProgressSummaryPayload["summary"] = {
    currentStreakDays: parseRequiredField(objectValue, "currentStreakDays", endpoint, path, parseNonNegativeSafeInteger),
    longestStreakDays: parseRequiredField(objectValue, "longestStreakDays", endpoint, path, parseNonNegativeSafeInteger),
    hasReviewedToday: parseRequiredField(objectValue, "hasReviewedToday", endpoint, path, parseBoolean),
    lastReviewedOn: parseRequiredField(objectValue, "lastReviewedOn", endpoint, path, parseNullableString),
    activeReviewDays: parseRequiredField(objectValue, "activeReviewDays", endpoint, path, parseNonNegativeSafeInteger),
    streakFreeze: parseRequiredField(objectValue, "streakFreeze", endpoint, path, parseProgressStreakFreeze),
  };

  if (summary.longestStreakDays < summary.currentStreakDays) {
    throw new ApiContractError(endpoint, describePath(path), "a coherent progress summary object");
  }

  return summary;
}

function parseStreakDayState(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSeries["streakDays"][number]["state"] {
  return parseEnum(value, endpoint, path, streakDayStates);
}

function parseStreakDay(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSeries["streakDays"][number] {
  const objectValue = parseObject(value, endpoint, path);
  return {
    date: parseRequiredField(objectValue, "date", endpoint, path, parseString),
    state: parseRequiredField(objectValue, "state", endpoint, path, parseStreakDayState),
  };
}

function parseStreakDayArray(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressSeries["streakDays"] {
  return parseArray(value, endpoint, path, parseStreakDay);
}

export function parseProgressSeriesResponse(value: unknown, endpoint: string): ProgressSeries {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ...parseProgressPractice(objectValue, endpoint),
    timeZone: parseRequiredField(objectValue, "timeZone", endpoint, "", parseString),
    from: parseRequiredField(objectValue, "from", endpoint, "", parseString),
    to: parseRequiredField(objectValue, "to", endpoint, "", parseString),
    generatedAt: parseRequiredField(objectValue, "generatedAt", endpoint, "", parseString),
    reviewHistoryWatermarks: parseOptionalProgressReviewHistoryWatermarkArray(
      objectValue,
      endpoint,
      "",
    ),
    dailyReviews: parseRequiredField(objectValue, "dailyReviews", endpoint, "", parseDailyReviewPointArray),
    streakDays: parseRequiredField(objectValue, "streakDays", endpoint, "", parseStreakDayArray),
  };
}

function parseNullableProgressBestDay(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressInsights["bestDayBeforeToday"] {
  if (value === null) {
    return null;
  }

  const objectValue = parseObject(value, endpoint, path);
  return {
    date: parseRequiredField(objectValue, "date", endpoint, path, parseIsoLocalDateString),
    reviewCount: parseRequiredField(objectValue, "reviewCount", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseNullableProgressBestWeek(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressInsights["bestWeekBeforeToday"] {
  if (value === null) {
    return null;
  }

  const objectValue = parseObject(value, endpoint, path);
  return {
    endDate: parseRequiredField(objectValue, "endDate", endpoint, path, parseIsoLocalDateString),
    reviewCount: parseRequiredField(objectValue, "reviewCount", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseProgressStudySecondsDay(
  value: unknown,
  endpoint: string,
  path: string,
): NonNullable<ProgressInsights["studySecondsByDay"]>[number] {
  const objectValue = parseObject(value, endpoint, path);
  return {
    date: parseRequiredField(objectValue, "date", endpoint, path, parseIsoLocalDateString),
    seconds: parseRequiredField(objectValue, "seconds", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseNullableProgressStudySecondsByDay(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressInsights["studySecondsByDay"] {
  if (value === null) {
    return null;
  }

  return parseArray(value, endpoint, path, parseProgressStudySecondsDay);
}

function parseNullableNonNegativeNumber(value: unknown, endpoint: string, path: string): number | null {
  const numberValue = parseNullableNumber(value, endpoint, path);
  if (numberValue !== null && numberValue < 0) {
    throw new ApiContractError(endpoint, describePath(path), "a non-negative number or null");
  }

  return numberValue;
}

export function parseProgressInsights(value: unknown, endpoint: string, path: string): ProgressInsights {
  const objectValue = parseObject(value, endpoint, path);
  return {
    totalReviews: parseRequiredField(objectValue, "totalReviews", endpoint, path, parseNonNegativeSafeInteger),
    bestDayBeforeToday: parseRequiredField(
      objectValue,
      "bestDayBeforeToday",
      endpoint,
      path,
      parseNullableProgressBestDay,
    ),
    bestWeekBeforeToday: parseRequiredField(
      objectValue,
      "bestWeekBeforeToday",
      endpoint,
      path,
      parseNullableProgressBestWeek,
    ),
    cardsMetLast7Days: parseRequiredField(objectValue, "cardsMetLast7Days", endpoint, path, parseNonNegativeSafeInteger),
    relearnedLast7Days: parseRequiredField(
      objectValue,
      "relearnedLast7Days",
      endpoint,
      path,
      parseNonNegativeSafeInteger,
    ),
    secondsPerDueCard: parseRequiredField(objectValue, "secondsPerDueCard", endpoint, path, parseNullableNonNegativeNumber),
    studySecondsByDay: parseRequiredField(
      objectValue,
      "studySecondsByDay",
      endpoint,
      path,
      parseNullableProgressStudySecondsByDay,
    ),
  };
}

export function parseProgressSummaryResponse(value: unknown, endpoint: string): ProgressSummaryPayload {
  const objectValue = parseObject(value, endpoint, "");

  return {
    ...parseProgressPractice(objectValue, endpoint),
    timeZone: parseRequiredField(objectValue, "timeZone", endpoint, "", parseString),
    generatedAt: parseRequiredField(objectValue, "generatedAt", endpoint, "", parseString),
    reviewHistoryWatermarks: parseOptionalProgressReviewHistoryWatermarkArray(
      objectValue,
      endpoint,
      "",
    ),
    summary: parseRequiredField(objectValue, "summary", endpoint, "", parseProgressSummary),
    insights: parseOptionalField(objectValue, "insights", endpoint, "", parseProgressInsights) ?? null,
  };
}

function parseLeaderboardRank(value: unknown, endpoint: string, path: string): number {
  const rank = parseNonNegativeSafeInteger(value, endpoint, path);

  if (rank < 1) {
    throw new ApiContractError(endpoint, describePath(path), "a positive safe integer");
  }

  return rank;
}

function parseProgressLeaderboardWindowKey(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardWindowKey {
  return parseEnum(value, endpoint, path, progressLeaderboardWindowKeys);
}

function parseProgressLeaderboardMetric(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardMetric {
  const objectValue = parseObject(value, endpoint, path);
  return {
    metricVersion: parseEnum(objectValue.metricVersion, endpoint, joinPath(path, "metricVersion"), ["qualified_reviews_v1"] as const),
    title: parseRequiredField(objectValue, "title", endpoint, path, parseString),
    description: parseRequiredField(objectValue, "description", endpoint, path, parseString),
  };
}

function parseProgressLeaderboardViewer(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardViewer {
  const objectValue = parseObject(value, endpoint, path);
  return {
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, path, parseString),
    displayName: parseRequiredField(objectValue, "displayName", endpoint, path, parseString),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
    qualifiedReviewCount: parseRequiredField(objectValue, "qualifiedReviewCount", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseProgressLeaderboardRow(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardRow {
  const objectValue = parseObject(value, endpoint, path);

  if (objectValue.kind === "gap") {
    return { kind: "gap" };
  }

  return {
    kind: parseEnum(objectValue.kind, endpoint, joinPath(path, "kind"), progressLeaderboardParticipantRowKinds),
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, path, parseString),
    anonymousDisplayName: parseRequiredField(objectValue, "anonymousDisplayName", endpoint, path, parseString),
    friendDisplayName: parseOptionalField(objectValue, "friendDisplayName", endpoint, path, parseString),
    qualifiedReviewCount: parseRequiredField(objectValue, "qualifiedReviewCount", endpoint, path, parseNonNegativeSafeInteger),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
  };
}

function parseProgressLeaderboardRowArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ProgressLeaderboardRow> {
  return parseArray(value, endpoint, path, parseProgressLeaderboardRow);
}

function parseProgressLeaderboardRankingRow(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardRankingRow {
  const objectValue = parseObject(value, endpoint, path);

  return {
    kind: parseEnum(objectValue.kind, endpoint, joinPath(path, "kind"), progressLeaderboardRankingRowKinds),
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, path, parseString),
    anonymousDisplayName: parseRequiredField(objectValue, "anonymousDisplayName", endpoint, path, parseString),
    friendDisplayName: parseOptionalField(objectValue, "friendDisplayName", endpoint, path, parseString),
    qualifiedReviewCount: parseRequiredField(objectValue, "qualifiedReviewCount", endpoint, path, parseNonNegativeSafeInteger),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
  };
}

function parseProgressLeaderboardRankingRowArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ProgressLeaderboardRankingRow> {
  return parseArray(value, endpoint, path, parseProgressLeaderboardRankingRow);
}

function validateProgressLeaderboardRankingRows(
  participantCount: number,
  viewer: ProgressLeaderboardViewer,
  rankingRows: ReadonlyArray<ProgressLeaderboardRankingRow>,
  endpoint: string,
  path: string,
): void {
  const rankingRowsPath = joinPath(path, "rankingRows");

  if (rankingRows.length !== participantCount) {
    throw new ApiContractError(endpoint, describePath(rankingRowsPath), "one row per participant");
  }

  let viewerRowCount = 0;
  let previousQualifiedReviewCount: number | null = null;

  rankingRows.forEach((row, index) => {
    const rowPath = joinIndexPath(rankingRowsPath, index);

    if (row.rank !== index + 1) {
      throw new ApiContractError(endpoint, describePath(joinPath(rowPath, "rank")), "a contiguous rank matching array order");
    }

    if (previousQualifiedReviewCount !== null && row.qualifiedReviewCount > previousQualifiedReviewCount) {
      throw new ApiContractError(endpoint, describePath(joinPath(rowPath, "qualifiedReviewCount")), "non-increasing ranking order");
    }

    previousQualifiedReviewCount = row.qualifiedReviewCount;

    if (row.kind === "viewer") {
      viewerRowCount += 1;

      if (
        row.publicProfileId !== viewer.publicProfileId
        || row.rank !== viewer.rank
        || row.qualifiedReviewCount !== viewer.qualifiedReviewCount
      ) {
        throw new ApiContractError(endpoint, describePath(rowPath), "the current viewer row");
      }
    } else if (row.publicProfileId === viewer.publicProfileId) {
      throw new ApiContractError(endpoint, describePath(rowPath), "a non-viewer participant");
    }
  });

  if (viewerRowCount !== 1) {
    throw new ApiContractError(endpoint, describePath(rankingRowsPath), "exactly one current viewer row");
  }
}

function parseProgressLeaderboardWindow(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardWindow {
  const objectValue = parseObject(value, endpoint, path);
  const participantCount = parseRequiredField(objectValue, "participantCount", endpoint, path, parseNonNegativeSafeInteger);
  const viewer = parseRequiredField(objectValue, "viewer", endpoint, path, parseProgressLeaderboardViewer);
  const rankingRows = parseRequiredField(objectValue, "rankingRows", endpoint, path, parseProgressLeaderboardRankingRowArray);

  validateProgressLeaderboardRankingRows(participantCount, viewer, rankingRows, endpoint, path);

  return {
    windowKey: parseRequiredField(objectValue, "windowKey", endpoint, path, parseProgressLeaderboardWindowKey),
    snapshotId: parseRequiredField(objectValue, "snapshotId", endpoint, path, parseString),
    snapshotGeneratedAt: parseRequiredField(objectValue, "snapshotGeneratedAt", endpoint, path, parseString),
    asOfServerHour: parseRequiredField(objectValue, "asOfServerHour", endpoint, path, parseString),
    nextRefreshAfter: parseRequiredField(objectValue, "nextRefreshAfter", endpoint, path, parseString),
    participantCount,
    viewer,
    rows: parseRequiredField(objectValue, "rows", endpoint, path, parseProgressLeaderboardRowArray),
    rankingRows,
  };
}

function parseProgressLeaderboardWindowArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ProgressLeaderboardWindow> {
  return parseArray(value, endpoint, path, parseProgressLeaderboardWindow);
}

export function parseProgressLeaderboardResponse(value: unknown, endpoint: string): ProgressLeaderboard {
  const objectValue = parseObject(value, endpoint, "");
  return {
    status: parseEnum(objectValue.status, endpoint, "status", progressLeaderboardStatuses),
    metric: parseRequiredField(objectValue, "metric", endpoint, "", parseProgressLeaderboardMetric),
    defaultWindowKey: parseRequiredField(objectValue, "defaultWindowKey", endpoint, "", parseProgressLeaderboardWindowKey),
    windows: parseRequiredField(objectValue, "windows", endpoint, "", parseProgressLeaderboardWindowArray),
  };
}

function parseProgressLeaderboardProfileStatus(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileStatus {
  return parseEnum(value, endpoint, path, progressLeaderboardProfileStatuses);
}

function parseProgressLeaderboardProfileBestRatingPlacement(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileBestRatingPlacement | null {
  if (value === null) {
    return null;
  }

  const objectValue = parseObject(value, endpoint, path);
  return {
    windowKey: parseRequiredField(objectValue, "windowKey", endpoint, path, parseProgressLeaderboardWindowKey),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
  };
}

function parseProgressLeaderboardProfileMetrics(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileMetrics {
  const objectValue = parseObject(value, endpoint, path);
  return {
    currentStreakDays: parseRequiredField(objectValue, "currentStreakDays", endpoint, path, parseNonNegativeSafeInteger),
    bestRatingPlacement: parseRequiredField(
      objectValue,
      "bestRatingPlacement",
      endpoint,
      path,
      parseProgressLeaderboardProfileBestRatingPlacement,
    ),
  };
}

function parseProgressLeaderboardProfileReviewActivityDay(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileReviewActivityDay {
  const objectValue = parseObject(value, endpoint, path);
  return {
    date: parseRequiredField(objectValue, "date", endpoint, path, parseIsoLocalDateString),
    reviewCount: parseRequiredField(objectValue, "reviewCount", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseProgressLeaderboardProfileReviewActivityDays(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileReviewActivity["days"] {
  const days = parseArray(value, endpoint, path, parseProgressLeaderboardProfileReviewActivityDay);

  if (days.length !== 30) {
    throw new ApiContractError(endpoint, describePath(path), "30 daily activity entries");
  }

  return days;
}

function parseProgressLeaderboardProfileReviewActivity(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileReviewActivity {
  const objectValue = parseObject(value, endpoint, path);
  return {
    dateBasis: parseRequiredField(
      objectValue,
      "dateBasis",
      endpoint,
      path,
      (dateBasis, dateBasisEndpoint, dateBasisPath): "profile_local_day_with_utc_fallback" => parseLiteral(
        dateBasis,
        dateBasisEndpoint,
        dateBasisPath,
        "profile_local_day_with_utc_fallback",
      ),
    ),
    days: parseRequiredField(
      objectValue,
      "days",
      endpoint,
      path,
      parseProgressLeaderboardProfileReviewActivityDays,
    ),
  };
}

function parseProgressLeaderboardProfileStats(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressLeaderboardProfileStats {
  const objectValue = parseObject(value, endpoint, path);
  return {
    joinedAt: parseRequiredField(objectValue, "joinedAt", endpoint, path, parseIsoTimestampString),
    totalCards: parseRequiredField(objectValue, "totalCards", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseProgressLeaderboardProfileReadyResponse(
  objectValue: JsonObject,
  endpoint: string,
): ProgressLeaderboardProfileReady {
  return {
    status: "ready",
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, "", parseString),
    anonymousDisplayName: parseRequiredField(objectValue, "anonymousDisplayName", endpoint, "", parseString),
    friendDisplayName: parseOptionalField(objectValue, "friendDisplayName", endpoint, "", parseString),
    isFriend: parseRequiredField(objectValue, "isFriend", endpoint, "", parseBoolean),
    metrics: parseRequiredField(objectValue, "metrics", endpoint, "", parseProgressLeaderboardProfileMetrics),
    reviewActivity: parseRequiredField(
      objectValue,
      "reviewActivity",
      endpoint,
      "",
      parseProgressLeaderboardProfileReviewActivity,
    ),
    stats: parseRequiredField(objectValue, "stats", endpoint, "", parseProgressLeaderboardProfileStats),
    generatedAt: parseRequiredField(objectValue, "generatedAt", endpoint, "", parseIsoTimestampString),
  };
}

export function parseProgressLeaderboardProfileResponse(
  value: unknown,
  endpoint: string,
): ProgressLeaderboardProfile {
  const objectValue = parseObject(value, endpoint, "");
  const status = parseProgressLeaderboardProfileStatus(objectValue.status, endpoint, "status");

  if (status !== "ready") {
    return {
      status,
    };
  }

  return parseProgressLeaderboardProfileReadyResponse(objectValue, endpoint);
}

function parseProgressStreakLeaderboardStatus(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressStreakLeaderboardStatus {
  return parseEnum(value, endpoint, path, progressStreakLeaderboardStatuses);
}

function parseProgressStreakLeaderboardMetric(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressStreakLeaderboardMetric {
  const objectValue = parseObject(value, endpoint, path);
  return {
    metricVersion: parseEnum(objectValue.metricVersion, endpoint, joinPath(path, "metricVersion"), ["streak_days_v1"] as const),
    title: parseRequiredField(objectValue, "title", endpoint, path, parseString),
    description: parseRequiredField(objectValue, "description", endpoint, path, parseString),
  };
}

function parseProgressStreakLeaderboardViewer(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressStreakLeaderboardViewer {
  const objectValue = parseObject(value, endpoint, path);
  return {
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, path, parseString),
    displayName: parseRequiredField(
      objectValue,
      "displayName",
      endpoint,
      path,
      (displayName, displayNameEndpoint, displayNamePath): "You" => parseLiteral(
        displayName,
        displayNameEndpoint,
        displayNamePath,
        "You",
      ),
    ),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
    streakDays: parseRequiredField(objectValue, "streakDays", endpoint, path, parseNonNegativeSafeInteger),
  };
}

function parseProgressStreakLeaderboardRow(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressStreakLeaderboardRow {
  const objectValue = parseObject(value, endpoint, path);

  if (objectValue.kind === "gap") {
    return { kind: "gap" };
  }

  return {
    kind: parseEnum(objectValue.kind, endpoint, joinPath(path, "kind"), progressStreakLeaderboardParticipantRowKinds),
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, path, parseString),
    anonymousDisplayName: parseRequiredField(objectValue, "anonymousDisplayName", endpoint, path, parseString),
    friendDisplayName: parseOptionalField(objectValue, "friendDisplayName", endpoint, path, parseString),
    streakDays: parseRequiredField(objectValue, "streakDays", endpoint, path, parseNonNegativeSafeInteger),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
  };
}

function parseProgressStreakLeaderboardRowArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ProgressStreakLeaderboardRow> {
  return parseArray(value, endpoint, path, parseProgressStreakLeaderboardRow);
}

function parseProgressStreakLeaderboardRankingRow(
  value: unknown,
  endpoint: string,
  path: string,
): ProgressStreakLeaderboardRankingRow {
  const objectValue = parseObject(value, endpoint, path);

  return {
    kind: parseEnum(objectValue.kind, endpoint, joinPath(path, "kind"), progressStreakLeaderboardRankingRowKinds),
    publicProfileId: parseRequiredField(objectValue, "publicProfileId", endpoint, path, parseString),
    anonymousDisplayName: parseRequiredField(objectValue, "anonymousDisplayName", endpoint, path, parseString),
    friendDisplayName: parseOptionalField(objectValue, "friendDisplayName", endpoint, path, parseString),
    streakDays: parseRequiredField(objectValue, "streakDays", endpoint, path, parseNonNegativeSafeInteger),
    rank: parseRequiredField(objectValue, "rank", endpoint, path, parseLeaderboardRank),
  };
}

function parseProgressStreakLeaderboardRankingRowArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<ProgressStreakLeaderboardRankingRow> {
  return parseArray(value, endpoint, path, parseProgressStreakLeaderboardRankingRow);
}

function validateProgressStreakLeaderboardRankingRows(
  participantCount: number,
  viewer: ProgressStreakLeaderboardViewer,
  rankingRows: ReadonlyArray<ProgressStreakLeaderboardRankingRow>,
  endpoint: string,
  path: string,
): void {
  const rankingRowsPath = joinPath(path, "rankingRows");

  if (rankingRows.length !== participantCount) {
    throw new ApiContractError(endpoint, describePath(rankingRowsPath), "one row per participant");
  }

  let viewerRowCount = 0;
  let previousStreakDays: number | null = null;

  rankingRows.forEach((row, index) => {
    const rowPath = joinIndexPath(rankingRowsPath, index);

    if (row.rank !== index + 1) {
      throw new ApiContractError(endpoint, describePath(joinPath(rowPath, "rank")), "a contiguous rank matching array order");
    }

    if (previousStreakDays !== null && row.streakDays > previousStreakDays) {
      throw new ApiContractError(endpoint, describePath(joinPath(rowPath, "streakDays")), "non-increasing ranking order");
    }

    if (row.kind === "viewer") {
      viewerRowCount += 1;

      if (previousStreakDays !== null && previousStreakDays === row.streakDays) {
        throw new ApiContractError(endpoint, describePath(rowPath), "the current viewer row before equal streak values");
      }

      if (
        row.publicProfileId !== viewer.publicProfileId
        || row.rank !== viewer.rank
        || row.streakDays !== viewer.streakDays
      ) {
        throw new ApiContractError(endpoint, describePath(rowPath), "the current viewer row");
      }
    } else if (row.publicProfileId === viewer.publicProfileId) {
      throw new ApiContractError(endpoint, describePath(rowPath), "a non-viewer participant");
    }

    previousStreakDays = row.streakDays;
  });

  if (viewerRowCount !== 1) {
    throw new ApiContractError(endpoint, describePath(rankingRowsPath), "exactly one current viewer row");
  }
}

function parseProgressStreakLeaderboardReadyResponse(
  objectValue: JsonObject,
  metric: ProgressStreakLeaderboardMetric,
  endpoint: string,
): ProgressStreakLeaderboard {
  const participantCount = parseRequiredField(objectValue, "participantCount", endpoint, "", parseNonNegativeSafeInteger);
  const viewer = parseRequiredField(objectValue, "viewer", endpoint, "", parseProgressStreakLeaderboardViewer);
  const rankingRows = parseRequiredField(
    objectValue,
    "rankingRows",
    endpoint,
    "",
    parseProgressStreakLeaderboardRankingRowArray,
  );

  validateProgressStreakLeaderboardRankingRows(participantCount, viewer, rankingRows, endpoint, "");

  return {
    status: "ready",
    metric,
    snapshotId: parseRequiredField(objectValue, "snapshotId", endpoint, "", parseString),
    snapshotGeneratedAt: parseRequiredField(objectValue, "snapshotGeneratedAt", endpoint, "", parseString),
    asOfUtcDate: parseRequiredField(objectValue, "asOfUtcDate", endpoint, "", parseString),
    nextRefreshAfter: parseRequiredField(objectValue, "nextRefreshAfter", endpoint, "", parseString),
    participantCount,
    viewer,
    rows: parseRequiredField(objectValue, "rows", endpoint, "", parseProgressStreakLeaderboardRowArray),
    rankingRows,
  };
}

export function parseProgressStreakLeaderboardResponse(
  value: unknown,
  endpoint: string,
): ProgressStreakLeaderboard {
  const objectValue = parseObject(value, endpoint, "");
  const status = parseProgressStreakLeaderboardStatus(objectValue.status, endpoint, "status");
  const metric = parseRequiredField(objectValue, "metric", endpoint, "", parseProgressStreakLeaderboardMetric);

  if (status !== "ready") {
    return {
      status,
      metric,
    };
  }

  return parseProgressStreakLeaderboardReadyResponse(objectValue, metric, endpoint);
}

export function parseProgressReviewScheduleResponse(value: unknown, endpoint: string): ProgressReviewSchedule {
  const objectValue = parseObject(value, endpoint, "");
  const schedule: ProgressReviewSchedule = {
    timeZone: parseRequiredField(objectValue, "timeZone", endpoint, "", parseString),
    generatedAt: parseRequiredField(objectValue, "generatedAt", endpoint, "", parseString),
    reviewHistoryWatermarks: parseOptionalProgressReviewHistoryWatermarkArray(
      objectValue,
      endpoint,
      "",
    ),
    totalCards: parseRequiredField(objectValue, "totalCards", endpoint, "", parseNumber),
    buckets: parseRequiredField(objectValue, "buckets", endpoint, "", parseProgressReviewScheduleBucketArray),
  };
  const validationIssue = findProgressReviewScheduleValidationIssue(schedule, "");

  if (validationIssue !== null) {
    throw new ApiContractError(endpoint, describePath(validationIssue.path), validationIssue.expected);
  }

  return schedule;
}
