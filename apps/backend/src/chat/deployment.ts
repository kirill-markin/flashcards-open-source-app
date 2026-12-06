import type { StandaloneGuestChatBudgetLimits } from "../aiUsage/standaloneGuestChatBudget";
import {
  isStandaloneDeployment,
  readStandaloneAccountAiMonthlyMessages,
  standaloneGuestChatDailyVariable,
  standaloneGuestChatEnabledVariable,
  standaloneGuestChatMonthlyVariable,
} from "../deployment/standalone";
import { HttpError } from "../shared/errors";

export function readChatDeploymentMode(): "aws" | "standalone" {
  return isStandaloneDeployment() ? "standalone" : "aws";
}

export function hasOperatorOpenAIApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OPENAI_API_KEY?.trim() ?? "") !== "";
}

export const standaloneAiProviderNotConfiguredCode = "AI_PROVIDER_NOT_CONFIGURED";
export const standaloneOwnOpenAIKeyRequiredCode = "OPENAI_API_KEY_REQUIRED_STANDALONE";

export type StandaloneChatFunding = "operator" | "user-key";
type StandaloneAiFunding = StandaloneChatFunding | "disabled";

export function readStandaloneAiFunding(): StandaloneAiFunding {
  const value = process.env.NIBOMO_AI_PROVIDER?.trim() ?? "";
  if (value === "" || value === "openai") return "operator";
  if (value === "user-key") return "user-key";
  if (value === "none") return "disabled";
  throw new Error('NIBOMO_AI_PROVIDER must be "none", "openai" or "user-key"');
}

export function assertStandaloneAiFundingConfigured(): void {
  const funding = readStandaloneAiFunding();
  if (funding !== "operator" && hasOperatorOpenAIApiKey()) {
    throw new Error("NIBOMO_AI_PROVIDER must be openai or unset when OPENAI_API_KEY is set");
  }
  readStandaloneGuestChatBudgetLimits();
}

function readGuestChatMessageLimit(variable: string): number | null {
  const raw = process.env[variable] ?? "";
  if (raw === "") return null;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/u.test(raw) || !Number.isInteger(value) || value > 2_147_483_647) {
    throw new Error(`${variable} must be an integer from 1 to 2147483647`);
  }
  return value;
}

export function readStandaloneGuestChatBudgetLimits(): StandaloneGuestChatBudgetLimits | null {
  const toggle = process.env[standaloneGuestChatEnabledVariable] ?? "";
  if (toggle !== "" && toggle !== "false" && toggle !== "true") {
    throw new Error(`${standaloneGuestChatEnabledVariable} must be true or false`);
  }
  const guestMonthlyMessages = readGuestChatMessageLimit(standaloneGuestChatMonthlyVariable);
  const sharedDailyMessages = readGuestChatMessageLimit(standaloneGuestChatDailyVariable);
  if (toggle !== "true") return null;
  if (guestMonthlyMessages === null || sharedDailyMessages === null) {
    throw new Error(`${standaloneGuestChatEnabledVariable}=true requires ${standaloneGuestChatMonthlyVariable} and ${standaloneGuestChatDailyVariable}`);
  }
  if (readStandaloneAiFunding() !== "operator" || !hasOperatorOpenAIApiKey()) {
    throw new Error(`${standaloneGuestChatEnabledVariable}=true requires operator funding and OPENAI_API_KEY`);
  }
  return { guestMonthlyMessages, sharedDailyMessages };
}

export function assertStandaloneChatTurnAdmissible(funding: StandaloneChatFunding): void {
  const configuredFunding = readStandaloneAiFunding();
  if (configuredFunding === "disabled") {
    throw new HttpError(503, "AI is disabled on this self-hosted server.", standaloneAiProviderNotConfiguredCode);
  }
  if (funding === "user-key") return;
  if (configuredFunding === "user-key") {
    throw new HttpError(
      400,
      "This self-hosted server runs AI chat only with your own OpenAI API key. Add your key in AI settings and send the message again.",
      standaloneOwnOpenAIKeyRequiredCode,
    );
  }
  if (!hasOperatorOpenAIApiKey()) {
    throw new HttpError(
      503,
      "AI chat is not configured on this self-hosted server: the operator has not set OPENAI_API_KEY.",
      standaloneAiProviderNotConfiguredCode,
    );
  }
  readStandaloneAccountAiMonthlyMessages();
}

/**
 * Hosted capabilities that run in the isolated Lambda sandbox (the `bash` tool and attachment
 * derivatives) stay off in standalone mode until a separately reviewed isolated adapter exists. Code
 * must never run inside the API or worker process, which hold database credentials.
 */
export function isChatSandboxAvailable(): boolean {
  return !isStandaloneDeployment();
}

export const STANDALONE_SANDBOX_UNAVAILABLE_MESSAGE =
  "File conversion and code execution are not available on this self-hosted server";
