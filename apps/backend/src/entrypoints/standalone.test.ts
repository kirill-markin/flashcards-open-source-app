import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

/**
 * Card image startup of the combined standalone server (./standalone.ts), which serves MCP on mcp.<base>
 * from the backend process, as a real child process with a synthetic environment: no secrets, network or
 * reachable database. Each case refuses before listening, so no scheduler runs.
 */

const fixtureDirectory = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "standalone-entrypoint-"));
const publicKeyFile = path.join(fixtureDirectory, "local-auth-public.pem");
writeFileSync(publicKeyFile, generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }));
const secretAccessKeyFile = path.join(fixtureDirectory, "objectstore-app-secret-key");
writeFileSync(secretAccessKeyFile, "synthetic-secret-access-key-0123456789abcdef\n");

const ENTRYPOINT = path.resolve(process.cwd(), "src/entrypoints/standalone.ts");

/** The shape infra/selfhost/compose.yml gives the backend, storage inputs included. */
const BASE_ENV: Readonly<Record<string, string>> = {
  NIBOMO_DEPLOYMENT: "standalone",
  AUTH_MODE: "local",
  LOCAL_AUTH_PUBLIC_KEY_FILE: publicKeyFile,
  PUBLIC_APP_BASE_URL: "https://app.example.test",
  PUBLIC_API_BASE_URL: "https://api.example.test/v1",
  PUBLIC_AUTH_BASE_URL: "https://auth.example.test",
  CHAT_LIVE_URL: "https://api.example.test/v1/chat/live",
  DATABASE_URL: "postgresql://probe:probe@127.0.0.1:1/flashcards",
  REPORTING_DATABASE_URL: "postgresql://probe:probe@127.0.0.1:1/flashcards",
  MEDIA_ASSETS_S3_BUCKET_NAME: "nibomo-media",
  MEDIA_ASSETS_S3_ENDPOINT: "http://objectstore:9000",
  MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: "https://media.example.test",
  MEDIA_ASSETS_S3_REGION: "us-east-1",
  MEDIA_ASSETS_S3_ACCESS_KEY_ID: "synthetic-access-key-id",
  MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: secretAccessKeyFile,
  NIBOMO_MCP_CARD_IMAGES_ENABLED: "true",
  PORT: "0",
  BACKEND_BIND_HOST: "127.0.0.1",
};

type StartupOutcome = Readonly<{ started: boolean; exitCode: number | null; output: string }>;

function startEntrypoint(extraEnv: Readonly<Record<string, string>>): Promise<StartupOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", ENTRYPOINT], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...BASE_ENV, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let started = false;
    const onData = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      if (!started && /action: 'start'/u.test(output)) {
        started = true;
        child.kill("SIGTERM");
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("error", reject);
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({ started, exitCode, output });
    });
  });
}

const secretPattern = /synthetic-secret-access-key|synthetic-access-key-id|synthetic-openai-key|probe:probe/u;

test("card images on: the combined server checks storage and probes the card image schema before listening", async () => {
  // Operator funding backed by the key the worker pays with; storage is the store's own inputs.
  const outcome = await startEntrypoint({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator", OPENAI_API_KEY: "synthetic-openai-key" });
  assert.equal(outcome.started, false, outcome.output);
  assert.equal(outcome.exitCode, 1, outcome.output);
  assert.match(outcome.output, /card image schema probe failed/u);
  assert.doesNotMatch(outcome.output, secretPattern);
});

test("an operator declaration without the operator key refuses startup: no admitted job may wait on an unfunded worker", async () => {
  const outcome = await startEntrypoint({ NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator" });
  assert.equal(outcome.started, false, outcome.output);
  assert.equal(outcome.exitCode, 1, outcome.output);
  assert.match(outcome.output, /NIBOMO_CARD_IMAGE_GENERATION_FUNDING=operator needs the operator's OPENAI_API_KEY/u);
  assert.doesNotMatch(outcome.output, /schema probe/u);
});

test("a malformed card image setting, quota override or storage input refuses startup before the schema probe", async () => {
  const broken: ReadonlyArray<Readonly<[Readonly<Record<string, string>>, RegExp]>> = [
    [{ NIBOMO_MCP_CARD_IMAGES_ENABLED: "yes" }, /NIBOMO_MCP_CARD_IMAGES_ENABLED/u],
    [{ NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT: "lots" }, /NIBOMO_CARD_IMAGE_DAILY_GENERATION_LIMIT/u],
    [{ MEDIA_ASSETS_S3_REGION: "" }, /MEDIA_ASSETS_S3_REGION/u],
    [{ MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: path.join(fixtureDirectory, "missing-secret") }, /MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE/u],
  ];
  for (const [override, expected] of broken) {
    const outcome = await startEntrypoint(override);
    assert.equal(outcome.started, false, outcome.output);
    assert.equal(outcome.exitCode, 1, outcome.output);
    assert.match(outcome.output, /startup_failed/u);
    assert.match(outcome.output, expected);
    assert.doesNotMatch(outcome.output, /schema probe/u);
    assert.doesNotMatch(outcome.output, secretPattern);
  }
});
