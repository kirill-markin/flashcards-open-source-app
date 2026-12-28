import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { resetAuthConfigForTests } from "../../auth/config";

export const origin = "http://localhost:3000";
const issuer = "https://auth.example.test";

// The standalone verifier caches its public key for the lifetime of the process.
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export async function signIn(t: TestContext, owner: pg.Pool, subject: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "guest-upgrade-"));
  const env = {
    AUTH_MODE: "local", PUBLIC_APP_BASE_URL: origin, PUBLIC_AUTH_BASE_URL: issuer, BACKEND_ALLOWED_ORIGINS: origin,
    LOCAL_AUTH_PUBLIC_KEY_FILE: join(directory, "public.pem"), BACKEND_CSRF_SECRET_FILE: join(directory, "csrf"),
  };
  const previous = { ...process.env };
  t.after(async () => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    resetAuthConfigForTests();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(env.LOCAL_AUTH_PUBLIC_KEY_FILE, publicKey.export({ type: "spki", format: "pem" }));
  await writeFile(env.BACKEND_CSRF_SECRET_FILE, randomBytes(32).toString("hex"));
  Object.assign(process.env, env);
  resetAuthConfigForTests();

  const email = `${subject}@example.test`;
  const sid = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  await owner.query("INSERT INTO auth.local_identities(subject, email) VALUES ($1, $2)", [subject, email]);
  await owner.query(
    `INSERT INTO auth.local_sessions(session_id, subject, refresh_token_sha256, auth_time, idle_expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '1 hour', now() + interval '1 day')`,
    [sid, subject, randomBytes(32).toString("hex"), now],
  );
  const { e, kty, n } = publicKey.export({ format: "jwk" });
  const kid = createHash("sha256").update(JSON.stringify({ e, kty, n })).digest("base64url");
  const payload = {
    iss: issuer, aud: "nibomo-standalone", sub: subject, email, sid, token_use: "id", auth_time: now, iat: now, exp: now + 600,
  };
  const input = [{ alg: "RS256", kid }, payload].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
  return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
}

export async function waitForRow(owner: pg.Pool, sql: string, value: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  do {
    if ((await owner.query(sql, [value])).rowCount === 1) return;
    await sleep(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${sql}`);
}
