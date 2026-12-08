import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { GoogleBillingError } from "../billing/google/contracts";
import { StripeBillingError } from "../billing/stripe/contracts";

export interface DatabaseCredentialsSecret {
  username: string;
  password: string;
}

const secretsClient = new SecretsManagerClient({});

export async function loadGoogleBillingSecretJson(secretArn: string): Promise<string> {
  if (!/^arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(secretArn)) {
    throw new GoogleBillingError("GOOGLE_CONFIGURATION_INVALID", false, null,
      "GOOGLE_PLAY_BILLING_SECRET_ARN must name one complete Secrets Manager secret ARN.");
  }
  try {
    const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
    if (!response.SecretString) {
      throw new GoogleBillingError("GOOGLE_CONFIGURATION_INVALID", false, null,
        "Google billing secret must contain a JSON SecretString.");
    }
    return response.SecretString;
  } catch (error) {
    if (error instanceof GoogleBillingError) throw error;
    // AWS exceptions may contain private configuration in request diagnostics.
    throw new GoogleBillingError("GOOGLE_BILLING_UNAVAILABLE", true, null,
      "Google billing secret could not be loaded. Check the HTTP backend secret ARN and GetSecretValue grant, then retry.");
  }
}

export async function loadStripeBillingSecretJson(secretArn: string): Promise<string> {
  if (!/^arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(secretArn)) {
    throw new StripeBillingError("STRIPE_CONFIGURATION_INVALID", false,
      "STRIPE_BILLING_SECRET_ARN must name one complete Secrets Manager secret ARN.");
  }
  try {
    const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
    if (!response.SecretString) {
      throw new StripeBillingError("STRIPE_CONFIGURATION_INVALID", false,
        "Stripe billing secret must contain a JSON SecretString.");
    }
    return response.SecretString;
  } catch (error) {
    if (error instanceof StripeBillingError) throw error;
    // Never attach the AWS exception: request diagnostics can contain private configuration.
    throw new StripeBillingError("STRIPE_BILLING_UNAVAILABLE", true,
      "Stripe billing secret could not be loaded. Check the HTTP backend secret ARN and GetSecretValue grant.");
  }
}

let resolvedBackendCsrfSecret: string | undefined;
let resolvedBackendChatLiveAuthSecret: string | undefined;

export async function loadAppleSigningSecretJson(secretArn: string): Promise<string> {
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
  if (!response.SecretString) {
    throw new Error("Apple signing secret does not contain SecretString.");
  }
  return response.SecretString;
}

export async function loadAppStoreConnectReportsSecretJson(secretId: string): Promise<string> {
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!response.SecretString) {
    throw new Error(`Secret ${secretId} does not contain SecretString`);
  }
  return response.SecretString;
}

async function loadDatabaseCredentialsSecret(
  secretArn: string,
  abortSignal: AbortSignal | null,
): Promise<DatabaseCredentialsSecret> {
  abortSignal?.throwIfAborted();
  const command = new GetSecretValueCommand({ SecretId: secretArn });
  const response = abortSignal === null
    ? await secretsClient.send(command)
    : await secretsClient.send(command, { abortSignal });
  abortSignal?.throwIfAborted();
  if (!response.SecretString) {
    throw new Error(`Secret ${secretArn} does not contain SecretString`);
  }

  let value: Partial<DatabaseCredentialsSecret>;
  try {
    value = JSON.parse(response.SecretString) as Partial<DatabaseCredentialsSecret>;
  } catch {
    // The SyntaxError message quotes the parsed input, i.e. the secret, so neither it nor `cause` is attached.
    throw new Error(`Secret ${secretArn} SecretString is not valid JSON`);
  }
  if (typeof value.username !== "string" || value.username.trim() === "") {
    throw new Error(`Secret ${secretArn} does not contain a valid username`);
  }

  if (typeof value.password !== "string" || value.password.trim() === "") {
    throw new Error(`Secret ${secretArn} does not contain a valid password`);
  }

  return {
    username: value.username,
    password: value.password,
  };
}

export async function getDatabaseCredentialsSecret(secretArn: string): Promise<DatabaseCredentialsSecret> {
  return loadDatabaseCredentialsSecret(secretArn, null);
}

export async function getDatabaseCredentialsSecretWithAbortSignal(
  secretArn: string,
  abortSignal: AbortSignal,
): Promise<DatabaseCredentialsSecret> {
  return loadDatabaseCredentialsSecret(secretArn, abortSignal);
}

async function loadBackendCsrfSecret(
  secretArn: string,
  abortSignal: AbortSignal | null,
): Promise<string> {
  if (resolvedBackendCsrfSecret !== undefined) {
    return resolvedBackendCsrfSecret;
  }

  abortSignal?.throwIfAborted();
  // CSRF signing key is immutable for the lifetime of the Lambda process,
  // so caching avoids a Secrets Manager read on every request.
  const command = new GetSecretValueCommand({ SecretId: secretArn });
  const response = abortSignal === null
    ? await secretsClient.send(command)
    : await secretsClient.send(command, { abortSignal });
  abortSignal?.throwIfAborted();
  if (!response.SecretString) {
    throw new Error(`Secret ${secretArn} does not contain SecretString`);
  }

  const value = response.SecretString.trim();
  if (value === "") {
    throw new Error(`Secret ${secretArn} must not be empty`);
  }

  resolvedBackendCsrfSecret = value;
  return resolvedBackendCsrfSecret;
}

export async function getBackendCsrfSecret(secretArn: string): Promise<string> {
  return loadBackendCsrfSecret(secretArn, null);
}

export async function getBackendCsrfSecretWithAbortSignal(
  secretArn: string,
  abortSignal: AbortSignal,
): Promise<string> {
  return loadBackendCsrfSecret(secretArn, abortSignal);
}

export async function getBackendChatLiveAuthSecret(secretArn: string, abortSignal: AbortSignal | null): Promise<string> {
  abortSignal?.throwIfAborted();
  if (resolvedBackendChatLiveAuthSecret !== undefined) {
    return resolvedBackendChatLiveAuthSecret;
  }

  const command = new GetSecretValueCommand({ SecretId: secretArn });
  const response = abortSignal === null
    ? await secretsClient.send(command)
    : await secretsClient.send(command, { abortSignal });
  abortSignal?.throwIfAborted();
  if (!response.SecretString) {
    throw new Error(`Secret ${secretArn} does not contain SecretString`);
  }

  const value = response.SecretString.trim();
  if (value === "") {
    throw new Error(`Secret ${secretArn} must not be empty`);
  }

  resolvedBackendChatLiveAuthSecret = value;
  return resolvedBackendChatLiveAuthSecret;
}

/** A plain-text SecretString, trimmed; callers own any caching. */
export async function loadPlainTextSecret(secretId: string): Promise<string> {
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!response.SecretString) {
    throw new Error(`Secret ${secretId} does not contain SecretString`);
  }

  const value = response.SecretString.trim();
  if (value === "") {
    throw new Error(`Secret ${secretId} must not be empty`);
  }
  return value;
}
