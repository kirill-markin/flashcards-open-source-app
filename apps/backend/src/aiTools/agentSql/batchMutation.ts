import { randomUUID } from "node:crypto";
import {
  createSqlCardInExecutor,
  deleteCardInExecutor,
  listCardsByIdsInExecutor,
  listCardsInExecutor,
  updateCardInExecutor,
  type Card,
  type CardStatus,
  type UpdateCardInput,
} from "../../cards";
import { countNonDemoCardCreations } from "../../cards/mutations";
import { appendLegacyEffortTag } from "../../cards/shared";
import {
  lockActiveChatRunClaimNowaitWithExecutor,
  readActiveChatRunClaimWithoutRowLocksWithExecutor,
} from "../../chat/runs/claimFence";
import { addChatRunCardCreationsWithExecutor } from "../../chat/store/repository";
import {
  createDeckInExecutor,
  deleteDeckInExecutor,
  listDecksInExecutor,
  updateDeckInExecutor,
  type Deck,
  type DeckFilterDefinition,
  type UpdateDeckInput,
} from "../../decks";
import type { DatabaseExecutor } from "../../database";
import { completeServerCardAdditionOnboardingInExecutor } from "../../cards/additionOnboarding";
import { setCardAdditionChatPlatformInExecutor } from "../../productAnalytics/serverFacts/cardAdditions";
import {
  declareContentWriteAiChatClient,
  transactionWithWorkspaceScopeReportingContentWrites,
} from "../../productAnalytics/serverFacts/contentWrites";
import { HttpError } from "../../shared/errors";
import { ensureAIChatSyncReplicaInExecutor } from "../../sync/identity/aiChatIdentity";
import type { LegacyEffortLevel } from "../../sync/contracts/legacyEffort";
import { isLegacyEffortLevel } from "../../sync/contracts/legacyEffort";
import { lockWorkspaceSyncMetadataForHotChangesInExecutor } from "../../sync/replication/changes";
import {
  executeChatSqlBatchWithReceipt,
  type ChatSqlBatchReceipt,
  type ChatSqlWriteClaim,
  type SqlMutationBatchResult,
} from "./chatBatchReceipt";
import { findFiniteCardIds } from "./finiteCardIds";
import type { AgentToolOperationDependencies } from "./operations";
import { executeSqlSelect, type SqlRow } from "../sqlDialect";
import { buildInvalidSqlError } from "../sqlErrors";
import {
  MAX_SQL_LIMIT,
  assertNoLiteralCardTextEscape,
  assertSqlMutationRecordLimit,
  buildBatchMutationInstructions,
  buildCreateCardInput,
  buildCreateDeckInput,
  makeBatchNormalizedSql,
  parseSqlCardStatus,
  requireSqlMutationTargetIds,
  toCardMutationRows,
  toCardRow,
  toDeckMutationRows,
  toDeckRow,
  toDeletedMutationRows,
  wrapBatchExecutionError,
  type AgentSqlContext,
  type AgentSqlMutationAssignment,
  type AgentSqlMutationStatement,
  type AgentSqlMutationStatementPayload,
} from "./shared";

function collectBatchCardIdCandidates(statements: ReadonlyArray<AgentSqlMutationStatement>): ReadonlySet<string> | null {
  const candidates = new Set<string>();
  for (const statement of statements) {
    if (statement.resourceName !== "cards" || statement.type === "insert") {
      continue;
    }
    const cardIds = statement.predicate === null ? null : findFiniteCardIds(statement.predicate);
    if (cardIds === null) {
      return null;
    }
    for (const cardId of cardIds) {
      candidates.add(cardId);
    }
  }
  return candidates;
}

function buildMutationMetadata(
  replicaId: string,
): Readonly<{
  clientUpdatedAt: string;
  lastModifiedByReplicaId: string;
  lastOperationId: string;
}> {
  return {
    clientUpdatedAt: new Date().toISOString(),
    lastModifiedByReplicaId: replicaId,
    lastOperationId: randomUUID().toLowerCase(),
  };
}

/**
 * Resolves target rows one row past the per-statement write limit so a broader
 * match set reaches `assertSqlMutationRecordLimit` and fails the whole batch,
 * instead of being truncated to the first `MAX_SQL_LIMIT` rows and written.
 */
