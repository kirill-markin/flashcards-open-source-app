import { readFileSync } from "node:fs";

/**
 * `NIBOMO_DEPLOYMENT=standalone` switches this backend into the single-server self-host mode. The
 * same contract lives in apps/auth/src/server/deployment.ts; the apps share no package.
 */
const standaloneDeploymentValue = "standalone";
const standaloneAiMonthlyMessagesVariableName = "NIBOMO_STANDALONE_AI_MONTHLY_MESSAGES";
const standaloneAiMonthlyMessagesDefault = 100;

/** Each of these proves an AWS runtime or AWS configuration, which standalone must never run beside. */
const awsOnlyVariableNames: ReadonlyArray<string> = [
  "AWS_LAMBDA_FUNCTION_NAME",
  "AWS_EXECUTION_ENV",
  "OIDC_SIGNING_KEY_ARN",
  "COGNITO_USER_POOL_ID",
  "COGNITO_CLIENT_ID",
];

const standaloneGuestChatEnabledVariable = "NIBOMO_STANDALONE_GUEST_CHAT_ENABLED";
const standaloneGuestChatMonthlyVariable = "NIBOMO_STANDALONE_GUEST_CHAT_MONTHLY_MESSAGES";
const standaloneGuestChatDailyVariable = "NIBOMO_STANDALONE_GUEST_CHAT_SHARED_DAILY_MESSAGES";

/** Read only on standalone; outside it a set one would be ignored, so it is refused. */
const standaloneOnlyVariableNames: ReadonlyArray<string> = [
  "BACKEND_CSRF_SECRET_FILE",
  "BACKEND_CHAT_LIVE_AUTH_SECRET_FILE",
  "MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE",
  "LOCAL_AUTH_PUBLIC_KEY_FILE",
  standaloneAiMonthlyMessagesVariableName,
  standaloneGuestChatEnabledVariable,
  standaloneGuestChatMonthlyVariable,
  standaloneGuestChatDailyVariable,
];

const minimumSecretFileBytes = 32;

let resolvedStandaloneDeployment: boolean | undefined;
const resolvedSecretFiles = new Map<string, string>();

function findAwsOnlyVariableName(env: NodeJS.ProcessEnv): string | undefined {
  return Object.keys(env).find((name) => (
    name.endsWith("_SECRET_ARN") || awsOnlyVariableNames.includes(name)
  ));
}

function evaluateStandaloneDeployment(env: NodeJS.ProcessEnv): boolean {
  const value = env.NIBOMO_DEPLOYMENT;
  if (value === undefined) {
    const strayVariableName = standaloneOnlyVariableNames.find((name) => env[name] !== undefined);
    if (strayVariableName !== undefined) {
      throw new Error(`${strayVariableName} is read only when NIBOMO_DEPLOYMENT=standalone; unset it or set the switch.`);
    }
    return false;
  }

  if (value !== standaloneDeploymentValue) {
    throw new Error(`NIBOMO_DEPLOYMENT must be unset or exactly "${standaloneDeploymentValue}", got "${value}".`);
  }

  const awsOnlyVariableName = findAwsOnlyVariableName(env);
  if (awsOnlyVariableName !== undefined) {
    throw new Error(`NIBOMO_DEPLOYMENT=standalone refuses to run with ${awsOnlyVariableName} set; unset it.`);
  }
  return true;
}

export function isStandaloneDeployment(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env !== process.env) {
    return evaluateStandaloneDeployment(env);
  }
  if (resolvedStandaloneDeployment === undefined) {
    resolvedStandaloneDeployment = evaluateStandaloneDeployment(env);
  }
  return resolvedStandaloneDeployment;
}

/** Monthly platform-key chat turns per signed-in account. */
export function readStandaloneAccountAiMonthlyMessages(): number {
  const raw = process.env[standaloneAiMonthlyMessagesVariableName];
  if (raw === undefined) {
    return standaloneAiMonthlyMessagesDefault;
  }

  const value = Number(raw);
  if (!/^[1-9][0-9]*$/u.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`${standaloneAiMonthlyMessagesVariableName} must be a positive safe integer.`);
  }
  return value;
}

export function hasOperatorOpenAIApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.OPENAI_API_KEY?.trim() ?? "") !== "";
}

export type StandaloneAiFunding = "operator" | "user-key" | "disabled";

export function readStandaloneAiFunding(env: NodeJS.ProcessEnv = process.env): StandaloneAiFunding {
  const value = env.NIBOMO_AI_PROVIDER?.trim() ?? "";
  if (value === "" || value === "openai") return "operator";
  if (value === "user-key") return "user-key";
  if (value === "none") return "disabled";
  throw new Error('NIBOMO_AI_PROVIDER must be "none", "openai" or "user-key"');
}

export type StandaloneGuestChatBudgetLimits = Readonly<{
  guestMonthlyMessages: number;
  sharedDailyMessages: number;
}>;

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

/**
 * The standalone secret at the path named by `variableName`, read once per process. One trailing
 * newline is dropped so `echo`/`openssl rand` output works; anything else is the secret as written.
 */
export function readStandaloneSecretFile(variableName: string): string {
  const cached = resolvedSecretFiles.get(variableName);
  if (cached !== undefined) {
    return cached;
  }

  const path = process.env[variableName];
  if (path === undefined || path.trim() === "") {
    throw new Error(`${variableName} is required when NIBOMO_DEPLOYMENT=standalone and must name a secret file.`);
  }

  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${variableName} names ${path}, which could not be read: ${reason}`);
  }

  const secret = contents.replace(/\r?\n$/, "");
  if (Buffer.byteLength(secret, "utf8") < minimumSecretFileBytes) {
    throw new Error(`${variableName} names ${path}, which must hold at least ${minimumSecretFileBytes} bytes after one trailing newline.`);
  }

  resolvedSecretFiles.set(variableName, secret);
  return secret;
}
