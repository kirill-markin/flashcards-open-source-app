import type { Card, CreateCardInput, ReviewHistoryItem } from "../../cards";
import { appendLegacyEffortTag, getCardWriteVersion } from "../../cards/shared";
import { cardStatusSchema, type CardStatus } from "../../cards/status";
import type { Deck } from "../../decks";
import { HttpError } from "../../shared/errors";
import type { LegacyEffortLevel } from "../../sync/contracts/legacyEffort";
import { isLegacyEffortLevel } from "../../sync/contracts/legacyEffort";
import type {
  ParsedSqlStatement,
  SqlResourceName,
  SqlReturningClause,
  SqlRow,
} from "../sqlDialect";
import { buildInvalidSqlError } from "../sqlErrors";
import { MAX_SQL_RECORD_LIMIT } from "../toolContract/sqlToolLimits";
import { findLiteralCardTextEscape } from "./cardTextEscapes";

/**
 * Entrypoint that executed the SQL. Kept as a closed union and required on
 * `AgentSqlContext` so a future surface cannot reach the shared executors
 * silently untagged in telemetry.
 */
export type AgentSqlSurface = "chat-tool" | "chat-sandbox" | "agent-rest" | "mcp";

export type AgentSqlContext = Readonly<{
  userId: string;
  workspaceId: string;
  selectedWorkspaceId: string | null;
  connectionId: string;
  surface: AgentSqlSurface;
  /**
   * Best-effort label of the foreign client behind the surface, recorded so the
   * SQL failure rate can be split per client. Only the MCP surface can observe
   * one today (see `apps/backend/src/mcp/server.ts`), so it stays optional.
   */
  caller?: string | null;
}>;

export type AgentSqlReadStatementPayload = Readonly<{
  statementType: "show_tables" | "describe" | "select";
  resource: SqlResourceName | null;
  rows: ReadonlyArray<SqlRow>;
  rowCount: number;
  /**
   * How many rows the statement produced in total, after WHERE, UNNEST, and any
   * GROUP BY but before LIMIT and OFFSET and before any size-budget truncation,
   * while `rowCount` counts only the rows this payload carries. The pair is what
   * lets a caller judge a partial answer on its own instead of guessing a
   * narrower query: `hasMore` says only that something remains, this says how
   * much.
   *
   * `SHOW TABLES` and `DESCRIBE` report their own full row count here, because
   * they are never paginated and never truncated.
   */
  totalRowCount: number;
  /**
   * Structural record that the rows this payload carries are the leading prefix
   * that fit the result-size budget rather than the whole page, set by the
   * single-select reducer in `apps/backend/src/aiTools/agentSql/resultBudget.ts`, and on the
   * chat surface by `capReadEnvelopeByRows` in
   * `apps/backend/src/chat/openai/tools/toolResults.ts`, which marks a payload no
   * agent-side reducer ran on, because `runChatSqlQuery` applies no size budget
   * of its own, so that cap is the first size gate that payload meets.
   *
   * `totalRowCount` is never reduced with the rows, which is what separates a
   * truncated payload from a page that simply ended. It stays `false` on every
   * payload emitted whole, including `SHOW TABLES`, `DESCRIBE`, and every entry
   * of a read batch: no surface drops rows from those, so an oversized one is
   * rejected on the MCP and REST surfaces and returned as a serialized preview
   * slice in the chat.
   * It is the read counterpart of the write path's `rowsOmitted`, and
   * deliberately a separate field, because a truncated read keeps the rows that
   * fit while an omitted write loses all of them.
   */
  rowsTruncated: boolean;
  limit: number | null;
  offset: number | null;
  hasMore: boolean;
}>;

/**
 * Row returned by a mutation. Without a RETURNING clause INSERT and UPDATE
 * return the server-generated identifier alone and DELETE returns nothing,
 * because echoing every column made a full 50-statement batch overflow the
 * result-size budget. A RETURNING clause replaces that with the projection the
 * caller named.
 */
export type AgentSqlMutationRow = SqlRow;