function selectMutationRows(
  statement: Extract<AgentSqlMutationStatement, Readonly<{ type: "update" | "delete" }>>,
  currentRows: ReadonlyArray<SqlRow>,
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
  }, currentRows, Number.MAX_SAFE_INTEGER).rows;
}

function applyUpdatedDeckToState(
  decks: ReadonlyArray<Deck>,
  updatedDeck: Deck,
): ReadonlyArray<Deck> {
  return decks.map((deck) => deck.deckId === updatedDeck.deckId ? updatedDeck : deck);
}

function buildCardUpdatePatch(
  existingTags: ReadonlyArray<string>,
  assignments: ReadonlyArray<AgentSqlMutationAssignment>,
): UpdateCardInput {
  let frontText: string | undefined;
  let backText: string | undefined;
  let cardType: string | undefined;
  let status: CardStatus | undefined;
  let tags: ReadonlyArray<string> | undefined;
  let legacyEffortLevel: LegacyEffortLevel | undefined;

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

  return {
    frontText,
    backText,
    cardType,
    status,
    tags: legacyEffortLevel === undefined
      ? tags
      : appendLegacyEffortTag(tags ?? existingTags, legacyEffortLevel),
  };
}

function normalizeLegacyEffortLevels(value: ReadonlyArray<unknown>): ReadonlyArray<LegacyEffortLevel> {
  return value.map((item) => {
    if (isLegacyEffortLevel(item)) {
      return item;
    }

    throw buildInvalidSqlError("effort_levels must contain only fast, medium, or long", "invalid_value", "effort_levels");
  });
}

function appendLegacyDeckEffortTags(
  tags: ReadonlyArray<string>,
  effortLevels: ReadonlyArray<LegacyEffortLevel>,
): ReadonlyArray<string> {
  return effortLevels.reduce<ReadonlyArray<string>>(
    (result, effortLevel) => appendLegacyEffortTag(result, effortLevel),
    tags,
  );
}

function buildResolvedDeckUpdateInput(
  existingDeck: Deck,
  assignments: ReadonlyArray<AgentSqlMutationAssignment>,
): UpdateDeckInput {
  let name: string = existingDeck.name;
  let tags: ReadonlyArray<string> = existingDeck.filterDefinition.tags;
  let legacyEffortLevels: ReadonlyArray<LegacyEffortLevel> | undefined;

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
      legacyEffortLevels = normalizeLegacyEffortLevels(assignment.value);
    }

    if (assignment.columnName === "tags") {
      if (Array.isArray(assignment.value) === false) {
        throw buildInvalidSqlError("tags must be a string array", "invalid_value", "tags");
      }
      tags = assignment.value.filter((item): item is string => typeof item === "string");
    }
  }

  const resolvedTags = legacyEffortLevels === undefined
    ? tags
    : appendLegacyDeckEffortTags(tags, legacyEffortLevels);

  return {
    name,
    filterDefinition: {
      version: 2,
      tags: resolvedTags,
    } satisfies DeckFilterDefinition,
  };
}

