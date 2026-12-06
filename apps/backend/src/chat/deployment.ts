import { isStandaloneDeployment } from "../deployment/standalone";
import { HttpError } from "../shared/errors";

export function readChatDeploymentMode(): "aws" | "standalone" {
  return isStandaloneDeployment() ? "standalone" : "aws";
}

/** Each person's monthly platform-key chat turns when the operator sets no other bound. */
export const STANDALONE_AI_MONTHLY_MESSAGES_DEFAULT = 100;
export const STANDALONE_AI_MONTHLY_MESSAGES_MAXIMUM = 100_000;

/**
 * The operator-funded allowance of a standalone deployment: every person gets the same explicit,
 * bounded number of chat turns a month on the operator's key, whatever their billing tier. No Stripe or
 * store subscription is consulted or implied; "uncapped" is not expressible here on purpose.
 */
export function readStandaloneAiMonthlyMessages(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES?.trim() ?? "";
  if (raw === "") {
    return STANDALONE_AI_MONTHLY_MESSAGES_DEFAULT;
  }
  const value = /^[0-9]+$/u.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > STANDALONE_AI_MONTHLY_MESSAGES_MAXIMUM) {
    throw new Error(
      `NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES must be an integer from 1 to ${STANDALONE_AI_MONTHLY_MESSAGES_MAXIMUM}`,
    );
  }
  return value;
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
  readStandaloneAiMonthlyMessages();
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
