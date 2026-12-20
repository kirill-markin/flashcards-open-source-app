import { reviewDeferralBasisSql } from "../cards/reviewDeferralsSql";
import {
  queryWithUserScopeReadOnly,
  transactionWithWorkspaceScopeReadOnly,
  type DatabaseExecutor,
} from "../database";
import { HttpError } from "../shared/errors";
import {
  encodeOpaqueCursor,
  type CursorPageInput,
} from "../shared/pagination";
import {
  createWorkspaceInvariantError,
  decodeWorkspacePageCursor,
  mapWorkspaceSummary,
  mapWorkspaceSummaryWithStats,
  toIsoString,
  type TimestampValue,
} from "./shared";
import type {
  AuthorizedWorkspaceSummaryPage,
  WorkspaceSummary,
  WorkspaceSummaryPage,
  WorkspaceSummaryWithStats,
} from "./types";

type WorkspaceSummaryRow = Readonly<{
  workspace_id: string;
  name: string;
  created_at: TimestampValue;
}>;

type AuthorizedWorkspaceSummaryRow = WorkspaceSummaryRow & Readonly<{
  is_visible: boolean;
}>;

type WorkspaceMembershipRow = Readonly<{
  workspace_id: string;
}>;

type WorkspaceManagementRow = Readonly<{
  workspace_id: string;
  name: string;
  created_at: TimestampValue;
  role: string;
  member_count: number;
}>;

type ActiveCardCountRow = Readonly<{
  active_card_count: string | number;
}>;

type ResettableCardCountRow = Readonly<{
  cards_to_reset_count: string | number;
}>;

type ResettableCardIdRow = Readonly<{
  card_id: string;
}>;

type UserSettingsWorkspaceRow = Readonly<{
  workspace_id: string | null;
}>;

type WorkspaceLastActivityRow = Readonly<{
  last_activity_at: TimestampValue | null;
}>;

const maximumWorkspacePageSize = 100;
const maximumWorkspaceStatsCount = 100;

export const cardHasSchedulingProgressSql = [
  "(",
  "due_at IS NOT NULL",
  "OR reps <> 0",
  "OR lapses <> 0",
  "OR fsrs_card_state <> 'new'",
  "OR fsrs_step_index IS NOT NULL",
  "OR fsrs_stability IS NOT NULL",
  "OR fsrs_difficulty IS NOT NULL",
  "OR fsrs_last_reviewed_at IS NOT NULL",
  "OR fsrs_scheduled_days IS NOT NULL",
  ")",
].join(" ");

// Revalidate expiry after acquiring the hot lock, even if the transaction waited.
export const cardNeedsProgressResetSql = [
  "(", cardHasSchedulingProgressSql,
  "OR (cards.status = 'active' AND EXISTS (SELECT 1 FROM content.review_deferrals AS deferral",
  "WHERE deferral.user_id = security.current_user_id() AND deferral.workspace_id = cards.workspace_id",
  "AND deferral.card_id = cards.card_id AND deferral.deleted_at IS NULL AND deferral.deferred_until > statement_timestamp()",
  `AND ${reviewDeferralBasisSql("deferral")}))`,
  ")",
].join(" ");

async function loadWorkspaceMembershipRowInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
): Promise<WorkspaceMembershipRow | null> {
  const result = await executor.query<WorkspaceMembershipRow>(
    [
      "SELECT workspace_id",
      "FROM org.workspace_memberships",
      "WHERE user_id = $1 AND workspace_id = $2",
    ].join(" "),
    [userId, workspaceId],
  );

  return result.rows[0] ?? null;
}

export async function assertUserHasWorkspaceMembershipInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
): Promise<void> {
  const membership = await loadWorkspaceMembershipRowInExecutor(executor, userId, workspaceId);
  if (membership === null) {
    throw new HttpError(404, "Workspace not found", "WORKSPACE_NOT_FOUND");
  }
}

export async function listUserWorkspaceIdsInExecutor(
  executor: DatabaseExecutor,
  userId: string,
): Promise<ReadonlyArray<string>> {
  const result = await executor.query<WorkspaceMembershipRow>(
    [
      "SELECT memberships.workspace_id",
      "FROM org.workspace_memberships memberships",
      "INNER JOIN org.workspaces workspaces ON workspaces.workspace_id = memberships.workspace_id",
      "WHERE memberships.user_id = $1",
      "ORDER BY workspaces.created_at ASC, workspaces.workspace_id ASC",
    ].join(" "),
    [userId],
  );

  return result.rows.map((row) => row.workspace_id);
}

