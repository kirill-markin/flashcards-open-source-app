import { randomUUID } from "node:crypto";
import {
  queryWithWorkspaceScopeReadOnly,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
} from "../database";
import { HttpError } from "../shared/errors";
import {
  incomingLwwMetadataWins,
  normalizeIsoTimestamp,
  type LwwMetadata,
} from "../sync/conflicts/lww";
import {
  buildTokenizedOrLikeClause,
  MAX_SEARCH_TOKEN_COUNT,
  tokenizeSearchText,
} from "../search/tokens";
import {
  decodeOpaqueCursor,
  encodeOpaqueCursor,
  type CursorPageInput,
} from "../shared/pagination";
import {
  findLatestSyncChangeId,
  insertSyncChange,
  lockWorkspaceSyncMetadataForHotChangesInExecutor,
  type HotChangeWriteLock,
} from "../sync/replication/changes";
import {
  createSyncConflictHttpError,
  findSyncConflictWorkspaceIdInExecutor,
} from "../sync/conflicts/fork";
import type { LegacyEffortLevel } from "../sync/contracts/legacyEffort";
import { isLegacyEffortLevel } from "../sync/contracts/legacyEffort";
import { appendLegacyEffortTag, authoredTagsChanged, orderedTagsChanged } from "../cards/shared";
import {
  collectContentAuthoringUpdate,
  collectContentChangeForCommitReceipt,
  collectContentCreation,
  collectContentDeletion,
  declareContentWriteAiChatClient,
  transactionWithWorkspaceScopeReportingContentWrites,
} from "../productAnalytics/serverFacts/contentWrites";
import type { AiChatRunClientDevice } from "../productAnalytics/serverFacts/reviewAnswers";

type TimestampValue = Date | string;
type ErrorFactory = (message: string) => Error;

export type DeckRow = Readonly<{
  deck_id: string;
  workspace_id: string;
  name: string;
  filter_definition: unknown;
  created_at: TimestampValue;
  client_updated_at: TimestampValue;
  last_modified_by_replica_id: string;
  last_operation_id: string;
  updated_at: TimestampValue;
  deleted_at: TimestampValue | null;
}>;

type RecordValue = Record<string, unknown>;

export type DeckFilterDefinition = Readonly<{
  version: 2;
  tags: ReadonlyArray<string>;
}>;

export type Deck = Readonly<{
  deckId: string;
  workspaceId: string;
  name: string;
  filterDefinition: DeckFilterDefinition;
  createdAt: string;
  clientUpdatedAt: string;
  lastModifiedByReplicaId: string;
  lastOperationId: string;
  updatedAt: string;
  deletedAt: string | null;
}>;

export type DeckPage = Readonly<{
  decks: ReadonlyArray<Deck>;
  nextCursor: string | null;
}>;

export type CreateDeckInput = Readonly<{
  name: string;
  filterDefinition: DeckFilterDefinition;
}>;

export type UpdateDeckInput = Readonly<{
  name: string;
  filterDefinition: DeckFilterDefinition;
}>;

export type DeckMutationMetadata = LwwMetadata;

export type DeckSnapshotInput = Readonly<{
  deckId: string;
  name: string;
  filterDefinition: DeckFilterDefinition;
  createdAt: string;
  deletedAt: string | null;
}>;

export type DeckMutationResult = Readonly<{
  deck: Deck;
  applied: boolean;
  changeId: number | null;
}>;

export type BulkCreateDeckItem = Readonly<{
  input: CreateDeckInput;
  metadata: DeckMutationMetadata;
}>;

export type BulkUpdateDeckItem = Readonly<{
  deckId: string;
  input: UpdateDeckInput;
  metadata: DeckMutationMetadata;
}>;

export type BulkDeleteDeckItem = Readonly<{
  deckId: string;
  metadata: DeckMutationMetadata;
}>;

export type BulkDeleteDecksResult = Readonly<{
  deletedDeckIds: ReadonlyArray<string>;
  deletedCount: number;
}>;

const MAX_DECK_BATCH_SIZE = 100;

type DeckPageCursor = Readonly<{
  createdAt: string;
  deckId: string;
}>;

function toIsoString(value: TimestampValue): string {
  if (value instanceof Date) {
    return value.toISOString();
  }

  return new Date(value).toISOString();
}

