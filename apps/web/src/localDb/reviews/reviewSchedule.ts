import {
  malformedDueAtBucketMillis,
  nullDueAtBucketMillis,
  parseDueAtMillis,
} from "../../appData/domain/dueAt";
import { isCardDue, isCardEligibleForReview } from "../../appData/domain";
import {
  progressReviewScheduleBucketKeys,
  type Card,
  type CloudSettings,
  type Deck,
  type ProgressReviewSchedule,
  type ProgressReviewScheduleBucket,
  type ProgressReviewScheduleBucketKey,
  type ProgressReviewScheduleInput,
} from "../../types";
import { shiftLocalDate } from "../../progress/progressDates";
import {
  closeDatabaseAfter,
  describeIndexedDbError,
  type CloudSettingsRecord,
  type ReviewModeScope,
  type StoredCard,
  type StoredReviewDeferral,
} from "../core/database";
import {
  compareCardOutboxRecords,
  isScheduleRelevantCardOutboxRecord,
  listOutboxRecordsForWorkspaces,
  type PersistedOutboxRecord,
  type CardUpsertOutboxRecord,
} from "../sync/outbox";
import { loadDeckRecord } from "../cards/decks";
import { hasHydratedHotState } from "../cards/workspace";
import { SyncCacheOwnerChangedError } from "../sync/cloudSettings";
import { iterateLocalStoredCardsByDueAtMillisAscAfter, readNonDeletedStoredCard, requestStoredCard } from "../cards/cards";
import { requestActiveReviewDeferrals, requestReviewDeferral, reviewModeScope } from "./reviewModes";

export type ReviewDeferrals = Readonly<{
  ownerKey: ReviewModeScope["ownerKey"] | null;
  byCardId: ReadonlyMap<string, StoredReviewDeferral>;
}>;

export function reviewScopeForSettings(workspaceId: string, settings: CloudSettings): ReviewModeScope {
  return reviewModeScope(workspaceId, settings.linkedUserId === null
    ? { replicaId: settings.installationId }
    : { userId: settings.linkedUserId });
}

// A missing owner is anonymous. A session and settings changing separately have no usable scope yet.
export function reviewScreenOwnerKey(
  workspaceId: string | null,
  settings: CloudSettings | null,
  userId: string | null,
): ReviewDeferrals["ownerKey"] | undefined {
  if (workspaceId === null) return null;
  if (settings === null) return userId === null ? null : reviewModeScope(workspaceId, { userId }).ownerKey;
  if (userId !== null && settings.linkedUserId !== userId) return undefined;
  return reviewScopeForSettings(workspaceId, settings).ownerKey;
}

export function readReviewRequest<T>(request: IDBRequest<T>, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(describeIndexedDbError(message, request.error));
  });
}

export function requestReviewSettings(transaction: IDBTransaction): IDBRequest<CloudSettingsRecord | undefined> {
  return transaction.objectStore("meta").get("cloud_settings");
}

export function requireReviewOwner(expected: CloudSettings | null, actual: CloudSettings | null): void {
  if (actual?.linkedUserId !== expected?.linkedUserId || actual?.installationId !== expected?.installationId
    || (actual?.cloudState === "guest") !== (expected?.cloudState === "guest")) {
    throw new SyncCacheOwnerChangedError("Local review cache ownership changed. Reload the page.");
  }
}

async function loadReviewScope(transaction: IDBTransaction, workspaceId: string): Promise<ReviewModeScope | null> {
  const record = await readReviewRequest(requestReviewSettings(transaction), "IndexedDB review owner read failed");
  return record === undefined ? null : reviewScopeForSettings(workspaceId, record.settings);
}

export async function loadReviewDeferrals(
  transaction: IDBTransaction,
  workspaceId: string,
  nowTimestamp: number,
): Promise<ReviewDeferrals> {
  const scope = await loadReviewScope(transaction, workspaceId);
  const byCardId = new Map<string, StoredReviewDeferral>();
  if (scope === null) return { ownerKey: null, byCardId };
  const rows = await readReviewRequest(
    requestActiveReviewDeferrals(transaction, scope, nowTimestamp), "IndexedDB review deferrals read failed",
  );
  for (const row of rows) byCardId.set(row.cardId, row);
  return { ownerKey: scope.ownerKey, byCardId };
}

