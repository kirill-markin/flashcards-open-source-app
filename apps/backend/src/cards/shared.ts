import { createHash } from "node:crypto";
import type { DatabaseExecutor } from "../database";
import { HttpError } from "../shared/errors";
import { incomingLwwMetadataWins, normalizeIsoTimestamp } from "../sync/conflicts/lww";
import { insertSyncChange, type HotChangeWriteLock } from "../sync/replication/changes";
import type {
  Card,
  CardMetadata,
  CardMaintenanceRow,
  CardMutationMetadata,
  CardRow,
  CardSourceMetadata,
  DeckSummary,
  DeckSummaryRow,
  ReviewEvent,
  ReviewHistoryItem,
  ReviewHistoryRow,
  TimestampValue,
} from "./types";
import { normalizeOnboardingDemo } from "./onboardingDemo";
import type { LegacyEffortLevel } from "../sync/contracts/legacyEffort";

/**
 * Whether two stored tag lists differ in what they hold rather than in the order they hold it.
 *
 * Card and deck authoring analytics share this comparison (`../productAnalytics/catalog.ts`).
 *
 * Order is ignored because a client that stores the same tags in a different order from the one the
 * server happens to hold would otherwise make every push of an untouched entity look like an edit,
 * permanently, on an append-only table. Multiplicity is not ignored: a card row written before the
 * card write paths deduped may still hold a tag twice, mapCard below passes a card row's tags
 * through exactly as stored, and comparing as a set would call dropping that duplicate no change at
 * all. That half of the rationale belongs to the card caller alone. A stored deck can never present
 * a duplicate here, because mapDeck parses every deck row it returns through normalizeDeckTags,
 * which dedupes (../decks/index.ts), so both sides of the deck comparison are unique before they
 * arrive and only the order rule does any work there.
 *
 * The cost runs the other way and is accepted: reordering tags and changing nothing else is not
 * counted as an edit.
 */
export function authoredTagsChanged(
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): boolean {
  if (before.length !== after.length) {
    return true;
  }

  const sortedBefore = [...before].sort();
  const sortedAfter = [...after].sort();
  return sortedBefore.some((tag, index) => tag !== sortedAfter[index]);
}

type CardAuthoredFields = Readonly<{
  frontText: string;
  backText: string;
  tags: ReadonlyArray<string>;
}>;

/**
 * Whether a write changed what a person authored on a card.
 *
 * Both sides must be values the database held or returned, never a request body: an offline-first
 * client re-sends every field of a card on every push, so "the request named this field" carries no
 * information about whether anything changed.
 */
export function cardAuthoringFieldsChanged(before: CardAuthoredFields, after: CardAuthoredFields): boolean {
  if (before.frontText !== after.frontText || before.backText !== after.backText) {
    return true;
  }

  return authoredTagsChanged(before.tags, after.tags);
}

export function orderedTagsChanged(
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): boolean {
  return before.length !== after.length || before.some((tag, index) => tag !== after[index]);
}

export const CARD_COLUMNS = [
  "card_id, front_text, back_text, card_type, metadata, tags, effort_level, due_at, created_at, reps, lapses,",
  "fsrs_card_state, fsrs_step_index, fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at, fsrs_scheduled_days,",
  "client_updated_at, last_modified_by_replica_id, last_operation_id, updated_at, deleted_at, status",
].join(" ");

export const REVIEWABLE_CARD_COLUMNS = [
  "card_id, front_text, back_text, due_at, reps, lapses,",
  "fsrs_card_state, fsrs_step_index, fsrs_stability, fsrs_difficulty, fsrs_last_reviewed_at, fsrs_scheduled_days",
].join(" ");

export const CARD_SELECT = [
  "SELECT",
  CARD_COLUMNS,
  "FROM content.cards",
].join(" ");

// Server writers that publish their own card version invalidate an earlier pull correction.
export const ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL =
  "CASE WHEN maintenance_snapshot_published_at = client_updated_at THEN maintenance_snapshot_lww_at END";

export function monotonicCardTimestampSql(incomingAt: string): Readonly<{ authoredAt: string; publishedAt: string }> {
  const after = (timestamp: string): string => (
    `GREATEST(${incomingAt}, date_trunc('milliseconds', ${timestamp}) + interval '1 millisecond')`
  );
  return {
    authoredAt: after(`COALESCE(${ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL}, client_updated_at)`),
    publishedAt: after("client_updated_at"),
  };
}

export type CardSnapshotVersionRow = CardRow & Pick<CardMaintenanceRow, "maintenance_snapshot_lww_at">;

export async function loadCardRowForMutation(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
): Promise<CardSnapshotVersionRow | undefined> {
  const result = await executor.query<CardSnapshotVersionRow>(
    [
      "SELECT", CARD_COLUMNS,
      `, ${ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL} AS maintenance_snapshot_lww_at FROM content.cards`,
      "WHERE workspace_id = $1 AND card_id = $2",
      "FOR UPDATE",
    ].join(" "),
    [workspaceId, cardId],
  );

  return result.rows[0];
}