function createRequestError(message: string): HttpError {
  return new HttpError(400, message);
}

function throwError(errorFactory: ErrorFactory, message: string): never {
  throw errorFactory(message);
}

function expectRecord(
  value: unknown,
  context: string,
  errorFactory: ErrorFactory,
): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return throwError(errorFactory, `${context} must be a JSON object`);
  }

  return value as RecordValue;
}

function expectOnlyAllowedKeys(
  value: RecordValue,
  allowedKeys: ReadonlyArray<string>,
  context: string,
  errorFactory: ErrorFactory,
): void {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) {
      throwError(errorFactory, `${context} contains unsupported field: ${key}`);
    }
  }
}

function expectNonEmptyString(
  value: unknown,
  fieldName: string,
  errorFactory: ErrorFactory,
): string {
  if (typeof value !== "string") {
    return throwError(errorFactory, `${fieldName} must be a string`);
  }

  const trimmedValue = value.trim();
  if (trimmedValue === "") {
    return throwError(errorFactory, `${fieldName} must not be empty`);
  }

  return trimmedValue;
}

function normalizeLegacyDeckEffortLevels(
  value: unknown,
  fieldName: string,
  errorFactory: ErrorFactory,
): ReadonlyArray<LegacyEffortLevel> {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    return throwError(errorFactory, `${fieldName} must be an array`);
  }

  const uniqueValues = new Set<LegacyEffortLevel>();
  for (const item of value) {
    if (isLegacyEffortLevel(item) === false) {
      throwError(errorFactory, `${fieldName} must contain only fast, medium, or long`);
    }

    uniqueValues.add(item);
  }

  return [...uniqueValues];
}

function normalizeDeckTags(
  value: unknown,
  fieldName: string,
  errorFactory: ErrorFactory,
): ReadonlyArray<string> {
  if (!Array.isArray(value)) {
    return throwError(errorFactory, `${fieldName} must be an array of strings`);
  }

  const uniqueTags = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      throwError(errorFactory, `${fieldName} must be an array of strings`);
    }

    const normalizedTag = item.trim();
    if (normalizedTag === "") {
      throwError(errorFactory, `${fieldName} must contain only non-empty tags`);
    }

    uniqueTags.add(normalizedTag);
  }

  return [...uniqueTags];
}

function appendLegacyDeckEffortTags(
  tags: ReadonlyArray<string>,
  effortLevels: ReadonlyArray<LegacyEffortLevel>,
): ReadonlyArray<string> {
  return effortLevels.reduce<ReadonlyArray<string>>(
    (dedupedTags, effortLevel) => appendLegacyEffortTag(dedupedTags, effortLevel),
    tags,
  );
}

function normalizeDeckFilterDefinitionValues(
  tags: ReadonlyArray<string>,
  effortLevels: ReadonlyArray<LegacyEffortLevel>,
): DeckFilterDefinition {
  return {
    version: 2,
    tags: appendLegacyDeckEffortTags(tags, effortLevels),
  };
}

function parseDeckFilterDefinitionWithFactory(
  value: unknown,
  errorFactory: ErrorFactory,
): DeckFilterDefinition {
  const record = expectRecord(value, "filterDefinition", errorFactory);
  expectOnlyAllowedKeys(record, ["version", "effortLevels", "tags"], "filterDefinition", errorFactory);

  if (record.version !== 2) {
    throwError(errorFactory, "filterDefinition version must be 2");
  }

  // TODO(old-mobile-cutoff): Remove legacy effortLevels parsing during final wire-drop cleanup.
  return normalizeDeckFilterDefinitionValues(
    normalizeDeckTags(record.tags, "filterDefinition tags", errorFactory),
    normalizeLegacyDeckEffortLevels(record.effortLevels, "filterDefinition effortLevels", errorFactory),
  );
}

export function mapDeck(row: DeckRow): Deck {
  return {
    deckId: row.deck_id,
    workspaceId: row.workspace_id,
    name: row.name,
    filterDefinition: parseDeckFilterDefinitionWithFactory(
      row.filter_definition,
      (message) => new Error(`Stored deck filter definition is invalid: ${message}`),
    ),
    createdAt: toIsoString(row.created_at),
    clientUpdatedAt: toIsoString(row.client_updated_at),
    lastModifiedByReplicaId: row.last_modified_by_replica_id,
    lastOperationId: row.last_operation_id,
    updatedAt: toIsoString(row.updated_at),
    deletedAt: row.deleted_at === null ? null : toIsoString(row.deleted_at),
  };
}

