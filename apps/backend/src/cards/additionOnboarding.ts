import type { DatabaseExecutor } from "../database";
import type { CardSnapshotInput } from "./types";

export function isUserAddedCardSnapshot(card: Pick<CardSnapshotInput, "metadata" | "deletedAt">): boolean {
  return card.deletedAt === null
    && card.metadata?.creationKind === "user_added"
    && card.metadata.onboardingDemo === undefined;
}

type CardAdditionOnboardingState = Readonly<{ completed: boolean; last_added_at: string | null }>;

export async function readCardAdditionOnboardingInExecutor(
  executor: DatabaseExecutor,
): Promise<CardAdditionOnboardingState> {
  const { rows } = await executor.query<CardAdditionOnboardingState>(
    "SELECT completed, last_added_at::text FROM org.card_addition_onboarding WHERE user_id = security.current_user_id()",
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
): Promise<boolean> {
  const { rows } = await executor.query<{ completed: boolean }>(
    [
      "UPDATE org.card_addition_onboarding SET completed = $1,",
      "reset_at = CASE WHEN $1 THEN reset_at ELSE pg_catalog.clock_timestamp() END",
      "WHERE user_id = security.current_user_id() RETURNING completed",
    ].join(" "),
    [completed],
  );
  if (rows[0] === undefined) {
    throw new Error("Cannot update missing card addition onboarding state for the current user.");
  }
  return rows[0].completed;
}

function buildCardAdditionOnboardingUpdate(addedAt: "$1::timestamptz" | "pg_catalog.statement_timestamp()"): string {
  // Match by user alone so PostgreSQL waits for an in-flight reset and then uses the current cutoff.
  return [
    "UPDATE org.card_addition_onboarding SET",
    `completed = completed OR reset_at IS NULL OR (reset_at < ${addedAt}) IS TRUE,`,
    `last_added_at = GREATEST(last_added_at, ${addedAt})`,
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
  let latest: string | null = null;
  for (const createdAt of createdAts) {
    if (latest === null || Date.parse(createdAt) > Date.parse(latest)) {
      latest = createdAt;
    }
  }
  if (latest !== null) {
    await completeCardAdditionOnboardingInExecutor(executor, latest);
  }
}
