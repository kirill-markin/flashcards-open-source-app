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
const mcpMetadataPath = "/.well-known/oauth-protected-resource";
const mediaOrigin = "https://media." + baseDomain;
const spoofedIngress = {
  "cf-connecting-ip": "192.0.2.4",
  "x-forwarded-for": "192.0.2.5, 198.51.100.4",
  "x-forwarded-host": "unlisted.invalid",
  "x-forwarded-proto": "http",
  forwarded: "for=192.0.2.6;host=unlisted.invalid;proto=http",
};
const authBrowserHeaders = { ...spoofedIngress, origin: authOrigin, "sec-fetch-site": "same-origin" };
const allowedHosts = new Set([appOrigin, authOrigin, apiBase, mcpOrigin, mediaOrigin].map((url) => new URL(url).hostname));
const composeArgs = process.argv.slice(2);

function compose(args, env, timeout) {
  return execFileSync("docker", ["compose", ...composeArgs, ...args], {
    env, timeout, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
}

function sql(query) {
  return compose([
    "exec", "-T", "postgres", "psql", "-U", "flashcards_owner", "-d", "flashcards", "-At", "-c", query,
  ], process.env, 10_000).trim();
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

async function verifyAuthMethodRateLimit(send, ca) {
  const path = "/api/auth-methods?client=web";
  const readBuckets = () => JSON.parse(sql(
    "SELECT COALESCE(json_agg(b), '[]'::json) FROM auth.social_rate_buckets b",
  ));
  const chargedBuckets = async (requestMethods) => {
    const before = new Map(readBuckets().map((row) => [row.bucket_sha256 + row.window_start, row.hits]));
    await requestMethods();
    const charged = readBuckets().filter((row) => before.get(row.bucket_sha256 + row.window_start) !== row.hits);
    assert.equal(charged.length, 2, "Auth methods must charge a global and an action bucket");
    return charged.map((row) => row.bucket_sha256).sort();
  };
  const first = await chargedBuckets(async () => {
    check(await send(authOrigin + path, { headers: authBrowserHeaders }), 200, "auth methods from host");
  });
  const spoofed = { ...authBrowserHeaders, "x-forwarded-for": "198.51.100.5", "cf-connecting-ip": "198.51.100.6" };
  const next = await chargedBuckets(async () => {
    check(await send(authOrigin + path, { headers: spoofed }), 200, "auth methods with different forwarded address");
  });
  assert.deepEqual(next, first, "Client-supplied IP headers must not change the auth methods rate buckets");

  const other = await chargedBuckets(() => {
    compose(["exec", "-T", "backend", "node", "-e", `
      const [host, path, ca, headers] = process.argv.slice(1);
      require('node:https').get({
        hostname: 'gateway', servername: host, path, ca,
        headers: { ...JSON.parse(headers), host }, signal: AbortSignal.timeout(5000),
      }, (response) => {
        response.resume();
        if (response.statusCode !== 200) throw new Error('Auth methods returned HTTP ' + response.statusCode);
      });
    `, new URL(authOrigin).hostname, path, ca, JSON.stringify(spoofed)], process.env, 10_000);
  });
  assert.ok(other.every((bucket) => !first.includes(bucket)), "Distinct Caddy clients must have separate rate buckets");
  console.log("PASS auth-method limits use distinct Caddy client addresses and ignore client-supplied IP headers");
}

function assertAgentDiscoveryLinks(discovery) {
  const docsUrl = discovery.docs.source.repositoryUrl + "/blob/main/docs/self-hosting.md";
  assert.deepEqual(discovery.links, { websiteUrl: appOrigin + "/", docsUrl });
  assert.equal(discovery.docs.discoveryUrl, apiBase + "/");
  assert.equal(discovery.docs.docsUrl, docsUrl);
}

async function verifyLocalDiscovery(send, requestJson) {
  const discovery = await requestJson(apiBase + "/", { headers: spoofedIngress }, 200);
  assertAgentDiscoveryLinks(discovery);
  const app = await send(discovery.links.websiteUrl, {});
  check(app, 200, "advertised Agent website");
  assert.match(app.bytes.toString(), /<div id="root">/);
  for (const path of ["/openapi.json", "/swagger.json", "/agent/openapi.json", "/agent/swagger.json"]) {
    const sourceDiscovery = await requestJson(apiBase + path, { headers: spoofedIngress }, 200);
    assert.equal(sourceDiscovery.openapiAvailable, false, path);
    assert.equal(sourceDiscovery.discoveryUrl, discovery.docs.discoveryUrl, path);
    assert.equal(sourceDiscovery.websiteUrl, discovery.links.websiteUrl, path);
    assert.equal(sourceDiscovery.docsUrl, discovery.links.docsUrl, path);
  }
  assert.equal(discovery.data.apiBaseUrl, apiBase);
  assert.equal(discovery.data.authBaseUrl, authOrigin);
  assert.equal(discovery.data.authentication.sendCodeUrl, authOrigin + "/api/agent/send-code");
  assert.equal(discovery.data.authentication.verifyCodeUrl, authOrigin + "/api/agent/verify-code");
  assert.equal(discovery.data.surface.accountUrl, apiBase + "/agent/me");
  assert.deepEqual(discovery.data.capabilitiesBeforeLogin, []);
  assert.doesNotMatch(JSON.stringify(discovery), /catalog|review\/demo|unlisted\.invalid/i);

  const { url, authorization } = discovery.data.mcp;
  assert.equal(url, mcpOrigin + "/mcp");
  assert.equal(authorization.authorizationServer, authOrigin);
  assert.equal(authorization.authorizationServerMetadataUrl, authOrigin + "/.well-known/oauth-authorization-server");
  assert.equal(authorization.protectedResourceMetadataUrl, mcpOrigin + mcpMetadataPath + "/mcp");
  const challenge = await send(url, { method: "POST", headers: spoofedIngress });
  check(challenge, 401, "email-mode MCP challenge");
  const metadataUrl = /^Bearer resource_metadata="([^"]+)"$/i.exec(challenge.headers["www-authenticate"] ?? "")?.[1];
  assert.equal(metadataUrl, authorization.protectedResourceMetadataUrl);
  const metadata = await requestJson(metadataUrl, { headers: spoofedIngress }, 200);
  assert.equal(metadata.resource, url);
  assert.deepEqual(metadata.authorization_servers, [authorization.authorizationServer]);
  assert.deepEqual(
    await requestJson(mcpOrigin + mcpMetadataPath, {}, 200), metadata,
  );
  const issuer = await requestJson(authorization.authorizationServerMetadataUrl, { headers: spoofedIngress }, 200);
  assert.equal(issuer.issuer, authOrigin);
  assert.equal(issuer.authorization_endpoint, authOrigin + "/authorize");
  assert.equal(issuer.registration_endpoint, authOrigin + "/register");
  assert.equal(issuer.token_endpoint, authOrigin + "/token");
  console.log("PASS email-mode Agent and OpenAPI discovery advertise the served app and self-host quickstart, and MCP OAuth discovery uses canonical HTTPS URLs");
  return { resource: url, issuer };
}

async function verifyBrowserAuthFact(send) {
  const url = authOrigin + "/api/auth-fact?screen=signin";
  const fact = { method: "POST", headers: authBrowserHeaders, json: { eventName: "auth_method_selected", method: "email" } };
  check(await send(url, fact), 204, "same-origin auth fact");
  const refusals = [
    [{ ...fact, headers: { ...authBrowserHeaders, origin: appOrigin, "sec-fetch-site": "same-site" } }, "same-site auth fact"],
    [{ ...fact, headers: { ...authBrowserHeaders, "content-type": "text/plain" } }, "non-JSON auth fact"],
    [{ ...fact, json: {} }, "invalid auth fact body"],
  ];
  for (const [options, step] of refusals) {
    const response = await send(url, options);
    check(response, 400, step);
    assert.equal(readJson(response, step).code, "INVALID_REQUEST");
  }
  console.log("PASS auth facts require the exact public auth origin and a valid JSON fact");
}

async function verifyOAuth(send, requestJson, { resource, issuer }, signedIn) {
  const redirectUri = "http://127.0.0.1/oauth-callback";
  const { client_id: clientId } = await requestJson(issuer.registration_endpoint, {
    method: "POST",
    json: { redirect_uris: [redirectUri], client_name: "Self-host smoke" },
  }, 201);
  const verifier = randomBytes(32).toString("base64url");
  const consent = {
    client_id: clientId, redirect_uri: redirectUri, state: randomUUID(),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    scope: "flashcards", resource,
  };
  const authorize = issuer.authorization_endpoint + "?" + new URLSearchParams({
    ...consent, response_type: "code", code_challenge_method: "S256",
  });
  const sessionCookie = cookie(signedIn, "session");
  const page = await send(authorize, { headers: { cookie: sessionCookie } });
  check(page, 200, "OAuth consent page");
  assert.match(page.bytes.toString(), /id="approve-btn"/);
  const approve = issuer.authorization_endpoint + "/consent";
  const headers = { ...authBrowserHeaders, cookie: sessionCookie };
  check(await send(approve, {
    method: "POST", headers: { ...headers, "sec-fetch-site": "cross-site" }, json: consent,
  }), 403, "cross-site OAuth consent");
  const { redirect_to: redirectTo } = await requestJson(approve, { method: "POST", headers, json: consent }, 200);
  const callback = new URL(redirectTo);
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("state"), consent.state);
  assert.equal(callback.searchParams.get("iss"), issuer.issuer);
  const code = callback.searchParams.get("code");
  assert.ok(code, "Same-origin consent must issue an authorization code");
  const { access_token: accessToken } = await requestJson(issuer.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    bytes: Buffer.from(new URLSearchParams({
      grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri,
    }).toString()),
  }, 200);
  assert.ok(typeof accessToken === "string" && accessToken.length > 0, "Expected an OAuth access token");
  await verifyMcpDiscovery(send, requestJson, resource, accessToken);
  const result = await mcpToolCount(requestJson, resource, accessToken);
  console.log(`PASS same-origin browser OAuth consent, PKCE and authenticated MCP tools/list (${result} tools)`);
}

