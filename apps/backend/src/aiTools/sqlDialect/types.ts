export type SqlResourceName =
  | "workspace"
  | "cards"
  | "decks"
  | "review_events";

export type SqlOrderDirection = "asc" | "desc";

export type SqlColumnType =
  | "string"
  | "string[]"
  | "integer[]"
  | "uuid"
  | "integer"
  | "number"
  | "boolean"
  | "datetime"
  | "json";

export type SqlColumnDescriptor = Readonly<{
  columnName: string;
  type: SqlColumnType;
  nullable: boolean;
  readOnly: boolean;
  filterable: boolean;
  sortable: boolean;
  description: string;
}>;

export type SqlResourceDescriptor = Readonly<{
  resourceName: SqlResourceName;
  description: string;
  columns: ReadonlyArray<SqlColumnDescriptor>;
  writable: boolean;
}>;

export type SqlLiteral = string | number | boolean | null;
export type SqlPredicateValue = SqlLiteral | Readonly<{ type: "now" }>;
export type SqlRowScalar = string | number | boolean | null;
export interface SqlJsonObject {
  readonly [key: string]: SqlJsonValue;
}
export interface SqlJsonArray extends ReadonlyArray<SqlJsonValue> {}
export type SqlJsonValue = SqlRowScalar | SqlJsonArray | SqlJsonObject;
export type SqlRowValue = SqlRowScalar | ReadonlyArray<string> | ReadonlyArray<number> | SqlJsonValue;
export type SqlRow = Readonly<Record<string, SqlRowValue>>;
export type SqlComparisonOperator = "=" | "<" | "<=" | ">" | ">=";

export type SqlPredicate =
  | Readonly<{
    type: "comparison";
    columnName: string;
    operator: SqlComparisonOperator;
    value: SqlPredicateValue;
  }>
  | Readonly<{
    type: "like";
    columnName: string;
    pattern: string;
    caseInsensitive: boolean;
    isNegated: boolean;
  }>
  | Readonly<{
    type: "in";
    columnName: string;
    values: ReadonlyArray<SqlLiteral>;
    caseInsensitive: boolean;
    isNegated: boolean;
  }>
  | Readonly<{
    type: "overlap";
    columnName: string;
    values: ReadonlyArray<string>;
  }>
  | Readonly<{
    type: "array_equals";
    columnName: string;
    values: ReadonlyArray<string>;
  }>
  | Readonly<{
    type: "is_null";
    columnName: string;
  }>
  | Readonly<{
    type: "is_not_null";
    columnName: string;
  }>
  | Readonly<{
    type: "match";
    query: string;
  }>;

/**
 * WHERE clauses are a boolean expression tree so parenthesized AND/OR groups
 * keep SQL precedence, where AND binds tighter than OR.
 */
export type SqlPredicateExpression =
  | Readonly<{
    type: "and" | "or";
    operands: ReadonlyArray<SqlPredicateExpression>;
  }>
  | Readonly<{
    type: "predicate";
    predicate: SqlPredicate;
  }>;

export type SqlSelectOrderBy =
  | Readonly<{
    type: "column";
    expressionName: string;
    direction: SqlOrderDirection;
  }>
  | Readonly<{
    type: "random";
  }>;

export type SqlAggregateFunctionName = "count" | "sum" | "avg" | "min" | "max";

export type SqlSelectItem =
  | Readonly<{
    type: "wildcard";
  }>
  | Readonly<{
    type: "column";
    columnName: string;
    alias: string | null;
  }>
  | Readonly<{
    type: "aggregate";
    functionName: SqlAggregateFunctionName;
    columnName: string | null;
    alias: string | null;
  }>;

export type SqlFromSource = Readonly<{
  resourceName: SqlResourceName;
  unnestColumnName: "tags" | null;
  unnestAlias: string | null;
}>;

export type SqlSelectStatement = Readonly<{
  type: "select";
  source: SqlFromSource;
  selectItems: ReadonlyArray<SqlSelectItem>;
  predicate: SqlPredicateExpression | null;
  groupBy: ReadonlyArray<string>;
  orderBy: ReadonlyArray<SqlSelectOrderBy>;
  limit: number | null;
  offset: number | null;
  normalizedSql: string;
}>;

export type SqlShowTablesStatement = Readonly<{
  type: "show_tables";
  likePattern: string | null;
  normalizedSql: string;
}>;

export type SqlDescribeStatement = Readonly<{
  type: "describe";
  resourceName: SqlResourceName;
  normalizedSql: string;
}>;

/**
 * Trailing RETURNING clause of a mutation. A statement without the clause
 * carries `null`, which keeps the identifier-only INSERT and UPDATE rows and
 * the empty DELETE rows; `columns` carries the exact projection the caller
 * named, in the order it named them.
 */
export type SqlReturningClause =
  | Readonly<{ type: "all" }>
  | Readonly<{
    type: "columns";
    columnNames: ReadonlyArray<string>;
  }>;

export type SqlInsertStatement = Readonly<{
  type: "insert";
  resourceName: "cards" | "decks";
  columnNames: ReadonlyArray<string>;
  rows: ReadonlyArray<ReadonlyArray<SqlLiteral | ReadonlyArray<string>>>;
  returning: SqlReturningClause | null;
  normalizedSql: string;
}>;

export type SqlUpdateStatement = Readonly<{
  type: "update";
  resourceName: "cards" | "decks";
  assignments: ReadonlyArray<Readonly<{
    columnName: string;
    value: SqlLiteral | ReadonlyArray<string>;
  }>>;
  predicate: SqlPredicateExpression | null;
  cardVersionGuard: Readonly<{ cardId: string; expectedVersion: string }> | null;
  returning: SqlReturningClause | null;
  normalizedSql: string;
}>;

export type SqlDeleteStatement = Readonly<{
  type: "delete";
  resourceName: "cards" | "decks";
  predicate: SqlPredicateExpression | null;
  returning: SqlReturningClause | null;
  normalizedSql: string;
}>;

export type ParsedSqlStatement =
  | SqlShowTablesStatement
  | SqlDescribeStatement
  | SqlSelectStatement
  | SqlInsertStatement
  | SqlUpdateStatement
  | SqlDeleteStatement;

export type SqlSelectExecutionResult = Readonly<{
  rows: ReadonlyArray<SqlRow>;
  rowCount: number;
  /**
   * How many rows the statement produced before LIMIT and OFFSET were applied,
   * i.e. after WHERE, UNNEST, and any GROUP BY. It is the same number `hasMore`
   * compares the page against, so a caller reading both sees one consistent
   * picture of how many rows the statement produced rather than only whether
   * more exists.
   */
  totalRowCount: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}>;
