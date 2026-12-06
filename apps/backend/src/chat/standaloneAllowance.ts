import {
  getAiUsageMonthWindow,
  loadAiUsageMessagesForMonth,
  type AiUsageAllowance,
} from "../aiUsage";
import {
  reserveStandaloneGuestChatMessageInExecutor,
  type StandaloneGuestChatBudgetLimits,
} from "../aiUsage/standaloneGuestChatBudget";
import { getAuthConfig } from "../auth/config";
import type { AccountKind } from "../billing/limits";
import { freeEntitlementTier } from "../billing/tiers";
import type { DatabaseExecutor } from "../database";
import { readStandaloneAccountAiMonthlyMessages } from "../deployment/standalone";
import { HttpError, type HttpErrorDetails } from "../shared/errors";
import { hasOperatorOpenAIApiKey, readStandaloneAiFunding, readStandaloneGuestChatBudgetLimits } from "./deployment";

export const standaloneAiLimitReachedCode = "AI_STANDALONE_LIMIT_REACHED";

/**
 * The tier labels usage facts without implying a paid subscription.
 */
export async function resolveStandaloneAiUsageAllowance(
  _userId: string,
  accountKind: AccountKind,
  _now: Date,
): Promise<AiUsageAllowance> {
  return {
    tier: freeEntitlementTier,
    accountKind,
    monthlyMessages: readStandaloneAccountAiMonthlyMessages(),
  };
}

/**
 * Same count as the hosted cap (platform-key chat turns this UTC month, from `ai.usage_events`), but the
 * refusal names the operator's limit instead of the hosted Premium upgrade, which does not exist here.
 */
export async function assertStandaloneAiUsageAllowanceNotReached(
  allowance: AiUsageAllowance,
  userId: string,
  now: Date,
): Promise<void> {
  const monthlyMessages = allowance.monthlyMessages;
  if (monthlyMessages === null) {
    throw new Error("A standalone AI allowance is always bounded");
  }
  const messages = await loadAiUsageMessagesForMonth(userId, getAiUsageMonthWindow(now));
  if (messages.platformKeyMessages >= monthlyMessages) {
    throw new HttpError(
      429,
      `You've used this month's ${monthlyMessages} AI messages allowed by this self-hosted server. The limit resets at the start of next month (UTC); the server operator can change it.`,
      standaloneAiLimitReachedCode,
    );
  }
}

type StandaloneGuestChatAdmission = Readonly<{
  guestSessionId: string;
  limits: StandaloneGuestChatBudgetLimits;
}>;

export function canStandaloneGuestSignInForChat(): boolean {
  return readStandaloneAiFunding() === "operator" && hasOperatorOpenAIApiKey() && getAuthConfig().mode === "local";
}

function standaloneGuestChatRefusal(status: number, message: string, code: string): HttpError {
  const canSignIn = canStandaloneGuestSignInForChat();
  const signIn = canSignIn ? " You can also sign in to use the server's AI chat." : "";
  const details: HttpErrorDetails | undefined = canSignIn ? { standaloneGuestChatCanSignIn: true } : undefined;
  return new HttpError(status, message + signIn, code, details);
}

export function requireStandaloneGuestChatAdmission(guestSessionId: string | null): StandaloneGuestChatAdmission {
  const limits = readStandaloneGuestChatBudgetLimits();
  if (limits === null || guestSessionId === null) {
    throw standaloneGuestChatRefusal(
      403,
      "This server does not fund AI chat for this guest session. Ask the server operator about guest access.",
      "AI_STANDALONE_GUEST_CHAT_UNAVAILABLE",
    );
  }
  return { guestSessionId, limits };
}

export async function admitStandaloneGuestChatTurn(
  executor: DatabaseExecutor,
  admission: StandaloneGuestChatAdmission,
): Promise<void> {
  const outcome = await reserveStandaloneGuestChatMessageInExecutor(executor, admission.guestSessionId, admission.limits);
  if (outcome === "guest_monthly_limit") {
    throw standaloneGuestChatRefusal(
      429,
      "You've used this month's guest AI chat messages. Try again on the first of next month (UTC).",
      "AI_STANDALONE_GUEST_CHAT_MONTHLY_LIMIT_REACHED",
    );
  }
  if (outcome === "shared_daily_limit") {
    throw standaloneGuestChatRefusal(
      429,
      "Guests have used today's shared AI chat messages. Try again after midnight UTC.",
      "AI_STANDALONE_GUEST_CHAT_DAILY_LIMIT_REACHED",
    );
  }
}