async function verifyMcpDiscovery(send, requestJson, resource, token) {
  const mcp = await requestJson(resource, {
    method: "POST",
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    json: {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Self-host smoke", version: "1" } },
    },
  }, 200);
  const serverInfo = mcp.result?.serverInfo;
  assert.equal(serverInfo?.websiteUrl, appOrigin);
  const app = await send(serverInfo.websiteUrl, {});
  check(app, 200, "advertised MCP website");
  assert.match(app.bytes.toString(), /<div id="root">/);
  const iconInfo = serverInfo.icons?.find(({ src }) => src === appOrigin + "/icon.svg");
  assert.equal(iconInfo?.mimeType, "image/svg+xml");
  const icon = await send(iconInfo.src, {});
  check(icon, 200, "advertised MCP icon");
  assert.match(icon.headers["content-type"] ?? "", /^image\/svg\+xml\b/i);
  assert.match(icon.bytes.toString(), /<svg(?:\s|>)/);
  console.log("PASS authenticated MCP initialization advertises the served app and SVG icon");
}

async function mcpToolCount(requestJson, resource, token) {
  const mcp = await requestJson(resource, {
    method: "POST",
    headers: { authorization: "Bearer " + token, accept: "application/json, text/event-stream" },
    json: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  }, 200);
  assert.ok(Array.isArray(mcp.result?.tools) && mcp.result.tools.length > 0, "Expected a nonempty MCP tool list");
  return mcp.result.tools.length;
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

async function verifyGuest(send, signedIn, agentApiKey) {
  const guestPath = apiBase + "/guest-auth/browser/session";
  const browser = { origin: appOrigin };
  const stale = { ...browser, cookie: cookie(signedIn, "session") };
  const { refreshToken, idToken } = readJson(signedIn, "browser sign-in");

  compose(
    ["up", "--no-build", "--no-deps", "--wait", "--wait-timeout", "75", "auth", "backend"],
    { ...process.env, AUTH_IDENTITY_PROVIDER: "none" }, 100_000,
  );
  const discoveryResponse = await send(apiBase + "/agent", { headers: spoofedIngress });
  check(discoveryResponse, 200, "guest-only Agent discovery");
  const discovery = readJson(discoveryResponse, "guest-only Agent discovery");
  assertAgentDiscoveryLinks(discovery);
  const { data, instructions } = discovery;
  assert.equal(data.apiBaseUrl, apiBase);
  assert.equal(data.authBaseUrl, authOrigin);
  assert.deepEqual(data.authentication, { type: "unavailable" });
  assert.deepEqual(data.capabilitiesBeforeLogin, []);
  assert.deepEqual(data.capabilitiesAfterLogin, []);
  assert.deepEqual(data.surface, {});
  assert.equal(data.mcp, null);
  assert.doesNotMatch(JSON.stringify({ data, instructions }), /send-code|verify-code|oauth|catalog|unlisted\.invalid/i);
  for (const [path, options] of [
    [mcpMetadataPath, {}],
    [mcpMetadataPath + "/mcp", {}],
    ["/mcp", { method: "POST" }],
    ["/mcp", { method: "POST", headers: { authorization: "Bearer " + agentApiKey } }],
  ]) {
    const response = await send(mcpOrigin + path, options);
    check(response, 403, `guest-only ${path}`);
    assert.equal(readJson(response, path).code, "MCP_UNAVAILABLE");
    assert.equal(response.headers["www-authenticate"], undefined);
  }
  const agentAccountUrl = apiBase + "/agent/me";
  const anonymousAgent = await send(agentAccountUrl, {});
  check(anonymousAgent, 401, "guest-only anonymous Agent request");
  assert.match(readJson(anonymousAgent, "guest-only anonymous Agent request").error, /sign-in and Agent API keys are unavailable/i);
  const keyedAgent = await send(agentAccountUrl, { headers: { authorization: "ApiKey " + agentApiKey } });
  check(keyedAgent, 401, "guest-only stale Agent key");
  const keyedError = readJson(keyedAgent, "guest-only stale Agent key");
  assert.equal(keyedError.error.code, "AUTH_UNAUTHORIZED");
  assert.match(keyedError.error.message, /sign-in and Agent API keys are unavailable/i);
  assert.match(keyedError.instructions, /sign-in and Agent API keys are unavailable/i);
  console.log("PASS guest-only Agent discovery, direct MCP refusals without challenges, and REST auth guidance");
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
  const guestAgent = await send(agentAccountUrl, { headers: guest });
  check(guestAgent, 403, "Agent request with a guest session");
  const guestAgentError = readJson(guestAgent, "Agent request with a guest session");
  assert.equal(guestAgentError.code, "AGENT_API_KEY_REQUIRED");
  assert.match(guestAgentError.error, /sign-in and Agent API keys are unavailable/i);

  const keyPath = "/agent-api-keys";
  const keyManagementHeaders = { ...guest, "x-csrf-token": session.guestSession.csrfToken };
  for (const [path, options] of [
    [keyPath, {}],
    [keyPath, { method: "POST", json: { label: "Self-host smoke" } }],
    [`${keyPath}/${randomUUID()}/revoke`, { method: "POST" }],
  ]) {
    const step = `guest key management ${options.method ?? "GET"} ${path}`;
    const response = await send(apiBase + path, { ...options, headers: keyManagementHeaders });
    check(response, 403, step);
    const refusal = readJson(response, step);
    assert.equal(refusal.ok, false, step);
    assert.equal(refusal.error.code, "ACCOUNT_SIGN_IN_REQUIRED", step);
    assert.match(refusal.error.message, /sign-in and Agent API keys are unavailable in guest-only mode/i, step);
    assert.equal(refusal.instructions, "Continue as a guest in the app.", step);
  }

  const nativeCreated = await send(apiBase + "/guest-auth/session", {
    method: "POST", json: { platform: "ios", idempotencyKey: randomBytes(32).toString("hex") },
  });
  check(nativeCreated, 200, "native guest creation");
  const nativeSession = readJson(nativeCreated, "native guest creation");
  assert.ok(typeof nativeSession.guestToken === "string" && nativeSession.guestToken.length > 0, "Expected a native guest token");
  const nativeAccount = await send(apiBase + "/me", { headers: { authorization: "Guest " + nativeSession.guestToken } });
  check(nativeAccount, 200, "native guest account");
  const nativeMe = readJson(nativeAccount, "native guest account");
  assert.equal(nativeMe.authTransport, "guest");
  assert.equal(nativeMe.userId, nativeSession.userId);
  assert.equal(nativeMe.selectedWorkspaceId, nativeSession.workspaceId);
  console.log("PASS guest-only rejects stale credentials and refresh, accepts browser and native guests, and refuses key management with guest-only guidance");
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

  await verifyAuthMethodRateLimit(send, ca);
  const localDiscovery = await verifyLocalDiscovery(send, requestJson);
  await verifyBrowserAuthFact(send);

  const sendCodeUrl = authOrigin + "/api/send-code";
  const verifyCodeUrl = authOrigin + "/api/verify-code";
  for (const origin of [authOrigin.replace("https:", "http:"), "https://unlisted.invalid"]) {
    const denied = await send(sendCodeUrl, { method: "POST", headers: { ...authBrowserHeaders, origin }, json: {} });
    check(denied, 403, "untrusted auth origin");
    assert.equal(denied.headers["access-control-allow-origin"], undefined);
  }
  const { response: signedIn, email: browserEmail } = await signIn(
    async (json) => {
      const response = await send(sendCodeUrl, { method: "POST", headers: authBrowserHeaders, json });
      check(response, 200, "send browser OTP");
      assert.equal(response.headers["access-control-allow-origin"], authOrigin);
      return { csrfToken: readJson(response, "send browser OTP").csrfToken, otpCookie: cookie(response, "otp_session") };
    },
    ({ csrfToken, otpCookie }, code) => ({ json: { code, csrfToken }, otpCookie }),
    async ({ json, otpCookie }) => {
      const headers = { ...authBrowserHeaders, cookie: otpCookie };
      const denied = await send(verifyCodeUrl, { method: "POST", headers, json: { ...json, csrfToken: "invalid" } });
      check(denied, 400, "browser OTP with invalid CSRF");
      assert.equal(readJson(denied, "OTP with invalid CSRF").code, "OTP_SESSION_EXPIRED");
      const response = await send(verifyCodeUrl, { method: "POST", headers, json });
      check(response, 200, "verify browser OTP");
      cookie(response, "session");
      cookie(response, "refresh");
      return response;
    },
    "same-auth-origin browser cookie",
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
  await verifyOAuth(send, requestJson, localDiscovery, signedIn);

  const authOptions = (json) => ({
    method: "POST",
    headers: { ...spoofedIngress, origin: appOrigin, "sec-fetch-site": "same-site" },
    json,
  });
  const { response: agent, email: agentEmail } = await signIn(
    (json) => requestJson(authOrigin + "/api/agent/send-code", authOptions(json), 200),
    ({ data }, code) => ({ code, otpSessionToken: data.otpSessionToken, label: "Self-host smoke" }),
    (json) => requestJson(authOrigin + "/api/agent/verify-code", authOptions(json), 200),
    "agent",
  );
  const throttledAddresses = sql(
    `SELECT ip_address FROM auth.otp_send_events WHERE decision = 'sent' AND email IN ('${browserEmail}', '${agentEmail}')`,
  ).split("\n");
  assert.ok(throttledAddresses.length === 2 && throttledAddresses.every((address) =>
    isIP(address) && address !== "192.0.2.4" && address !== "192.0.2.5"), "OTP throttles must see the gateway's direct client IP");
  console.log("PASS browser and agent OTP throttles ignored client-supplied IP headers");

  assert.ok(typeof agent.data.apiKey === "string" && agent.data.apiKey.length > 0, "Agent key is required");
  const toolCount = await mcpToolCount(requestJson, localDiscovery.resource, agent.data.apiKey);
  console.log(`PASS Agent API key MCP tools/list (${toolCount} tools)`);

  await verifyGuest(send, signedIn, agent.data.apiKey);
}

main().catch((error) => {
  console.error(`Self-host smoke failed: ${error.message}`);
  process.exitCode = 1;
});