type ScheduleCard = Pick<StoredCard, "cardId" | "metadata" | "fsrsLastReviewedAt" | "fsrsLastReviewedAtMillis"
  | "dueAt" | "dueAtMillis" | "status" | "deletedAt">;

export function reviewDeferralUntilMillis(card: ScheduleCard, deferrals: ReviewDeferrals): number | null {
  return applicableDeferralUntilMillis(card, deferrals.byCardId.get(card.cardId));
}

export function applicableDeferralUntilMillis(card: ScheduleCard, row: StoredReviewDeferral | undefined): number | null {
  // Tag maintenance also advances the revision. Resets with an unchanged review instant clear the personal row.
  if (row === undefined || row.maintenanceRevision > (card.metadata.maintenanceRevision ?? 0)) return null;
  if (row.fsrsLastReviewedAt === null) return card.fsrsLastReviewedAt === null ? row.activeUntilMillis : null;
  return card.fsrsLastReviewedAtMillis !== null && parseDueAtMillis(row.fsrsLastReviewedAt) === card.fsrsLastReviewedAtMillis
    ? row.activeUntilMillis
    : null;
}

function reviewAvailableAtMillis(
  card: ScheduleCard,
  deferredUntilMillis: number | null,
  nowTimestamp: number,
): number | null {
  if (!isCardEligibleForReview(card) || (card.dueAt !== null && card.dueAtMillis === null)) return null;
  return Math.max(card.dueAtMillis ?? nowTimestamp, deferredUntilMillis ?? nowTimestamp);
}

export type ReviewUndoPin = Readonly<{ cardId: string; operationId: string }>;

export function canPresentReviewCard(
  card: Card,
  now: number,
  deferredUntilMillis: number | null,
  holdOperationId: string | undefined,
  pin: ReviewUndoPin | undefined,
): boolean {
  return isCardDue(card, now) && (deferredUntilMillis === null || deferredUntilMillis <= now
    || (holdOperationId !== undefined && pin?.cardId === card.cardId && pin.operationId === holdOperationId));
}

export type ReviewDeferralCard = Readonly<{
  cardId: string;
  card: Card | null;
  deferredUntilMillis: number | null;
  holdOperationId?: string;
}>;

export function loadReviewDeferralCards(
  workspaceId: string,
  cardIds: ReadonlySet<string>,
  deckId?: string,
): Promise<Readonly<{
  ownerKey: ReviewDeferrals["ownerKey"];
  cards: ReadonlyArray<ReviewDeferralCard>;
  deck?: Deck | null;
}>> {
  return closeDatabaseAfter(async (database) => {
    const transaction = database.transaction(
      deckId === undefined ? ["cards", "meta", "reviewDeferrals"] : ["cards", "meta", "reviewDeferrals", "decks"], "readonly",
    );
    const [scope, deck] = await Promise.all([
      loadReviewScope(transaction, workspaceId),
      deckId === undefined ? undefined : loadDeckRecord(transaction, workspaceId, deckId),
    ]);
    const store = transaction.objectStore("cards");
    const cards = await Promise.all([...cardIds].map(async (cardId): Promise<ReviewDeferralCard> => {
      const [stored, row] = await Promise.all([
        readReviewRequest(requestStoredCard(store, workspaceId, cardId), "IndexedDB review card read failed"),
        scope === null ? undefined : readReviewRequest(
          requestReviewDeferral(transaction, scope, cardId), "IndexedDB review deferral read failed",
        ),
      ]);
      if (stored === undefined || !isCardEligibleForReview(stored)) return { cardId, card: null, deferredUntilMillis: null };
      return {
        cardId, card: readNonDeletedStoredCard(stored),
        deferredUntilMillis: applicableDeferralUntilMillis(stored, row), holdOperationId: row?.lastOperationId,
      };
    }));
    return { ownerKey: scope?.ownerKey ?? null, deck, cards };
  });
}

