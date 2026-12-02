import { transactionWithWorkspaceScopeDeadline, type DatabaseExecutor } from "../../database";
import {
  readGeneratedCardImageGenerationQuotaPolicy,
  type GeneratedCardImageGenerationQuotaPolicy,
} from "./generationQuotaPolicy";
import {
  GeneratedCardImageGenerationLimitReachedError,
  type GeneratedCardImageGenerationCeiling,
} from "./providerTypes";

export type GeneratedCardImageGenerationBudgetScope = Readonly<{
  userId: string;
  workspaceId: string;
  replicaId: string;
  operationDeadlineMs: number;
}>;

export type GeneratedCardImageGenerationWindowUsage = Readonly<{
  count: number;
  resetsAt: string;
}>;

export type GeneratedCardImageGenerationUsage = Readonly<{
  daily: GeneratedCardImageGenerationWindowUsage;
  monthly: GeneratedCardImageGenerationWindowUsage;
}>;

type GenerationWindowUsageRow = Readonly<{
  generation_count: number;
  resets_at: string;
}>;

// Both windows are truncated and advanced as UTC wall-clock timestamps and converted back with
// AT TIME ZONE 'UTC', so neither depends on the session TimeZone; month arithmetic on a
// session-zone timestamptz would.
const DAILY_GENERATION_USAGE_SQL = `WITH usage_window AS (
  SELECT date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC') AS starts_at_utc
)
SELECT
  (
    SELECT count(*)::int
    FROM content.generated_media_promotion_jobs AS jobs
    WHERE jobs.workspace_id = $1
      AND jobs.replica_id = $2
      AND NOT jobs.user_supplied_key
      AND jobs.created_at >= usage_window.starts_at_utc AT TIME ZONE 'UTC'
      AND jobs.created_at < (usage_window.starts_at_utc + interval '1 day') AT TIME ZONE 'UTC'
  ) AS generation_count,
  to_char(usage_window.starts_at_utc + interval '1 day', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS resets_at
FROM usage_window`;

const MONTHLY_GENERATION_USAGE_SQL = `WITH usage_window AS (
  SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') AS starts_at_utc
)
SELECT
  (
    SELECT count(*)::int
    FROM content.generated_media_promotion_jobs AS jobs
    WHERE jobs.workspace_id = $1
      AND NOT jobs.user_supplied_key
      AND jobs.created_at >= usage_window.starts_at_utc AT TIME ZONE 'UTC'
      AND jobs.created_at < (usage_window.starts_at_utc + interval '1 month') AT TIME ZONE 'UTC'
  ) AS generation_count,
  to_char(usage_window.starts_at_utc + interval '1 month', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS resets_at
FROM usage_window`;

// The own-key ceiling's window: every generation in the workspace this UTC month, whoever paid for it.
const MONTHLY_ALL_GENERATION_USAGE_SQL = `WITH usage_window AS (
  SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'UTC') AS starts_at_utc
)
SELECT
  (
    SELECT count(*)::int
    FROM content.generated_media_promotion_jobs AS jobs
    WHERE jobs.workspace_id = $1
      AND jobs.created_at >= usage_window.starts_at_utc AT TIME ZONE 'UTC'
      AND jobs.created_at < (usage_window.starts_at_utc + interval '1 month') AT TIME ZONE 'UTC'
  ) AS generation_count,
  to_char(usage_window.starts_at_utc + interval '1 month', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS resets_at
FROM usage_window`;

function toGenerationWindowUsage(
  row: GenerationWindowUsageRow | undefined,
  ceiling: GeneratedCardImageGenerationCeiling,
): GeneratedCardImageGenerationWindowUsage {
  if (row === undefined) {
    throw new Error(`Generated card image ${ceiling} generation usage query returned no row.`);
  }
  return { count: row.generation_count, resetsAt: row.resets_at };
}

export async function loadGeneratedCardImageGenerationUsageInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
): Promise<GeneratedCardImageGenerationUsage> {
  const daily = await executor.query<GenerationWindowUsageRow>(
    DAILY_GENERATION_USAGE_SQL, [workspaceId, replicaId],
  );
  const monthly = await executor.query<GenerationWindowUsageRow>(
    MONTHLY_GENERATION_USAGE_SQL, [workspaceId],
  );
  return {
    daily: toGenerationWindowUsage(daily.rows[0], "daily"),
    monthly: toGenerationWindowUsage(monthly.rows[0], "monthly"),
  };
}

/**
 * The platform-key decision both the provider boundary and admission apply. Monthly is reported first
 * when both are exhausted, because its reset is never earlier. A lifted (`unlimited`) window is skipped.
 */
export function assertGeneratedCardImageGenerationUsageWithinPolicy(
  usage: GeneratedCardImageGenerationUsage,
  policy: GeneratedCardImageGenerationQuotaPolicy,
): void {
  if (policy.monthly.kind === "limited" && usage.monthly.count >= policy.monthly.limit) {
    throw new GeneratedCardImageGenerationLimitReachedError("monthly", policy.monthly.limit, usage.monthly.resetsAt);
  }
  if (policy.daily.kind === "limited" && usage.daily.count >= policy.daily.limit) {
    throw new GeneratedCardImageGenerationLimitReachedError("daily", policy.daily.limit, usage.daily.resetsAt);
  }
}

