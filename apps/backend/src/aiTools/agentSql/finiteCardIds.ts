import type { SqlPredicateExpression } from "../sqlDialect";

const canonicalCardId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// PostgreSQL returns canonical lowercase UUIDs, and the dialect compares IDs as strings.
export function findFiniteCardIds(expression: SqlPredicateExpression): ReadonlyArray<string> | null {
  if (expression.type === "predicate") {
    const predicate = expression.predicate;
    if (predicate.type === "comparison" && predicate.columnName === "card_id" && predicate.operator === "=") {
      const value = predicate.value;
      return typeof value === "string" && canonicalCardId.test(value) ? [value] : [];
    }
    if (predicate.type === "in" && predicate.columnName === "card_id" && predicate.isNegated === false) {
      return predicate.values
        .filter((value): value is string => typeof value === "string")
        .map((value) => predicate.caseInsensitive ? value.toLowerCase() : value)
        .filter((value) => canonicalCardId.test(value));
    }
    return null;
  }

  if (expression.type === "and") {
    for (const operand of expression.operands) {
      const cardIds = findFiniteCardIds(operand);
      if (cardIds !== null) {
        return cardIds;
      }
    }
    return null;
  }

  const cardIds: Array<string> = [];
  for (const operand of expression.operands) {
    const operandIds = findFiniteCardIds(operand);
    if (operandIds === null) {
      return null;
    }
    for (const cardId of operandIds) {
      cardIds.push(cardId);
    }
  }
  return cardIds;
}