export type AgentSqlMutationStatementPayload = Readonly<{
  statementType: "insert" | "update" | "delete";
  resource: "cards" | "decks";
  rows: ReadonlyArray<AgentSqlMutationRow>;
  affectedCount: number;
}>;

/**
 * The submitted SQL, carried by the top-level payload only. Batch entries omit
 * it so a batch does not repeat the same statement text once per entry on top
 * of the two top-level fields.
 */
type AgentSqlSubmittedSql = Readonly<{
  sql: string;
  normalizedSql: string;
}>;

/**
 * Structural record that the returned rows were dropped to fit the result-size
 * budget, carried by the whole result rather than by one statement: the batch
 * reducer in `apps/backend/src/aiTools/agentSql/resultBudget.ts` clears the rows of every
 * statement at once, so a batch either keeps all of its rows or none of them.
 *
 * Counts are never reduced, which is what separates a payload whose rows were
 * dropped from one whose statement returned no rows of its own. `false` means
 * no row was dropped rather than that the payload fit, because a payload can
 * instead have been reduced through `sqlOmitted`. Read batches carry `false`
 * always and single read payloads omit the field entirely: a single select
 * keeps the rows that fit and reports that through its own `rowsTruncated`
 * whenever dropping rows leaves at least one row that fits, and no other
 * oversized read has rows dropped on any surface.
 */
type AgentSqlRowsOmitted = Readonly<{
  rowsOmitted: boolean;
}>;

/**
 * Structural record that the echoed statement text in `sql` and `normalizedSql`
 * was shortened to a `previewSqlStatement` preview to fit the result-size
 * budget, carried by the whole result for the same reason `rowsOmitted` is.
 *
 * It is the first lever the reducers in `apps/backend/src/aiTools/agentSql/resultBudget.ts`
 * reach for, so it is set whenever shortening an over-budget write's echo made
 * the emitted payload measurably smaller, whether or not the rows had to go as
 * well. `true` means the echo was shortened wherever it exceeded the preview
 * length, so a field that already fit still holds the submitted statement in
 * full; the write itself is unaffected, because the statement that ran is the
 * submitted one. Read batches carry `false` always and single read payloads
 * omit the field entirely: a read echoes the submitted statement too, but the
 * lever above is reached only from the write reducers, so no read path applies
 * it. A single select drops rows instead whenever dropping rows leaves at least
 * one row that fits; every other oversized read is rejected on the MCP and REST
 * surfaces.
 */
type AgentSqlSqlOmitted = Readonly<{
  sqlOmitted: boolean;
}>;

export type AgentSqlReadPayload = AgentSqlReadStatementPayload & AgentSqlSubmittedSql;

export type AgentSqlMutationPayload =
  AgentSqlMutationStatementPayload
  & AgentSqlSubmittedSql
  & AgentSqlRowsOmitted
  & AgentSqlSqlOmitted;

export type AgentSqlSinglePayload = AgentSqlReadStatementPayload | AgentSqlMutationStatementPayload;

export type AgentSqlBatchPayload = Readonly<{
  statementType: "batch";
  resource: null;
  sql: string;
  normalizedSql: string;
  statements: ReadonlyArray<AgentSqlSinglePayload>;
  statementCount: number;
  affectedCountTotal: number | null;
}> & AgentSqlRowsOmitted & AgentSqlSqlOmitted;

export type AgentSqlPayload = AgentSqlReadPayload | AgentSqlMutationPayload | AgentSqlBatchPayload;

/**
 * The payload a SQL tool returns, built by `buildAgentSqlToolPayload`
 * (`apps/backend/src/aiTools/toolRegistry/specs.ts`): the executed payload plus
 * the workspace the statement ran in, so an agent can build a card web link
 * without a `list_workspaces` round trip, and, after a write that inserted
 * cards, that workspace's web Review page. The REST routes emit neither.
 */
export type AgentSqlPayloadWithWorkspace = AgentSqlPayload & Readonly<{
  workspaceId: string;
  reviewUrl?: string;
}>;

export type AgentSqlReadExecutionResult = Readonly<{
  data: AgentSqlReadPayload;
  instructions: string;
}>;

export type AgentSqlMutationExecutionResult = Readonly<{
  data: AgentSqlMutationPayload;
  instructions: string;
}>;

