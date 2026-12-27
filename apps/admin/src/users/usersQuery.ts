import { runAdminQuery, type AdminQueryRow, type AdminQueryValue } from "../adminApi";
import type { AdminAppConfig } from "../config";
import { buildInPredicateSql } from "../filters/filterSql";
import type { FirstLaunchFunnelStepId } from "../reports/firstLaunchFunnel/firstLaunchFunnelAnchor";
import { escapeSqlStringLiteral } from "../sql";
import { buildDataTableSqlClauses } from "../table/dataTableSql";
import {
  dataTablePageSize,
  isDataTableFilterActive,
  type DataTableColumn,
  type DataTableState,
} from "../table/dataTableModel";
import {
  buildDistinctOptionsSql,
  isObjectValue,
  parseEnumOptionsResponse,
  parsePageTotal,
} from "../table/dataTableServerQuery";
import { readRowNullableString, readRowNumber, readRowString } from "./userPage/queryRowValues";
import { actorIdSql, buildUsersSourceSql, columnSqlById, userColumnSql } from "./usersSourceSql";
import { userSettingsFields } from "./userSettingsFields";

const reportLabel = "Users";

export type UserKind = "account" | "guest";

export type UserRow = Readonly<{
  userId: string;
  email: string | null;
  kind: UserKind;
  createdAt: string;
}>;

export type UserDetails = Readonly<{
  platforms: ReadonlyArray<string>;
  connectionCountries: ReadonlyArray<string>;
  lastActiveAt: string | null;
  exclusionReason: ReadonlyArray<string>;
  exclusionListEntryCount: number;
}>;

