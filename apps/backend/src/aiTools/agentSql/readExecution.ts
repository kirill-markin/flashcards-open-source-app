import { listCardsByIdsIfPageCursorIsExact } from "../../cards";
import { findFiniteCardIds } from "./finiteCardIds";
import {
  listAgentCardsOperation,
  listAgentDecksOperation,
  listAgentReviewEventsOperation,
  loadAgentWorkspaceOperation,
  type AgentToolOperationDependencies,
} from "./operations";
import {
  executeSqlSelect,
  getSqlResourceDescriptor,
  getSqlResourceDescriptors,
  likePatternToRegExp,
  type SqlResourceName,
  type SqlRow,
} from "../sqlDialect";
import {
  MAX_SQL_LIMIT,
  buildBatchReadInstructions,
  buildReadInstructions,
  makeBatchNormalizedSql,
  projectWildcardRow,
  toCardRow,
  toDeckRow,
  toReviewEventRow,
  wrapBatchExecutionError,
  type AgentSqlContext,
  type AgentSqlExecutionResult,
  type AgentSqlReadExecutionResult,
  type AgentSqlReadStatement,
  type AgentSqlReadStatementPayload,
  type AgentSqlSinglePayload,
} from "./shared";

async function collectCardRows(
  dependencies: AgentToolOperationDependencies,
  userId: string,
  workspaceId: string,
): Promise<ReadonlyArray<SqlRow>> {
  const rows: Array<SqlRow> = [];
  let cursor: string | null = null;

  do {
    const page = await listAgentCardsOperation(dependencies, {
      userId,
      workspaceId,
      cursor,
      limit: MAX_SQL_LIMIT,
      filter: null,
    });
    rows.push(...page.cards.map(toCardRow));
    cursor = page.nextCursor;
  } while (cursor !== null);

  return rows;
}

async function collectDeckRows(
  dependencies: AgentToolOperationDependencies,
  userId: string,
  workspaceId: string,
): Promise<ReadonlyArray<SqlRow>> {
  const rows: Array<SqlRow> = [];
  let cursor: string | null = null;

  do {
    const page = await listAgentDecksOperation(dependencies, {
      userId,
      workspaceId,
      cursor,
      limit: MAX_SQL_LIMIT,
    });
    rows.push(...page.decks.map(toDeckRow));
    cursor = page.nextCursor;
  } while (cursor !== null);

  return rows;
}

async function collectReviewEventRows(
  dependencies: AgentToolOperationDependencies,
  userId: string,
  workspaceId: string,
): Promise<ReadonlyArray<SqlRow>> {
  const rows: Array<SqlRow> = [];
  let cursor: string | null = null;

  do {
    const page = await listAgentReviewEventsOperation(dependencies, {
      userId,
      workspaceId,
      cursor,
      limit: MAX_SQL_LIMIT,
      cardId: null,
    });
    rows.push(...page.history.map(toReviewEventRow));
    cursor = page.nextCursor;
  } while (cursor !== null);

  return rows;
}

async function loadWorkspaceRows(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
): Promise<ReadonlyArray<SqlRow>> {
  const payload = await loadAgentWorkspaceOperation(dependencies, {
    userId: context.userId,
    workspaceId: context.workspaceId,
    selectedWorkspaceId: context.selectedWorkspaceId,
  });

  return [{
    workspace_id: payload.workspace.workspaceId,
    name: payload.workspace.name,
    created_at: payload.workspace.createdAt,
    algorithm: payload.schedulerSettings.algorithm,
    desired_retention: payload.schedulerSettings.desiredRetention,
    learning_steps_minutes: payload.schedulerSettings.learningStepsMinutes,
    relearning_steps_minutes: payload.schedulerSettings.relearningStepsMinutes,
    maximum_interval_days: payload.schedulerSettings.maximumIntervalDays,
    enable_fuzz: payload.schedulerSettings.enableFuzz,
  }];
}

export async function loadSelectRows(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
  resourceName: SqlResourceName,
): Promise<ReadonlyArray<SqlRow>> {
  if (resourceName === "workspace") {
    return loadWorkspaceRows(dependencies, context);
  }

  if (resourceName === "cards") {
    return collectCardRows(dependencies, context.userId, context.workspaceId);
  }

  if (resourceName === "decks") {
    return collectDeckRows(dependencies, context.userId, context.workspaceId);
  }

  return collectReviewEventRows(dependencies, context.userId, context.workspaceId);
}