export type AgentSqlBatchExecutionResult = Readonly<{
  data: AgentSqlBatchPayload;
  instructions: string;
}>;

export type AgentSqlExecutionResult = Readonly<{
  data: AgentSqlPayload;
  instructions: string;
}>;

/**
 * Keep this alias aligned with:
 * - `apps/backend/src/aiTools/toolContract/sqlToolLimits.ts`
 * - `apps/web/src/types.ts`
 * - `apps/ios/Flashcards/Flashcards/AI/AIChatTypes.swift`
 */
export const MAX_SQL_LIMIT = MAX_SQL_RECORD_LIMIT;

export type AgentSqlReadStatement = Extract<ParsedSqlStatement, Readonly<{ type: "show_tables" | "describe" | "select" }>>;

export type AgentSqlMutationStatement = Extract<ParsedSqlStatement, Readonly<{ type: "insert" | "update" | "delete" }>>;

export type AgentSqlMutationAssignmentValue = string | number | boolean | null | ReadonlyArray<string>;

export type AgentSqlMutationAssignment = Readonly<{
  columnName: string;
  value: AgentSqlMutationAssignmentValue;
}>;

export function toCardRow(card: Card): SqlRow {
  return {
    card_id: card.cardId,
    card_version: getCardWriteVersion(card),
    front_text: card.frontText,
    back_text: card.backText,
    card_type: card.cardType,
    status: card.status,
    metadata: card.metadata,
    tags: card.tags,
    due_at: card.dueAt,
    created_at: card.createdAt,
    reps: card.reps,
    lapses: card.lapses,
    updated_at: card.updatedAt,
    fsrs_card_state: card.fsrsCardState,
    fsrs_step_index: card.fsrsStepIndex,
    fsrs_stability: card.fsrsStability,
    fsrs_difficulty: card.fsrsDifficulty,
    fsrs_last_reviewed_at: card.fsrsLastReviewedAt,
    fsrs_scheduled_days: card.fsrsScheduledDays,
  };
}

export function projectWildcardRow(row: SqlRow): SqlRow {
  const { card_version: _cardVersion, ...columns } = row;
  return columns;
}

export function toDeckRow(deck: Deck): SqlRow {
  return {
    deck_id: deck.deckId,
    name: deck.name,
    tags: deck.filterDefinition.tags,
    created_at: deck.createdAt,
    updated_at: deck.updatedAt,
  };
}

export function toReviewEventRow(item: ReviewHistoryItem): SqlRow {
  return {
    review_event_id: item.reviewEventId,
    card_id: item.cardId,
    replica_id: item.replicaId,
    client_event_id: item.clientEventId,
    rating: item.rating,
    reviewed_at_client: item.reviewedAtClient,
    reviewed_at_server: item.reviewedAtServer,
  };
}

function expectLegacyEffortLevel(value: unknown, columnName: string): LegacyEffortLevel {
  if (isLegacyEffortLevel(value)) {
    return value;
  }

  throw buildInvalidSqlError(`${columnName} must contain only fast, medium, or long`, "invalid_value", columnName);
}

function projectReturningRow(returning: SqlReturningClause, row: SqlRow): SqlRow {
  if (returning.type === "all") {
    return projectWildcardRow(row);
  }

  return Object.fromEntries(
    returning.columnNames.map((columnName) => [columnName, row[columnName] ?? null] as const),
  );
}

export function toCardMutationRows(
  cards: ReadonlyArray<Card>,
  returning: SqlReturningClause | null,
): ReadonlyArray<AgentSqlMutationRow> {
  if (returning === null) {
    return cards.map((card) => ({ card_id: card.cardId }));
  }

  return cards.map((card) => projectReturningRow(returning, toCardRow(card)));
}

export function toDeckMutationRows(
  decks: ReadonlyArray<Deck>,
  returning: SqlReturningClause | null,
): ReadonlyArray<AgentSqlMutationRow> {
  if (returning === null) {
    return decks.map((deck) => ({ deck_id: deck.deckId }));
  }

  return decks.map((deck) => projectReturningRow(returning, toDeckRow(deck)));
}

