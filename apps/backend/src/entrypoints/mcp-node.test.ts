import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

/**
 * Startup of the standalone MCP entrypoint (./mcp-node.ts) as a real child process, with a synthetic
 * environment only: no secrets, database or network. Port 0 on loopback; a started server is stopped
 * with SIGTERM, the signal Compose sends.
 */

// The standalone MCP server only runs with NIBOMO_DEPLOYMENT=standalone, and AUTH_MODE=local validates
// the auth service's ID-token key before listening, so give it a real (throwaway) public key.
const keyDirectory = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "mcp-node-entrypoint-"));
const publicKeyFile = path.join(keyDirectory, "local-auth-public.pem");
writeFileSync(publicKeyFile, generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }));

const ENTRYPOINT = path.resolve(process.cwd(), "src/entrypoints/mcp-node.ts");

const BASE_ENV: Readonly<Record<string, string>> = {
  NIBOMO_DEPLOYMENT: "standalone",
  AUTH_MODE: "local",
  LOCAL_AUTH_PUBLIC_KEY_FILE: publicKeyFile,
  MCP_BASE_DOMAIN: "example.test",
  PUBLIC_APP_BASE_URL: "https://app.example.test",
  PUBLIC_API_BASE_URL: "https://api.example.test/v1",
  PUBLIC_AUTH_BASE_URL: "https://auth.example.test",
  PUBLIC_MCP_BASE_URL: "https://mcp.example.test",
  PUBLIC_SITE_BASE_URL: "https://app.example.test",
  PORT: "0",
  MCP_BIND_HOST: "127.0.0.1",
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

test("card images off: MCP starts and reports them disabled", async () => {
  const outcome = await startEntrypoint({});
  assert.equal(outcome.started, true, outcome.output);
  assert.equal(outcome.exitCode, 0, outcome.output);
  assert.match(outcome.output, /cardImages: 'disabled'/u);
});

test("card images enabled without NIBOMO_DEPLOYMENT=standalone: MCP refuses to start", async () => {
  const deployments: ReadonlyArray<Readonly<Record<string, string>>> = [{ NIBOMO_DEPLOYMENT: "" }, { NIBOMO_DEPLOYMENT: "aws" }];
  for (const deployment of deployments) {
    const outcome = await startEntrypoint({ NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", ...deployment });
    assert.equal(outcome.started, false, outcome.output);
    assert.equal(outcome.exitCode, 1, outcome.output);
    assert.match(outcome.output, /startup_failed/u);
    assert.match(outcome.output, /requires NIBOMO_DEPLOYMENT=standalone/u);
  }
});

test("a malformed card image setting refuses startup instead of failing each request", async () => {
  const malformed: ReadonlyArray<Readonly<Record<string, string>>> = [
    { NIBOMO_MCP_CARD_IMAGES_ENABLED: "yes", NIBOMO_DEPLOYMENT: "standalone" },
    { NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", NIBOMO_DEPLOYMENT: "standalone", NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "free" },
  ];
  for (const extra of malformed) {
    const outcome = await startEntrypoint(extra);
    assert.equal(outcome.started, false, outcome.output);
    assert.equal(outcome.exitCode, 1, outcome.output);
    assert.match(outcome.output, /startup_failed/u);
  }
});

test("card images enabled on standalone: MCP probes the schema before listening and refuses without it", async () => {
  // No database here: an unreachable one (and no DATABASE_URL at all) must stop startup, not list the tool.
  const standalone = { NIBOMO_MCP_CARD_IMAGES_ENABLED: "true", NIBOMO_DEPLOYMENT: "standalone" };
  const databases: ReadonlyArray<Readonly<Record<string, string>>> = [{}, { DATABASE_URL: "postgresql://probe:probe@127.0.0.1:1/flashcards" }];
  for (const database of databases) {
    const outcome = await startEntrypoint({ ...standalone, ...database, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator" });
    assert.equal(outcome.started, false, outcome.output);
    assert.equal(outcome.exitCode, 1, outcome.output);
    assert.match(outcome.output, /card image schema probe failed/u);
    assert.doesNotMatch(outcome.output, /probe:probe/u, "the connection string is never logged");
  }
});

test("partial media storage settings refuse startup before any database work", async () => {
  const outcome = await startEntrypoint({
    NIBOMO_MCP_CARD_IMAGES_ENABLED: "true",
    NIBOMO_DEPLOYMENT: "standalone",
    MEDIA_ASSETS_STORAGE_PROFILE: "rustfs",
    MEDIA_ASSETS_S3_ACCESS_KEY_ID: "synthetic-access-key-id",
  });
  assert.equal(outcome.started, false, outcome.output);
  assert.equal(outcome.exitCode, 1, outcome.output);
  assert.match(outcome.output, /MEDIA_ASSETS_S3_BUCKET_NAME/u);
  assert.doesNotMatch(outcome.output, /synthetic-access-key-id|schema probe/u);
});

// The inputs the standalone store reads (../mediaAssets/storage/config.ts), the secret as a file.
const secretAccessKeyFile = path.join(keyDirectory, "objectstore-app-secret-key");
writeFileSync(secretAccessKeyFile, "synthetic-secret-access-key-0123456789abcdef\n");
const STORAGE_ENV: Readonly<Record<string, string>> = {
  MEDIA_ASSETS_S3_BUCKET_NAME: "nibomo-media",
  MEDIA_ASSETS_S3_ENDPOINT: "http://objectstore:9000",
  MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: "https://media.example.test",
  MEDIA_ASSETS_S3_REGION: "us-east-1",
  MEDIA_ASSETS_S3_ACCESS_KEY_ID: "synthetic-access-key-id",
  MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: secretAccessKeyFile,
};
const CARD_IMAGES_ON = {
  NIBOMO_MCP_CARD_IMAGES_ENABLED: "true",
  NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator",
  DATABASE_URL: "postgresql://probe:probe@127.0.0.1:1/flashcards",
};

test("the storage config's own inputs pass the storage check and reach the schema probe, without logging a value", async () => {
  const outcome = await startEntrypoint({ ...CARD_IMAGES_ON, ...STORAGE_ENV });
  assert.equal(outcome.started, false, outcome.output);
  assert.equal(outcome.exitCode, 1, outcome.output);
  assert.match(outcome.output, /card image schema probe failed/u);
  assert.doesNotMatch(outcome.output, /synthetic-secret-access-key|synthetic-access-key-id|probe:probe/u);
});

test("an unreadable secret file or a malformed endpoint refuses startup before the schema probe", async () => {
  const broken: ReadonlyArray<Readonly<[Readonly<Record<string, string>>, RegExp]>> = [
    [{ MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: path.join(keyDirectory, "missing-secret") }, /MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE/u],
    [{ MEDIA_ASSETS_S3_ENDPOINT: "objectstore:9000/path" }, /MEDIA_ASSETS_S3_ENDPOINT/u],
  ];
  for (const [override, expected] of broken) {
    const outcome = await startEntrypoint({ ...CARD_IMAGES_ON, ...STORAGE_ENV, ...override });
    assert.equal(outcome.started, false, outcome.output);
    assert.equal(outcome.exitCode, 1, outcome.output);
    assert.match(outcome.output, expected);
    assert.doesNotMatch(outcome.output, /schema probe|synthetic-secret-access-key|synthetic-access-key-id/u);
  }
});
