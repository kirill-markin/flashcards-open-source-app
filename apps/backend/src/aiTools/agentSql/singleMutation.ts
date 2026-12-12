import { listCardsByIdsInExecutor } from "../../cards";
import { transactionWithWorkspaceScopeReadOnly } from "../../database";
import {
  createAgentCardsOperation,
  createAgentDecksOperation,
  deleteAgentCardsOperation,
  deleteAgentDecksOperation,
  updateAgentCardsOperation,
  updateAgentDecksOperation,
  type AgentToolOperationDependencies,
} from "./operations";
import { executeSqlSelect, type SqlRow } from "../sqlDialect";
import type { ChatRunClaimFenceParams } from "../../chat/runs/claimFence";
import {
  MAX_SQL_LIMIT,
  assertSqlMutationRecordLimit,
  buildCardUpdateInput,
  buildCreateCardInput,
  buildCreateDeckInput,
  buildDeckUpdateInput,
  buildMutationInstructions,
  requireSqlMutationTargetIds,
  toCardMutationRows,
  toDeckMutationRows,
  toDeletedMutationRows,
  type AgentSqlContext,
  type AgentSqlMutationExecutionResult,
  type AgentSqlMutationStatement,
} from "./shared";
import { loadSelectRows } from "./readExecution";
import { HttpError } from "../../shared/errors";

/**
 * Resolves target rows one row past the per-statement write limit so a broader
 * match set reaches `assertSqlMutationRecordLimit` and is rejected, instead of
 * being truncated to the first `MAX_SQL_LIMIT` rows and written as a success.
 */
function selectTargetRows(
  statement: Extract<AgentSqlMutationStatement, Readonly<{ type: "update" | "delete" }>>,
  rows: ReadonlyArray<SqlRow>,
): ReadonlyArray<SqlRow> {
  return executeSqlSelect({
    type: "select",
    source: {
      resourceName: statement.resourceName,
      unnestAlias: null,
      unnestColumnName: null,
    },
    selectItems: [{ type: "wildcard" }],
    predicate: statement.predicate,
    groupBy: [],
    orderBy: [],
    limit: MAX_SQL_LIMIT + 1,
    offset: 0,
    normalizedSql: statement.normalizedSql,
  }, rows, Number.MAX_SAFE_INTEGER).rows;
}

async function loadGuardedCardTarget(
  context: AgentSqlContext,
  statement: Extract<AgentSqlMutationStatement, Readonly<{ type: "update" }>>,
  cardId: string,
): Promise<SqlRow> {
  if (!statement.assignments.some((assignment) => assignment.columnName === "effort_level")) {
    return { card_id: cardId };
  }
  const [card] = await transactionWithWorkspaceScopeReadOnly(context, (executor) => (
    listCardsByIdsInExecutor(executor, context.workspaceId, [cardId])
  ));
  return { card_id: cardId, tags: card?.tags ?? [] };
}