/**
 * Whether a write changed what a person authored on a deck.
 *
 * A deck is a saved tag filter, so everything a person authors about one is its name and the tags
 * its filter selects. `DeckFilterDefinition` carries only `version` and `tags`, and `version` is the
 * stored shape rather than anything a person chose; `created_at`, the tombstone and the sync
 * bookkeeping columns are the rest of the row and none of them is authoring either.
 *
 * Both sides must be decks the database returned, never a request body: a client re-sends the whole
 * deck on every push, so "the request named this field" says nothing about whether it changed.
 *
 * Tags are compared by ../cards/shared.ts, which owns that rule for decks and cards alike.
 */
function deckAuthoringFieldsChanged(before: Deck, after: Deck): boolean {
  if (before.name !== after.name) {
    return true;
  }

  return authoredTagsChanged(before.filterDefinition.tags, after.filterDefinition.tags);
}

function decodeDeckPageCursor(cursor: string): DeckPageCursor {
  const decodedCursor = decodeOpaqueCursor(cursor, "cursor");
  if (decodedCursor.values.length !== 2) {
    throw createRequestError("cursor does not match the requested deck order");
  }

  const createdAt = decodedCursor.values[0];
  const deckId = decodedCursor.values[1];
  if (typeof createdAt !== "string" || typeof deckId !== "string") {
    throw createRequestError("cursor does not match the requested deck order");
  }

  return {
    createdAt,
    deckId,
  };
}

function normalizeDeckMutationMetadata(metadata: DeckMutationMetadata): DeckMutationMetadata {
  return {
    clientUpdatedAt: normalizeIsoTimestamp(metadata.clientUpdatedAt, "clientUpdatedAt"),
    lastModifiedByReplicaId: metadata.lastModifiedByReplicaId,
    lastOperationId: metadata.lastOperationId,
  };
}

function toDeckLwwMetadata(deck: Deck): DeckMutationMetadata {
  return {
    clientUpdatedAt: deck.clientUpdatedAt,
    lastModifiedByReplicaId: deck.lastModifiedByReplicaId,
    lastOperationId: deck.lastOperationId,
  };
}

async function recordDeckSyncChange(
  executor: DatabaseExecutor,
  workspaceId: string,
  hotChangeWriteLock: HotChangeWriteLock,
  deck: Deck,
): Promise<number> {
  return insertSyncChange(
    executor,
    workspaceId,
    hotChangeWriteLock,
    "deck",
    deck.deckId,
    "upsert",
    deck.lastModifiedByReplicaId,
    deck.lastOperationId,
    deck.clientUpdatedAt,
  );
}

function normalizeDeckSnapshotInput(input: DeckSnapshotInput): DeckSnapshotInput {
  return {
    deckId: input.deckId,
    name: input.name,
    filterDefinition: normalizeTypedDeckFilterDefinition(input.filterDefinition),
    createdAt: normalizeIsoTimestamp(input.createdAt, "createdAt"),
    deletedAt: input.deletedAt === null ? null : normalizeIsoTimestamp(input.deletedAt, "deletedAt"),
  };
}

export function parseDeckFilterDefinition(value: unknown): DeckFilterDefinition {
  return parseDeckFilterDefinitionWithFactory(value, createRequestError);
}

function normalizeDeckName(name: string): string {
  return expectNonEmptyString(name, "name", createRequestError);
}

function normalizeTypedDeckFilterDefinition(filterDefinition: DeckFilterDefinition): DeckFilterDefinition {
  return normalizeDeckFilterDefinitionValues(
    normalizeDeckTags(
      filterDefinition.tags,
      "filterDefinition tags",
      createRequestError,
    ),
    [],
  );
}

function normalizeCreateDeckInput(input: CreateDeckInput): CreateDeckInput {
  return {
    name: normalizeDeckName(input.name),
    filterDefinition: normalizeTypedDeckFilterDefinition(input.filterDefinition),
  };
}

