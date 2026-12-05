import { readChatDeploymentMode } from "../deployment";

/**
 * The platform-key (operator-paid) generated card image ceilings. Hosted deployments always run the
 * built-in ceilings. Only a self-hosted operator (NIBOMO_DEPLOYMENT=standalone), who pays for its own
 * key, may set them: unset or empty keeps the built-in value, an integer replaces it, and the literal
 * `unlimited` lifts that one local window. A lifted window says nothing about the upstream provider's
 * own limits or cost, which stay unknown to this server. The own-key monthly ceiling is not configurable.
 * Admission (aiTools/cardImageJobs/admission.ts) and the provider boundary (./generationBudget.ts) both
 * read this one policy.
 */
export const cardImageDailyGenerationLimitEnv = "NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT";
export const cardImageMonthlyGenerationLimitEnv = "NIBOMO_CARD_IMAGE_MONTHLY_GENERATION_LIMIT";

const builtInDailyGenerationLimit = 100;
const builtInMonthlyGenerationLimit = 300;
// The one anti-abuse ceiling for generations paid with the person's own OpenAI key, which replaces both
// platform ceilings.
const ownKeyMonthlyGenerationLimit = 1000;
const maximumConfiguredGenerationLimit = 100_000;
const unlimitedValue = "unlimited";

export type GeneratedCardImageGenerationQuotaLimit =
  | Readonly<{ kind: "limited"; limit: number }>
  | Readonly<{ kind: "unlimited" }>;

export type GeneratedCardImageGenerationQuotaPolicy = Readonly<{
  source: "built_in" | "standalone_operator";
  /** Per workspace sync replica per UTC day, platform key only. */
  daily: GeneratedCardImageGenerationQuotaLimit;
  /** Per workspace per UTC calendar month, platform key only. */
  monthly: GeneratedCardImageGenerationQuotaLimit;
  ownKeyMonthlyLimit: number;
}>;

function readLimit(
  env: NodeJS.ProcessEnv, name: string, builtIn: number,
): GeneratedCardImageGenerationQuotaLimit | null {
  const raw = env[name]?.trim() ?? "";
  if (raw === "") return null;
  if (raw === unlimitedValue) return { kind: "unlimited" };
  const value = /^[0-9]{1,6}$/u.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximumConfiguredGenerationLimit) {
    throw new Error(
      `${name} must be empty (built-in ${builtIn}), an integer from 1 to ${maximumConfiguredGenerationLimit}, or "${unlimitedValue}"; got ${JSON.stringify(raw)}`,
    );
  }
  return { kind: "limited", limit: value };
}

/** Throws for a malformed value, and for any override outside NIBOMO_DEPLOYMENT=standalone. */
export function readGeneratedCardImageGenerationQuotaPolicy(
  env: NodeJS.ProcessEnv = process.env,
): GeneratedCardImageGenerationQuotaPolicy {
  const daily = readLimit(env, cardImageDailyGenerationLimitEnv, builtInDailyGenerationLimit);
  const monthly = readLimit(env, cardImageMonthlyGenerationLimitEnv, builtInMonthlyGenerationLimit);
  const configured = daily !== null || monthly !== null;
  if (configured && readChatDeploymentMode(env) !== "standalone") {
    throw new Error(
      `${cardImageDailyGenerationLimitEnv} and ${cardImageMonthlyGenerationLimitEnv} apply only with NIBOMO_DEPLOYMENT=standalone; unset them here.`,
    );
  }
  return {
    source: configured ? "standalone_operator" : "built_in",
    daily: daily ?? { kind: "limited", limit: builtInDailyGenerationLimit },
    monthly: monthly ?? { kind: "limited", limit: builtInMonthlyGenerationLimit },
    ownKeyMonthlyLimit: ownKeyMonthlyGenerationLimit,
  };
}

/** One line for a startup record, e.g. `daily=100,monthly=unlimited`. */
export function describeGeneratedCardImageGenerationQuotaPolicy(policy: GeneratedCardImageGenerationQuotaPolicy): string {
  const describe = (limit: GeneratedCardImageGenerationQuotaLimit): string =>
    limit.kind === "unlimited" ? unlimitedValue : String(limit.limit);
  return `daily=${describe(policy.daily)},monthly=${describe(policy.monthly)}`;
}