export type CardSnapshotRow = CardMaintenanceRow & Readonly<{
  study_fenced: boolean;
  status_lww: CardMutationMetadata | null;
}>;

export async function loadCardSnapshotRowForMutation(
  executor: DatabaseExecutor,
  workspaceId: string,
  cardId: string,
): Promise<CardSnapshotRow | undefined> {
  const result = await executor.query<CardSnapshotRow>(
    [
      "SELECT", CARD_COLUMNS,
      ", status_lww, maintenance_revision, maintenance_reset_at, maintenance_tag_removals,",
      "EXISTS (SELECT 1 FROM content.study_card_fences WHERE workspace_id = $1 AND card_id = $2) AS study_fenced,",
      `${ACTIVE_MAINTENANCE_SNAPSHOT_LWW_AT_SQL} AS maintenance_snapshot_lww_at`,
      "FROM content.cards WHERE workspace_id = $1 AND card_id = $2 FOR UPDATE",
    ].join(" "),
    [workspaceId, cardId],
  );
  return result.rows[0];
}

export function toIsoString(value: TimestampValue): string {
  if (value instanceof Date) {
    return value.toISOString();
  }

  return new Date(value).toISOString();
}

export function toDate(value: TimestampValue): Date {
  if (value instanceof Date) {
    return value;
  }

  return new Date(value);
}

export function toNumber(value: string | number): number {
  return typeof value === "number" ? value : Number.parseInt(value, 10);
}

export function normalizeCardMutationMetadata(
  metadata: CardMutationMetadata,
): CardMutationMetadata {
  return {
    clientUpdatedAt: normalizeIsoTimestamp(metadata.clientUpdatedAt, "clientUpdatedAt"),
    lastModifiedByReplicaId: metadata.lastModifiedByReplicaId,
    lastOperationId: metadata.lastOperationId,
  };
}

export function normalizeRequiredCardText(value: string, fieldName: string): string {
  const normalizedValue = value.trim();
  if (normalizedValue === "") {
    throw new HttpError(400, `${fieldName} must not be empty`);
  }

  return normalizedValue;
}

export function normalizeOptionalCardText(value: string): string {
  return value.trim();
}

export function dedupeCardTags(tags: ReadonlyArray<string>): ReadonlyArray<string> {
  const dedupedTags: Array<string> = [];
  const existingTags = new Set<string>();

  for (const tag of tags) {
    if (existingTags.has(tag)) {
      continue;
    }

    existingTags.add(tag);
    dedupedTags.push(tag);
  }

  return dedupedTags;
}

export function normalizeCardType(cardType: string | undefined): string {
  if (cardType === undefined) {
    return "basic";
  }

  const trimmedCardType = cardType.trim();
  return trimmedCardType === "" ? "basic" : trimmedCardType;
}