export function utcInstantSql(sqlExpression: string): string {
  return `to_char(${sqlExpression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
}

export type UsersPageResult = Readonly<{
  generatedAtUtc: string;
  funnelGeneratedAtUtc: string | null;
  /** The users matching the filters across every page. */
  totalCount: number;
  rows: ReadonlyArray<UserRow>;
}>;

function buildUsersPageSql<Row>(
  state: DataTableState,
  columns: ReadonlyArray<DataTableColumn<Row>>,
  minimumStep: FirstLaunchFunnelStepId | null,
): string {
  const clauses = buildDataTableSqlClauses(state, columns, columnSqlById, "settings.created_at DESC", "settings.user_id");
  const required = new Set(columns.filter(({ id }) => {
    const filter = state.filters[id];
    return filter !== undefined && isDataTableFilterActive(filter);
  }).map(({ id }) => id));
  if (state.sort !== null) required.add(state.sort.columnId);
  const { ctes, fromSql } = buildUsersSourceSql(required, null);
  const membership = minimumStep === null ? "" : `AND ${actorIdSql} = ANY($1::text[])`;

  // Keep the count even for an offset past the last page. Format dates and look up kind only on the page.
  const matchedUsers = `matched_users AS MATERIALIZED (
    SELECT settings.user_id, settings.email, settings.created_at, row_number() OVER (${clauses.orderBySql}) AS position
    ${fromSql}
    WHERE ${clauses.whereConditionSql}
    ${membership}
  )`;
  return `WITH ${[...ctes, matchedUsers].join(",\n  ")}
  SELECT (SELECT count(*)::int FROM matched_users) AS total_count,
    COALESCE(json_agg(json_build_object(
      'userId', settings.user_id,
      'email', settings.email,
      'kind', ${userColumnSql.kind},
      'createdAt', ${utcInstantSql(userColumnSql.created)}
    ) ORDER BY settings.position), '[]'::json) AS page_rows
  FROM (
    SELECT * FROM matched_users ORDER BY position
    ${clauses.limitOffsetSql}
  ) AS settings`;
}

function parseUserRow(value: AdminQueryValue, index: number): UserRow {
  const location = `${reportLabel} row ${index}`;
  if (!isObjectValue(value)) throw new Error(`${location} must be an object.`);
  const kind = readRowString(value, "kind", location);
  if (kind !== "account" && kind !== "guest") {
    throw new Error(`${location} has unsupported kind: ${kind}`);
  }
  return {
    userId: readRowString(value, "userId", location),
    email: readRowNullableString(value, "email", location),
    kind,
    createdAt: readRowString(value, "createdAt", location),
  };
}

function parseFunnelGeneratedAtUtc(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Users query did not return a funnel progress timestamp for the selected step.");
  }
  const date = new Date(value);
  const iso = Number.isFinite(date.getTime()) ? date.toISOString() : null;
  if (iso === null || (value !== iso && value !== iso.replace(".000Z", "Z"))) {
    throw new Error(`Users query returned an invalid UTC funnel timestamp: ${value}`);
  }
  return value;
}

export async function loadUsersPage<Row>(
  config: AdminAppConfig,
  state: DataTableState,
  columns: ReadonlyArray<DataTableColumn<Row>>,
  minimumStep: FirstLaunchFunnelStepId | null,
  signal: AbortSignal,
): Promise<UsersPageResult> {
  const sql = buildUsersPageSql(state, columns, minimumStep);
  const response = await runAdminQuery(config, sql, signal, minimumStep ?? undefined);
  const result = response.resultSets[0];
  if (response.resultSets.length !== 1 || result.rows.length !== 1) {
    throw new Error(`${reportLabel} query must return exactly one result set with one row.`);
  }
  const page = result.rows[0];
  if (!Array.isArray(page.page_rows)) throw new Error(`${reportLabel} page rows must be an array.`);
  return {
    generatedAtUtc: response.executedAtUtc,
    funnelGeneratedAtUtc: minimumStep === null ? null : parseFunnelGeneratedAtUtc(response.funnelGeneratedAtUtc),
    totalCount: parsePageTotal(page.total_count, reportLabel),
    rows: page.page_rows.map(parseUserRow),
  };
}

function buildUsersDetailsSql(userIds: ReadonlyArray<string>): string {
  const required = new Set(["platforms", "countries", "last-active", "exclusion-reason", "exclusion-list-entries"]);
  const { ctes, fromSql } = buildUsersSourceSql(required, userIds);
  return `WITH ${ctes.join(",\n  ")}
  SELECT settings.user_id AS "userId",
    ${userColumnSql.platforms} AS "platforms",
    ${userColumnSql.countries} AS "connectionCountries",
    ${utcInstantSql(userColumnSql["last-active"])} AS "lastActiveAt",
    ${userColumnSql["exclusion-reason"]} AS "exclusionReason",
    ${userColumnSql["exclusion-list-entries"]} AS "exclusionListEntryCount"
  ${fromSql}
  WHERE ${buildInPredicateSql("settings.user_id", userIds)}`;
}

function parseUserDetails(row: AdminQueryRow, location: string): UserDetails {
  function strings(field: keyof UserDetails): ReadonlyArray<string> {
    const value = row[field];
    if (!Array.isArray(value) || !value.every((element) => typeof element === "string")) {
      throw new Error(`${location} field "${field}" must be an array of strings.`);
    }
    return value;
  }
  const exclusionListEntryCount = readRowNumber(row, "exclusionListEntryCount", location);
  if (!Number.isSafeInteger(exclusionListEntryCount) || exclusionListEntryCount < 0) {
    throw new Error(`${location} exclusion list entry count must be a non-negative integer.`);
  }
  return {
    platforms: strings("platforms"),
    connectionCountries: strings("connectionCountries"),
    lastActiveAt: readRowNullableString(row, "lastActiveAt", location),
    exclusionReason: strings("exclusionReason"),
    exclusionListEntryCount,
  };
}

export async function loadUsersDetails(
  config: AdminAppConfig,
  userIds: ReadonlyArray<string>,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, UserDetails>> {
  if (userIds.length === 0) return new Map();
  if (userIds.length > dataTablePageSize) throw new Error(`Users details exceed the page size of ${dataTablePageSize}.`);
  const response = await runAdminQuery(config, buildUsersDetailsSql(userIds), signal);
  if (response.resultSets.length !== 1) throw new Error("Users details must return exactly one result set.");
  const details = new Map<string, UserDetails>();
  response.resultSets[0].rows.forEach((row, index) => {
    const location = `Users details row ${index}`;
    const userId = readRowString(row, "userId", location);
    if (!userIds.includes(userId) || details.has(userId)) throw new Error(`${location} has an unexpected user ID: ${userId}`);
    details.set(userId, parseUserDetails(row, location));
  });
  if (details.size !== userIds.length) {
    throw new Error(`Received details for ${details.size} of ${userIds.length} users. Reload the page to refresh the list.`);
  }
  return details;
}

type UserColumnId = keyof typeof userColumnSql;

const plainEnumColumnIds: ReadonlyArray<string> = [
  ...([
    "kind",
    "app-version",
    "ui-locale",
    "workspace-role",
    "workspace-fsrs-algorithm",
    "access-tier",
    "access-status",
    "trial-provider",
    "purchase-tier",
    "purchase-status",
    "purchase-provider",
    "purchase-kind",
    "purchase-environment",
  ] satisfies ReadonlyArray<UserColumnId>),
  ...userSettingsFields.filter((field) => field.kind === "enum" || field.kind === "boolean").map((field) => field.id),
];

const enumListColumnIds: ReadonlyArray<string> = [
  "exclusion-reason",
  "platforms",
  "countries",
  "os-names",
  "os-versions",
  "device-types",
  "device-models",
  "device-locales",
  "device-time-zones",
  "first-countries",
  "grant-tiers",
] satisfies ReadonlyArray<UserColumnId>;

function buildUsersEnumOptionsSql(columnId: string): string {
  const list = enumListColumnIds.includes(columnId);
  if (!list && !plainEnumColumnIds.includes(columnId)) {
    throw new Error(`Users column "${columnId}" does not support enum options.`);
  }
  const { ctes, fromSql } = buildUsersSourceSql(new Set([columnId]), null);
  const options = `option_users AS (
    SELECT ${columnSqlById[columnId]} AS value
    ${fromSql}
  )`;
  const value = list ? "list_values.value" : "COALESCE(option_users.value, '')";
  const expand = list ? `CROSS JOIN LATERAL unnest(
    CASE WHEN cardinality(option_users.value) = 0 THEN ARRAY['']::text[] ELSE option_users.value END
  ) AS list_values(value)` : "";
  return `WITH ${[...ctes, options].join(",\n  ")}
  SELECT json_build_object(${escapeSqlStringLiteral(columnId)}, ${buildDistinctOptionsSql(value)}) AS o
  FROM option_users
  ${expand}`;
}

export async function loadUsersEnumOptions(
  config: AdminAppConfig,
  columnId: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<string>> {
  const response = await runAdminQuery(config, buildUsersEnumOptionsSql(columnId), signal);
  const options = parseEnumOptionsResponse(response, [columnId], reportLabel).get(columnId);
  if (options === undefined) throw new Error(`Users options missing for column "${columnId}".`);
  return options;
}
