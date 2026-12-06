import type { DatabaseExecutor } from "../database";

export type StandaloneGuestChatBudgetLimits = Readonly<{
  guestMonthlyMessages: number;
  sharedDailyMessages: number;
}>;

export type StandaloneGuestChatBudgetState = Readonly<{
  monthlyUsedMessages: number;
  monthlyRemainingMessages: number;
  sharedDailyRemainingMessages: number;
  remainingMessages: number;
  monthStartsAt: string;
  monthEndsAt: string;
  dayEndsAt: string;
}>;

export type StandaloneGuestChatReservation = "reserved" | "guest_monthly_limit" | "shared_daily_limit";

type BudgetRow = Readonly<{
  monthly_used_messages: number;
  daily_used_messages: number;
  month_starts_at: Date;
  month_ends_at: Date;
  day_ends_at: Date;
}>;

function assertBudgetLimits(limits: StandaloneGuestChatBudgetLimits): void {
  for (const limit of [limits.guestMonthlyMessages, limits.sharedDailyMessages]) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 2_147_483_647) {
      throw new Error("Standalone guest chat budget limits must be positive PostgreSQL integers");
    }
  }
}

export async function readStandaloneGuestChatBudgetInExecutor(
  executor: DatabaseExecutor,
  guestSessionId: string,
  limits: StandaloneGuestChatBudgetLimits,
): Promise<StandaloneGuestChatBudgetState> {
  assertBudgetLimits(limits);
  const result = await executor.query<BudgetRow>(
    "SELECT * FROM ai.read_standalone_guest_chat_budget($1)",
    [guestSessionId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Standalone guest chat budget returned no state");
  const monthlyRemainingMessages = Math.max(0, limits.guestMonthlyMessages - row.monthly_used_messages);
  const sharedDailyRemainingMessages = Math.max(0, limits.sharedDailyMessages - row.daily_used_messages);
  return {
    monthlyUsedMessages: row.monthly_used_messages,
    monthlyRemainingMessages,
    sharedDailyRemainingMessages,
    remainingMessages: Math.min(monthlyRemainingMessages, sharedDailyRemainingMessages),
    monthStartsAt: row.month_starts_at.toISOString(),
    monthEndsAt: row.month_ends_at.toISOString(),
    dayEndsAt: row.day_ends_at.toISOString(),
  };
}

// Call after request deduplication in the workspace-scoped run transaction.
// Committing the run charges admission even if the provider later fails.
export async function reserveStandaloneGuestChatMessageInExecutor(
  executor: DatabaseExecutor,
  guestSessionId: string,
  limits: StandaloneGuestChatBudgetLimits,
): Promise<StandaloneGuestChatReservation> {
  assertBudgetLimits(limits);
  const result = await executor.query<Readonly<{ outcome: StandaloneGuestChatReservation }>>(
    "SELECT ai.reserve_standalone_guest_chat_message($1, $2, $3) AS outcome",
    [guestSessionId, limits.guestMonthlyMessages, limits.sharedDailyMessages],
  );
  const outcome = result.rows[0]?.outcome;
  if (outcome !== "reserved" && outcome !== "guest_monthly_limit" && outcome !== "shared_daily_limit") {
    throw new Error("Standalone guest chat budget returned an invalid admission outcome");
  }
  return outcome;
}