export async function listVisibleUserWorkspaceIdsInExecutor(
  executor: DatabaseExecutor,
): Promise<ReadonlyArray<string>> {
  const result = await executor.query<WorkspaceMembershipRow>(
    "SELECT workspace_id FROM org.visible_workspace_ids(NULL)",
    [],
  );
  return result.rows.map((row) => row.workspace_id);
}

export async function loadSelectedWorkspaceIdInExecutor(
  executor: DatabaseExecutor,
  userId: string,
): Promise<string | null> {
  const result = await executor.query<UserSettingsWorkspaceRow>(
    "SELECT workspace_id FROM org.user_settings WHERE user_id = $1",
    [userId],
  );

  return result.rows[0]?.workspace_id ?? null;
}

export async function loadWorkspaceSummaryInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
  selectedWorkspaceId: string | null,
): Promise<WorkspaceSummary> {
  const result = await executor.query<WorkspaceSummaryRow>(
    [
      "SELECT",
      "workspaces.workspace_id,",
      "workspaces.name,",
      "workspaces.created_at",
      "FROM org.workspace_memberships memberships",
      "INNER JOIN org.workspaces workspaces ON workspaces.workspace_id = memberships.workspace_id",
      "WHERE memberships.user_id = $1 AND memberships.workspace_id = $2",
    ].join(" "),
    [userId, workspaceId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, "Workspace not found", "WORKSPACE_NOT_FOUND");
  }

  return mapWorkspaceSummary(row, selectedWorkspaceId);
}

export async function loadWorkspaceManagementRowInExecutor(
  executor: DatabaseExecutor,
  userId: string,
  workspaceId: string,
): Promise<WorkspaceManagementRow> {
  const result = await executor.query<WorkspaceManagementRow>(
    [
      "SELECT",
      "workspaces.workspace_id,",
      "workspaces.name,",
      "workspaces.created_at,",
      "memberships.role,",
      "(",
      "SELECT COUNT(*)::int",
      "FROM org.workspace_memberships all_memberships",
      "WHERE all_memberships.workspace_id = memberships.workspace_id",
      ") AS member_count",
      "FROM org.workspace_memberships memberships",
      "INNER JOIN org.workspaces workspaces ON workspaces.workspace_id = memberships.workspace_id",
      "WHERE memberships.user_id = $1 AND memberships.workspace_id = $2",
    ].join(" "),
    [userId, workspaceId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, "Workspace not found", "WORKSPACE_NOT_FOUND");
  }

  return row;
}

export async function loadActiveCardCountInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
): Promise<number> {
  const result = await executor.query<ActiveCardCountRow>(
    [
      "SELECT COUNT(*)::int AS active_card_count",
      "FROM content.cards",
      "WHERE workspace_id = $1 AND deleted_at IS NULL",
    ].join(" "),
    [workspaceId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw createWorkspaceInvariantError(
      "Workspace card count could not be loaded.",
      "WORKSPACE_ACTIVE_CARD_COUNT_UNAVAILABLE",
    );
  }

  return typeof row.active_card_count === "number"
    ? row.active_card_count
    : Number.parseInt(row.active_card_count, 10);
}

export async function loadWorkspaceLastActivityAtInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
): Promise<string | null> {
  const result = await executor.query<WorkspaceLastActivityRow>(
    [
      "SELECT GREATEST(",
      "(SELECT MAX(re.reviewed_at_server) FROM content.effective_review_events re WHERE re.workspace_id = $1),",
      "(SELECT MAX(c.updated_at) FROM content.cards c WHERE c.workspace_id = $1 AND c.deleted_at IS NULL)",
      ") AS last_activity_at",
    ].join(" "),
    [workspaceId],
  );

  const row = result.rows[0];
  if (row === undefined || row.last_activity_at === null) {
    return null;
  }

  return toIsoString(row.last_activity_at);
}