export async function loadReviewCardForRollback(
  workspaceId: string,
  cardId: string,
  deckId?: string,
  pin?: ReviewUndoPin,
): Promise<Readonly<{ ownerKey: ReviewDeferrals["ownerKey"]; card: Card | null; deck?: Deck | null }>> {
  const { ownerKey, deck, cards } = await loadReviewDeferralCards(workspaceId, new Set([cardId]), deckId);
  const { card, deferredUntilMillis, holdOperationId } = cards[0];
  const now = Date.now();
  return { ownerKey, deck, card: card !== null && canPresentReviewCard(card, now, deferredUntilMillis, holdOperationId, pin) ? card : null };
}

// Include the card ID when resuming so even a large group of identical times stays bounded.
async function iterateCountRecords(
  index: IDBIndex,
  workspaceId: string,
  upper: IDBValidKey,
  sortKey: (record: StoredCard) => string | number,
  onRecord: (record: StoredCard) => void,
): Promise<void> {
  const pageSize = 128;
  let range = IDBKeyRange.bound([workspaceId], upper);
  while (true) {
    const page = await readReviewRequest<Array<StoredCard>>(index.getAll(range, pageSize), "IndexedDB review count page failed");
    for (const record of page) onRecord(record);
    if (page.length < pageSize) return;
    const last = page[page.length - 1];
    range = IDBKeyRange.bound([workspaceId, sortKey(last), last.cardId], upper, true);
  }
}

export function iterateReviewCountCards(
  transaction: IDBTransaction,
  workspaceId: string,
  deferrals: ReviewDeferrals,
  nowTimestamp: number,
  onCard: (card: Card, availableAt: number | null, deferredUntilMillis: number | null) => void,
): Promise<void> {
  const index = transaction.objectStore("cards").index("workspaceId_createdAt_cardId");
  return iterateCountRecords(index, workspaceId, [workspaceId, []], (record) => record.createdAt, (record) => {
    const card = readNonDeletedStoredCard(record);
    if (card === null) return;
    const deferredUntilMillis = reviewDeferralUntilMillis(record, deferrals);
    onCard(card, reviewAvailableAtMillis(record, deferredUntilMillis, nowTimestamp), deferredUntilMillis);
  });
}

export type WorkspaceReviewAvailability = Readonly<{
  ownerKey: ReviewDeferrals["ownerKey"];
  deferredDueCardIds?: ReadonlySet<string>;
  dueCount: number;
  nextDueAtMillis: number | null;
}>;

export async function loadWorkspaceReviewAvailability(
  transaction: IDBTransaction,
  workspaceId: string,
  nowTimestamp: number,
): Promise<WorkspaceReviewAvailability> {
  const deferrals = await loadReviewDeferrals(transaction, workspaceId, nowTimestamp);
  const index = transaction.objectStore("cards").index("workspaceId_dueAtBucketMillis_cardId");
  const deferredDueCardIds = new Set<string>();
  let dueCount = 0;
  let nextDueAtMillis: number | null = null;

  function count(card: ScheduleCard): void {
    const until = reviewDeferralUntilMillis(card, deferrals);
    const availableAt = reviewAvailableAtMillis(card, until, nowTimestamp);
    if (availableAt === null) return;
    if (until !== null && (card.dueAtMillis ?? nowTimestamp) <= nowTimestamp) deferredDueCardIds.add(card.cardId);
    if (availableAt <= nowTimestamp) dueCount += 1;
    else if (nextDueAtMillis === null || availableAt < nextDueAtMillis) nextDueAtMillis = availableAt;
  }

  await iterateCountRecords(index, workspaceId, [workspaceId, nowTimestamp, []], readStoredDueAtBucketMillis, count);
  await iterateLocalStoredCardsByDueAtMillisAscAfter(transaction, workspaceId, nowTimestamp, (card) => {
    count(card);
    // Later can only move a timed card forward from its indexed due time.
    return nextDueAtMillis === null || card.dueAtMillis === null || card.dueAtMillis < nextDueAtMillis;
  });
  return {
    ownerKey: deferrals.ownerKey, dueCount, nextDueAtMillis,
    ...(deferredDueCardIds.size === 0 ? {} : { deferredDueCardIds }),
  };
}

type LocalDateParts = Readonly<{
  year: number;
  month: number;
  day: number;
}>;

type ZonedDateTimeParts = LocalDateParts & Readonly<{
  hour: number;
  minute: number;
  second: number;
}>;

