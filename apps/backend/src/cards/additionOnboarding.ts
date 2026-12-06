import type { DatabaseExecutor } from "../database";
import type { CardSnapshotInput } from "./types";

export function isUserAddedCardSnapshot(card: Pick<CardSnapshotInput, "metadata" | "deletedAt">): boolean {
  return card.deletedAt === null
    && card.metadata?.creationKind === "user_added"
    && card.metadata.onboardingDemo === undefined;
}

export function cardSnapshotAdditionTimestamp(createdAt: string, canonicalCreatedAt: string): string {
  const fraction = /\.\d{3}(\d{1,3})(\d*)(?:Z|[+-]\d{2}:\d{2})$/i.exec(createdAt);
  if (fraction === null) return canonicalCreatedAt;

  // Ceiling preserves strict ordering against any stored microsecond cutoff.
  const microseconds = Number(fraction[1].padEnd(3, "0")) + (/[1-9]/.test(fraction[2]) ? 1 : 0);
  if (microseconds === 1000) {
    return new Date(Date.parse(canonicalCreatedAt) + 1).toISOString().replace(/^\+0*/, "");
  }
  return `${canonicalCreatedAt.slice(0, -1)}${String(microseconds).padStart(3, "0")}Z`;
}

export type CardAdditionOnboardingPreferenceRow = Readonly<{ completed: boolean; reset_at: string | null }>;

type CardAdditionOnboardingState = CardAdditionOnboardingPreferenceRow
  & Readonly<{ last_added_at: string | null }>;

export type CardAdditionOnboardingPreferences = Readonly<{
  firstCardAdditionOnboardingCompleted: boolean;
  firstCardAdditionOnboardingResetAt: string | null;
}>;

// Keep PostgreSQL's precision at the strict cutoff instead of decoding through a JavaScript Date.
export const cardAdditionOnboardingPreferenceColumnsSql =
  `state.completed, pg_catalog.to_char(state.reset_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS reset_at`;

export function toCardAdditionOnboardingPreferences(
  state: CardAdditionOnboardingPreferenceRow,
): CardAdditionOnboardingPreferences {
  return {
    firstCardAdditionOnboardingCompleted: state.completed,
    firstCardAdditionOnboardingResetAt: state.reset_at,
  };
}

export async function readCardAdditionOnboardingInExecutor(
  executor: DatabaseExecutor,
): Promise<CardAdditionOnboardingState> {
  const { rows } = await executor.query<CardAdditionOnboardingState>(
    `SELECT ${cardAdditionOnboardingPreferenceColumnsSql}, state.last_added_at::text
     FROM org.card_addition_onboarding AS state WHERE user_id = security.current_user_id()`,
    [],
  );
  if (rows[0] === undefined) {
    throw new Error("Card addition onboarding state is missing for the current user.");
  }
  return rows[0];
}

export async function setCardAdditionOnboardingInExecutor(
  executor: DatabaseExecutor,
  completed: boolean,
): Promise<CardAdditionOnboardingPreferenceRow> {
  const { rows } = await executor.query<CardAdditionOnboardingPreferenceRow>(
    [
      "UPDATE org.card_addition_onboarding AS state SET completed = $1, guest_initialization_closed = TRUE,",
      "reset_at = CASE WHEN $1 THEN reset_at ELSE pg_catalog.clock_timestamp() END,",
      "last_added_at = CASE WHEN $1 THEN last_added_at END,",
      "server_reset_at = CASE WHEN $1 THEN server_reset_at ELSE NULL END",
      `WHERE user_id = security.current_user_id() RETURNING ${cardAdditionOnboardingPreferenceColumnsSql}`,
    ].join(" "),
    [completed],
  );
  if (rows[0] === undefined) {
    throw new Error("Cannot update missing card addition onboarding state for the current user.");
  }
  return rows[0];
}

const latestSnapshotAdditionSql = "MAX(snapshot.added_at) FROM pg_catalog.unnest($1::timestamptz[]) AS snapshot(added_at)";

function buildCardAdditionOnboardingUpdate(
  additionQuery: "$1::timestamptz" | "pg_catalog.statement_timestamp()" | typeof latestSnapshotAdditionSql,
): string {
  const cutoff = additionQuery === "pg_catalog.statement_timestamp()" ? "COALESCE(server_reset_at, reset_at)" : "reset_at";
  const qualifies = `${cutoff} IS NULL OR (${cutoff} < addition.added_at) IS TRUE`;
  // Match by user alone so PostgreSQL waits for an in-flight reset and then uses the current cutoff.
  return [
    "UPDATE org.card_addition_onboarding SET",
    `completed = completed OR ${qualifies},`,
    `last_added_at = CASE WHEN ${qualifies} THEN GREATEST(last_added_at, addition.added_at) ELSE last_added_at END`,
    `FROM (SELECT ${additionQuery}) AS addition(added_at)`,
    "WHERE user_id = security.current_user_id()",
  ].join(" ");
}

export async function completeCardAdditionOnboardingInExecutor(
  executor: DatabaseExecutor,
  createdAt: string | null,
): Promise<void> {
  await executor.query(buildCardAdditionOnboardingUpdate("$1::timestamptz"), [createdAt]);
}

export async function completeServerCardAdditionOnboardingInExecutor(executor: DatabaseExecutor): Promise<void> {
  // Capture the server's event time before the update can wait for the account row.
  await executor.query(buildCardAdditionOnboardingUpdate("pg_catalog.statement_timestamp()"), []);
}

export async function completeCardAdditionOnboardingForSnapshotsInExecutor(
  executor: DatabaseExecutor,
  createdAts: ReadonlyArray<string>,
): Promise<void> {
  if (createdAts.length !== 0) {
    await executor.query(buildCardAdditionOnboardingUpdate(latestSnapshotAdditionSql), [createdAts]);
  }
}