/**
 * Projects the rows a DELETE removed, as they were before it ran. They are the
 * one mutation result a follow-up SELECT can never recover.
 *
 * The projection is filtered to the identifier set that `affectedCount` counts.
 */
export function toDeletedMutationRows(
  resourceName: "cards" | "decks",
  deletedIds: ReadonlyArray<string>,
  matchedRows: ReadonlyArray<SqlRow>,
  returning: SqlReturningClause | null,
): ReadonlyArray<AgentSqlMutationRow> {
  if (returning === null) {
    return [];
  }

  const idColumnName = resourceName === "cards" ? "card_id" : "deck_id";
  const deletedIdSet = new Set(deletedIds);

  return matchedRows
    .filter((row) => {
      const idValue = row[idColumnName];
      return typeof idValue === "string" && deletedIdSet.has(idValue);
    })
    .map((row) => projectReturningRow(returning, row));
}

/**
 * Rejects AI-authored card text that findLiteralCardTextEscape flags. Human
 * editor paths do not pass through here.
 */
export function assertNoLiteralCardTextEscape(columnName: "front_text" | "back_text", text: string): void {
  const literalEscape = findLiteralCardTextEscape(text);
  if (literalEscape === null) {
    return;
  }

  const message = literalEscape.inMath
    ? `${columnName} contains a literal \\n that is not LaTeX in the formula "${literalEscape.excerpt}". `
      + "At the JSON boundary a line break is \\n, never \\\\n. "
      + "Retry with real line breaks around and inside the formula; a rendered formula line break is \\\\, never \\n."
    : `${columnName} contains a literal ${literalEscape.escape} outside code and math, near "${literalEscape.excerpt}". `
      + "Card text must hold real line breaks and plain quotes, not the escape sequences \\n or \\\". "
      + "At the JSON boundary a line break is \\n, never \\\\n. "
      + "Retry with real line breaks and plain quotes; a literal \\n meant as text belongs in inline code or a code block, or is stored as \\\\n.";
  throw buildInvalidSqlError(
    message,
    "invalid_value",
    columnName,
  );
}

export function parseSqlCardStatus(value: AgentSqlMutationAssignmentValue | undefined): CardStatus {
  const parsed = cardStatusSchema.safeParse(value);
  if (!parsed.success) {
    throw buildInvalidSqlError("status must be active or suspended", "invalid_value", "status");
  }
  return parsed.data;
}

export function buildCreateCardInput(
  columnNames: ReadonlyArray<string>,
  row: ReadonlyArray<AgentSqlMutationAssignmentValue>,
): CreateCardInput {
  const values = new Map(columnNames.map((columnName, index) => [columnName, row[index]] as const));
  const frontText = values.get("front_text");
  const backText = values.get("back_text");
  const cardType = values.get("card_type");
  const tags = values.get("tags");
  const effortLevel = values.get("effort_level");

  if (typeof frontText !== "string") {
    throw buildInvalidSqlError("front_text is required for INSERT INTO cards", "invalid_value", "front_text");
  }

  if (typeof backText !== "string") {
    throw buildInvalidSqlError("back_text is required for INSERT INTO cards", "invalid_value", "back_text");
  }

  assertNoLiteralCardTextEscape("front_text", frontText);
  assertNoLiteralCardTextEscape("back_text", backText);

  if (effortLevel !== undefined && isLegacyEffortLevel(effortLevel) === false) {
    throw buildInvalidSqlError("effort_level must be fast, medium, or long", "invalid_value", "effort_level");
  }

  if (cardType !== undefined && typeof cardType !== "string") {
    throw buildInvalidSqlError("card_type must be a string", "invalid_value", "card_type");
  }

  return {
    frontText,
    backText,
    ...(cardType !== undefined ? { cardType } : {}),
    ...(values.has("status") ? { status: parseSqlCardStatus(values.get("status")) } : {}),
    tags: appendLegacyEffortTag(
      Array.isArray(tags) ? tags.filter((item): item is string => typeof item === "string") : [],
      effortLevel,
    ),
  };
}