type ReviewScheduleBucketRange = Readonly<{
  key: ProgressReviewScheduleBucketKey;
  keyRange: IDBKeyRange;
  acceptsDueAtBucketMillis: (dueAtBucketMillis: number) => boolean;
}>;

type ReviewScheduleBoundaryMillis = Readonly<{
  startOfTomorrowMillis: number;
  startOfDay8Millis: number;
  startOfDay31Millis: number;
  startOfDay91Millis: number;
  startOfDay361Millis: number;
  startOfDay721Millis: number;
}>;

type ScheduleRelevantCardTotalChange = Readonly<{
  wasEligible: boolean;
  isEligible: boolean;
}>;

const localDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/;
// Module-scoped cache: Intl.DateTimeFormat allocation is hot during per-card
// bucket assignment, so reuse a formatter per timeZone across calls.
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function parseIntegerPart(value: string): number {
  const parsedValue = Number.parseInt(value, 10);
  if (Number.isNaN(parsedValue)) {
    throw new Error(`Local date part is not numeric: ${value}`);
  }

  return parsedValue;
}

function parseLocalDateParts(value: string): LocalDateParts {
  const match = localDatePattern.exec(value);
  if (match === null) {
    throw new Error(`Invalid review schedule local date: ${value}`);
  }

  const yearText = match[1];
  const monthText = match[2];
  const dayText = match[3];
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    throw new Error(`Review schedule local date parts are missing: ${value}`);
  }

  const parts: LocalDateParts = {
    year: parseIntegerPart(yearText),
    month: parseIntegerPart(monthText),
    day: parseIntegerPart(dayText),
  };
  const normalizedDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  normalizedDate.setUTCFullYear(parts.year);

  if (
    normalizedDate.getUTCFullYear() !== parts.year
    || normalizedDate.getUTCMonth() !== parts.month - 1
    || normalizedDate.getUTCDate() !== parts.day
  ) {
    throw new Error(`Invalid review schedule local date: ${value}`);
  }

  return parts;
}

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  const existingFormatter = dateTimeFormatters.get(timeZone);
  if (existingFormatter !== undefined) {
    return existingFormatter;
  }

  const nextFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  dateTimeFormatters.set(timeZone, nextFormatter);
  return nextFormatter;
}

function getRequiredDateTimePart(
  parts: ReadonlyArray<Intl.DateTimeFormatPart>,
  partType: "year" | "month" | "day" | "hour" | "minute" | "second",
): string {
  const partValue = parts.find((part) => part.type === partType)?.value;
  if (partValue === undefined || partValue === "") {
    throw new Error(`Review schedule timezone date is missing ${partType}`);
  }

  return partValue;
}

function getZonedDateTimeParts(date: Date, timeZone: string): ZonedDateTimeParts {
  const parts = getDateTimeFormatter(timeZone).formatToParts(date);

  return {
    year: parseIntegerPart(getRequiredDateTimePart(parts, "year")),
    month: parseIntegerPart(getRequiredDateTimePart(parts, "month")),
    day: parseIntegerPart(getRequiredDateTimePart(parts, "day")),
    hour: parseIntegerPart(getRequiredDateTimePart(parts, "hour")),
    minute: parseIntegerPart(getRequiredDateTimePart(parts, "minute")),
    second: parseIntegerPart(getRequiredDateTimePart(parts, "second")),
  };
}

function getTimeZoneOffsetMillis(date: Date, timeZone: string): number {
  const parts = getZonedDateTimeParts(date, timeZone);
  const localAsUtcMillis = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );

  return localAsUtcMillis - date.getTime();
}