function normalizeUpdateDeckInput(input: UpdateDeckInput): UpdateDeckInput {
  return {
    name: normalizeDeckName(input.name),
    filterDefinition: normalizeTypedDeckFilterDefinition(input.filterDefinition),
  };
}

function validateDeckBatchCount(count: number): void {
  if (count < 1) {
    throw createRequestError("Deck batch must contain at least one item");
  }

  if (count > MAX_DECK_BATCH_SIZE) {
    throw createRequestError(`Deck batch must contain at most ${MAX_DECK_BATCH_SIZE} items`);
  }
}

function validateUniqueDeckIds(deckIds: ReadonlyArray<string>): void {
  const uniqueDeckIds = new Set(deckIds);
  if (uniqueDeckIds.size !== deckIds.length) {
    throw createRequestError("Deck batch must not contain duplicate deckId values");
  }
}

export function parseCreateDeckInput(value: unknown): CreateDeckInput {
  const record = expectRecord(value, "request body", createRequestError);
  expectOnlyAllowedKeys(record, ["name", "filterDefinition"], "request body", createRequestError);

  return {
    name: expectNonEmptyString(record.name, "name", createRequestError),
    filterDefinition: parseDeckFilterDefinition(record.filterDefinition),
  };
}

export async function listDecksPage(
  userId: string,
  workspaceId: string,
  input: CursorPageInput,
): Promise<DeckPage> {
  if (input.limit < 1 || input.limit > MAX_DECK_BATCH_SIZE) {
    throw createRequestError(`limit must be an integer between 1 and ${MAX_DECK_BATCH_SIZE}`);
  }

  const decodedCursor = input.cursor === null ? null : decodeDeckPageCursor(input.cursor);
  const cursorClause = decodedCursor === null
    ? ""
    : "AND (created_at < $2 OR (created_at = $2 AND deck_id < $3))";
  const params = decodedCursor === null
    ? [workspaceId, input.limit + 1]
    : [workspaceId, new Date(decodedCursor.createdAt), decodedCursor.deckId, input.limit + 1];
  const limitParamIndex = decodedCursor === null ? 2 : 4;

  const result = await queryWithWorkspaceScopeReadOnly<DeckRow>(
    { userId, workspaceId },
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deleted_at IS NULL",
      cursorClause,
      "ORDER BY created_at DESC, deck_id DESC",
      `LIMIT $${limitParamIndex}`,
    ].join(" "),
    params,
  );

  const hasNextPage = result.rows.length > input.limit;
  const visibleRows = hasNextPage ? result.rows.slice(0, input.limit) : result.rows;
  const nextRow = hasNextPage ? visibleRows[visibleRows.length - 1] : undefined;

  return {
    decks: visibleRows.map(mapDeck),
    nextCursor: nextRow === undefined ? null : encodeOpaqueCursor([
      toIsoString(nextRow.created_at),
      nextRow.deck_id,
    ]),
  };
}

export async function listDecksInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
): Promise<ReadonlyArray<Deck>> {
  const result = await executor.query<DeckRow>(
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deleted_at IS NULL",
      "ORDER BY created_at DESC, deck_id DESC",
    ].join(" "),
    [workspaceId],
  );

  return result.rows.map(mapDeck);
}

export async function loadActiveDeckInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  deckId: string,
): Promise<Deck | null> {
  const result = await executor.query<DeckRow>(
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deck_id = $2 AND deleted_at IS NULL",
    ].join(" "),
    [workspaceId, deckId],
  );

  const row = result.rows[0];
  return row === undefined ? null : mapDeck(row);
}

export async function getDeck(userId: string, workspaceId: string, deckId: string): Promise<Deck> {
  const deck = await transactionWithWorkspaceScopeReadOnly(
    { userId, workspaceId },
    (executor) => loadActiveDeckInExecutor(executor, workspaceId, deckId),
  );
  if (deck === null) {
    throw new HttpError(404, "Deck not found");
  }

  return deck;
}

