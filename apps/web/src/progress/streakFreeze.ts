import type {
  ProgressSummary,
  StreakDay,
  StreakDayState,
  StreakFreeze,
} from "../types";

export const streakFreezePolicy: StreakFreezePolicy = {
  startCapacity: 2,
  maxCapacity: 2,
  unitsPerCredit: 10,
  earnedUnitsPerStreakDay: 1,
};

export type StreakFreezePolicy = Readonly<{
  startCapacity: number;
  maxCapacity: number;
  unitsPerCredit: number;
  earnedUnitsPerStreakDay: number;
}>;

export type StreakFreezeEvaluation = Readonly<{
  currentStreakDays: number;
  longestStreakDays: number;
  streakFreeze: StreakFreeze;
  streakDays: ReadonlyArray<StreakDay>;
}>;

type StreakComputationState = Readonly<{
  balanceUnits: number;
  currentStreakDays: number;
  longestStreakDays: number;
  hasActiveSegment: boolean;
  lastEvaluatedDate: string | null;
}>;

const localDatePattern = /^\d{4}-\d{2}-\d{2}$/;

function parseLocalDatePart(value: string, start: number, end: number): number {
  return Number.parseInt(value.slice(start, end), 10);
}

function assertLocalDate(value: string, fieldName: string): void {
  if (localDatePattern.test(value) === false) {
    throw new Error(`${fieldName} must be a YYYY-MM-DD date`);
  }

  const year = parseLocalDatePart(value, 0, 4);
  const month = parseLocalDatePart(value, 5, 7);
  const day = parseLocalDatePart(value, 8, 10);
  const parsedDate = new Date(Date.UTC(year, month - 1, day));

  if (
    parsedDate.getUTCFullYear() !== year
    || parsedDate.getUTCMonth() !== month - 1
    || parsedDate.getUTCDate() !== day
  ) {
    throw new Error(`${fieldName} must be a YYYY-MM-DD date`);
  }
}

function createUtcDateFromLocalDate(value: string): Date {
  const year = parseLocalDatePart(value, 0, 4);
  const month = parseLocalDatePart(value, 5, 7);
  const day = parseLocalDatePart(value, 8, 10);
  return new Date(Date.UTC(year, month - 1, day));
}

function formatUtcDateAsLocalDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function shiftLocalDate(value: string, offsetDays: number): string {
  const date = createUtcDateFromLocalDate(value);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return formatUtcDateAsLocalDate(date);
}