export function buildCreateDeckInput(
  columnNames: ReadonlyArray<string>,
  row: ReadonlyArray<AgentSqlMutationAssignmentValue>,
): Readonly<{
  name: string;
  tags: ReadonlyArray<string>;
}> {
  const values = new Map(columnNames.map((columnName, index) => [columnName, row[index]] as const));
  const name = values.get("name");
  const tags = values.get("tags");
  const effortLevels = values.get("effort_levels");

  if (typeof name !== "string") {
    throw buildInvalidSqlError("name is required for INSERT INTO decks", "invalid_value", "name");
  }

  if (effortLevels !== undefined && Array.isArray(effortLevels) === false) {
    throw buildInvalidSqlError("effort_levels must be a string array", "invalid_value", "effort_levels");
  }

  const legacyEffortTags = (Array.isArray(effortLevels) ? effortLevels : []).map(
    (item) => expectLegacyEffortLevel(item, "effort_levels"),
  ).reduce<ReadonlyArray<string>>(
    (result, item) => appendLegacyEffortTag(result, item),
    Array.isArray(tags) ? tags.filter((item): item is string => typeof item === "string") : [],
  );

  return {
    name,
    tags: legacyEffortTags,
  };
}

export function requireSqlMutationTargetIds(
  resourceName: "cards" | "decks",
  rows: ReadonlyArray<SqlRow>,
): ReadonlyArray<string> {
  const idColumnName = resourceName === "cards" ? "card_id" : "deck_id";
  return rows.map((row) => {
    const idValue = row[idColumnName];
    if (typeof idValue !== "string") {
      throw new HttpError(400, `Expected ${idColumnName} to be present`, "QUERY_INVALID_SQL");
    }

    return idValue;
  });
}

function getStringArrayRowValue(row: SqlRow, columnName: string): ReadonlyArray<string> {
  const value = row[columnName];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }

  return [];
}

function appendLegacyEffortTags(
  tags: ReadonlyArray<string>,
  effortLevels: ReadonlyArray<LegacyEffortLevel>,
): ReadonlyArray<string> {
  return effortLevels.reduce<ReadonlyArray<string>>(
    (result, effortLevel) => appendLegacyEffortTag(result, effortLevel),
    tags,
  );
}

export function buildCardUpdateInput(
  row: SqlRow,
  assignments: ReadonlyArray<AgentSqlMutationAssignment>,
): Readonly<{
  cardId: string;
  frontText: string | null;
  backText: string | null;
  cardType: string | null;
  status?: CardStatus;
  tags: ReadonlyArray<string> | null;
}> {
  const cardId = row.card_id;
  if (typeof cardId !== "string") {
    throw new HttpError(400, "Expected card_id to be present", "QUERY_INVALID_SQL");
  }

  let frontText: string | null = null;
  let backText: string | null = null;
  let cardType: string | null = null;
  let status: CardStatus | undefined;
  let tags: ReadonlyArray<string> | null = null;
  let legacyEffortLevel: LegacyEffortLevel | null = null;

  for (const assignment of assignments) {
    if (assignment.columnName === "front_text") {
      if (typeof assignment.value !== "string") {
        throw buildInvalidSqlError("front_text must be a string", "invalid_value", "front_text");
      }
      assertNoLiteralCardTextEscape("front_text", assignment.value);
      frontText = assignment.value;
    }

    if (assignment.columnName === "back_text") {
      if (typeof assignment.value !== "string") {
        throw buildInvalidSqlError("back_text must be a string", "invalid_value", "back_text");
      }
      assertNoLiteralCardTextEscape("back_text", assignment.value);
      backText = assignment.value;
    }

    if (assignment.columnName === "card_type") {
      if (typeof assignment.value !== "string") {
        throw buildInvalidSqlError("card_type must be a string", "invalid_value", "card_type");
      }
      cardType = assignment.value;
    }

    if (assignment.columnName === "status") {
      status = parseSqlCardStatus(assignment.value);
    }

    if (assignment.columnName === "tags") {
      if (Array.isArray(assignment.value) === false) {
        throw buildInvalidSqlError("tags must be a string array", "invalid_value", "tags");
      }
      tags = assignment.value.filter((item): item is string => typeof item === "string");
    }

    if (assignment.columnName === "effort_level") {
      if (isLegacyEffortLevel(assignment.value) === false) {
        throw buildInvalidSqlError("effort_level must be fast, medium, or long", "invalid_value", "effort_level");
      }
      legacyEffortLevel = assignment.value;
    }
  }

  const resolvedTags = legacyEffortLevel === null
    ? tags
    : appendLegacyEffortTag(tags ?? getStringArrayRowValue(row, "tags"), legacyEffortLevel);

  return {
    cardId,
    frontText,
    backText,
    cardType,
    ...(status === undefined ? {} : { status }),
    tags: resolvedTags,
  };
}