export async function loadResettableCardCountInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
): Promise<number> {
  const result = await executor.query<ResettableCardCountRow>(
    [
      "SELECT COUNT(*)::int AS cards_to_reset_count",
      "FROM content.cards",
      "WHERE workspace_id = $1 AND deleted_at IS NULL AND",
      cardNeedsProgressResetSql,
    ].join(" "),
    [workspaceId],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw createWorkspaceInvariantError(
      "Workspace progress reset count could not be loaded.",
      "WORKSPACE_RESET_PROGRESS_COUNT_UNAVAILABLE",
    );
  }

  return typeof row.cards_to_reset_count === "number"
    ? row.cards_to_reset_count
    : Number.parseInt(row.cards_to_reset_count, 10);
}

export async function loadResettableCardRowsInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
): Promise<ReadonlyArray<ResettableCardIdRow>> {
  const result = await executor.query<ResettableCardIdRow>(
    [
      "SELECT card_id",
      "FROM content.cards",
      "WHERE workspace_id = $1 AND deleted_at IS NULL AND",
      cardNeedsProgressResetSql,
      "ORDER BY card_id ASC",
      "FOR UPDATE",
    ].join(" "),
    [workspaceId],
  );

  return result.rows;
}

export async function listUserWorkspacesForSelectedWorkspace(
  userId: string,
  selectedWorkspaceId: string | null,
): Promise<ReadonlyArray<WorkspaceSummary>> {
  const result = await queryWithUserScopeReadOnly<WorkspaceSummaryRow>(
    { userId },
    [
      "SELECT",
      "workspaces.workspace_id,",
      "workspaces.name,",
      "workspaces.created_at",
      "FROM org.workspace_memberships memberships",
      "INNER JOIN org.workspaces workspaces ON workspaces.workspace_id = memberships.workspace_id",
      "WHERE memberships.user_id = $1",
      "AND workspaces.workspace_id IN (SELECT workspace_id FROM org.visible_workspace_ids($2))",
      "ORDER BY workspaces.created_at ASC, workspaces.workspace_id ASC",
    ].join(" "),
    [userId, selectedWorkspaceId],
  );

  return result.rows.map((row) => mapWorkspaceSummary(row, selectedWorkspaceId));
}

/**
 * `content.cards` and `content.review_events` enforce workspace-scoped RLS, so a
 * user-scoped JOIN onto `content.*` returns zero rows. The membership/name set
 * and `isSelected` come from the user-scoped org query; each stats aggregate
 * then runs under that workspace's own scope so RLS admits the rows.
 */
export async function listUserWorkspacesWithStatsForSelectedWorkspace(
  userId: string,
  selectedWorkspaceId: string | null,
): Promise<ReadonlyArray<WorkspaceSummaryWithStats>> {
  const workspaces = await listUserWorkspacesForSelectedWorkspace(userId, selectedWorkspaceId);
  const cappedWorkspaces = workspaces.slice(0, maximumWorkspaceStatsCount);

  const workspacesWithStats: WorkspaceSummaryWithStats[] = [];
  for (const workspace of cappedWorkspaces) {
    const stats = await transactionWithWorkspaceScopeReadOnly(
      { userId, workspaceId: workspace.workspaceId },
      async (executor) => {
        const cardCount = await loadActiveCardCountInExecutor(executor, workspace.workspaceId);
        const lastActivityAt = await loadWorkspaceLastActivityAtInExecutor(
          executor,
          workspace.workspaceId,
        );
        return { cardCount, lastActivityAt };
      },
    );

    workspacesWithStats.push(
      mapWorkspaceSummaryWithStats(
        {
          workspace_id: workspace.workspaceId,
          name: workspace.name,
          created_at: workspace.createdAt,
          card_count: stats.cardCount,
          last_activity_at: stats.lastActivityAt,
        },
        selectedWorkspaceId,
      ),
    );
  }

  return workspacesWithStats;
}