function validateStreakFreezePolicy(policy: StreakFreezePolicy): void {
  if (Number.isInteger(policy.startCapacity) === false || policy.startCapacity < 0) {
    throw new Error("streak freeze startCapacity must be a non-negative integer");
  }

  if (Number.isInteger(policy.maxCapacity) === false || policy.maxCapacity < 0) {
    throw new Error("streak freeze maxCapacity must be a non-negative integer");
  }

  if (Number.isInteger(policy.unitsPerCredit) === false || policy.unitsPerCredit <= 0) {
    throw new Error("streak freeze unitsPerCredit must be a positive integer");
  }

  if (Number.isInteger(policy.earnedUnitsPerStreakDay) === false || policy.earnedUnitsPerStreakDay < 0) {
    throw new Error("streak freeze earnedUnitsPerStreakDay must be a non-negative integer");
  }
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function isCoherentStreakFreeze(streakFreeze: StreakFreeze): boolean {
  if (
    isNonNegativeSafeInteger(streakFreeze.availableCredits) === false
    || isNonNegativeSafeInteger(streakFreeze.capacity) === false
    || isNonNegativeSafeInteger(streakFreeze.balanceUnits) === false
    || isNonNegativeSafeInteger(streakFreeze.unitsPerCredit) === false
    || isNonNegativeSafeInteger(streakFreeze.earnedUnitsPerStreakDay) === false
    || isNonNegativeSafeInteger(streakFreeze.nextCreditProgressUnits) === false
    || isNonNegativeSafeInteger(streakFreeze.nextCreditRequiredUnits) === false
    || streakFreeze.unitsPerCredit <= 0
    || streakFreeze.nextCreditRequiredUnits !== streakFreeze.unitsPerCredit
  ) {
    return false;
  }

  const maximumBalanceUnits = streakFreeze.capacity * streakFreeze.unitsPerCredit;
  if (Number.isSafeInteger(maximumBalanceUnits) === false || streakFreeze.balanceUnits > maximumBalanceUnits) {
    return false;
  }

  const expectedAvailableCredits = Math.min(
    streakFreeze.capacity,
    Math.floor(streakFreeze.balanceUnits / streakFreeze.unitsPerCredit),
  );
  const expectedNextCreditProgressUnits = expectedAvailableCredits >= streakFreeze.capacity
    ? 0
    : streakFreeze.balanceUnits % streakFreeze.unitsPerCredit;

  return streakFreeze.availableCredits === expectedAvailableCredits
    && streakFreeze.nextCreditProgressUnits === expectedNextCreditProgressUnits;
}

function assertSortedActiveReviewLocalDates(sortedActiveReviewLocalDates: ReadonlyArray<string>): void {
  let previousDate: string | null = null;

  for (const reviewDate of sortedActiveReviewLocalDates) {
    assertLocalDate(reviewDate, "active review local date");
    if (previousDate !== null && previousDate >= reviewDate) {
      throw new Error("active review local dates must be sorted ascending without duplicates");
    }

    previousDate = reviewDate;
  }
}

function getMaximumBalanceUnits(policy: StreakFreezePolicy): number {
  return policy.maxCapacity * policy.unitsPerCredit;
}

function getInitialBalanceUnits(policy: StreakFreezePolicy): number {
  return Math.min(policy.startCapacity, policy.maxCapacity) * policy.unitsPerCredit;
}

function clampBalanceUnits(balanceUnits: number, policy: StreakFreezePolicy): number {
  return Math.min(balanceUnits, getMaximumBalanceUnits(policy));
}

function addStreakDayEarnedUnits(balanceUnits: number, policy: StreakFreezePolicy): number {
  return clampBalanceUnits(balanceUnits + policy.earnedUnitsPerStreakDay, policy);
}

function getAvailableCredits(balanceUnits: number, policy: StreakFreezePolicy): number {
  return Math.min(policy.maxCapacity, Math.floor(balanceUnits / policy.unitsPerCredit));
}

function createStreakFreezeFromFields(
  balanceUnits: number,
  capacity: number,
  unitsPerCredit: number,
  earnedUnitsPerStreakDay: number,
): StreakFreeze {
  const maximumBalanceUnits = capacity * unitsPerCredit;
  const clampedBalanceUnits = Math.min(balanceUnits, maximumBalanceUnits);
  const availableCredits = Math.min(capacity, Math.floor(clampedBalanceUnits / unitsPerCredit));

  return {
    availableCredits,
    capacity,
    balanceUnits: clampedBalanceUnits,
    unitsPerCredit,
    earnedUnitsPerStreakDay,
    nextCreditProgressUnits: availableCredits >= capacity ? 0 : clampedBalanceUnits % unitsPerCredit,
    nextCreditRequiredUnits: unitsPerCredit,
  };
}

function createStreakFreeze(balanceUnits: number, policy: StreakFreezePolicy): StreakFreeze {
  return createStreakFreezeFromFields(
    clampBalanceUnits(balanceUnits, policy),
    policy.maxCapacity,
    policy.unitsPerCredit,
    policy.earnedUnitsPerStreakDay,
  );
}

function createInitialState(policy: StreakFreezePolicy): StreakComputationState {
  return {
    balanceUnits: getInitialBalanceUnits(policy),
    currentStreakDays: 0,
    longestStreakDays: 0,
    hasActiveSegment: false,
    lastEvaluatedDate: null,
  };
}

function addReviewedDay(
  state: StreakComputationState,
  date: string,
  policy: StreakFreezePolicy,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  const balanceUnits = addStreakDayEarnedUnits(
    state.hasActiveSegment ? state.balanceUnits : getInitialBalanceUnits(policy),
    policy,
  );
  const currentStreakDays = state.hasActiveSegment ? state.currentStreakDays + 1 : 1;
  statesByDate.set(date, "reviewed");

  return {
    balanceUnits,
    currentStreakDays,
    longestStreakDays: Math.max(state.longestStreakDays, currentStreakDays),
    hasActiveSegment: true,
    lastEvaluatedDate: date,
  };
}

function addFrozenDay(
  state: StreakComputationState,
  date: string,
  policy: StreakFreezePolicy,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  const balanceUnitsAfterSpend = state.balanceUnits - policy.unitsPerCredit;
  const balanceUnits = addStreakDayEarnedUnits(balanceUnitsAfterSpend, policy);
  const currentStreakDays = state.currentStreakDays + 1;
  statesByDate.set(date, "frozen");

  return {
    balanceUnits,
    currentStreakDays,
    longestStreakDays: Math.max(state.longestStreakDays, currentStreakDays),
    hasActiveSegment: true,
    lastEvaluatedDate: date,
  };
}

function addMissedDay(
  state: StreakComputationState,
  date: string,
  policy: StreakFreezePolicy,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  statesByDate.set(date, "missed");

  return {
    balanceUnits: getInitialBalanceUnits(policy),
    currentStreakDays: 0,
    longestStreakDays: state.longestStreakDays,
    hasActiveSegment: false,
    lastEvaluatedDate: date,
  };
}

function addPendingDay(
  state: StreakComputationState,
  date: string,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  statesByDate.set(date, "pending");

  return {
    ...state,
    lastEvaluatedDate: date,
  };
}

function addNonReviewedCompletedDay(
  state: StreakComputationState,
  date: string,
  policy: StreakFreezePolicy,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  if (state.hasActiveSegment && getAvailableCredits(state.balanceUnits, policy) > 0) {
    return addFrozenDay(state, date, policy, statesByDate);
  }

  return addMissedDay(state, date, policy, statesByDate);
}

function addNonReviewedDaysBeforeReview(
  state: StreakComputationState,
  nextReviewDate: string,
  policy: StreakFreezePolicy,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  let currentState = state;
  let currentDate = currentState.lastEvaluatedDate === null
    ? nextReviewDate
    : shiftLocalDate(currentState.lastEvaluatedDate, 1);

  while (currentState.lastEvaluatedDate !== null && currentDate < nextReviewDate) {
    currentState = addNonReviewedCompletedDay(currentState, currentDate, policy, statesByDate);
    currentDate = shiftLocalDate(currentDate, 1);
  }

  return currentState;
}

function addTrailingDaysThroughToday(
  state: StreakComputationState,
  today: string,
  policy: StreakFreezePolicy,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  let currentState = state;
  let currentDate = currentState.lastEvaluatedDate === null
    ? today
    : shiftLocalDate(currentState.lastEvaluatedDate, 1);

  while (currentDate <= today) {
    currentState = currentDate === today
      ? addPendingDay(currentState, currentDate, statesByDate)
      : addNonReviewedCompletedDay(currentState, currentDate, policy, statesByDate);
    currentDate = shiftLocalDate(currentDate, 1);
  }

  return currentState;
}

function createStreakDays(statesByDate: ReadonlyMap<string, StreakDayState>): ReadonlyArray<StreakDay> {
  return [...statesByDate.entries()]
    .sort(([leftDate], [rightDate]) => leftDate.localeCompare(rightDate))
    .map(([date, state]) => ({
      date,
      state,
    }));
}

export function createDefaultStreakFreeze(): StreakFreeze {
  validateStreakFreezePolicy(streakFreezePolicy);
  return createStreakFreeze(getInitialBalanceUnits(streakFreezePolicy), streakFreezePolicy);
}

export function addReviewedDayToStreakFreeze(streakFreeze: StreakFreeze): StreakFreeze {
  if (isCoherentStreakFreeze(streakFreeze) === false) {
    throw new Error("Cannot add reviewed day to incoherent streak freeze object");
  }

  return createStreakFreezeFromFields(
    streakFreeze.balanceUnits + streakFreeze.earnedUnitsPerStreakDay,
    streakFreeze.capacity,
    streakFreeze.unitsPerCredit,
    streakFreeze.earnedUnitsPerStreakDay,
  );
}

function applyReviewedDays(
  initial: StreakComputationState,
  dates: ReadonlyArray<string>,
  statesByDate: Map<string, StreakDayState>,
): StreakComputationState {
  return dates.reduce<StreakComputationState>(
    (state, reviewDate) => addReviewedDay(
      addNonReviewedDaysBeforeReview(state, reviewDate, streakFreezePolicy, statesByDate),
      reviewDate,
      streakFreezePolicy,
      statesByDate,
    ),
    initial,
  );
}

export function reportedYesterdayFrozen(summary: ProgressSummary, yesterday: string): boolean {
  if (!summary.hasReviewedToday) return summary.lastReviewedOn !== null && summary.lastReviewedOn < yesterday;
  const completed = summary.currentStreakDays - 1;
  if (completed < 2) return false;
  // The run starts on a reviewed day. If it is the only earlier answer, yesterday was frozen.
  if (summary.activeReviewDays === 2) return true;
  const { capacity, balanceUnits, unitsPerCredit, earnedUnitsPerStreakDay } = summary.streakFreeze;
  // In a short run two spends cannot earn back a credit. One spend followed by just
  // yesterday's and today's earnings places that spend on yesterday.
  return earnedUnitsPerStreakDay > 0 && (completed - 2) * earnedUnitsPerStreakDay < unitsPerCredit
    && balanceUnits === (capacity - 1) * unitsPerCredit + 2 * earnedUnitsPerStreakDay;
}

// A partial local history can omit the start of the current streak. Rewind only its known suffix.
export function projectReportedStreak(
  summary: ProgressSummary,
  yesterdayChange: "reviewed" | "removed" | null,
  hasReviewedToday: boolean,
): Pick<StreakFreezeEvaluation, "currentStreakDays" | "streakFreeze"> {
  const { streakFreeze: freeze } = summary;
  const { capacity, unitsPerCredit, earnedUnitsPerStreakDay } = freeze;
  const lostYesterday = yesterdayChange === "removed";
  const rewind = Number(summary.hasReviewedToday) + Number(lostYesterday);
  let currentStreakDays = summary.currentStreakDays - rewind;
  let balanceUnits = freeze.balanceUnits;
  // At capacity, a short streak cannot have spent and replenished even one credit.
  // For longer streaks only the lower bound before the capped earnings is certain.
  if (balanceUnits < capacity * unitsPerCredit || (summary.currentStreakDays - 1) * earnedUnitsPerStreakDay >= unitsPerCredit) {
    balanceUnits = Math.max(0, balanceUnits - rewind * earnedUnitsPerStreakDay);
  }
  if (yesterdayChange === "reviewed") {
    balanceUnits += unitsPerCredit;
  } else if (lostYesterday && currentStreakDays > 0 && balanceUnits >= unitsPerCredit) {
    balanceUnits += earnedUnitsPerStreakDay - unitsPerCredit;
    currentStreakDays++;
  } else if (currentStreakDays <= 0 || lostYesterday) {
    balanceUnits = getInitialBalanceUnits(streakFreezePolicy);
    currentStreakDays = 0;
  }
  if (hasReviewedToday) {
    balanceUnits += earnedUnitsPerStreakDay;
    currentStreakDays++;
  }
  return {
    currentStreakDays,
    streakFreeze: createStreakFreezeFromFields(balanceUnits, capacity, unitsPerCredit, earnedUnitsPerStreakDay),
  };
}

// Evaluate older history once. A live badge only replays dates covered by the Undo stack.
export function prepareStreakBadge(
  sortedDates: ReadonlyArray<string>,
  firstMutableDate: string,
  today: string,
): (activeDates: ReadonlyArray<string>) => Pick<StreakFreezeEvaluation, "currentStreakDays" | "streakFreeze"> {
  const prior = sortedDates.filter((date) => date < firstMutableDate);
  const recent = sortedDates.filter((date) => date >= firstMutableDate && date <= today);
  const states = new Map<string, StreakDayState>();
  const reviewed = applyReviewedDays(createInitialState(streakFreezePolicy), prior, states);
  const initial = addNonReviewedDaysBeforeReview(reviewed, firstMutableDate, streakFreezePolicy, states);
  return (activeDates) => {
    const dates = [...new Set([...recent, ...activeDates])].sort();
    const days = new Map<string, StreakDayState>();
    const after = applyReviewedDays(initial, dates, days);
    const final = addTrailingDaysThroughToday(after, today, streakFreezePolicy, days);
    return { currentStreakDays: final.currentStreakDays, streakFreeze: createStreakFreeze(final.balanceUnits, streakFreezePolicy) };
  };
}

export function evaluateProgressStreakFreeze(
  sortedActiveReviewLocalDates: ReadonlyArray<string>,
  today: string,
): StreakFreezeEvaluation {
  validateStreakFreezePolicy(streakFreezePolicy);
  assertLocalDate(today, "today");
  assertSortedActiveReviewLocalDates(sortedActiveReviewLocalDates);

  const statesByDate = new Map<string, StreakDayState>();
  const activeReviewLocalDatesThroughToday = sortedActiveReviewLocalDates.filter((reviewDate) => reviewDate <= today);
  const stateAfterReviews = applyReviewedDays(createInitialState(streakFreezePolicy), activeReviewLocalDatesThroughToday, statesByDate);
  const finalState = addTrailingDaysThroughToday(stateAfterReviews, today, streakFreezePolicy, statesByDate);

  return {
    currentStreakDays: finalState.currentStreakDays,
    longestStreakDays: finalState.longestStreakDays,
    streakFreeze: createStreakFreeze(finalState.balanceUnits, streakFreezePolicy),
    streakDays: createStreakDays(statesByDate),
  };
}
