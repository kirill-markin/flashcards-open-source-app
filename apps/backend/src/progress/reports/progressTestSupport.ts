import type pg from "pg";
import type { DatabaseExecutor, SqlValue } from "../../database";
import { streakFreezePolicy } from "../streakFreeze";

type QueryResultRow = pg.QueryResultRow;

export type DailyReviewCountRow = Readonly<{
  review_date: string;
  review_count: string | number;
  again_count: string | number;
  hard_count: string | number;
  good_count: string | number;
  easy_count: string | number;
}>;

export type ReviewDateRow = Readonly<{
  review_date: string;
}>;

export type ReviewScheduleCountRow = Readonly<{
  new_count: string | number;
  today_count: string | number;
  days_1_to_7_count: string | number;
  days_8_to_30_count: string | number;
  days_31_to_90_count: string | number;
  days_91_to_360_count: string | number;
  years_1_to_2_count: string | number;
  later_count: string | number;
}>;

type ReviewHistoryWatermarkRow = Readonly<{
  workspace_id: string;
  review_sequence_id: string | number;
  cancellation_sequence_id: number;
}>;

type PracticeProgressRow = Readonly<{
  answer_count: string | number;
  distinct_card_count: string | number;
  practice_sequence_id: string | number;
}>;

type WorkspaceMembershipRow = Readonly<{
  workspace_id: string;
}>;

type ActiveReviewDayMaterializationRow = Readonly<{
  review_events_materialized: number;
  active_review_days_upserted: number;
}>;

export type ProgressExecutorFixture = Readonly<{
  workspaceIdsByUser: Readonly<Record<string, ReadonlyArray<string>>>;
  reviewRowsByRequest: Readonly<Record<string, ReadonlyArray<DailyReviewCountRow>>>;
  practiceByRequest?: Readonly<Record<string, PracticeProgressRow>>;
  activeReviewDateRowsByUser: Readonly<Record<string, ReadonlyArray<ReviewDateRow>>>;
  reviewScheduleRowsByRequest: Readonly<Record<string, ReadonlyArray<ReviewScheduleCountRow>>>;
  reviewSequenceIdsByWorkspaceId: Readonly<Record<string, string | number>>;
}>;

export type RecordedQuery = Readonly<{
  text: string;
  params: ReadonlyArray<SqlValue>;
}>;

type ScopeState = Readonly<{
  userId: string | null;
  workspaceId: string | null;
}>;

function getRequiredDatePart(
  parts: ReadonlyArray<Intl.DateTimeFormatPart>,
  partType: "year" | "month" | "day",
): string {
  const value = parts.find((part) => part.type === partType)?.value;
  if (value === undefined || value === "") {
    throw new Error(`Timezone date is missing ${partType}`);
  }

  return value;
}

export function formatDateAsTimeZoneLocalDate(value: Date, timeZone: string): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(value);
  const year = getRequiredDatePart(parts, "year");
  const month = getRequiredDatePart(parts, "month");
  const day = getRequiredDatePart(parts, "day");

  return `${year}-${month}-${day}`;
}