function expectCardMetadataRecord(value: unknown, context: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${context} must be a JSON object`);
  }

  return value as Readonly<Record<string, unknown>>;
}

function expectNullableCardMetadataString(value: unknown, fieldName: string): string | null {
  if (value === null || typeof value === "string") {
    return value;
  }

  throw new Error(`${fieldName} must be a string or null`);
}

function normalizeCardSourceMetadata(value: unknown): CardSourceMetadata | null {
  if (value === null) {
    return null;
  }

  const record = expectCardMetadataRecord(value, "metadata.source");
  return {
    label: expectNullableCardMetadataString(record.label, "metadata.source.label"),
    author: expectNullableCardMetadataString(record.author, "metadata.source.author"),
    comment: expectNullableCardMetadataString(record.comment, "metadata.source.comment"),
    createdAt: expectNullableCardMetadataString(record.createdAt, "metadata.source.createdAt"),
    importedAt: expectNullableCardMetadataString(record.importedAt, "metadata.source.importedAt"),
    importId: expectNullableCardMetadataString(record.importId, "metadata.source.importId"),
  };
}

export function normalizeCardMetadata(metadata: unknown): CardMetadata {
  const record = expectCardMetadataRecord(metadata, "metadata");
  if (record.version !== 1) {
    throw new Error("metadata.version must be 1");
  }

  const onboardingDemo = normalizeOnboardingDemo(record.onboardingDemo);
  return {
    version: 1,
    source: normalizeCardSourceMetadata(record.source),
    ...(record.creationKind === "user_added" && onboardingDemo === undefined
      ? { creationKind: record.creationKind }
      : {}),
    ...(onboardingDemo === undefined ? {} : { onboardingDemo }),
  };
}

export function createDefaultCardSourceMetadata(createdAt: string): CardSourceMetadata {
  return {
    label: null,
    author: null,
    comment: null,
    createdAt: normalizeIsoTimestamp(createdAt, "metadata.source.createdAt"),
    importedAt: null,
    importId: null,
  };
}

export function createDefaultCardMetadata(createdAt: string): CardMetadata {
  return {
    version: 1,
    source: createDefaultCardSourceMetadata(createdAt),
  };
}

// TODO(old-mobile-cutoff): Remove this legacy effort shim during final sync wire-drop cleanup.
export function appendLegacyEffortTag(
  tags: ReadonlyArray<string>,
  legacyEffortLevel: LegacyEffortLevel | undefined,
): ReadonlyArray<string> {
  const dedupedTags: Array<string> = [];
  const existingTags = new Set<string>();

  for (const tag of tags) {
    if (existingTags.has(tag)) {
      continue;
    }

    existingTags.add(tag);
    dedupedTags.push(tag);
  }

  if (
    legacyEffortLevel !== "medium"
    && legacyEffortLevel !== "long"
  ) {
    return dedupedTags;
  }

  if (!existingTags.has(legacyEffortLevel)) {
    dedupedTags.push(legacyEffortLevel);
  }

  return dedupedTags;
}

export function mapCard(row: CardRow): Card {
  return {
    cardId: row.card_id,
    frontText: row.front_text,
    backText: row.back_text,
    cardType: normalizeCardType(row.card_type),
    status: row.status,
    metadata: normalizeCardMetadata(row.metadata),
    tags: row.tags,
    dueAt: row.due_at === null ? null : toIsoString(row.due_at),
    createdAt: toIsoString(row.created_at),
    reps: row.reps,
    lapses: row.lapses,
    fsrsCardState: row.fsrs_card_state,
    fsrsStepIndex: row.fsrs_step_index,
    fsrsStability: row.fsrs_stability,
    fsrsDifficulty: row.fsrs_difficulty,
    fsrsLastReviewedAt: row.fsrs_last_reviewed_at === null
      ? null
      : toIsoString(row.fsrs_last_reviewed_at),
    fsrsScheduledDays: row.fsrs_scheduled_days,
    clientUpdatedAt: toIsoString(row.client_updated_at),
    lastModifiedByReplicaId: row.last_modified_by_replica_id,
    lastOperationId: row.last_operation_id,
    updatedAt: toIsoString(row.updated_at),
    deletedAt: row.deleted_at === null ? null : toIsoString(row.deleted_at),
  };
}

export function mapReviewHistoryItem(row: ReviewHistoryRow): ReviewHistoryItem {
  return {
    reviewEventId: row.review_event_id,
    workspaceId: row.workspace_id,
    cardId: row.card_id,
    replicaId: row.replica_id,
    clientEventId: row.client_event_id,
    rating: row.rating,
    reviewedAtClient: toIsoString(row.reviewed_at_client),
    reviewedAtServer: toIsoString(row.reviewed_at_server),
    reviewedTimeZone: row.reviewed_time_zone ?? undefined,
  };
}

export function toCardSnapshotLwwMetadata(
  card: Card,
  snapshotLwwAt: CardMaintenanceRow["maintenance_snapshot_lww_at"],
): CardMutationMetadata {
  // A correction must win on pull without advancing the authored snapshot's LWW position.
  return {
    clientUpdatedAt: snapshotLwwAt === null ? card.clientUpdatedAt : toIsoString(snapshotLwwAt),
    lastModifiedByReplicaId: card.lastModifiedByReplicaId,
    lastOperationId: card.lastOperationId,
  };
}

export function getCardWriteVersion(card: Card): string {
  return createHash("sha256").update(JSON.stringify([
    card.cardId,
    card.clientUpdatedAt,
    card.lastModifiedByReplicaId,
    card.lastOperationId,
  ])).digest("hex");
}

export function incomingStatusWins(metadata: CardMutationMetadata, row: CardSnapshotRow): boolean {
  return row.status_lww === null || incomingLwwMetadataWins(metadata, row.status_lww);
}

export async function recordCardSyncChange(
  executor: DatabaseExecutor,
  workspaceId: string,
  hotChangeWriteLock: HotChangeWriteLock,
  card: Card,
): Promise<number> {
  return insertSyncChange(
    executor,
    workspaceId,
    hotChangeWriteLock,
    "card",
    card.cardId,
    "upsert",
    card.lastModifiedByReplicaId,
    card.lastOperationId,
    card.clientUpdatedAt,
  );
}

export function mapDeckSummary(row: DeckSummaryRow): DeckSummary {
  return {
    totalCards: toNumber(row.total_cards),
    dueCards: toNumber(row.due_cards),
    newCards: toNumber(row.new_cards),
    reviewedCards: toNumber(row.reviewed_cards),
    totalReps: toNumber(row.total_reps),
    totalLapses: toNumber(row.total_lapses),
  };
}
