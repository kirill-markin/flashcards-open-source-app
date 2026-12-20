import { SqlDialectError } from "../sqlErrors";
import type {
  SqlColumnDescriptor,
  SqlFromSource,
  SqlResourceDescriptor,
  SqlResourceName,
} from "./types";

const cardColumnDescriptors: ReadonlyArray<SqlColumnDescriptor> = Object.freeze([
  {
    columnName: "card_id",
    type: "uuid",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Card identifier.",
  },
  {
    columnName: "card_version",
    type: "string",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: false,
    description: "Opaque version for a single-card UPDATE guard. Name card_version explicitly in SELECT and RETURNING; wildcards omit it.",
  },
  {
    columnName: "front_text",
    type: "string",
    nullable: false,
    readOnly: false,
    filterable: true,
    sortable: true,
    description: "Card front prompt text.",
  },
  {
    columnName: "back_text",
    type: "string",
    nullable: false,
    readOnly: false,
    filterable: true,
    sortable: true,
    description: "Card back answer text.",
  },
  {
    columnName: "card_type",
    type: "string",
    nullable: false,
    readOnly: false,
    filterable: true,
    sortable: true,
    description: "Canonical card rendering type.",
  },
  {
    columnName: "status",
    type: "string",
    nullable: false,
    readOnly: false,
    filterable: true,
    sortable: true,
    description: "Review eligibility: active (default) or suspended. Suspension preserves the card's schedule.",
  },
  {
    columnName: "metadata",
    type: "json",
    nullable: false,
    readOnly: true,
    filterable: false,
    sortable: false,
    description: "Structured card metadata.",
  },
  {
    columnName: "tags",
    type: "string[]",
    nullable: false,
    readOnly: false,
    filterable: true,
    sortable: true,
    description: "Card tags.",
  },
  {
    columnName: "due_at",
    type: "datetime",
    nullable: true,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Next due timestamp.",
  },
  {
    columnName: "created_at",
    type: "datetime",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Card creation timestamp.",
  },
  {
    columnName: "reps",
    type: "integer",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Total reps count.",
  },
  {
    columnName: "lapses",
    type: "integer",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Total lapses count.",
  },
  {
    columnName: "updated_at",
    type: "datetime",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Last update timestamp.",
  },
  {
    columnName: "fsrs_card_state",
    type: "string",
    nullable: false,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Persisted FSRS state.",
  },
  {
    columnName: "fsrs_step_index",
    type: "integer",
    nullable: true,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Persisted FSRS step index.",
  },
  {
    columnName: "fsrs_stability",
    type: "number",
    nullable: true,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Persisted FSRS stability.",
  },
  {
    columnName: "fsrs_difficulty",
    type: "number",
    nullable: true,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Persisted FSRS difficulty.",
  },
  {
    columnName: "fsrs_last_reviewed_at",
    type: "datetime",
    nullable: true,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Persisted last reviewed timestamp.",
  },
  {
    columnName: "fsrs_scheduled_days",
    type: "integer",
    nullable: true,
    readOnly: true,
    filterable: true,
    sortable: true,
    description: "Persisted scheduled interval in days.",
  },
]);

export const REVIEW_EVENT_RATING_DESCRIPTION =
  "review_events.rating uses the integer scale 0=Again (failed recall), 1=Hard, 2=Good, 3=Easy. A rating of 0 never flags a manual or imported event.";

const SQL_RESOURCE_DESCRIPTORS: Readonly<Record<SqlResourceName, SqlResourceDescriptor>> = Object.freeze({
  workspace: {
    resourceName: "workspace",
    description: "Selected workspace identity and scheduler settings.",
    writable: false,
    columns: [
      {
        columnName: "workspace_id",
        type: "uuid",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Selected workspace identifier.",
      },
      {
        columnName: "name",
        type: "string",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Selected workspace display name.",
      },
      {
        columnName: "created_at",
        type: "datetime",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Workspace creation timestamp.",
      },
      {
        columnName: "algorithm",
        type: "string",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Scheduler algorithm identifier.",
      },
      {
        columnName: "desired_retention",
        type: "number",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Workspace desired retention target.",
      },
      {
        columnName: "learning_steps_minutes",
        type: "integer[]",
        nullable: false,
        readOnly: true,
        filterable: false,
        sortable: false,
        description: "Configured learning steps.",
      },
      {
        columnName: "relearning_steps_minutes",
        type: "integer[]",
        nullable: false,
        readOnly: true,
        filterable: false,
        sortable: false,
        description: "Configured relearning steps.",
      },
      {
        columnName: "maximum_interval_days",
        type: "integer",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Maximum review interval in days.",
      },
      {
        columnName: "enable_fuzz",
        type: "boolean",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Whether interval fuzz is enabled.",
      },
    ],
  },
  cards: {
    resourceName: "cards",
    description: "Cards in the selected workspace.",
    writable: true,
    columns: cardColumnDescriptors,
  },
  decks: {
    resourceName: "decks",
    description: "Decks in the selected workspace.",
    writable: true,
    columns: [
      {
        columnName: "deck_id",
        type: "uuid",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Deck identifier.",
      },
      {
        columnName: "name",
        type: "string",
        nullable: false,
        readOnly: false,
        filterable: true,
        sortable: true,
        description: "Deck name.",
      },
      {
        columnName: "tags",
        type: "string[]",
        nullable: false,
        readOnly: false,
        filterable: true,
        sortable: false,
        description: "Deck filter tags.",
      },
      {
        columnName: "created_at",
        type: "datetime",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Deck creation timestamp.",
      },
      {
        columnName: "updated_at",
        type: "datetime",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Deck last update timestamp.",
      },
    ],
  },
  review_events: {
    resourceName: "review_events",
    description: "Saved Review ratings excluding undone answers.",
    writable: false,
    columns: [
      {
        columnName: "review_event_id",
        type: "uuid",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Review event identifier.",
      },
      {
        columnName: "card_id",
        type: "uuid",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Reviewed card identifier.",
      },
      {
        columnName: "replica_id",
        type: "uuid",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: false,
        description: "Workspace replica that submitted the review.",
      },
      {
        columnName: "client_event_id",
        type: "string",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: false,
        description: "Client event identifier.",
      },
      {
        columnName: "rating",
        type: "integer",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: REVIEW_EVENT_RATING_DESCRIPTION,
      },
      {
        columnName: "reviewed_at_client",
        type: "datetime",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Client review timestamp.",
      },
      {
        columnName: "reviewed_at_server",
        type: "datetime",
        nullable: false,
        readOnly: true,
        filterable: true,
        sortable: true,
        description: "Server review timestamp.",
      },
    ],
  },
});