/**
 * Counts promotion jobs paid with the platform key, which exist only once a generation has been staged, so
 * a paid generation that never reached staging is not counted. Distinct operations that pass this check
 * before any of them enqueues all proceed, so concurrent generations in one scope can end past a limit.
 * The policy is read before any query, so a malformed or misplaced override refuses before the provider.
 */
export async function assertGeneratedCardImageGenerationBudgetAvailable(
  scope: GeneratedCardImageGenerationBudgetScope,
  policy: GeneratedCardImageGenerationQuotaPolicy = readGeneratedCardImageGenerationQuotaPolicy(process.env),
): Promise<void> {
  const usage = await transactionWithWorkspaceScopeDeadline(
    { userId: scope.userId, workspaceId: scope.workspaceId },
    scope.operationDeadlineMs,
    async (executor) => loadGeneratedCardImageGenerationUsageInExecutor(
      executor, scope.workspaceId, scope.replicaId,
    ),
  );
  assertGeneratedCardImageGenerationUsageWithinPolicy(usage, policy);
}

/** The race described above applies here too. The own-key ceiling is never configurable. */
export async function assertOwnKeyGeneratedCardImageGenerationBudgetAvailable(
  scope: GeneratedCardImageGenerationBudgetScope,
  policy: GeneratedCardImageGenerationQuotaPolicy = readGeneratedCardImageGenerationQuotaPolicy(process.env),
): Promise<void> {
  const monthly = await transactionWithWorkspaceScopeDeadline(
    { userId: scope.userId, workspaceId: scope.workspaceId },
    scope.operationDeadlineMs,
    async (executor) => {
      const result = await executor.query<GenerationWindowUsageRow>(
        MONTHLY_ALL_GENERATION_USAGE_SQL, [scope.workspaceId],
      );
      return toGenerationWindowUsage(result.rows[0], "monthly");
    },
  );
  if (monthly.count >= policy.ownKeyMonthlyLimit) {
    throw new GeneratedCardImageGenerationLimitReachedError("monthly", policy.ownKeyMonthlyLimit, monthly.resetsAt);
  }
}

/**
 * What the ceilings above still allow, for a caller that has to bound a whole batch before it starts
 * one. `unlimited` means only that this server sets no local ceiling (an operator lifted both platform
 * windows); the upstream provider's own limits and cost stay unknown and are not reported here.
 */
export type GeneratedCardImageGenerationBudgetRemaining =
  | Readonly<{
    kind: "limited";
    /** Generations the binding ceiling still allows; zero when it is used up. */
    remaining: number;
    ceiling: GeneratedCardImageGenerationCeiling;
    resetsAt: string;
  }>
  | Readonly<{ kind: "unlimited" }>;

/** The platform key answers with whichever of its configured ceilings has less left. */
export function computeGeneratedCardImageGenerationBudgetRemaining(
  usage: GeneratedCardImageGenerationUsage,
  policy: GeneratedCardImageGenerationQuotaPolicy,
): GeneratedCardImageGenerationBudgetRemaining {
  const daily = policy.daily.kind === "limited"
    ? { kind: "limited", remaining: Math.max(0, policy.daily.limit - usage.daily.count), ceiling: "daily", resetsAt: usage.daily.resetsAt } as const
    : null;
  const monthly = policy.monthly.kind === "limited"
    ? { kind: "limited", remaining: Math.max(0, policy.monthly.limit - usage.monthly.count), ceiling: "monthly", resetsAt: usage.monthly.resetsAt } as const
    : null;
  if (daily === null) return monthly ?? { kind: "unlimited" };
  if (monthly === null) return daily;
  return daily.remaining < monthly.remaining ? daily : monthly;
}

/**
 * The person's own key answers with its single monthly ceiling. The per-generation assertions above
 * remain the enforcement point.
 */
export async function loadGeneratedCardImageGenerationBudgetRemainingInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  replicaId: string,
  userSuppliedKey: boolean,
  policy: GeneratedCardImageGenerationQuotaPolicy = readGeneratedCardImageGenerationQuotaPolicy(process.env),
): Promise<GeneratedCardImageGenerationBudgetRemaining> {
  if (userSuppliedKey) {
    const result = await executor.query<GenerationWindowUsageRow>(
      MONTHLY_ALL_GENERATION_USAGE_SQL, [workspaceId],
    );
    const monthly = toGenerationWindowUsage(result.rows[0], "monthly");
    return {
      kind: "limited",
      remaining: Math.max(0, policy.ownKeyMonthlyLimit - monthly.count),
      ceiling: "monthly",
      resetsAt: monthly.resetsAt,
    };
  }
  const usage = await loadGeneratedCardImageGenerationUsageInExecutor(executor, workspaceId, replicaId);
  return computeGeneratedCardImageGenerationBudgetRemaining(usage, policy);
}