export async function executeSqlMutationBatch(
  dependencies: AgentToolOperationDependencies,
  context: AgentSqlContext,
  sql: string,
  statements: ReadonlyArray<AgentSqlMutationStatement>,
  statementSqls: ReadonlyArray<string>,
  chatWrite?: ChatSqlWriteClaim | ChatSqlBatchReceipt,
): Promise<SqlMutationBatchResult> {
  const scope = { userId: context.userId, workspaceId: context.workspaceId };
  const cardIdCandidates = collectBatchCardIdCandidates(statements);
  const needsDeckSnapshot = statements.some((statement) => statement.resourceName === "decks" && statement.type !== "insert");

  async function executeBatch(executor: DatabaseExecutor, replicaId: string): Promise<SqlMutationBatchResult> {
    declareContentWriteAiChatClient(executor, dependencies.aiChatClient);
    await setCardAdditionChatPlatformInExecutor(executor, dependencies.aiChatClient?.platform ?? null);
    const initialCards = cardIdCandidates === null
      ? await listCardsInExecutor(executor, context.workspaceId)
      : cardIdCandidates.size === 0
        ? []
        : await listCardsByIdsInExecutor(executor, context.workspaceId, [...cardIdCandidates]);
    let cardsById = new Map(initialCards.map((card) => [card.cardId, card] as const));
    let decks = needsDeckSnapshot ? await listDecksInExecutor(executor, context.workspaceId) : [];
    if (chatWrite !== undefined) {
      // A batch can wait for sync before its first card or deck mutation.
      await lockWorkspaceSyncMetadataForHotChangesInExecutor(executor, scope.workspaceId);
      await readActiveChatRunClaimWithoutRowLocksWithExecutor(executor, chatWrite.claim, scope);
    }
    const payloads: Array<AgentSqlMutationStatementPayload> = [];
    let createdCardCount = 0;
    let affectedCountTotal = 0;

    for (const [index, statement] of statements.entries()) {
      const statementSql = statementSqls[index] ?? statement.normalizedSql;

      try {
        if (statement.type === "insert" && statement.resourceName === "cards") {
          assertSqlMutationRecordLimit("insert", statement.rows.length);
          const createdCards: Array<Card> = [];
          for (const row of statement.rows) {
            const createdCard = await createSqlCardInExecutor(
              executor,
              context.workspaceId,
              buildCreateCardInput(statement.columnNames, row),
              buildMutationMetadata(replicaId),
            );
            createdCards.push(createdCard);
          }

          const createdCandidates = cardIdCandidates === null
            ? createdCards
            : createdCards.filter((card) => cardIdCandidates.has(card.cardId));
          if (createdCandidates.length > 0) {
            cardsById = new Map([
              ...createdCandidates.map((card) => [card.cardId, card] as const),
              ...cardsById,
            ]);
          }
          createdCardCount += countNonDemoCardCreations(createdCards);
          affectedCountTotal += createdCards.length;
          payloads.push({
            statementType: "insert",
            resource: "cards",
            rows: toCardMutationRows(createdCards, statement.returning),
            affectedCount: createdCards.length,
          });
          continue;
        }

        if (statement.type === "insert" && statement.resourceName === "decks") {
          assertSqlMutationRecordLimit("insert", statement.rows.length);
          const createdDecks: Array<Deck> = [];
          for (const row of statement.rows) {
            const createDeckInput = buildCreateDeckInput(statement.columnNames, row);
            const createdDeck = await createDeckInExecutor(
              executor,
              context.workspaceId,
              {
                name: createDeckInput.name,
                filterDefinition: {
                  version: 2,
                  tags: createDeckInput.tags,
                } satisfies DeckFilterDefinition,
              },
              buildMutationMetadata(replicaId),
            );
            createdDecks.push(createdDeck);
          }

          if (needsDeckSnapshot) {
            decks = [...createdDecks, ...decks];
          }
          affectedCountTotal += createdDecks.length;
          payloads.push({
            statementType: "insert",
            resource: "decks",
            rows: toDeckMutationRows(createdDecks, statement.returning),
            affectedCount: createdDecks.length,
          });
          continue;
        }

        if (statement.type !== "update" && statement.type !== "delete") {
          throw new HttpError(400, "Unsupported SQL mutation", "QUERY_UNSUPPORTED_SYNTAX");
        }

        const guard = statement.type === "update" ? statement.cardVersionGuard : null;
        const matchedRows = guard === null
          ? selectMutationRows(statement, statement.resourceName === "cards"
            ? Array.from(cardsById.values(), toCardRow)
            : decks.map(toDeckRow))
          : [];
        const targetIds = guard === null ? requireSqlMutationTargetIds(statement.resourceName, matchedRows) : [guard.cardId];
        assertSqlMutationRecordLimit(statement.type, targetIds.length);

        if (statement.type === "update" && statement.resourceName === "cards") {
          const updatedCards: Array<Card> = [];
          for (const cardId of targetIds) {
            const existingCard = cardsById.get(cardId);
            if (existingCard === undefined && guard === null) {
              throw new HttpError(404, `Card not found: ${cardId}`, "QUERY_INVALID_SQL");
            }

            const updatedCard = await updateCardInExecutor(
              executor,
              context.workspaceId,
              cardId,
              buildCardUpdatePatch(existingCard?.tags ?? [], statement.assignments),
              buildMutationMetadata(replicaId),
              { expectedVersion: guard?.expectedVersion ?? null },
            );
            updatedCards.push(updatedCard);
            cardsById.set(cardId, updatedCard);
          }

          affectedCountTotal += updatedCards.length;
          payloads.push({
            statementType: "update",
            resource: "cards",
            rows: toCardMutationRows(updatedCards, statement.returning),
            affectedCount: updatedCards.length,
          });
          continue;
        }

        if (statement.type === "update" && statement.resourceName === "decks") {
          const updatedDecks: Array<Deck> = [];
          for (const deckId of targetIds) {
            const existingDeck = decks.find((deck) => deck.deckId === deckId);
            if (existingDeck === undefined) {
              throw new HttpError(404, `Deck not found: ${deckId}`, "QUERY_INVALID_SQL");
            }

            const updatedDeck = await updateDeckInExecutor(
              executor,
              context.workspaceId,
              deckId,
              buildResolvedDeckUpdateInput(existingDeck, statement.assignments),
              buildMutationMetadata(replicaId),
            );
            updatedDecks.push(updatedDeck);
            decks = applyUpdatedDeckToState(decks, updatedDeck);
          }

          affectedCountTotal += updatedDecks.length;
          payloads.push({
            statementType: "update",
            resource: "decks",
            rows: toDeckMutationRows(updatedDecks, statement.returning),
            affectedCount: updatedDecks.length,
          });
          continue;
        }

        if (statement.type === "delete" && statement.resourceName === "cards") {
          for (const cardId of targetIds) {
            await deleteCardInExecutor(
              executor,
              context.workspaceId,
              cardId,
              buildMutationMetadata(replicaId),
            );
            cardsById.delete(cardId);
          }

          affectedCountTotal += targetIds.length;
          payloads.push({
            statementType: "delete",
            resource: "cards",
            rows: toDeletedMutationRows("cards", targetIds, matchedRows, statement.returning),
            affectedCount: targetIds.length,
          });
          continue;
        }

        for (const deckId of targetIds) {
          await deleteDeckInExecutor(
            executor,
            context.workspaceId,
            deckId,
            buildMutationMetadata(replicaId),
          );
        }

        decks = decks.filter((deck) => targetIds.includes(deck.deckId) === false);
        affectedCountTotal += targetIds.length;
        payloads.push({
          statementType: "delete",
          resource: "decks",
          rows: toDeletedMutationRows("decks", targetIds, matchedRows, statement.returning),
          affectedCount: targetIds.length,
        });
      } catch (error) {
        wrapBatchExecutionError(error, index, statementSql);
      }
    }

    if (createdCardCount > 0) {
      await completeServerCardAdditionOnboardingInExecutor(executor);
      if (chatWrite !== undefined) {
        await addChatRunCardCreationsWithExecutor(executor, chatWrite.claim, scope.workspaceId, createdCardCount);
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
        affectedCountTotal,
        rowsOmitted: false,
        sqlOmitted: false,
      },
      instructions: buildBatchMutationInstructions(),
    };
  }

  if (chatWrite !== undefined && "batchKey" in chatWrite) {
    return transactionWithWorkspaceScopeReportingContentWrites(
      scope,
      (executor) => executeChatSqlBatchWithReceipt(executor, chatWrite, sql, statements, async (batchExecutor) => {
        const replicaId = await ensureAIChatSyncReplicaInExecutor(batchExecutor, scope.workspaceId, scope.userId, "web", null);
        return executeBatch(batchExecutor, replicaId);
      }),
    );
  }

  const replicaId = await dependencies.ensureAgentSyncReplica(scope.workspaceId, scope.userId, context.connectionId);
  return transactionWithWorkspaceScopeReportingContentWrites(scope, async (executor) => {
    const result = await executeBatch(executor, replicaId);
    if (chatWrite !== undefined) {
      await lockActiveChatRunClaimNowaitWithExecutor(executor, chatWrite.claim, scope);
    }
    return result;
  });
}