export async function getDecks(
  userId: string,
  workspaceId: string,
  deckIds: ReadonlyArray<string>,
): Promise<ReadonlyArray<Deck>> {
  validateDeckBatchCount(deckIds.length);
  validateUniqueDeckIds(deckIds);

  const result = await queryWithWorkspaceScopeReadOnly<DeckRow>(
    { userId, workspaceId },
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deck_id = ANY($2::uuid[]) AND deleted_at IS NULL",
    ].join(" "),
    [workspaceId, deckIds],
  );

  const decksById = new Map(result.rows.map((row) => {
    const deck = mapDeck(row);
    return [deck.deckId, deck] as const;
  }));

  return deckIds.map((deckId) => {
    const deck = decksById.get(deckId);
    if (deck === undefined) {
      throw new HttpError(404, `Deck not found: ${deckId}`);
    }

    return deck;
  });
}

export async function searchDecksPage(
  userId: string,
  workspaceId: string,
  searchText: string,
  input: CursorPageInput,
): Promise<DeckPage> {
  if (input.limit < 1 || input.limit > MAX_DECK_BATCH_SIZE) {
    throw createRequestError(`limit must be an integer between 1 and ${MAX_DECK_BATCH_SIZE}`);
  }

  const searchTokens = tokenizeSearchText(searchText, MAX_SEARCH_TOKEN_COUNT);
  if (searchTokens.length === 0) {
    throw createRequestError("query must not be empty");
  }

  const searchClauseResult = buildTokenizedOrLikeClause(searchTokens, 1, [
    (paramIndex) => `lower(normalize(name, NFC)) LIKE $${paramIndex}`,
    (paramIndex) => `EXISTS (SELECT 1 FROM jsonb_array_elements_text(filter_definition->'tags') AS tag WHERE lower(normalize(tag, NFC)) LIKE $${paramIndex})`,
  ]);
  const decodedCursor = input.cursor === null ? null : decodeDeckPageCursor(input.cursor);
  const cursorClause = decodedCursor === null
    ? ""
    : `AND (created_at < $${searchClauseResult.params.length + 2} OR (created_at = $${searchClauseResult.params.length + 2} AND deck_id < $${searchClauseResult.params.length + 3}))`;
  const limitParamIndex = searchClauseResult.params.length + (decodedCursor === null ? 2 : 4);
  const params = decodedCursor === null
    ? [workspaceId, ...searchClauseResult.params, input.limit + 1]
    : [
      workspaceId,
      ...searchClauseResult.params,
      new Date(decodedCursor.createdAt),
      decodedCursor.deckId,
      input.limit + 1,
    ];

  const result = await queryWithWorkspaceScopeReadOnly<DeckRow>(
    { userId, workspaceId },
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1",
      "AND deleted_at IS NULL",
      `AND (${searchClauseResult.clause})`,
      cursorClause,
      "ORDER BY created_at DESC, deck_id DESC",
      `LIMIT $${limitParamIndex}`,
    ].join(" "),
    params,
  );

  const hasNextPage = result.rows.length > input.limit;
  const visibleRows = hasNextPage ? result.rows.slice(0, input.limit) : result.rows;
  const nextRow = hasNextPage ? visibleRows[visibleRows.length - 1] : undefined;

  return {
    decks: visibleRows.map(mapDeck),
    nextCursor: nextRow === undefined ? null : encodeOpaqueCursor([
      toIsoString(nextRow.created_at),
      nextRow.deck_id,
    ]),
  };
}

export async function createDeck(
  userId: string,
  workspaceId: string,
  input: CreateDeckInput,
  metadata: DeckMutationMetadata,
): Promise<Deck> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => createDeckInExecutor(executor, workspaceId, input, metadata),
  );
}

