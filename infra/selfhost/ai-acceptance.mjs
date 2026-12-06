#!/usr/bin/env node
// Run through ai-acceptance.sh against the synthetic provider and the development mailbox.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { fingerprint, LABEL, SIMULATION_TEXT_PREFIX, SYNTHETIC_CARD_TAG, syntheticCardFront } from "./ai-test-provider.mjs";
import { createTransport, redact, refuseInsecureTls } from "./smoke-transport.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const step = (name) => console.log(`- ${name}`);
const personalKey = (mode) => `sk-nibomo-test-${mode}-${randomUUID()}`;

const redactTestCredentials = (text) => redact(text)
  .replace(/\bLive [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, "Live <redacted>")
  .replace(/\bsk-nibomo-test-[A-Za-z0-9-]+/gu, "<synthetic-key>");

/**
 * Worker records are `console.log({ domain: "chat_worker", ... })`: Node's inspect format (single- or
 * multi-line), or JSON if a log driver re-encodes them. Flat records only; values come back as strings.
 */
export function parseWorkerRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    if (!line.trimStart().startsWith("{\"")) continue;
    try {
      const value = JSON.parse(line);
      if (value?.domain === "chat_worker") records.push(Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)])));
    } catch { /* not JSON */ }
  }
  for (const block of text.matchAll(/\{\s*domain: 'chat_worker',[^{}]*\}/gu)) {
    const record = {};
    for (const field of block[0].matchAll(/(\w+): ('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^,\s}]+)/gu)) {
      const raw = field[2];
      record[field[1]] = /^['"]/u.test(raw) ? raw.slice(1, -1).replace(/\\(.)/gu, "$1") : raw;
    }
    records.push(record);
  }
  return records;
}

/**
 * Complete SSE frames in `buffer` as parsed JSON events, plus the unfinished tail. Comment frames
 * (keepalives) are skipped; an `event:` name that disagrees with the payload type is a contract error.
 */
export function parseSseFrames(buffer) {
  const events = [];
  const frames = buffer.split("\n\n");
  const rest = frames.pop();
  for (const frame of frames) {
    let name = null;
    const data = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event: ")) name = line.slice(7);
      else if (line.startsWith("data: ")) data.push(line.slice(6));
    }
    if (data.length === 0) continue;
    const event = JSON.parse(data.join("\n"));
    if (name !== null && name !== event.type) throw new Error(`SSE event name mismatch: ${name} vs ${event.type}`);
    events.push(event);
  }
  return { events, rest };
}

/** Records written by the newest worker process (after its last `chat_worker_config`). */
export function currentWorkerRecords(records) {
  const start = records.findLastIndex((record) => record.action === "chat_worker_config");
  return start === -1 ? [] : records.slice(start);
}

export function assertProviderRequestKeys(requests, keyClass, keyFp) {
  assert.ok(requests.length > 0 && requests.every((event) => event.keyClass === keyClass && event.keyFp === keyFp),
    `all provider calls for this turn must use ${keyClass} key ${keyFp}: ${JSON.stringify(requests)}`);
}

export function createHarness() {
  const env = (name) => {
    const value = process.env[name] ?? "";
    if (value === "") throw new Error(`${name} is required`);
    return value;
  };
  const funding = env("AI_TEST_FUNDING");
  assert.ok(funding === "operator" || funding === "user-key", "AI_TEST_FUNDING must be operator or user-key");
  const operatorKey = funding === "operator" ? env("AI_TEST_OPERATOR_KEY") : null;
  if (funding === "user-key" && (process.env.AI_TEST_OPERATOR_KEY ?? "") !== "") throw new Error("user-key funding has no operator key");
  const composeEnv = env("AI_TEST_COMPOSE_ENV").split("\n").map((entry) => {
    const equals = entry.indexOf("=");
    assert.ok(equals > 0, "invalid Compose environment entry");
    return [entry.slice(0, equals), entry.slice(equals + 1)];
  });
  const baseDomain = env("AI_TEST_BASE_DOMAIN");
  return {
    compose: env("AI_TEST_COMPOSE").split("\n"),
    dockerEnv: {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? "/nonexistent",
      LANG: process.env.LANG ?? "C.UTF-8",
      TERM: process.env.TERM ?? "dumb",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      DOCKER_HOST: env("AI_TEST_DOCKER_HOST"),
      ...Object.fromEntries(composeEnv),
    },
    funding,
    operatorKey,
    baseDomain,
    emailDomain: env("AI_TEST_EMAIL_DOMAIN"),
    allowWorkerStop: process.env.AI_TEST_ALLOW_WORKER_STOP === "yes",
    gateway: new URL(env("AI_TEST_GATEWAY")),
    mailbox: env("AI_TEST_MAILBOX"),
    authOrigin: `https://auth.${baseDomain}`,
    apiOrigin: `https://api.${baseDomain}`,
    appOrigin: `https://app.${baseDomain}`,
    email: `ai-acceptance-${randomUUID().slice(0, 8)}@${env("AI_TEST_EMAIL_DOMAIN")}`.toLowerCase(),
    usedKeys: operatorKey === null ? [] : [operatorKey],
  };
}

async function run(h) {
  refuseInsecureTls();
  const docker = (args) => execFileSync("docker", args, {
    encoding: "utf8", maxBuffer: 64 << 20, env: h.dockerEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  const dc = (args) => docker(["compose", ...h.compose, ...args]);
  const ca = dc(["exec", "-T", "gateway", "cat", "/data/caddy/pki/authorities/local/root.crt"]);
  const gateway = createTransport({ gateway: h.gateway.href, ca });
  const mailbox = createTransport({ gateway: h.mailbox });
  const uuid = (value) => { assert.match(value, /^[0-9a-f-]{36}$/u); return value; };
  const sql = (query) => dc(["exec", "-T", "postgres", "psql", "-U", "flashcards_owner", "-d", "flashcards",
    "-v", "ON_ERROR_STOP=1", "-Atc", query]).trim();
  const literal = (value) => `'${String(value).replace(/'/gu, "''")}'`;

  const auth = (path, options) => gateway.request(`${h.authOrigin}${path}`, options);
  const api = (path, options) => gateway.request(`${h.apiOrigin}/v1${path}`, options);

  async function signIn() {
    const headers = { origin: h.authOrigin, "sec-fetch-site": "same-origin" };
    const sent = await auth("/api/send-code", { method: "POST", headers, body: { email: h.email } });
    assert.equal(sent.status, 200, sent.text);
    const otpCookie = sent.headers["set-cookie"]?.find((cookie) => cookie.startsWith("otp_session="))?.split(";", 1)[0];
    assert.ok(otpCookie, "auth supplied the browser OTP cookie");
    let code = null;
    for (let attempt = 0; attempt < 30 && code === null; attempt += 1) {
      const list = await mailbox.request(`${h.mailbox}/api/v1/messages?limit=20`);
      assert.equal(list.status, 200, "Mailpit message listing");
      const message = (list.json?.messages ?? []).find((item) =>
        item.To?.some((to) => to.Address?.toLowerCase() === h.email));
      if (message !== undefined) {
        const full = await mailbox.request(`${h.mailbox}/api/v1/message/${message.ID}`);
        assert.equal(full.status, 200, "Mailpit message detail");
        code = /sign-in code is (\d{8})/u.exec(full.json?.Text ?? "")?.[1] ?? null;
        assert.ok(code, "Mailpit message contains a sign-in code");
      }
      if (code === null) await sleep(500);
    }
    assert.ok(code, "sign-in code arrived in the development mailbox");
    const verified = await auth("/api/verify-code", {
      method: "POST", headers: { ...headers, cookie: otpCookie }, body: { code, csrfToken: sent.json.csrfToken },
    });
    assert.equal(verified.status, 200, verified.text);
    assert.ok(typeof verified.json?.idToken === "string" && verified.json.idToken !== "", "sign-in returned an ID token");
    return { authorization: `Bearer ${verified.json.idToken}` };
  }

  const providerEvents = () => dc(["logs", "--no-color", "--no-log-prefix", "ai-test-provider"]).split("\n")
    .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } })
    .filter((event) => event.label === LABEL);
  const providerRequests = () => providerEvents().filter((event) => event.event === "request");
  function assertTurnRequests(before, key) {
    const requests = providerRequests().slice(before);
    const keyClass = key === null ? "operator" : "personal";
    assertProviderRequestKeys(requests, keyClass, fingerprint(key ?? h.operatorKey));
    return requests;
  }
  const workerRecords = () => currentWorkerRecords(parseWorkerRecords(dc(["logs", "--no-color", "--no-log-prefix", "worker"])));
  async function waitFor(what, read, accept, timeoutMs) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}: ${JSON.stringify(value)}`);
      await sleep(500);
    }
  }

  const runRow = (requestId) => {
    const row = sql(`SELECT r.run_id, r.status, s.workspace_id,
        (SELECT count(*) FROM ai.chat_run_dispatches d WHERE d.run_id = r.run_id)
      FROM ai.chat_runs r JOIN ai.chat_sessions s ON s.session_id = r.session_id
      WHERE r.request_id = ${literal(requestId)}`);
    if (row === "") return null;
    const [runId, status, workspaceId, dispatchRows] = row.split("|");
    return { runId, status, workspaceId, dispatchRows: Number(dispatchRows) };
  };
  const dispatchLease = (runId) => {
    const row = sql(`SELECT state, coalesce(lease_owner, ''), attempt_count, lease_token IS NOT NULL
      FROM ai.chat_run_dispatches WHERE run_id = ${literal(uuid(runId))}`);
    if (row === "") return null;
    const [state, owner, attempts, hasToken] = row.split("|");
    return { state, owner, attempts: Number(attempts), hasToken: hasToken === "t" };
  };
  const terminal = (row) => row !== null && ["completed", "cancelled", "failed", "interrupted"].includes(row.status);

  async function postTurn(bearer, key, text) {
    const fresh = await api("/chat/new", { method: "POST", headers: bearer, body: {} });
    assert.equal(fresh.status, 200, fresh.text);
    const sessionId = uuid(fresh.json.sessionId);
    const clientRequestId = randomUUID();
    if (key !== null) h.usedKeys.push(key);
    const posted = await api("/chat", {
      method: "POST",
      headers: { ...bearer, ...(key === null ? {} : { "x-openai-api-key": key }) },
      body: { sessionId, clientRequestId, content: [{ type: "text", text }], timezone: "UTC" },
    });
    return { sessionId, clientRequestId, posted };
  }
  function liveEnvelope(posted, runId) {
    const active = posted.json?.activeRun;
    assert.equal(active?.runId, runId, `POST /chat names the active run: ${posted.text}`);
    const stream = active.live?.stream;
    assert.ok(stream?.url === `${h.apiOrigin}/v1/chat/live`, "live URL is this deployment's API host");
    assert.ok(/^Live [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(stream.authorization), "run-scoped Live token");
    const ttl = stream.expiresAt - Date.now();
    assert.ok(ttl > 0 && ttl <= 10 * 60_000 + 5_000, `live token expires within 10 minutes (${ttl} ms)`);
    return { url: stream.url, authorization: stream.authorization, cursor: active.live.cursor ?? null };
  }

  function attachLive(turn, { authorization = turn.live.authorization, afterCursor = turn.live.cursor,
    origin = h.appOrigin, timeoutMs = 120_000 } = {}) {
    const url = new URL(turn.live.url);
    url.searchParams.set("sessionId", turn.sessionId);
    url.searchParams.set("runId", turn.runId);
    if (afterCursor !== null) url.searchParams.set("afterCursor", afterCursor);
    const events = [];
    const opened = Promise.withResolvers();
    const done = new Promise((resolve, reject) => {
      let response = null;
      const req = https.request({
        hostname: h.gateway.hostname,
        port: h.gateway.port || 443,
        servername: url.hostname,
        ca,
        rejectUnauthorized: true,
        agent: false,
        path: url.pathname + url.search,
        headers: {
          host: url.host,
          accept: "text/event-stream",
          "x-client-platform": "web",
          ...(authorization === null ? {} : { authorization }),
          ...(origin === null ? {} : { origin }),
        },
      }, (res) => {
        response = res;
        opened.resolve(res.statusCode);
        const result = (ended) => ({ status: res.statusCode, headers: res.headers, events, ended, text });
        let text = "";
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (res.statusCode !== 200) { text += chunk; return; }
          try {
            const parsed = parseSseFrames(buffer + chunk);
            buffer = parsed.rest;
            events.push(...parsed.events);
          } catch (error) { clearTimeout(timer); reject(error); req.destroy(); return; }
          if (events.some((event) => event.type === "run_terminal")) { clearTimeout(timer); resolve(result("terminal")); req.destroy(); }
        });
        res.on("end", () => { clearTimeout(timer); resolve(result("eof")); });
        res.on("error", () => { clearTimeout(timer); resolve(result("reset")); });
        res.on("aborted", () => { clearTimeout(timer); resolve(result("reset")); });
      });
      req.on("error", (error) => {
        clearTimeout(timer);
        opened.resolve(null);
        if (response === null) reject(error);
      });
      const timer = setTimeout(() => {
        opened.resolve(null);
        resolve({ status: response?.statusCode ?? null, headers: response?.headers ?? {}, events, ended: "timeout", text: "" });
        req.destroy();
      }, timeoutMs);
      req.end();
    });
    return { done, opened: Promise.race([opened.promise, done.then((result) => result.status, () => null)]) };
  }
  const terminalOf = (result) => result.events.find((event) => event.type === "run_terminal");

  async function acceptedTurn(bearer, key, text) {
    const turn = await postTurn(bearer, key, text);
    assert.equal(turn.posted.status, 200, turn.posted.text);
    assert.equal(turn.posted.json?.accepted, true, "turn was accepted");
    return turn;
  }

  async function startTurn(bearer, key, text) {
    const turn = await acceptedTurn(bearer, key, text);
    const row = await waitFor("run row", () => runRow(turn.clientRequestId), (value) => value !== null, 10_000);
    const runId = uuid(row.runId);
    return { ...turn, runId, live: liveEnvelope(turn.posted, runId) };
  }

  const serviceState = (service) => {
    const id = dc(["ps", "-a", "-q", service]).trim();
    assert.ok(id !== "", `${service} container exists`);
    const [status, exitCode] = docker(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", id]).trim().split(" ");
    return { status, exitCode: Number(exitCode) };
  };
  async function startWorker() {
    dc(["start", "worker"]);
    await waitFor("worker healthy", () => dc(["ps", "--format", "{{.Health}}", "worker"]).trim(),
      (health) => health === "healthy", 120_000);
  }
  async function assertReplyStored(bearer, { sessionId, nonce }) {
    const chat = await api(`/chat?sessionId=${sessionId}`, { headers: bearer });
    assert.equal(chat.status, 200, chat.text);
    const reply = `${SIMULATION_TEXT_PREFIX} Simulated card ${nonce}: the sql_execute tool reported success.`;
    assert.ok(chat.json?.conversation?.messages.some((message) => message.role === "assistant"
      && message.content.some((part) => part.type === "text" && part.text.includes(reply))), "chat history contains the labeled assistant reply");
  }

  async function simulatedCardTurn(bearer, key, retry) {
    const nonce = randomBytes(8).toString("hex");
    const before = providerRequests().length;
    const turn = await startTurn(bearer, key,
      `AI acceptance SIMULATION (synthetic provider, not a real model). [nibomo-synthetic-card${retry ? "-retry" : ""}:${nonce}]`);
    const attached = attachLive(turn);
    assert.equal(await attached.opened, 200, "client attached before the simulation was released");
    assert.ok(["queued", "running"].includes(runRow(turn.clientRequestId)?.status),
      "the run is still active with a live client attached");
    dc(["exec", "-T", "ai-test-provider", "node", "-e", `
      fetch("http://127.0.0.1:8080/__test/release/" + process.argv[1], { method: "POST", signal: AbortSignal.timeout(5_000) })
        .then((response) => { if (response.status !== 204) throw new Error("release returned " + response.status); });
    `, nonce]);
    const live = await attached.done;
    assert.equal(live.status, 200, `live attach: ${live.text}`);
    assert.equal(live.headers["content-type"], "text/event-stream");
    assert.equal(live.headers["access-control-allow-origin"], h.appOrigin, "live CORS answers the app origin");
    assert.equal(live.ended, "terminal", `live stream ended with run_terminal: ${JSON.stringify(live.events.map((e) => e.type))}`);
    assert.equal(terminalOf(live).outcome, "completed");
    assert.ok(live.events.every((event) => event.sessionId === turn.sessionId && event.runId === turn.runId), "every event scoped to this run");
    const streamedReply = live.events.filter((event) => event.type === "assistant_delta").map((event) => event.text).join("");
    assert.ok(streamedReply.includes(SIMULATION_TEXT_PREFIX), "the labeled simulation reply arrived as live assistant text");
    const row = await waitFor("simulated run terminal", () => runRow(turn.clientRequestId), terminal, 90_000);
    assert.equal(row.status, "completed", `simulated turn completed: ${JSON.stringify(row)}`);
    await waitFor("simulation dispatch settled", () => runRow(turn.clientRequestId).dispatchRows, (count) => count === 0, 30_000);

    const front = syntheticCardFront(nonce);
    const stored = sql(`SELECT count(*), coalesce(bool_and(${literal(SYNTHETIC_CARD_TAG)} = ANY(tags)), false)
      FROM content.cards WHERE workspace_id = ${literal(uuid(row.workspaceId))} AND front_text = ${literal(front)} AND deleted_at IS NULL`);
    assert.equal(stored, "1|t", "exactly one synthetic card saved in the session workspace (no duplicate on retry)");
    const listed = await api(`/workspaces/${row.workspaceId}/cards/query`, { method: "POST", headers: bearer, body: { limit: 10, searchText: nonce } });
    assert.equal(listed.status, 200, listed.text);
    assert.ok((listed.json?.cards ?? []).some((card) => card.frontText === front), "card visible through the cards API");
    const reply = { sessionId: turn.sessionId, nonce };
    await assertReplyStored(bearer, reply);

    const requests = assertTurnRequests(before, key);
    if (key === null) {
      assert.ok(requests.some((event) => !event.stream && event.simulation === nonce),
        "the operator simulation requested follow-up suggestions with the operator key");
    }
    const streams = requests.filter((event) => event.stream);
    assert.equal(streams.length, retry ? 3 : 2, `model calls: ${JSON.stringify(streams)}`);
    assert.ok(streams.every((event) => event.simulation === nonce), "every stream belongs to the simulation");
    const steps = providerEvents().filter((event) => event.event === "simulated" && event.nonce === nonce).map((event) => event.step);
    assert.deepEqual(steps, retry ? ["overloaded", "tool_call", "final_text"] : ["tool_call", "final_text"]);
    return reply;
  }

  const operatorMode = h.funding === "operator";
  const workerConfig = () => workerRecords().find((record) => record.action === "chat_worker_config");
  const assertWorkerLease = (runId, owner) => {
    assert.ok(owner, "worker logged its lease owner ID");
    assert.deepEqual(dispatchLease(runId), { state: "leased", owner, attempts: 1, hasToken: true });
  };

  async function startStalledTurn(bearer, key) {
    const before = providerRequests().length;
    const nonce = randomBytes(8).toString("hex");
    const turn = await startTurn(bearer, key, `AI acceptance stalled turn [nibomo-synthetic-stall:${nonce}]`);
    const matchesTurn = key === null ? (event) => event.stall === nonce
      : (event) => event.keyFp === fingerprint(key);
    await waitFor("stalled provider request", providerRequests, (events) => events.some(matchesTurn), 90_000);
    return { turn, matchesTurn, before };
  }

  async function stopTurn(bearer, turn, attached) {
    assert.equal(await attached.opened, 200, "client attached to live chat");
    const stopped = await api("/chat/stop", { method: "POST", headers: bearer, body: { sessionId: turn.sessionId, runId: turn.runId } });
    assert.equal(stopped.status, 200, stopped.text);
    const live = await attached.done;
    assert.equal(live.ended, "terminal", "stop produced a live terminal event");
    assert.equal(terminalOf(live).outcome, "stopped");
    const row = await waitFor("cancelled run", () => runRow(turn.clientRequestId), terminal, 60_000);
    assert.equal(row.status, "cancelled");
  }

  console.log(`AI acceptance (${h.funding} funding) with the ${LABEL}`);
  const services = operatorMode ? ["backend", "worker"] : ["backend"];
  if (operatorMode) {
    assert.equal(workerConfig()?.aiFunding, "operator", "worker is configured for shared funding");
  }
  assert.ok(providerEvents().some((event) => event.event === "listening" && event.funding === h.funding), "synthetic provider is listening");
  for (const service of services) {
    dc(["exec", "-T", service, "sh", "-c", 'test "$OPENAI_BASE_URL" = http://ai-test-provider:8080/v1']);
  }

  const bearer = await signIn();
  const workspace = await api("/workspaces", { method: "POST", headers: bearer, body: { name: "Synthetic AI acceptance" } });
  assert.equal(workspace.status, 201, workspace.text);
  const retainedReplies = [];
  if (operatorMode) {
    step("operator key rejected with a synthetic 401 and the dispatch settles");
    const before = providerRequests().length;
    const turn = await acceptedTurn(bearer, null, "AI acceptance operator-key failure.");
    const row = await waitFor("operator run terminal", () => runRow(turn.clientRequestId), terminal, 90_000);
    assert.equal(row.status, "failed");
    await waitFor("operator dispatch settled", () => runRow(turn.clientRequestId).dispatchRows, (count) => count === 0, 30_000);
    assert.equal(assertTurnRequests(before, null).filter((event) => event.stream).length, 1);

    step("operator-funded simulation saves a card and delivers a labeled live reply");
    retainedReplies.push(await simulatedCardTurn(bearer, null, false));
  } else {
    step("BYOK-only rejects a keyless turn before creating a run or calling the provider");
    const before = providerRequests().length;
    const turn = await postTurn(bearer, null, "AI acceptance keyless turn.");
    assert.equal(turn.posted.status, 400, turn.posted.text);
    assert.equal(turn.posted.json?.code, "OPENAI_API_KEY_REQUIRED_STANDALONE", turn.posted.text);
    assert.equal(runRow(turn.clientRequestId), null, "refused turn has no run");
    assert.equal(providerRequests().length, before, "refused turn has no provider request");
  }

  step("personal-key simulation saves a card using only the supplied key");
  retainedReplies.push(await simulatedCardTurn(bearer, personalKey("script"), false));

  step("stream overload retries once and saves one card");
  await simulatedCardTurn(bearer, personalKey("script"), true);

  step("personal-key 401 fails in the backend without shared-key fallback");
  {
    const before = providerRequests().length;
    const key = personalKey("fail401");
    const turn = await acceptedTurn(bearer, key, "AI acceptance personal-key failure.");
    const row = await waitFor("personal run terminal", () => runRow(turn.clientRequestId), terminal, 90_000);
    assert.equal(row.status, "failed");
    assert.equal(row.dispatchRows, 0);
    assert.deepEqual(assertTurnRequests(before, key).map((event) => event.stream), [true]);
  }

  step("personal-key cancellation stops the live stream and aborts the provider request");
  {
    const key = personalKey("hang");
    const { turn, matchesTurn, before } = await startStalledTurn(bearer, key);
    assert.equal(runRow(turn.clientRequestId).status, "running");
    assert.equal(dispatchLease(turn.runId), null, "personal-key turns run without a durable dispatch");

    const anonymous = await attachLive(turn, { authorization: null, timeoutMs: 15_000 }).done;
    assert.equal(anonymous.status, 401, "live stream requires authorization");
    assert.equal(anonymous.events.length, 0);
    const foreign = await attachLive(turn, { origin: "https://unlisted.invalid", timeoutMs: 3_000 }).done;
    assert.equal(foreign.headers?.["access-control-allow-origin"], undefined, "live CORS omits an unlisted origin");

    await stopTurn(bearer, turn, attachLive(turn));
    await waitFor("cancel aborted the provider request", providerEvents, (events) =>
      events.some((event) => event.event === "client_closed" && matchesTurn(event)), 30_000);
    assert.equal(dispatchLease(turn.runId), null);
    assert.deepEqual(assertTurnRequests(before, key).map((event) => event.stream), [true]);
  }

  if (h.allowWorkerStop) {
    step("backend restart drops the live stream and preserves completed replies");
    const key = operatorMode ? null : personalKey("hang");
    const { turn, matchesTurn, before } = await startStalledTurn(bearer, key);
    if (operatorMode) assertWorkerLease(turn.runId, workerConfig()?.workerId);
    else assert.equal(dispatchLease(turn.runId), null);
    const first = attachLive(turn, { timeoutMs: 60_000 });
    assert.equal(await first.opened, 200, "client attached to live chat before the restart");
    dc(["kill", "-s", "SIGKILL", "backend"]);
    try {
      const dropped = await first.done;
      assert.ok(dropped.ended === "eof" || dropped.ended === "reset", "client saw the connection end");
    } finally {
      dc(["start", "backend"]);
    }
    await waitFor("backend healthy", () => dc(["ps", "--format", "{{.Health}}", "backend"]).trim(), (health) => health === "healthy", 120_000);

    if (operatorMode) {
      assert.equal(runRow(turn.clientRequestId).status, "running", "the worker-owned run survived the backend restart");
      await stopTurn(bearer, turn, attachLive(turn));
      await waitFor("dispatch settled after stop", () => runRow(turn.clientRequestId).dispatchRows, (count) => count === 0, 30_000);
    } else {
      const row = await waitFor("stale personal-key run recovered on reconnect", async () => {
        const chat = await api(`/chat?sessionId=${turn.sessionId}`, { headers: bearer });
        assert.equal(chat.status, 200, chat.text);
        return runRow(turn.clientRequestId);
      }, terminal, 90_000);
      assert.equal(row.status, "interrupted");
      const live = await attachLive(turn, { timeoutMs: 30_000 }).done;
      assert.equal(live.ended, "terminal");
      assert.equal(terminalOf(live).outcome, "error");
      assert.equal(dispatchLease(turn.runId), null);
      await waitFor("restart closed the stalled provider request", providerEvents, (events) =>
        events.some((event) => event.event === "client_closed" && matchesTurn(event)), 30_000);
    }
    const streams = assertTurnRequests(before, key).filter((event) => event.stream);
    assert.equal(streams.length, 1, "the stalled turn was not replayed");
    assert.ok(matchesTurn(streams[0]), "the stream belongs to the stalled turn");
    for (const reply of retainedReplies) await assertReplyStored(bearer, reply);
  }

  if (operatorMode && h.allowWorkerStop) {
    step("stopping the worker queues only shared-key work, which resumes when the worker restarts");
    dc(["stop", "worker"]);
    let before = providerRequests().length;
    let turn;
    try {
      turn = await startTurn(bearer, null, "AI acceptance queued operator-key failure.");
      assert.equal(runRow(turn.clientRequestId).status, "queued");
      assert.deepEqual(dispatchLease(turn.runId), { state: "pending", owner: "", attempts: 0, hasToken: false });
      assert.equal(providerRequests().length, before, "the queued turn made no provider request");
      const key = personalKey("script");
      await simulatedCardTurn(bearer, key, false);
      assert.equal(runRow(turn.clientRequestId).status, "queued");
      before += assertTurnRequests(before, key).length;
    } finally {
      await startWorker();
    }
    const row = await waitFor("queued run terminal after restart", () => runRow(turn.clientRequestId), terminal, 90_000);
    assert.equal(row.status, "failed");
    await waitFor("queued dispatch settled", () => runRow(turn.clientRequestId).dispatchRows, (count) => count === 0, 30_000);
    assert.equal(assertTurnRequests(before, null).filter((event) => event.stream).length, 1);

    for (const signal of ["SIGTERM", "SIGKILL"]) {
      step(`worker ${signal} interrupts its stalled run after restart without replay`);
      const ownerBefore = workerConfig()?.workerId;
      const { turn, matchesTurn, before } = await startStalledTurn(bearer, null);
      assertWorkerLease(turn.runId, ownerBefore);
      if (signal === "SIGTERM") dc(["stop", "worker"]);
      else dc(["kill", "-s", "SIGKILL", "worker"]);
      try {
        const state = serviceState("worker");
        if (signal === "SIGTERM") {
          assert.equal(state.exitCode, 1, "worker exited after its shutdown grace with an in-flight turn");
        }
        assert.equal(state.status, "exited");
        assert.equal(runRow(turn.clientRequestId).status, "running");
        assert.equal(dispatchLease(turn.runId)?.owner, ownerBefore, "the abandoned dispatch retains the old lease before recovery");
      } finally {
        await startWorker();
      }
      const ownerAfter = workerConfig()?.workerId;
      assert.ok(ownerAfter && ownerAfter !== ownerBefore, "restarted worker has a new lease owner ID");
      const row = await waitFor("abandoned run interrupted", () => runRow(turn.clientRequestId), terminal, 180_000);
      assert.equal(row.status, "interrupted");
      const live = await attachLive(turn, { timeoutMs: 30_000 }).done;
      assert.equal(live.ended, "terminal");
      assert.equal(terminalOf(live).outcome, "error");
      await waitFor("recovery settled the dispatch", () => runRow(turn.clientRequestId).dispatchRows, (count) => count === 0, 30_000);
      await waitFor("new owner logged recovery", () => workerRecords(), (records) => records.some((record) =>
        record.action === "chat_worker_dispatch_recovered" && record.runId === turn.runId
        && record.runStatus === "interrupted"), 30_000);
      const streams = assertTurnRequests(before, null).filter((event) => event.stream);
      assert.equal(streams.length, 1, "the abandoned run was not replayed");
      assert.ok(matchesTurn(streams[0]), "the stream belongs to the abandoned run");
    }
  }

  step("synthetic keys are absent from application logs and persisted data");
  const logs = dc(["logs", "--no-color", ...services, "ai-test-provider"]);
  const dump = dc(["exec", "-T", "postgres", "pg_dump", "-U", "flashcards_owner", "-d", "flashcards", "--data-only"]);
  for (const key of h.usedKeys) {
    assert.equal(logs.includes(key), false, "synthetic key leaked into logs");
    assert.equal(dump.includes(key), false, "synthetic key leaked into persisted data");
  }
  if (!operatorMode) {
    assert.equal(providerRequests().filter((event) => event.keyClass === "operator").length, 0, "BYOK-only sent no operator key");
  }
  const restartCoverage = h.allowWorkerStop ? "restart checks passed" : "restart checks skipped";
  console.log(`AI ACCEPTANCE PASS (${h.funding} funding, ${restartCoverage})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  Promise.resolve().then(() => run(createHarness())).catch((error) => {
    console.error(`AI ACCEPTANCE FAIL: ${redactTestCredentials(error instanceof Error ? error.message : error)}`);
    process.exit(1);
  });
}