export function buildDeckUpdateInput(
  row: SqlRow,
  assignments: ReadonlyArray<AgentSqlMutationAssignment>,
): Readonly<{
  deckId: string;
  name: string | null;
  tags: ReadonlyArray<string> | null;
}> {
  const deckId = row.deck_id;
  if (typeof deckId !== "string") {
    throw new HttpError(400, "Expected deck_id to be present", "QUERY_INVALID_SQL");
  }

  let name: string | null = null;
  let tags: ReadonlyArray<string> | null = null;
  let legacyEffortLevels: ReadonlyArray<LegacyEffortLevel> | null = null;

  for (const assignment of assignments) {
    if (assignment.columnName === "name") {
      if (typeof assignment.value !== "string") {
        throw buildInvalidSqlError("name must be a string", "invalid_value", "name");
      }
      name = assignment.value;
    }

    if (assignment.columnName === "effort_levels") {
      if (Array.isArray(assignment.value) === false) {
        throw buildInvalidSqlError("effort_levels must be a string array", "invalid_value", "effort_levels");
      }
      legacyEffortLevels = assignment.value.map((item) => expectLegacyEffortLevel(item, "effort_levels"));
    }

    if (assignment.columnName === "tags") {
      if (Array.isArray(assignment.value) === false) {
        throw buildInvalidSqlError("tags must be a string array", "invalid_value", "tags");
      }
      tags = assignment.value.filter((item): item is string => typeof item === "string");
    }
  }

  const resolvedTags = legacyEffortLevels === null
    ? tags
    : appendLegacyEffortTags(tags ?? getStringArrayRowValue(row, "tags"), legacyEffortLevels);

  return {
    deckId,
    name,
    tags: resolvedTags,
  };
}

/**
 * The REST read result's own instructions. MCP and the chat emit none: the
 * `sql_dialect` guide states the same partial-read contract for them.
 *
 * `rowsTruncated` is passed rather than read off the payload because the
 * single-select reducer in `apps/backend/src/aiTools/agentSql/resultBudget.ts` decides on
 * truncation only after the payload was built, and rebuilds these instructions
 * with it.
 */
export function buildReadInstructions(
  statementType: "show_tables" | "describe" | "select",
  hasMore: boolean,
  rowsTruncated: boolean,
): string {
  if (statementType === "show_tables" || statementType === "describe") {
    return "Read rows from data.rows. This endpoint supports the published SQL dialect, not full PostgreSQL. Use docs.discoveryUrl for runtime routes and docs.source.agentRoutesUrl for implementation details.";
  }

  const resultHint = rowsTruncated
    ? "This answer is partial: data.rowsTruncated is true, so data.rows holds only the leading rows that fit the result-size budget and the rest of the page was dropped. data.rowCount counts the rows you received and data.totalRowCount how many rows the statement produced in total, i.e. after WHERE, UNNEST, and any GROUP BY. Answer from these rows when they are enough; otherwise narrow the query with more WHERE filters, fewer selected columns, or a smaller LIMIT."
    : "data.rowsTruncated is false, so no row of this page was dropped for size while this result was built, and data.totalRowCount reports how many rows the statement produced before LIMIT and OFFSET, i.e. after WHERE, UNNEST, and any GROUP BY.";

  const paginationHint = rowsTruncated
    ? "To read on instead, do not advance by LIMIT here: data.limit is still the limit you asked for, not the number of rows delivered, so the usual data.offset + data.limit step would skip the dropped rows and silently lose them. Repeat the same query, with the same ORDER BY, at OFFSET = data.offset + data.rowCount."
    : hasMore
      ? "Repeat the same query with a larger OFFSET to continue pagination."
      : "No further rows are available for this query.";

  return `${resultHint} ${paginationHint} LIMIT defaults to 100 and is capped at 100. SELECT returns at most 100 rows per statement. Prefer a stable ORDER BY clause when paginating. This endpoint supports the published SQL dialect, not full PostgreSQL. Use docs.discoveryUrl for runtime routes and docs.source.agentRoutesUrl for implementation details.`;
}