const SQL_RESOURCE_NAMES = Object.freeze(Object.keys(SQL_RESOURCE_DESCRIPTORS) as SqlResourceName[]);

const legacySqlMutationColumnDescriptors: Readonly<Record<"cards" | "decks", Readonly<Record<string, SqlColumnDescriptor>>>> = Object.freeze({
  cards: {
    // TODO(final-wire-drop): Remove hidden effort_level SQL write compatibility.
    effort_level: {
      columnName: "effort_level",
      type: "string",
      nullable: false,
      readOnly: false,
      filterable: false,
      sortable: false,
      description: "Legacy card effort input.",
    },
  },
  decks: {
    // TODO(final-wire-drop): Remove hidden effort_levels SQL write compatibility.
    effort_levels: {
      columnName: "effort_levels",
      type: "string[]",
      nullable: false,
      readOnly: false,
      filterable: false,
      sortable: false,
      description: "Legacy deck filter effort input.",
    },
  },
});

function getDescriptor(resourceName: SqlResourceName): SqlResourceDescriptor {
  return SQL_RESOURCE_DESCRIPTORS[resourceName];
}

export function isSqlResourceName(value: string): value is SqlResourceName {
  return SQL_RESOURCE_NAMES.includes(value as SqlResourceName);
}

export function getSqlResourceDescriptors(): ReadonlyArray<SqlResourceDescriptor> {
  return SQL_RESOURCE_NAMES.map((resourceName) => getDescriptor(resourceName));
}

export function getSqlResourceDescriptor(resourceName: SqlResourceName): SqlResourceDescriptor {
  return getDescriptor(resourceName);
}

/**
 * Lists only writable columns when the name is unknown, because its INSERT and
 * UPDATE callers reject a read-only column right after.
 */
export function getSqlColumnDescriptor(
  resourceName: "cards" | "decks",
  columnName: string,
): SqlColumnDescriptor {
  const descriptor = getDescriptor(resourceName);
  const columnDescriptor = descriptor.columns.find((column) => column.columnName === columnName);
  if (columnDescriptor !== undefined) {
    return columnDescriptor;
  }

  const legacyColumnDescriptor = legacySqlMutationColumnDescriptors[resourceName][columnName];
  if (legacyColumnDescriptor !== undefined) {
    return legacyColumnDescriptor;
  }

  const writableColumnNames = descriptor.columns
    .filter((column) => column.readOnly === false)
    .map((column) => column.columnName);
  throw new SqlDialectError(
    `Unknown column for ${resourceName}: ${columnName}. Writable columns: ${writableColumnNames.join(", ")}`,
    "unknown_column",
    columnName,
  );
}

export function getSqlSourceColumnDescriptors(
  source: SqlFromSource,
): Readonly<Record<string, SqlColumnDescriptor>> {
  const baseDescriptors = Object.fromEntries(
    getDescriptor(source.resourceName).columns.map((column) => [column.columnName, column] as const),
  ) as Record<string, SqlColumnDescriptor>;

  if (source.unnestAlias === null) {
    return baseDescriptors;
  }

  return {
    ...baseDescriptors,
    [source.unnestAlias]: {
      columnName: source.unnestAlias,
      type: "string",
      nullable: false,
      readOnly: true,
      filterable: true,
      sortable: true,
      description: `Expanded ${source.unnestColumnName} element.`,
    },
  };
}

/**
 * Lists the valid names in an `unknown_column` message so the agent's retry
 * can pick a real column instead of guessing again.
 */
export function formatUnknownColumnMessage(message: string, availableColumnNames: ReadonlyArray<string>): string {
  return `${message}. Available columns: ${availableColumnNames.join(", ")}`;
}

export function ensureSqlSourceColumnExists(source: SqlFromSource, columnName: string): void {
  const availableColumns = getSqlSourceColumnDescriptors(source);
  if (availableColumns[columnName] === undefined) {
    throw new SqlDialectError(
      formatUnknownColumnMessage(`Unknown column for ${source.resourceName}: ${columnName}`, Object.keys(availableColumns)),
      "unknown_column",
      columnName,
    );
  }
}
