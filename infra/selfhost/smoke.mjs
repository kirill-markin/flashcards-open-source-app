import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const baseDomain = "nibomo.localhost";
const appOrigin = "https://app." + baseDomain;
const authOrigin = "https://auth." + baseDomain;
const apiBase = "https://api." + baseDomain + "/v1";
const mcpOrigin = "https://mcp." + baseDomain;
const mediaOrigin = "https://media." + baseDomain;
const allowedHosts = new Set([appOrigin, authOrigin, apiBase, mcpOrigin, mediaOrigin].map((url) => new URL(url).hostname));
const composeArgs = process.argv.slice(2);

function compose(args, env, timeout) {
  return execFileSync("docker", ["compose", ...composeArgs, ...args], {
    env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
}

function hostPort(publicPort) {
  const address = compose(["port", "gateway", String(publicPort)], process.env, 10_000).trim();
  const match = /^127\.0\.0\.1:(\d+)$/.exec(address);
  assert.ok(match, `Expected a loopback mapping for gateway port ${publicPort}, got ${address}`);
  return Number(match[1]);
}

function request(url, options, ca, httpsPort) {
  const target = new URL(url);
  assert.equal(target.protocol, "https:");
  assert.ok(allowedHosts.has(target.host), "Smoke request must use a local HTTPS authority");
  const { method = "GET", headers = {}, json, bytes, timeout = 30_000 } = options;
  const body = json === undefined ? bytes : Buffer.from(JSON.stringify(json));
  return new Promise((resolve, reject) => {
    const fail = (error) => reject(new Error(
      `${method} ${target.origin}${target.pathname}: ${error.message}`, { cause: error },
    ));
    const req = https.request({
      hostname: "127.0.0.1",
      port: httpsPort,
      agent: false,
      servername: target.hostname,
      path: target.pathname + target.search,
      method, ca, rejectUnauthorized: true,
      headers: {
        host: target.host,
        ...(json === undefined ? {} : { "content-type": "application/json" }),
        ...(body === undefined ? {} : { "content-length": body.length }),
        ...headers,
      },
      signal: AbortSignal.timeout(timeout),
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", fail);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

async function openGateway(send, url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send(url, { timeout: 5_000 });
    } catch (error) {
      const transient = ["ECONNRESET", "ECONNREFUSED", "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR"].includes(error.cause?.code);
      if (!transient || attempt === 6) throw error;
      console.warn(`Gateway HTTPS readiness attempt ${attempt} failed: ${error.message}`);
      await delay(500);
    }
  }
}

function check(response, status, step) {
  if (response.status === status) return;
  const body = response.bytes.toString();
  const code = /"code"\s*:\s*"([A-Za-z0-9_]+)"|<Code>([A-Za-z0-9]+)<\/Code>/.exec(body);
  const requestId = response.headers["x-request-id"];
  throw new Error(`${step}: expected HTTP ${status}, got ${response.status}${code ? " " + (code[1] ?? code[2]) : ""}${requestId ? " (request " + requestId + ")" : ""}`);
}

function readJson(response, step) {
  try {
    return JSON.parse(response.bytes);
  } catch {
    throw new Error(`${step}: expected a JSON response`);
  }
}

function cookie(response, name) {
  const header = response.headers["set-cookie"]?.find((line) => line.startsWith(name + "="));
  assert.ok(header && /;\s*Secure/i.test(header) && /;\s*HttpOnly/i.test(header), `Expected a secure ${name} cookie`);
  return header.split(";", 1)[0];
}

async function mailbox(path) {
  const result = compose(["exec", "-T", "auth", "node", "-e", `
    fetch('http://mailpit:8025' + process.argv[1], {signal: AbortSignal.timeout(5000)})
      .then(async (response) => {
        if (!response.ok) throw new Error('Mailpit returned HTTP ' + response.status);
        console.log(await response.text());
      })
      .catch((error) => { console.error(error.message); process.exitCode = 1; });
  `, path], process.env, 10_000);
  return JSON.parse(result);
}

async function readCode(email) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const messages = await mailbox("/api/v1/messages");
    const message = messages.messages.find((item) => item.To.some(({ Address }) => Address === email));
    if (message) {
      const full = await mailbox("/api/v1/message/" + encodeURIComponent(message.ID));
      const match = /sign-in code is (\d{8})/.exec(full.Text);
      assert.ok(match, "Mailpit message must contain an eight-digit sign-in code");
      return match[1];
    }
    await delay(500);
  }
  throw new Error("Mailpit did not receive the sign-in code");
}

function fixtureEmail() {
  return `smoke-${randomUUID()}@smoke.nibomo.internal`;
}

async function signIn(send, create, verify, signInType) {
  const email = fixtureEmail();
  const challenge = await send({ email });
  const code = await readCode(email);
  const response = await verify(create(challenge, code));
  console.log(`PASS Mailpit OTP and ${signInType} verification`);
  return { response, email };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function replicaIdFor(workspaceId, installationId) {
  const digest = sha256(`${workspaceId}:${installationId}`);
  const variant = ((parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

async function verifyMedia(send, apiJson, workspace, installationId, authorization) {
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQKF8HAAIYAU5HaDtMAAAAAElFTkSuQmCC", "base64");
  const checksum = sha256(image);
  const mediaAssetId = randomUUID();
  const assetPath = `/workspaces/${workspace}/media-assets`;
  const now = new Date().toISOString();
  const session = await apiJson(assetPath + "/upload-sessions", {
    method: "POST", headers: authorization,
    json: {
      mediaAssetId, mimeType: "image/png", sizeBytes: image.length, sha256: checksum,
      partSizeBytes: image.length, partCount: 1, sourceUrl: null, createdAt: now, clientUpdatedAt: now,
      lastModifiedByReplicaId: replicaIdFor(workspace, installationId), lastOperationId: randomUUID(),
    },
  }, 201);
  assert.equal(session.status, "upload_required");
  const uploadPath = assetPath + "/upload-sessions/" + session.uploadSession.sessionId;
  const parts = await apiJson(uploadPath + "/parts", {
    method: "POST", headers: authorization, json: { parts: [{ partNumber: 1, sha256: checksum }] },
  }, 200);
  const part = parts.partUrls[0];
  assert.equal(new URL(part.url).origin, mediaOrigin);
  assert.equal(part.method, "PUT");
  const preflight = await send(part.url, {
    method: "OPTIONS",
    headers: {
      origin: appOrigin, "access-control-request-method": "PUT",
      "access-control-request-headers": "x-amz-checksum-sha256",
    },
  });
  check(preflight, 200, "media CORS preflight");
  assert.equal(preflight.headers["access-control-allow-origin"], appOrigin);
  const disallowed = await send(part.url, {
    method: "OPTIONS", headers: { origin: "https://unlisted.invalid", "access-control-request-method": "PUT" },
  });
  check(disallowed, 403, "unlisted media origin");
  assert.equal(disallowed.headers["access-control-allow-origin"], undefined);
  const put = await send(part.url, { method: "PUT", headers: { ...part.headers, origin: appOrigin }, bytes: image });
  check(put, 200, "media part upload");
  assert.equal(put.headers["access-control-allow-origin"], appOrigin);
  assert.match(put.headers["access-control-expose-headers"] ?? "", /\betag\b/i);
  assert.match(put.headers["access-control-expose-headers"] ?? "", /\bx-amz-checksum-sha256\b/i);
  assert.ok(put.headers.etag, "Media PUT must return an ETag");
  const completed = await apiJson(uploadPath + "/complete", {
    method: "POST", headers: authorization, json: { parts: [{ partNumber: 1, eTag: put.headers.etag, sha256: checksum }] },
  }, 200);
  assert.equal(completed.mediaAsset.sha256, checksum);
  const { download } = await apiJson(`${assetPath}/${mediaAssetId}/download-url`, { headers: authorization }, 200);
  assert.equal(new URL(download.url).origin, mediaOrigin);
  const fetched = await send(download.url, { headers: { origin: appOrigin } });
  check(fetched, 200, "media download");
  assert.equal(fetched.headers["access-control-allow-origin"], appOrigin);
  assert.ok(fetched.bytes.equals(image), "Downloaded media must match the uploaded bytes");
  const unsigned = new URL(download.url);
  unsigned.search = "";
  check(await send(unsigned, {}), 403, "unsigned media download");
  console.log(`PASS signed media PUT and GET, CORS preflight and exposed ETag/checksum, ${image.length} bytes identical; unsigned GET refused`);
}

async function verifyGuest(send, signedIn) {
  const guestPath = apiBase + "/guest-auth/browser/session";
  const browser = { origin: appOrigin };
  const stale = { ...browser, cookie: cookie(signedIn, "session") };
  const { refreshToken, idToken } = readJson(signedIn, "browser sign-in");

  compose(
    ["up", "--no-build", "--no-deps", "--wait", "--wait-timeout", "75", "auth", "backend"],
    { ...process.env, AUTH_IDENTITY_PROVIDER: "none" }, 100_000,
  );
  check(await send(guestPath, { headers: stale }), 401, "stale browser session probe");
  check(await send(apiBase + "/me", { headers: { authorization: "Bearer " + idToken } }), 401, "stale native session");
  const responses = await Promise.all([
    send(authOrigin + "/api/refresh-session", {
      method: "POST", headers: { ...browser, cookie: cookie(signedIn, "refresh") },
    }),
    send(authOrigin + "/api/refresh-token", { method: "POST", json: { refreshToken } }),
  ]);
  for (const response of responses) {
    check(response, 403, "guest-only refresh");
    assert.equal(readJson(response, "guest-only refresh").code, "SIGN_IN_UNAVAILABLE");
  }
  const created = await send(guestPath, {
    method: "POST", headers: browser, json: { idempotencyKey: randomBytes(32).toString("hex"), hasLocalOwnership: false },
  });
  check(created, 200, "guest creation after discarding the stale session");
  const guest = { ...browser, cookie: cookie(created, "__Host-nibomo_guest") };
  const roundTrip = await send(guestPath, { headers: guest });
  check(roundTrip, 200, "guest session probe");
  const session = readJson(roundTrip, "guest session probe");
  assert.equal(session.registeredSession.present, false);
  assert.equal(session.guestSession.status, "active");
  assert.equal(session.guestSession.cookieRoundTripVerified, true);
  check(await send(apiBase + "/me", { headers: guest }), 200, "guest account");
  console.log("PASS guest-only rejects stale cookie and bearer (401), both refresh routes (403 SIGN_IN_UNAVAILABLE), and accepts a guest after discarding the stale credential");
}

async function main() {
  assert.equal(process.env.NIBOMO_BASE_DOMAIN, baseDomain, "Run with SELFHOST_SMOKE=1");
  assert.ok(composeArgs.includes("infra/selfhost/compose.smoke.yml"), "The private Mailpit overlay is required");
  const ca = compose(["exec", "-T", "gateway", "cat", "/data/caddy/pki/authorities/local/root.crt"], process.env, 10_000);
  const httpPort = hostPort(80);
  const httpsPort = hostPort(443);
  const send = (url, options) => request(url, options, ca, httpsPort);
  const requestJson = async (url, options, status) => {
    const response = await send(url, options);
    const step = `${options.method ?? "GET"} ${new URL(url).pathname}`;
    check(response, status, step);
    return readJson(response, step);
  };
  const apiJson = (path, options, status) => requestJson(apiBase + path, options, status);

  for (const path of ["/", "/settings/selfhost-smoke"]) {
    const app = await openGateway(send, appOrigin + path);
    check(app, 200, "web SPA entry at " + path);
    assert.equal(app.headers["cache-control"], "no-store", path);
    assert.match(app.bytes.toString(), /<div id="root">/);
  }
  assert.equal((await requestJson(authOrigin + "/health", {}, 200)).ok, true);
  assert.equal((await apiJson("/health", {}, 200)).status, "ok");
  assert.equal((await requestJson(mcpOrigin + "/health", {}, 200)).status, "ok");
  compose(["exec", "-T", "objectstore", "curl", "-fsS", "http://127.0.0.1:9000/health/ready"], process.env, 10_000);
  compose(["exec", "-T", "postgres", "pg_isready", "-U", "flashcards_owner", "-d", "flashcards"], process.env, 10_000);
  await mailbox("/api/v1/messages");
  const unknown = await new Promise((resolve, reject) => http.get({
    hostname: "127.0.0.1", port: httpPort, agent: false, headers: { host: "unknown.invalid" }, signal: AbortSignal.timeout(5_000),
  }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject));
  assert.equal(unknown, 421);
  check(await send(appOrigin + "/", { headers: { host: "unknown.invalid" } }), 421, "HTTPS Host mismatch");
  console.log("PASS verified TLS, web SPA fallback with no-store, API, auth, MCP, database, RustFS and Mailpit readiness; unknown host rejected");

  const authOptions = (json) => ({
    method: "POST",
    headers: { origin: appOrigin, "cf-connecting-ip": "192.0.2.4", "x-forwarded-for": "192.0.2.5" },
    json,
  });
  const { response: signedIn, email: browserEmail } = await signIn(
    (json) => requestJson(authOrigin + "/api/send-code", authOptions(json), 200),
    ({ csrfToken, otpSessionToken }, code) => ({ code, csrfToken, otpSessionToken }),
    async (json) => {
      const response = await send(authOrigin + "/api/verify-code", authOptions(json));
      check(response, 200, "verify browser OTP");
      cookie(response, "session");
      cookie(response, "refresh");
      return response;
    },
    "browser",
  );
  const idToken = readJson(signedIn, "browser OTP").idToken;
  assert.ok(typeof idToken === "string" && idToken.length > 0, "Expected a signed-in token");
  const authorization = { authorization: "Bearer " + idToken };
  await apiJson("/me", { headers: authorization }, 200);
  const { workspace } = await apiJson("/workspaces", {
    method: "POST", headers: authorization, json: { name: "Self-host smoke" },
  }, 201);
  const installationId = randomUUID();
  const pulled = await apiJson(`/workspaces/${workspace.workspaceId}/sync/pull`, {
    method: "POST", headers: authorization,
    json: { installationId, platform: "web", isAutomation: true, afterHotChangeId: 0, limit: 1 },
  }, 200);
  assert.ok(Array.isArray(pulled.changes), "Expected a sync pull changes array");
  assert.equal(pulled.entitlement.tier, "lifetime");
  assert.equal(pulled.entitlement.tierRank, 30);
  assert.equal(pulled.entitlement.status, "active");
  assert.equal(pulled.entitlement.limits.aiMonthlyMessages, null);
  console.log("PASS authenticated sync pull and highest entitlement (lifetime, rank 30, active)");

  await verifyMedia(send, apiJson, workspace.workspaceId, installationId, authorization);

  const { response: agent, email: agentEmail } = await signIn(
    (json) => requestJson(authOrigin + "/api/agent/send-code", authOptions(json), 200),
    ({ data }, code) => ({ code, otpSessionToken: data.otpSessionToken, label: "Self-host smoke" }),
    (json) => requestJson(authOrigin + "/api/agent/verify-code", authOptions(json), 200),
    "agent",
  );
  const throttledAddresses = compose([
    "exec", "-T", "postgres", "psql", "-U", "flashcards_owner", "-d", "flashcards", "-At", "-c",
    `SELECT ip_address FROM auth.otp_send_events WHERE decision = 'sent' AND email IN ('${browserEmail}', '${agentEmail}')`,
  ], process.env, 10_000).trim().split("\n");
  assert.ok(throttledAddresses.length === 2 && throttledAddresses.every((address) =>
    isIP(address) && address !== "192.0.2.4" && address !== "192.0.2.5"), "OTP throttles must see the gateway's direct client IP");
  console.log("PASS browser and agent OTP throttles ignored client-supplied IP headers");

  assert.ok(typeof agent.data.apiKey === "string" && agent.data.apiKey.length > 0, "Agent key is required");
  const mcp = await requestJson(mcpOrigin + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + agent.data.apiKey, accept: "application/json, text/event-stream" },
    json: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  }, 200);
  assert.ok(mcp.result?.tools.length > 0, "Expected a nonempty authenticated MCP tool list");
  console.log(`PASS authenticated MCP tools/list (${mcp.result.tools.length} tools)`);

  await verifyGuest(send, signedIn);
}

main().catch((error) => {
  console.error(`Self-host smoke failed: ${error.message}`);
  process.exitCode = 1;
});