export function shiftLocalDate(value: string, offsetDays: number): string {
  const [rawYear, rawMonth, rawDay] = value.split("-");
  const year = Number.parseInt(rawYear ?? "", 10);
  const month = Number.parseInt(rawMonth ?? "", 10);
  const day = Number.parseInt(rawDay ?? "", 10);

  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    throw new Error(`Invalid local date: ${value}`);
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

export function createReviewDateRows(from: string, to: string): ReadonlyArray<ReviewDateRow> {
  const rows: Array<ReviewDateRow> = [];
  let currentDate = from;

  while (currentDate <= to) {
    rows.push({ review_date: currentDate });
    currentDate = shiftLocalDate(currentDate, 1);
  }

  return rows;
}

export function createDailyReviewCountRows(from: string, to: string): ReadonlyArray<DailyReviewCountRow> {
  return createReviewDateRows(from, to).map((row) => ({
    review_date: row.review_date,
    review_count: 1,
    again_count: 0,
    hard_count: 0,
    good_count: 1,
    easy_count: 0,
  }));
}

export function createReviewScheduleCountRow(
  counts: Readonly<{
    newCount: string | number;
    todayCount: string | number;
    days1To7Count: string | number;
    days8To30Count: string | number;
    days31To90Count: string | number;
    days91To360Count: string | number;
    years1To2Count: string | number;
    laterCount: string | number;
  }>,
): ReviewScheduleCountRow {
  return {
    new_count: counts.newCount,
    today_count: counts.todayCount,
    days_1_to_7_count: counts.days1To7Count,
    days_8_to_30_count: counts.days8To30Count,
    days_31_to_90_count: counts.days31To90Count,
    days_91_to_360_count: counts.days91To360Count,
    years_1_to_2_count: counts.years1To2Count,
    later_count: counts.laterCount,
  };
}

export function createEmptyReviewScheduleCountRow(): ReviewScheduleCountRow {
  return createReviewScheduleCountRow({
    newCount: 0,
    todayCount: 0,
    days1To7Count: 0,
    days8To30Count: 0,
    days31To90Count: 0,
    days91To360Count: 0,
    years1To2Count: 0,
    laterCount: 0,
  });
}

export function createFullStreakFreeze(): Readonly<{
  availableCredits: number;
  capacity: number;
  balanceUnits: number;
  unitsPerCredit: number;
  earnedUnitsPerStreakDay: number;
  nextCreditProgressUnits: number;
  nextCreditRequiredUnits: number;
}> {
  return {
    availableCredits: 2,
    capacity: 2,
    balanceUnits: 20,
    unitsPerCredit: 10,
    earnedUnitsPerStreakDay: streakFreezePolicy.earnedUnitsPerStreakDay,
    nextCreditProgressUnits: 0,
    nextCreditRequiredUnits: 10,
  };
}

export function createStreakFreezeAfterOneFrozenDay(): Readonly<{
  availableCredits: number;
  capacity: number;
  balanceUnits: number;
  unitsPerCredit: number;
  earnedUnitsPerStreakDay: number;
  nextCreditProgressUnits: number;
  nextCreditRequiredUnits: number;
}> {
  return {
    availableCredits: 1,
    capacity: 2,
    balanceUnits: 11,
    unitsPerCredit: 10,
    earnedUnitsPerStreakDay: streakFreezePolicy.earnedUnitsPerStreakDay,
    nextCreditProgressUnits: 1,
    nextCreditRequiredUnits: 10,
  };
}

export function createInclusiveLocalDateRange(from: string, to: string): ReadonlyArray<string> {
  const dates: Array<string> = [];
  let currentDate = from;

  while (currentDate <= to) {
    dates.push(currentDate);
    currentDate = shiftLocalDate(currentDate, 1);
  }

  return dates;
}

function createQueryResult<Row extends QueryResultRow>(rows: ReadonlyArray<Row>): pg.QueryResult<Row> {
  return {
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    rows: [...rows],
    fields: [],
  };
}

function isStringArray(value: SqlValue | undefined): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function assertDailyReviewCountQueryUsesCanonicalLocalDate(text: string): void {
  const usesCanonicalLocalDate = text.includes("review_events.reviewed_local_date")
    && text.includes("timezone(COALESCE(review_events.reviewed_time_zone, $3), review_events.reviewed_at_client)::date")
    && text.includes("review_events.reviewed_by_user_id = $2")
    && text.includes("review_events.reviewed_at_client >= (($4::date - 3)::timestamp AT TIME ZONE $3)")
    && text.includes("review_events.reviewed_at_client < (($5::date + 3)::timestamp AT TIME ZONE $3)")
    && text.includes("review_event_local_dates.review_date BETWEEN $4::date AND $5::date");

  if (!usesCanonicalLocalDate) {
    throw new Error("Daily review count query must group and filter by canonical review local date, user, and client-time bounds");
  }
}

export function createProgressExecutor(
  fixture: ProgressExecutorFixture,
): Readonly<{
  executor: DatabaseExecutor;
  recordedQueries: ReadonlyArray<RecordedQuery>;
}> {
  const recordedQueries: Array<RecordedQuery> = [];
  let scope: ScopeState = {
    userId: null,
    workspaceId: null,
  };

  const executor: DatabaseExecutor = {
    async query<Row extends QueryResultRow>(
      text: string,
      params: ReadonlyArray<SqlValue>,
    ): Promise<pg.QueryResult<Row>> {
      recordedQueries.push({ text, params });

      if (text.includes("set_config('app.user_id', $1, true)")) {
        const userId = typeof params[0] === "string" ? params[0] : String(params[0]);
        const workspaceIdValue = typeof params[1] === "string" ? params[1] : String(params[1]);
        scope = {
          userId,
          workspaceId: workspaceIdValue === "" ? null : workspaceIdValue,
        };
        return createQueryResult<QueryResultRow>([]) as pg.QueryResult<Row>;
      }

      if (
        text.includes("WITH target_user AS")
        && text.includes("UPDATE org.user_settings AS user_settings")
        && text.includes("target_user.progress_time_zone IS DISTINCT FROM $2")
      ) {
        const userId = typeof params[0] === "string" ? params[0] : String(params[0]);
        if (scope.userId !== userId) {
          throw new Error("Progress timezone remember requires user scope");
        }

        if (!(userId in fixture.workspaceIdsByUser)) {
          return createQueryResult<QueryResultRow>([]) as pg.QueryResult<Row>;
        }

        return createQueryResult<QueryResultRow>([
          {
            user_id: userId,
            updated: false,
          },
        ]) as pg.QueryResult<Row>;
      }

      if (
        text.includes("SELECT memberships.workspace_id")
        && text.includes("FROM org.workspace_memberships memberships")
      ) {
        const userId = typeof params[0] === "string" ? params[0] : String(params[0]);
        if (scope.userId !== userId || scope.workspaceId !== null) {
          throw new Error("Workspace membership query requires user scope without a workspace");
        }

        return createQueryResult<WorkspaceMembershipRow>(
          (fixture.workspaceIdsByUser[userId] ?? []).map((workspaceId) => ({ workspace_id: workspaceId })),
        ) as unknown as pg.QueryResult<Row>;
      }

      if (
        text.includes("WITH target_review_events AS")
        && text.includes("progress.refresh_current_study_day")
      ) {
        const userId = typeof params[0] === "string" ? params[0] : String(params[0]);
        const workspaceId = typeof params[2] === "string" ? params[2] : String(params[2]);
        if (scope.userId !== userId || scope.workspaceId !== workspaceId) {
          throw new Error("Active review day materialization requires user scope and workspace RLS scope");
        }

        return createQueryResult<ActiveReviewDayMaterializationRow>([
          {
            review_events_materialized: 0,
            active_review_days_upserted: 0,
          },
        ]) as unknown as pg.QueryResult<Row>;
      }

      if (
        text.includes("FROM progress.user_active_review_days AS active_days")
        && text.includes("ORDER BY active_days.local_date ASC")
      ) {
        const userId = typeof params[0] === "string" ? params[0] : String(params[0]);
        if (scope.userId !== userId) {
          throw new Error("Active review date query requires matching user scope");
        }

        const rows = [...(fixture.activeReviewDateRowsByUser[userId] ?? [])]
          .sort((left, right) => left.review_date.localeCompare(right.review_date));
        return createQueryResult<ReviewDateRow>(rows) as unknown as pg.QueryResult<Row>;
      }

      if (
        text.includes("AS review_sequence_id")
        && text.includes("FROM unnest($1::uuid[]) AS requested_workspace_ids(workspace_id)")
      ) {
        const workspaceIdsParam = params[0];
        if (!isStringArray(workspaceIdsParam)) {
          throw new Error("Review-history watermark query requires workspace id array parameter");
        }

        if (scope.userId === null || scope.workspaceId === null) {
          throw new Error("Review-history watermark query requires workspace scope");
        }

        const rows = workspaceIdsParam.map((workspaceId) => {
          if (workspaceId !== scope.workspaceId) {
            throw new Error("Review-history watermark query requires matching workspace scope");
          }

          const reviewSequenceId = fixture.reviewSequenceIdsByWorkspaceId[workspaceId];
          if (reviewSequenceId === undefined) {
            throw new Error(`Missing review-history watermark fixture for ${workspaceId}`);
          }

          return {
            workspace_id: workspaceId,
            review_sequence_id: reviewSequenceId,
            cancellation_sequence_id: 0,
          };
        }).sort((left, right) => left.workspace_id.localeCompare(right.workspace_id));

        return createQueryResult<ReviewHistoryWatermarkRow>(rows) as unknown as pg.QueryResult<Row>;
      }

      if (text.includes("FROM content.practice_answers")) {
        const [userId, workspaceId, from, to] = params;
        if (scope.userId !== userId || scope.workspaceId !== workspaceId || scope.workspaceId === null) {
          throw new Error("Practice progress requires matching user and workspace scope");
        }

        const key = `${workspaceId}|${userId}|${from}|${to}`;
        const row = fixture.practiceByRequest?.[key] ?? {
          answer_count: 0,
          distinct_card_count: 0,
          practice_sequence_id: 0,
        };
        return createQueryResult<PracticeProgressRow>([row]) as unknown as pg.QueryResult<Row>;
      }

      if (
        text.includes("FROM content.effective_review_events AS review_events")
        && text.includes("COUNT(*)::int AS review_count")
      ) {
        assertDailyReviewCountQueryUsesCanonicalLocalDate(text);
        const workspaceId = typeof params[0] === "string" ? params[0] : String(params[0]);
        const userId = typeof params[1] === "string" ? params[1] : String(params[1]);
        const from = typeof params[3] === "string" ? params[3] : String(params[3]);
        const to = typeof params[4] === "string" ? params[4] : String(params[4]);
        if (scope.userId !== userId || scope.workspaceId !== workspaceId) {
          throw new Error("Review history query requires matching user and workspace scope");
        }

        const key = `${workspaceId}|${userId}|${from}|${to}`;
        return createQueryResult<DailyReviewCountRow>(
          fixture.reviewRowsByRequest[key] ?? [],
        ) as unknown as pg.QueryResult<Row>;
      }

      if (
        text.includes("FROM content.cards AS cards")
        && text.includes("COUNT(*) FILTER (WHERE cards.due_at IS NULL)::int AS new_count")
      ) {
        const workspaceId = typeof params[0] === "string" ? params[0] : String(params[0]);
        const timeZone = typeof params[1] === "string" ? params[1] : String(params[1]);
        if (scope.userId === null || scope.workspaceId !== workspaceId) {
          throw new Error("Review schedule query requires matching workspace scope");
        }

        if (!(params[2] instanceof Date)) {
          throw new Error("Review schedule query requires generatedAt as a Date parameter");
        }

        const key = `${workspaceId}|${timeZone}`;
        const rows = fixture.reviewScheduleRowsByRequest[key];
        if (rows === undefined) {
          throw new Error(`Missing review schedule fixture rows for ${key}`);
        }

        return createQueryResult<ReviewScheduleCountRow>(rows) as unknown as pg.QueryResult<Row>;
      }

      if (text.includes("WITH user_review_events AS MATERIALIZED (") && text.includes("AS lifetime_days")) {
        if (scope.workspaceId !== params[0] || scope.userId !== params[1]) {
          throw new Error("Progress insights query requires matching user and workspace scope");
        }
        return createQueryResult<QueryResultRow>([
          { lifetime_days: [], cards_met_count: 0, relearned_count: 0, timing_days: [] },
        ]) as unknown as pg.QueryResult<Row>;
      }

      throw new Error(`Unexpected progress query: ${text}`);
    },
  };

  return {
    executor,
    recordedQueries,
  };
}