export async function upsertDeckSnapshotInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: DeckSnapshotInput,
  metadata: DeckMutationMetadata,
): Promise<DeckMutationResult> {
  const hotChangeWriteLock = await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const normalizedInput = normalizeDeckSnapshotInput(input);
  const normalizedMetadata = normalizeDeckMutationMetadata(metadata);

  const existingResult = await executor.query<DeckRow>(
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deck_id = $2",
      "FOR UPDATE",
    ].join(" "),
    [workspaceId, normalizedInput.deckId],
  );

  let existingRow = existingResult.rows[0];
  if (existingRow === undefined) {
    const insertResult = await executor.query<DeckRow>(
      [
        "INSERT INTO content.decks",
        "(",
        "deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
        "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
        ")",
        "VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, now(), $9)",
        "ON CONFLICT DO NOTHING",
        "RETURNING deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
        "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      ].join(" "),
      [
        normalizedInput.deckId,
        workspaceId,
        normalizedInput.name,
        JSON.stringify(normalizedInput.filterDefinition),
        normalizedInput.createdAt,
        normalizedMetadata.clientUpdatedAt,
        normalizedMetadata.lastModifiedByReplicaId,
        normalizedMetadata.lastOperationId,
        normalizedInput.deletedAt,
      ],
    );

    const insertedRow = insertResult.rows[0];
    if (insertedRow !== undefined) {
      const insertedDeck = mapDeck(insertedRow);
      const changeId = await recordDeckSyncChange(executor, workspaceId, hotChangeWriteLock, insertedDeck);
      // The insert above is ON CONFLICT DO NOTHING, so a returned row is a genuine creation. Every
      // other branch resolves the conflict and continues as an update of a deck that already
      // existed, which is also how deleteDeckInExecutor's soft delete reaches this function.
      collectContentCreation(executor, {
        entityType: "deck",
        entityId: insertedDeck.deckId,
        workspaceId,
        replicaId: insertedDeck.lastModifiedByReplicaId,
        clientUpdatedAt: insertedDeck.clientUpdatedAt,
      });
      // A first sync that already carries a tombstone, exactly as the card insert states it: the
      // deck was created and deleted before the server ever saw it alive, the transition branch
      // below cannot also fire in this call, and reporting the creation alone would leave
      // deck_created minus deck_deleted overstating the live library by exactly the decks that were
      // never synced alive. A later snapshot clearing the tombstone and another setting it again do
      // take that branch, and stay one deletion for the deck, as deck_deleted in the catalog states.
      if (insertedDeck.deletedAt !== null) {
        collectContentDeletion(executor, {
          entityType: "deck",
          entityId: insertedDeck.deckId,
          workspaceId,
          replicaId: insertedDeck.lastModifiedByReplicaId,
          clientUpdatedAt: insertedDeck.clientUpdatedAt,
        });
      }

      return {
        deck: insertedDeck,
        applied: true,
        changeId,
      };
    }

    const conflictingWorkspaceId = await findSyncConflictWorkspaceIdInExecutor(executor, {
      entityType: "deck",
      entityId: normalizedInput.deckId,
    });
    if (conflictingWorkspaceId === null) {
      throw new Error(`Deck insert was skipped but no conflicting workspace was found for ${normalizedInput.deckId}`);
    }

    if (conflictingWorkspaceId !== workspaceId) {
      throw createSyncConflictHttpError({
        phase: "sync_write",
        entityType: "deck",
        entityId: normalizedInput.deckId,
        conflictingWorkspaceId,
        constraint: "decks_pkey",
        sqlState: "23505",
        table: "decks",
      });
    }

    const racedExistingResult = await executor.query<DeckRow>(
      [
        "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
        "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
        "FROM content.decks",
        "WHERE workspace_id = $1 AND deck_id = $2",
        "FOR UPDATE",
      ].join(" "),
      [workspaceId, normalizedInput.deckId],
    );
    existingRow = racedExistingResult.rows[0];
    if (existingRow === undefined) {
      throw new Error(`Deck insert was skipped but the current workspace row was not found for ${normalizedInput.deckId}`);
    }
  }

  const existingDeck = mapDeck(existingRow);
  if (incomingLwwMetadataWins(normalizedMetadata, toDeckLwwMetadata(existingDeck)) === false) {
    return {
      deck: existingDeck,
      applied: false,
      changeId: await findLatestSyncChangeId(executor, workspaceId, "deck", existingDeck.deckId),
    };
  }

  const updateResult = await executor.query<DeckRow>(
    [
      "UPDATE content.decks",
      "SET name = $1, filter_definition = $2::jsonb, created_at = $3, deleted_at = $4,",
      "client_updated_at = $5, last_modified_by_replica_id = $6, last_operation_id = $7, updated_at = now()",
      "WHERE workspace_id = $8 AND deck_id = $9",
      "RETURNING deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
    ].join(" "),
    [
      normalizedInput.name,
      JSON.stringify(normalizedInput.filterDefinition),
      normalizedInput.createdAt,
      normalizedInput.deletedAt,
      normalizedMetadata.clientUpdatedAt,
      normalizedMetadata.lastModifiedByReplicaId,
      normalizedMetadata.lastOperationId,
      workspaceId,
      normalizedInput.deckId,
    ],
  );

  const updatedRow = updateResult.rows[0];
  if (updatedRow === undefined) {
    throw new Error("Deck update did not return a row");
  }

  const updatedDeck = mapDeck(updatedRow);
  const changeId = await recordDeckSyncChange(executor, workspaceId, hotChangeWriteLock, updatedDeck);
  // Every deck deletion lands here, because deleteDeckInExecutor is itself a snapshot that sets
  // deleted_at. Only the transition counts: a snapshot re-sending a tombstone the server already
  // holds leaves existingDeck deleted and reports nothing, so a client re-syncing its whole library
  // cannot count one deletion again.
  if (existingDeck.deletedAt === null && updatedDeck.deletedAt !== null) {
    collectContentDeletion(executor, {
      entityType: "deck",
      entityId: updatedDeck.deckId,
      workspaceId,
      replicaId: updatedDeck.lastModifiedByReplicaId,
      clientUpdatedAt: updatedDeck.clientUpdatedAt,
    });
  }

  // The authoring edit, and every deck update in the product reaches it: the sync push, the sync
  // bootstrap push, updateDeckInExecutor and deleteDeckInExecutor all write a deck through this
  // one function, which is why decks need nothing like the second collection point cards have.
  //
  // Both sides of the comparison are rows the database returned, so this is an edit test and not a
  // write test. deleteDeckInExecutor re-sends the deck's own stored name and filter, so a deletion
  // reports the tombstone above and no edit; the deletedAt guard says the same thing for a client
  // push that tombstones and would hold even if that ever stopped being true.
  //
  // `created_at` is written by the statement above and is deliberately not an authored field: a
  // client correcting a deck's creation timestamp authored nothing.
  if (
    updatedDeck.deletedAt === null
    && deckAuthoringFieldsChanged(existingDeck, updatedDeck)
  ) {
    collectContentAuthoringUpdate(executor, {
      entityType: "deck",
      entityId: updatedDeck.deckId,
      workspaceId,
      replicaId: updatedDeck.lastModifiedByReplicaId,
      clientUpdatedAt: updatedDeck.clientUpdatedAt,
      operationId: updatedDeck.lastOperationId,
    });
  } else if (
    updatedDeck.deletedAt === null
    && orderedTagsChanged(existingDeck.filterDefinition.tags, updatedDeck.filterDefinition.tags)
  ) {
    collectContentChangeForCommitReceipt(executor);
  }

  return {
    deck: updatedDeck,
    applied: true,
    changeId,
  };
}