/**
 * Runs one read statement into a batch-entry payload, which carries no echo of
 * the submitted SQL. `executeSqlReadStatement` adds that echo for the
 * single-statement top-level payload.
 *
 * Every payload leaves here whole, so `rowsTruncated` is `false` on all of
 * them. It is set later, by whoever measures the envelope this payload is
 * emitted in: the single-select reducer in
 * `apps/backend/src/aiTools/agentSql/resultBudget.ts` on the MCP and REST surfaces, and
 * `capReadEnvelopeByRows` in `apps/backend/src/chat/openai/tools/toolResults.ts` on
 * the chat surface.
 */
async function executeReadStatementPayload(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
  statement: AgentSqlReadStatement,
): Promise<Readonly<{
  data: AgentSqlReadStatementPayload;
  instructions: string;
}>> {
  if (statement.type === "show_tables") {
    const rows = getSqlResourceDescriptors()
      .filter((descriptor) => statement.likePattern === null || likePatternToRegExp(statement.likePattern).test(descriptor.resourceName))
      .map((descriptor) => ({
        table_name: descriptor.resourceName,
        writable: descriptor.writable,
        description: descriptor.description,
      }));

    return {
      data: {
        statementType: "show_tables",
        resource: null,
        rows,
        rowCount: rows.length,
        totalRowCount: rows.length,
        rowsTruncated: false,
        limit: null,
        offset: null,
        hasMore: false,
      },
      instructions: buildReadInstructions("show_tables", false, false),
    };
  }

  if (statement.type === "describe") {
    const rows = getSqlResourceDescriptor(statement.resourceName).columns.map((column) => ({
      column_name: column.columnName,
      type: column.type,
      nullable: column.nullable,
      read_only: column.readOnly,
      filterable: column.filterable,
      sortable: column.sortable,
      description: column.description,
    }));

    return {
      data: {
        statementType: "describe",
        resource: statement.resourceName,
        rows,
        rowCount: rows.length,
        totalRowCount: rows.length,
        rowsTruncated: false,
        limit: null,
        offset: null,
        hasMore: false,
      },
      instructions: buildReadInstructions("describe", false, false),
    };
  }

  // UNNEST can shadow the real card_id with a tag value.
  const cardIds = statement.source.resourceName === "cards"
    && statement.source.unnestAlias !== "card_id"
    && statement.predicate !== null
    ? findFiniteCardIds(statement.predicate)
    : null;
  const candidateCards = cardIds === null
    ? null
    : await listCardsByIdsIfPageCursorIsExact(context.userId, context.workspaceId, cardIds);
  const rows = candidateCards?.map(toCardRow)
    ?? await loadSelectRows(dependencies, context, statement.source.resourceName);
  const result = executeSqlSelect(statement, rows, MAX_SQL_LIMIT);
  const isCardWildcard = statement.source.resourceName === "cards"
    && statement.source.unnestAlias !== "card_version"
    && statement.selectItems[0]?.type === "wildcard";
  return {
    data: {
      statementType: "select",
      resource: statement.source.resourceName,
      rows: isCardWildcard ? result.rows.map(projectWildcardRow) : result.rows,
      rowCount: result.rowCount,
      totalRowCount: result.totalRowCount,
      rowsTruncated: false,
      limit: result.limit,
      offset: result.offset,
      hasMore: result.hasMore,
    },
    instructions: buildReadInstructions("select", result.hasMore, false),
  };
}

export async function executeSqlReadStatement(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
  sql: string,
  statement: AgentSqlReadStatement,
): Promise<AgentSqlReadExecutionResult> {
  const result = await executeReadStatementPayload(dependencies, context, statement);

  return {
    data: {
      ...result.data,
      sql,
      normalizedSql: statement.normalizedSql,
    },
    instructions: result.instructions,
  };
}

export async function executeSqlReadBatch(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
  sql: string,
  statements: ReadonlyArray<AgentSqlReadStatement>,
  statementSqls: ReadonlyArray<string>,
): Promise<AgentSqlExecutionResult> {
  const payloads: Array<AgentSqlSinglePayload> = [];

  for (const [index, statement] of statements.entries()) {
    try {
      const result = await executeReadStatementPayload(dependencies, context, statement);
      payloads.push(result.data);
    } catch (error) {
      wrapBatchExecutionError(error, index, statementSqls[index] ?? statement.normalizedSql);
    }
  }

  return {
    data: {
      statementType: "batch",
      resource: null,
      sql,
      normalizedSql: makeBatchNormalizedSql(statements),
      statements: payloads,
      statementCount: payloads.length,
      affectedCountTotal: null,
      rowsOmitted: false,
      sqlOmitted: false,
    },
    instructions: buildBatchReadInstructions(),
  };
}