export async function listAuthorizedUserWorkspacesPageForSelectedWorkspace(
  userId: string,
  selectedWorkspaceId: string | null,
  input: CursorPageInput,
): Promise<AuthorizedWorkspaceSummaryPage> {
  if (input.limit < 1 || input.limit > maximumWorkspacePageSize) {
    throw new HttpError(400, `limit must be an integer between 1 and ${maximumWorkspacePageSize}`);
  }

  const decodedCursor = input.cursor === null ? null : decodeWorkspacePageCursor(input.cursor);
  const cursorClause = decodedCursor === null
    ? ""
    : "AND (workspaces.created_at > $2 OR (workspaces.created_at = $2 AND workspaces.workspace_id > $3))";
  const params = decodedCursor === null
    ? [userId, input.limit + 1, selectedWorkspaceId]
    : [userId, new Date(decodedCursor.createdAt), decodedCursor.workspaceId, input.limit + 1, selectedWorkspaceId];
  const limitParamIndex = decodedCursor === null ? 2 : 4;

  // Human clients use presence as sync authority; visibility only controls workspace offers.
  const result = await queryWithUserScopeReadOnly<AuthorizedWorkspaceSummaryRow>(
    { userId },
    [
      "SELECT",
      "workspaces.workspace_id,",
      "workspaces.name,",
      "workspaces.created_at,",
      "visible.workspace_id IS NOT NULL AS is_visible",
      "FROM org.workspace_memberships memberships",
      "INNER JOIN org.workspaces workspaces ON workspaces.workspace_id = memberships.workspace_id",
      `LEFT JOIN org.visible_workspace_ids($${limitParamIndex + 1}) visible ON visible.workspace_id = workspaces.workspace_id`,
      "WHERE memberships.user_id = $1",
      cursorClause,
      "ORDER BY workspaces.created_at ASC, workspaces.workspace_id ASC",
      `LIMIT $${limitParamIndex}`,
    ].join(" "),
    params,
  );

  const hasNextPage = result.rows.length > input.limit;
  const pageRows = hasNextPage ? result.rows.slice(0, input.limit) : result.rows;
  const nextRow = hasNextPage ? pageRows[pageRows.length - 1] : undefined;

  return {
    workspaces: pageRows.map((row) => ({
      ...mapWorkspaceSummary(row, selectedWorkspaceId),
      isVisible: row.is_visible,
    })),
    nextCursor: nextRow === undefined ? null : encodeOpaqueCursor([
      toIsoString(nextRow.created_at),
      nextRow.workspace_id,
    ]),
  };
}

export async function listUserWorkspacesPageForSelectedWorkspace(
  userId: string,
  selectedWorkspaceId: string | null,
  input: CursorPageInput,
): Promise<WorkspaceSummaryPage> {
  if (input.limit < 1 || input.limit > maximumWorkspacePageSize) {
    throw new HttpError(400, `limit must be an integer between 1 and ${maximumWorkspacePageSize}`);
  }

  const decodedCursor = input.cursor === null ? null : decodeWorkspacePageCursor(input.cursor);
  const cursorClause = decodedCursor === null
    ? ""
    : "AND (workspaces.created_at > $2 OR (workspaces.created_at = $2 AND workspaces.workspace_id > $3))";
  const params = decodedCursor === null
    ? [userId, input.limit + 1, selectedWorkspaceId]
    : [userId, new Date(decodedCursor.createdAt), decodedCursor.workspaceId, input.limit + 1, selectedWorkspaceId];
  const limitParamIndex = decodedCursor === null ? 2 : 4;

  const result = await queryWithUserScopeReadOnly<WorkspaceSummaryRow>(
    { userId },
    [
      "SELECT",
      "workspaces.workspace_id,",
      "workspaces.name,",
      "workspaces.created_at",
      "FROM org.workspace_memberships memberships",
      "INNER JOIN org.workspaces workspaces ON workspaces.workspace_id = memberships.workspace_id",
      "WHERE memberships.user_id = $1",
      `AND workspaces.workspace_id IN (SELECT workspace_id FROM org.visible_workspace_ids($${limitParamIndex + 1}))`,
      cursorClause,
      "ORDER BY workspaces.created_at ASC, workspaces.workspace_id ASC",
      `LIMIT $${limitParamIndex}`,
    ].join(" "),
    params,
  );

  const hasNextPage = result.rows.length > input.limit;
  const visibleRows = hasNextPage ? result.rows.slice(0, input.limit) : result.rows;
  const nextRow = hasNextPage ? visibleRows[visibleRows.length - 1] : undefined;

  return {
    workspaces: visibleRows.map((row) => mapWorkspaceSummary(row, selectedWorkspaceId)),
    nextCursor: nextRow === undefined ? null : encodeOpaqueCursor([
      toIsoString(nextRow.created_at),
      nextRow.workspace_id,
    ]),
  };
}