function formatZonedLocalDate(date: Date, timeZone: string): string {
  const parts = getZonedDateTimeParts(date, timeZone);
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${parts.year}-${month}-${day}`;
}

function calculateLocalDateStartMillis(localDate: string, timeZone: string): number {
  const parts = parseLocalDateParts(localDate);
  const localUtcMillis = Date.UTC(parts.year, parts.month - 1, parts.day);
  let candidateMillis = localUtcMillis;

  for (let attemptIndex = 0; attemptIndex < 4; attemptIndex += 1) {
    const offsetMillis = getTimeZoneOffsetMillis(new Date(candidateMillis), timeZone);
    const nextCandidateMillis = localUtcMillis - offsetMillis;
    if (nextCandidateMillis === candidateMillis) {
      if (formatZonedLocalDate(new Date(candidateMillis), timeZone) !== localDate) {
        throw new Error(`Could not resolve review schedule local date start: localDate=${localDate}, timeZone=${timeZone}`);
      }

      return candidateMillis;
    }

    candidateMillis = nextCandidateMillis;
  }

  if (formatZonedLocalDate(new Date(candidateMillis), timeZone) !== localDate) {
    throw new Error(`Could not resolve review schedule local date start: localDate=${localDate}, timeZone=${timeZone}`);
  }

  return candidateMillis;
}

function buildReviewScheduleBoundaryMillis(input: ProgressReviewScheduleInput): ReviewScheduleBoundaryMillis {
  return {
    startOfTomorrowMillis: calculateLocalDateStartMillis(shiftLocalDate(input.today, 1), input.timeZone),
    startOfDay8Millis: calculateLocalDateStartMillis(shiftLocalDate(input.today, 8), input.timeZone),
    startOfDay31Millis: calculateLocalDateStartMillis(shiftLocalDate(input.today, 31), input.timeZone),
    startOfDay91Millis: calculateLocalDateStartMillis(shiftLocalDate(input.today, 91), input.timeZone),
    startOfDay361Millis: calculateLocalDateStartMillis(shiftLocalDate(input.today, 361), input.timeZone),
    startOfDay721Millis: calculateLocalDateStartMillis(shiftLocalDate(input.today, 721), input.timeZone),
  };
}

function makeWorkspaceDueAtBucketExactRange(workspaceId: string, dueAtBucketMillis: number): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, dueAtBucketMillis], [workspaceId, dueAtBucketMillis, []]);
}

function makeWorkspaceDueAtBucketBeforeRange(workspaceId: string, upperDueAtBucketMillisExclusive: number): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId], [workspaceId, upperDueAtBucketMillisExclusive], false, true);
}

function makeWorkspaceDueAtBucketHalfOpenRange(
  workspaceId: string,
  lowerDueAtBucketMillisInclusive: number,
  upperDueAtBucketMillisExclusive: number,
): IDBKeyRange {
  return IDBKeyRange.bound(
    [workspaceId, lowerDueAtBucketMillisInclusive],
    [workspaceId, upperDueAtBucketMillisExclusive],
    false,
    true,
  );
}

function makeWorkspaceDueAtBucketFromRange(
  workspaceId: string,
  lowerDueAtBucketMillisInclusive: number,
): IDBKeyRange {
  return IDBKeyRange.bound([workspaceId, lowerDueAtBucketMillisInclusive], [workspaceId, []]);
}

function isNullDueAtBucketMillis(dueAtBucketMillis: number): boolean {
  return dueAtBucketMillis === nullDueAtBucketMillis;
}

function isMalformedDueAtBucketMillis(dueAtBucketMillis: number): boolean {
  return dueAtBucketMillis === malformedDueAtBucketMillis;
}

function isValidTimedDueAtBucketMillis(dueAtBucketMillis: number): boolean {
  return isNullDueAtBucketMillis(dueAtBucketMillis) === false
    && isMalformedDueAtBucketMillis(dueAtBucketMillis) === false;
}

function parseScheduleRelevantCardTotalChange(
  outboxRecord: CardUpsertOutboxRecord,
  previousChange: ScheduleRelevantCardTotalChange | undefined,
): ScheduleRelevantCardTotalChange {
  const operation = outboxRecord.operation;

  if (operation.payload.cardId !== operation.entityId) {
    throw new Error(
      `Pending card upsert operation entityId does not match payload cardId: operationId=${operation.operationId}, entityId=${operation.entityId}, cardId=${operation.payload.cardId}`,
    );
  }

  const knownPreviousEligibility = previousChange?.isEligible ?? outboxRecord.wasReviewEligible;
  return {
    wasEligible: previousChange?.wasEligible ?? outboxRecord.wasReviewEligible
      ?? (operation.payload.createdAt !== operation.clientUpdatedAt),
    isEligible: operation.payload.deletedAt === null
      && outboxRecord.canonicalCardDeleted !== true
      && (operation.payload.status === undefined ? knownPreviousEligibility ?? true : operation.payload.status === "active"),
  };
}

function calculatePendingReviewScheduleCardTotalDelta(
  outboxRecords: ReadonlyArray<PersistedOutboxRecord>,
): number {
  const changesByCardId = new Map<string, ScheduleRelevantCardTotalChange>();
  const cardOutboxRecords = outboxRecords
    .filter(isScheduleRelevantCardOutboxRecord)
    .sort(compareCardOutboxRecords);

  for (const outboxRecord of cardOutboxRecords) {
    const key = JSON.stringify([outboxRecord.workspaceId, outboxRecord.operation.entityId]);
    changesByCardId.set(key, parseScheduleRelevantCardTotalChange(outboxRecord, changesByCardId.get(key)));
  }

  return [...changesByCardId.values()].reduce(
    (totalDelta, change) => totalDelta + Number(change.isEligible) - Number(change.wasEligible),
    0,
  );
}

function buildReviewScheduleBucketRanges(
  workspaceId: string,
  boundaries: ReviewScheduleBoundaryMillis,
): ReadonlyArray<ReviewScheduleBucketRange> {
  return [
    {
      key: "new",
      keyRange: makeWorkspaceDueAtBucketExactRange(workspaceId, nullDueAtBucketMillis),
      acceptsDueAtBucketMillis: isNullDueAtBucketMillis,
    },
    {
      key: "today",
      keyRange: makeWorkspaceDueAtBucketBeforeRange(workspaceId, boundaries.startOfTomorrowMillis),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
    {
      key: "days1To7",
      keyRange: makeWorkspaceDueAtBucketHalfOpenRange(
        workspaceId,
        boundaries.startOfTomorrowMillis,
        boundaries.startOfDay8Millis,
      ),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
    {
      key: "days8To30",
      keyRange: makeWorkspaceDueAtBucketHalfOpenRange(
        workspaceId,
        boundaries.startOfDay8Millis,
        boundaries.startOfDay31Millis,
      ),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
    {
      key: "days31To90",
      keyRange: makeWorkspaceDueAtBucketHalfOpenRange(
        workspaceId,
        boundaries.startOfDay31Millis,
        boundaries.startOfDay91Millis,
      ),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
    {
      key: "days91To360",
      keyRange: makeWorkspaceDueAtBucketHalfOpenRange(
        workspaceId,
        boundaries.startOfDay91Millis,
        boundaries.startOfDay361Millis,
      ),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
    {
      key: "years1To2",
      keyRange: makeWorkspaceDueAtBucketHalfOpenRange(
        workspaceId,
        boundaries.startOfDay361Millis,
        boundaries.startOfDay721Millis,
      ),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
    {
      key: "later",
      keyRange: makeWorkspaceDueAtBucketFromRange(workspaceId, boundaries.startOfDay721Millis),
      acceptsDueAtBucketMillis: isValidTimedDueAtBucketMillis,
    },
  ];
}

function readStoredDueAtBucketMillis(record: StoredCard): number {
  if (typeof record.dueAtBucketMillis !== "number" || Number.isFinite(record.dueAtBucketMillis) === false) {
    throw new Error(`Stored card dueAtBucketMillis must be finite: workspaceId=${record.workspaceId}, cardId=${record.cardId}`);
  }

  return record.dueAtBucketMillis;
}

type WorkspaceReviewScheduleBucketCounts = ReadonlyMap<ProgressReviewScheduleBucketKey, number>;

type ReviewScheduleBucketCountsByWorkspace = ReadonlyMap<string, WorkspaceReviewScheduleBucketCounts>;

type ReviewScheduleSnapshot = Readonly<{
  bucketCountsByWorkspace: ReviewScheduleBucketCountsByWorkspace;
}>;

function makeEmptyBucketCounts(): Map<ProgressReviewScheduleBucketKey, number> {
  const counts = new Map<ProgressReviewScheduleBucketKey, number>();
  for (const bucketKey of progressReviewScheduleBucketKeys) {
    counts.set(bucketKey, 0);
  }

  return counts;
}

function makeZeroBucketRecord(): Record<ProgressReviewScheduleBucketKey, number> {
  return {
    new: 0,
    today: 0,
    days1To7: 0,
    days8To30: 0,
    days31To90: 0,
    days91To360: 0,
    years1To2: 0,
    later: 0,
  };
}

function readBucketCount(
  counts: WorkspaceReviewScheduleBucketCounts,
  bucketKey: ProgressReviewScheduleBucketKey,
  workspaceId: string,
): number {
  const value = counts.get(bucketKey);
  if (value === undefined) {
    throw new Error(`Review schedule bucket count is missing: workspaceId=${workspaceId}, bucketKey=${bucketKey}`);
  }

  return value;
}

// Reads bucket counts for every workspace and asserts there are no active
// cards with malformed dueAt sentinels. ALL cursor requests are issued inside a
// single readonly transaction so the resulting snapshot is internally
// consistent: a concurrent readwrite transaction cannot interleave between the
// per-(workspace, bucket) reads, which would otherwise let a moved card be
// counted twice (or zero times) and break the contract `totalCards == sum(buckets)`.
function readReviewScheduleSnapshot(
  database: IDBDatabase,
  workspaceIds: ReadonlyArray<string>,
  input: ProgressReviewScheduleInput,
): Promise<ReviewScheduleSnapshot> {
  return new Promise((resolve, reject) => {
    const boundaries = buildReviewScheduleBoundaryMillis(input);
    const transaction = database.transaction(["cards"], "readonly");
    const cardsIndex = transaction.objectStore("cards").index("workspaceId_dueAtBucketMillis_cardId");
    const bucketCountsByWorkspace = new Map<string, Map<ProgressReviewScheduleBucketKey, number>>();
    let pendingMalformedRejection: Error | null = null;

    function failTransaction(error: Error): void {
      if (pendingMalformedRejection !== null) {
        return;
      }

      pendingMalformedRejection = error;
      // Best-effort abort so oncomplete does not also resolve. Errors here are
      // surfaced via reject below.
      try {
        transaction.abort();
      } catch (abortError: unknown) {
        // Ignore: the transaction may already be inactive; the saved error is
        // returned via reject regardless.
        void abortError;
      }
    }

    transaction.onerror = () => {
      if (pendingMalformedRejection !== null) {
        reject(pendingMalformedRejection);
        return;
      }

      reject(describeIndexedDbError("IndexedDB review schedule transaction failed", transaction.error));
    };

    transaction.onabort = () => {
      if (pendingMalformedRejection !== null) {
        reject(pendingMalformedRejection);
        return;
      }

      reject(describeIndexedDbError("IndexedDB review schedule transaction aborted", transaction.error));
    };

    transaction.oncomplete = () => {
      if (pendingMalformedRejection !== null) {
        reject(pendingMalformedRejection);
        return;
      }

      resolve({ bucketCountsByWorkspace });
    };

    for (const workspaceId of workspaceIds) {
      const workspaceCounts = makeEmptyBucketCounts();
      bucketCountsByWorkspace.set(workspaceId, workspaceCounts);

      // Active-card bucket counts.
      for (const bucketRange of buildReviewScheduleBucketRanges(workspaceId, boundaries)) {
        const cursorRequest = cardsIndex.openCursor(bucketRange.keyRange, "next");
        cursorRequest.onerror = () => {
          failTransaction(describeIndexedDbError(
            `IndexedDB review schedule cursor failed: workspaceId=${workspaceId}, bucketKey=${bucketRange.key}`,
            cursorRequest.error,
          ));
        };
        cursorRequest.onsuccess = () => {
          try {
            const cursor = cursorRequest.result;
            if (cursor === null) {
              return;
            }

            const record = cursor.value as StoredCard;
            const dueAtBucketMillis = readStoredDueAtBucketMillis(record);
            if (isCardEligibleForReview(record) && bucketRange.acceptsDueAtBucketMillis(dueAtBucketMillis)) {
              workspaceCounts.set(bucketRange.key, readBucketCount(workspaceCounts, bucketRange.key, workspaceId) + 1);
            }

            cursor.continue();
          } catch (error: unknown) {
            failTransaction(error instanceof Error ? error : new Error(String(error)));
          }
        };
      }

      // Malformed-dueAt sentinel scan: any active card here means upstream
      // logic produced an unparseable dueAt and we must refuse to build the
      // schedule rather than silently miscount.
      const malformedRequest = cardsIndex.openCursor(
        makeWorkspaceDueAtBucketExactRange(workspaceId, malformedDueAtBucketMillis),
        "next",
      );
      malformedRequest.onerror = () => {
        failTransaction(describeIndexedDbError(
          `IndexedDB malformed due schedule cursor failed: workspaceId=${workspaceId}`,
          malformedRequest.error,
        ));
      };
      malformedRequest.onsuccess = () => {
        try {
          const cursor = malformedRequest.result;
          if (cursor === null) {
            return;
          }

          const record = cursor.value as StoredCard;
          if (isCardEligibleForReview(record)) {
            failTransaction(new Error(
              `Cannot build review schedule: card has invalid dueAt: workspaceId=${record.workspaceId}, cardId=${record.cardId}`,
            ));
            return;
          }

          cursor.continue();
        } catch (error: unknown) {
          failTransaction(error instanceof Error ? error : new Error(String(error)));
        }
      };
    }
  });
}

function sumBucketCounts(buckets: ReadonlyArray<ProgressReviewScheduleBucket>): number {
  return buckets.reduce((totalCards, bucket) => totalCards + bucket.count, 0);
}

function mergeWorkspaceBucketCounts(
  bucketCountsByWorkspace: ReviewScheduleBucketCountsByWorkspace,
): ReadonlyArray<ProgressReviewScheduleBucket> {
  const totals = makeZeroBucketRecord();

  for (const [workspaceId, workspaceCounts] of bucketCountsByWorkspace) {
    for (const bucketKey of progressReviewScheduleBucketKeys) {
      totals[bucketKey] += readBucketCount(workspaceCounts, bucketKey, workspaceId);
    }
  }

  return progressReviewScheduleBucketKeys.map((bucketKey): ProgressReviewScheduleBucket => ({
    key: bucketKey,
    count: totals[bucketKey],
  }));
}

export async function loadLocalProgressReviewSchedule(
  workspaceIds: ReadonlyArray<string>,
  input: ProgressReviewScheduleInput,
): Promise<ProgressReviewSchedule> {
  if (workspaceIds.length === 0) {
    const buckets = progressReviewScheduleBucketKeys.map((bucketKey): ProgressReviewScheduleBucket => ({
      key: bucketKey,
      count: 0,
    }));

    return {
      timeZone: input.timeZone,
      generatedAt: null,
      reviewHistoryWatermarks: [],
      totalCards: 0,
      buckets,
    };
  }

  return closeDatabaseAfter(async (database) => {
    const snapshot = await readReviewScheduleSnapshot(database, workspaceIds, input);
    const buckets = mergeWorkspaceBucketCounts(snapshot.bucketCountsByWorkspace);

    return {
      timeZone: input.timeZone,
      generatedAt: null,
      reviewHistoryWatermarks: [],
      totalCards: sumBucketCounts(buckets),
      buckets,
    };
  });
}

export async function hasPendingProgressReviewScheduleCardChanges(
  workspaceIds: ReadonlyArray<string>,
): Promise<boolean> {
  if (workspaceIds.length === 0) {
    return false;
  }

  const outboxRecords = await listOutboxRecordsForWorkspaces(workspaceIds);
  return outboxRecords.some((record) => isScheduleRelevantCardOutboxRecord(record)
    || record.studyEntry?.payload.kind === "review_rating");
}

export async function calculatePendingProgressReviewScheduleCardTotalDelta(
  workspaceIds: ReadonlyArray<string>,
): Promise<number> {
  if (workspaceIds.length === 0) {
    return 0;
  }

  const outboxRecords = await listOutboxRecordsForWorkspaces(workspaceIds);
  return calculatePendingReviewScheduleCardTotalDelta(outboxRecords);
}

export async function hasCompleteLocalProgressReviewScheduleCoverage(
  workspaceIds: ReadonlyArray<string>,
): Promise<boolean> {
  const hydrationStates: ReadonlyArray<boolean> = await Promise.all(
    workspaceIds.map((workspaceId) => hasHydratedHotState(workspaceId)),
  );

  return hydrationStates.every((hasHydratedWorkspaceHotState) => hasHydratedWorkspaceHotState);
}