export async function upsertDeckSnapshot(
  userId: string,
  workspaceId: string,
  input: DeckSnapshotInput,
  metadata: DeckMutationMetadata,
): Promise<DeckMutationResult> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => upsertDeckSnapshotInExecutor(executor, workspaceId, input, metadata),
  );
}

export async function createDeckInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  input: CreateDeckInput,
  metadata: DeckMutationMetadata,
): Promise<Deck> {
  const normalizedInput = normalizeCreateDeckInput(input);
  const now = normalizeIsoTimestamp(metadata.clientUpdatedAt, "clientUpdatedAt");
  const result = await upsertDeckSnapshotInExecutor(
    executor,
    workspaceId,
    {
      deckId: randomUUID(),
      name: normalizedInput.name,
      filterDefinition: normalizedInput.filterDefinition,
      createdAt: now,
      deletedAt: null,
    },
    metadata,
  );

  return result.deck;
}

export async function updateDeckInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  deckId: string,
  input: UpdateDeckInput,
  metadata: DeckMutationMetadata,
): Promise<Deck> {
  const existingResult = await executor.query<DeckRow>(
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deck_id = $2 AND deleted_at IS NULL",
    ].join(" "),
    [workspaceId, deckId],
  );

  const existingRow = existingResult.rows[0];
  if (existingRow === undefined) {
    throw new HttpError(404, "Deck not found");
  }

  const existingDeck = mapDeck(existingRow);
  const normalizedInput = normalizeUpdateDeckInput(input);
  const result = await upsertDeckSnapshotInExecutor(
    executor,
    workspaceId,
    {
      deckId,
      name: normalizedInput.name,
      filterDefinition: normalizedInput.filterDefinition,
      createdAt: existingDeck.createdAt,
      deletedAt: null,
    },
    metadata,
  );

  return result.deck;
}