export function buildMutationInstructions(): string {
  return "The mutation succeeded. Read data.affectedCount for the summary. INSERT, UPDATE, and DELETE may affect at most 100 rows per statement. Without a RETURNING clause, INSERT and UPDATE return only the identifier column in data.rows and DELETE returns no rows. data.rowsOmitted reports whether the returned rows were dropped to fit the result-size budget; the write succeeded either way. This endpoint supports the published SQL dialect, not full PostgreSQL. Use docs.discoveryUrl for runtime routes and docs.source.agentRoutesUrl for implementation details.";
}

export function buildBatchReadInstructions(): string {
  return "Read rows from data.statements. This endpoint supports the published SQL dialect, not full PostgreSQL. Use docs.discoveryUrl for runtime routes and docs.source.agentRoutesUrl for implementation details.";
}

export function buildBatchMutationInstructions(): string {
  return "The batch mutation succeeded. Read data.statements for per-statement results and data.affectedCountTotal for the summary. INSERT, UPDATE, and DELETE may affect at most 100 rows per statement. Without a RETURNING clause, INSERT and UPDATE return only the identifier column in each entry's rows and DELETE returns no rows. data.rowsOmitted reports whether the returned rows of every statement were dropped to fit the result-size budget; the batch succeeded either way. This endpoint supports the published SQL dialect, not full PostgreSQL. Use docs.discoveryUrl for runtime routes and docs.source.agentRoutesUrl for implementation details.";
}

export function assertSqlMutationRecordLimit(
  statementType: "insert" | "update" | "delete",
  count: number,
): void {
  if (count > MAX_SQL_LIMIT) {
    throw buildInvalidSqlError(
      `${statementType.toUpperCase()} may affect at most ${MAX_SQL_LIMIT} records per statement`,
      "batch_too_large",
      null,
    );
  }
}

export function isSqlReadStatement(
  statement: ParsedSqlStatement,
): statement is AgentSqlReadStatement {
  return statement.type === "show_tables" || statement.type === "describe" || statement.type === "select";
}

export function isSqlMutationStatement(
  statement: ParsedSqlStatement,
): statement is AgentSqlMutationStatement {
  return statement.type === "insert" || statement.type === "update" || statement.type === "delete";
}

export function makeBatchNormalizedSql(statements: ReadonlyArray<ParsedSqlStatement>): string {
  return statements.map((statement) => statement.normalizedSql).join("; ");
}

export function previewSqlStatement(sql: string): string {
  return sql.length <= 120 ? sql : `${sql.slice(0, 117)}...`;
}

/**
 * Names the failing statement of a batch, which the executors otherwise lose, and keeps the failure
 * it wraps as the `cause`.
 *
 * The message and the HTTP status are not the whole error here: a database failure also carries the
 * class and the SQLSTATE that classifiers read to map it to something actionable, and a rewrite that
 * kept only the status and the code would silently reclassify every such failure in a batch. The
 * agent SQL time budget (databaseTimeBudget.ts) is the first classifier to depend on this.
 */
export function wrapBatchExecutionError(error: unknown, statementIndex: number, sql: string): never {
  const message = error instanceof Error ? error.message : String(error);
  const prefixedMessage = `SQL batch statement ${statementIndex + 1} failed: ${message}. Statement: ${previewSqlStatement(sql)}`;

  if (error instanceof HttpError) {
    throw new HttpError(
      error.statusCode,
      prefixedMessage,
      error.code ?? undefined,
      error.details ?? undefined,
      error,
    );
  }

  throw new Error(prefixedMessage, { cause: error });
}