export async function executeSqlMutationStatement(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
  sql: string,
  statement: AgentSqlMutationStatement,
  chatClaim?: ChatRunClaimFenceParams,
): Promise<AgentSqlMutationExecutionResult> {
  if (statement.type === "insert" && statement.resourceName === "cards") {
    assertSqlMutationRecordLimit("insert", statement.rows.length);
    const payload = await createAgentCardsOperation(dependencies, {
      workspaceId: context.workspaceId,
      userId: context.userId,
      connectionId: context.connectionId,
      actionName: "create_cards",
      cards: statement.rows.map((row) => buildCreateCardInput(statement.columnNames, row)),
    }, chatClaim);

    return {
      data: {
        statementType: "insert",
        resource: "cards",
        sql,
        normalizedSql: statement.normalizedSql,
        rows: toCardMutationRows(payload.cards, statement.returning),
        affectedCount: payload.createdCount,
        rowsOmitted: false,
        sqlOmitted: false,
      },
      instructions: buildMutationInstructions(),
    };
  }

  if (statement.type === "insert" && statement.resourceName === "decks") {
    assertSqlMutationRecordLimit("insert", statement.rows.length);
    const payload = await createAgentDecksOperation(dependencies, {
      workspaceId: context.workspaceId,
      userId: context.userId,
      connectionId: context.connectionId,
      actionName: "create_decks",
      decks: statement.rows.map((row) => buildCreateDeckInput(statement.columnNames, row)),
    });

    return {
      data: {
        statementType: "insert",
        resource: "decks",
        sql,
        normalizedSql: statement.normalizedSql,
        rows: toDeckMutationRows(payload.decks, statement.returning),
        affectedCount: payload.createdCount,
        rowsOmitted: false,
        sqlOmitted: false,
      },
      instructions: buildMutationInstructions(),
    };
  }

  if (statement.type !== "update" && statement.type !== "delete") {
    throw new HttpError(400, "Unsupported SQL mutation", "QUERY_UNSUPPORTED_SYNTAX");
  }

  const guard = statement.type === "update" ? statement.cardVersionGuard : null;
  // The card writer checks the guard after locking the live row.
  const matchedRows = guard !== null && statement.type === "update"
    ? [await loadGuardedCardTarget(context, statement, guard.cardId)]
    : selectTargetRows(statement, await loadSelectRows(dependencies, context, statement.resourceName));
  const targetIds = requireSqlMutationTargetIds(statement.resourceName, matchedRows);
  assertSqlMutationRecordLimit(statement.type, targetIds.length);

  if (statement.type === "update" && statement.resourceName === "cards") {
    const payload = await updateAgentCardsOperation(dependencies, {
      workspaceId: context.workspaceId,
      userId: context.userId,
      connectionId: context.connectionId,
      actionName: "update_cards",
      updates: matchedRows.map((row) => ({
        ...buildCardUpdateInput(row, statement.assignments),
        expectedVersion: guard?.expectedVersion ?? null,
      })),
    });

    return {
      data: {
        statementType: "update",
        resource: "cards",
        sql,
        normalizedSql: statement.normalizedSql,
        rows: toCardMutationRows(payload.cards, statement.returning),
        affectedCount: payload.updatedCount,
        rowsOmitted: false,
        sqlOmitted: false,
      },
      instructions: buildMutationInstructions(),
    };
  }

  if (statement.type === "update" && statement.resourceName === "decks") {
    const payload = await updateAgentDecksOperation(dependencies, {
      workspaceId: context.workspaceId,
      userId: context.userId,
      connectionId: context.connectionId,
      actionName: "update_decks",
      updates: matchedRows.map((row) => buildDeckUpdateInput(row, statement.assignments)),
    });

    return {
      data: {
        statementType: "update",
        resource: "decks",
        sql,
        normalizedSql: statement.normalizedSql,
        rows: toDeckMutationRows(payload.decks, statement.returning),
        affectedCount: payload.updatedCount,
        rowsOmitted: false,
        sqlOmitted: false,
      },
      instructions: buildMutationInstructions(),
    };
  }

  if (statement.type === "delete" && statement.resourceName === "cards") {
    const payload = await deleteAgentCardsOperation(dependencies, {
      workspaceId: context.workspaceId,
      userId: context.userId,
      connectionId: context.connectionId,
      actionName: "delete_cards",
      cardIds: targetIds,
    });

    return {
      data: {
        statementType: "delete",
        resource: "cards",
        sql,
        normalizedSql: statement.normalizedSql,
        rows: toDeletedMutationRows("cards", payload.deletedCardIds, matchedRows, statement.returning),
        affectedCount: payload.deletedCount,
        rowsOmitted: false,
        sqlOmitted: false,
      },
      instructions: buildMutationInstructions(),
    };
  }

  const payload = await deleteAgentDecksOperation(dependencies, {
    workspaceId: context.workspaceId,
    userId: context.userId,
    connectionId: context.connectionId,
    actionName: "delete_decks",
    deckIds: targetIds,
  });

  return {
    data: {
      statementType: "delete",
      resource: "decks",
      sql,
      normalizedSql: statement.normalizedSql,
      rows: toDeletedMutationRows("decks", payload.deletedDeckIds, matchedRows, statement.returning),
      affectedCount: payload.deletedCount,
      rowsOmitted: false,
      sqlOmitted: false,
    },
    instructions: buildMutationInstructions(),
  };
}