// The deck update and delete transactions report creations too, unlike the card ones. Both of them
// reach upsertDeckSnapshotInExecutor, so the only thing keeping them off its insert branch is the
// 404 they raise for a deck that is already gone; opening them the same way costs nothing and means
// a change to that guard cannot silently stop a creation from being reported.
export async function updateDeck(
  userId: string,
  workspaceId: string,
  deckId: string,
  input: UpdateDeckInput,
  metadata: DeckMutationMetadata,
): Promise<Deck> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => updateDeckInExecutor(executor, workspaceId, deckId, input, metadata),
  );
}

export async function deleteDeckInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  deckId: string,
  metadata: DeckMutationMetadata,
): Promise<Deck> {
  await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, workspaceId);
  const existingResult = await executor.query<DeckRow>(
    [
      "SELECT deck_id, workspace_id, name, filter_definition, created_at, client_updated_at,",
      "last_modified_by_replica_id, last_operation_id, updated_at, deleted_at",
      "FROM content.decks",
      "WHERE workspace_id = $1 AND deck_id = $2 AND deleted_at IS NULL",
      "FOR UPDATE",
    ].join(" "),
    [workspaceId, deckId],
  );

  const existingRow = existingResult.rows[0];
  if (existingRow === undefined) {
    throw new HttpError(404, "Deck not found");
  }

  const existingDeck = mapDeck(existingRow);
  const normalizedMetadata = normalizeDeckMutationMetadata(metadata);
  const result = await upsertDeckSnapshotInExecutor(
    executor,
    workspaceId,
    {
      deckId,
      name: existingDeck.name,
      filterDefinition: existingDeck.filterDefinition,
      createdAt: existingDeck.createdAt,
      deletedAt: normalizedMetadata.clientUpdatedAt,
    },
    normalizedMetadata,
  );

  return result.deck;
}

export async function deleteDeck(
  userId: string,
  workspaceId: string,
  deckId: string,
  metadata: DeckMutationMetadata,
): Promise<Deck> {
  return transactionWithWorkspaceScopeReportingContentWrites(
    { userId, workspaceId },
    async (executor) => deleteDeckInExecutor(executor, workspaceId, deckId, metadata),
  );
}

export async function createDecks(
  userId: string,
  workspaceId: string,
  items: ReadonlyArray<BulkCreateDeckItem>,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<ReadonlyArray<Deck>> {
  validateDeckBatchCount(items.length);

  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    declareContentWriteAiChatClient(executor, aiChatClient);
    const createdDecks: Array<Deck> = [];
    for (const item of items) {
      createdDecks.push(await createDeckInExecutor(executor, workspaceId, item.input, item.metadata));
    }

    return createdDecks;
  });
}

export async function updateDecks(
  userId: string,
  workspaceId: string,
  items: ReadonlyArray<BulkUpdateDeckItem>,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<ReadonlyArray<Deck>> {
  validateDeckBatchCount(items.length);
  validateUniqueDeckIds(items.map((item) => item.deckId));

  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    declareContentWriteAiChatClient(executor, aiChatClient);
    const updatedDecks: Array<Deck> = [];
    for (const item of items) {
      updatedDecks.push(await updateDeckInExecutor(executor, workspaceId, item.deckId, item.input, item.metadata));
    }

    return updatedDecks;
  });
}

export async function deleteDecks(
  userId: string,
  workspaceId: string,
  items: ReadonlyArray<BulkDeleteDeckItem>,
  aiChatClient: AiChatRunClientDevice | null,
): Promise<BulkDeleteDecksResult> {
  validateDeckBatchCount(items.length);
  validateUniqueDeckIds(items.map((item) => item.deckId));

  return transactionWithWorkspaceScopeReportingContentWrites({ userId, workspaceId }, async (executor) => {
    declareContentWriteAiChatClient(executor, aiChatClient);
    const deletedDeckIds: Array<string> = [];
    for (const item of items) {
      const deletedDeck = await deleteDeckInExecutor(executor, workspaceId, item.deckId, item.metadata);
      deletedDeckIds.push(deletedDeck.deckId);
    }

    return {
      deletedDeckIds,
      deletedCount: deletedDeckIds.length,
    };
  });
}
