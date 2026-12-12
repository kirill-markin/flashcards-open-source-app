// Pure checks of the synthetic provider on a loopback port: refusals, key classes, the labeled scripted
// card turn, the overload-then-retry script and key hygiene. No Docker, no network beyond 127.0.0.1.
//   node --test infra/selfhost/ai-test-provider.test.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { after, before, test } from "node:test";
import { assertProviderRequestKeys } from "./ai-acceptance.mjs";
import {
  createProviderServer, findImageMarker, findMarker, fingerprint, LABEL, readProviderConfig, sha256, SIMULATION_TEXT_PREFIX, syntheticCallId,
  syntheticCardFront, syntheticPng,
} from "./ai-test-provider.mjs";

const operatorKey = `sk-nibomo-test-operator-${randomUUID()}`;
const scriptKey = `sk-nibomo-test-script-${randomUUID()}`;
const fixtureProject = "nibomo-ai-fixture-0123456789abcdef01234567";
const logged = [];
const scriptedRequests = new EventEmitter();
const servers = {};

async function listen(env) {
  const server = createProviderServer(readProviderConfig({ AI_TEST_PROJECT: fixtureProject, AI_TEST_PORT: "0", ...env }),
    (record) => {
      logged.push(JSON.stringify({ label: LABEL, ...record }));
      if (record.event === "request" && record.stream && record.simulation !== null) {
        scriptedRequests.emit(record.simulation);
      }
    });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}
before(async () => {
  servers.operator = await listen({ AI_TEST_FUNDING: "operator", AI_TEST_OPERATOR_KEY_SHA256: sha256(operatorKey) });
  servers.userKey = await listen({ AI_TEST_FUNDING: "user-key", AI_TEST_OPERATOR_KEY_SHA256: "none" });
});
after(() => { for (const { server } of Object.values(servers)) { server.destroyHeld(); server.close(); } });

const userTurn = (text, extra = []) => ({
  model: "gpt-test", stream: true,
  input: [{ role: "system", type: "message", content: "system [nibomo-synthetic-card:ffffffffffffffff]" },
    { role: "user", type: "message", content: [{ type: "input_text", text }] }, ...extra],
});
async function post(base, key, body) {
  const res = await fetch(`${base}/v1/responses`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
  const text = await res.text();
  const frames = res.headers.get("content-type") === "text/event-stream"
    ? text.trim().split("\n\n").map((frame) => {
      const [, event] = /^event: (.+)$/mu.exec(frame);
      const [, data] = /^data: (.+)$/mu.exec(frame);
      return { event, data: JSON.parse(data) };
    })
    : null;
  return { status: res.status, text, frames };
}

async function release(base, nonce) {
  const res = await fetch(`${base}/__test/release/${nonce}`, { method: "POST", signal: AbortSignal.timeout(5_000) });
  assert.equal(res.status, 204);
}

test("refuses standard projects, unknown funding and incoherent operator key settings", () => {
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: "nibomo", AI_TEST_FUNDING: "user-key" }), /test projects only/u);
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: "nibomo-selfhost", AI_TEST_FUNDING: "user-key" }), /test projects only/u);
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: "", AI_TEST_FUNDING: "user-key" }), /test projects only/u);
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: "other-project", AI_TEST_FUNDING: "user-key" }), /test projects only/u);
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: fixtureProject, AI_TEST_FUNDING: "byok" }), /operator or user-key/u);
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: fixtureProject, AI_TEST_FUNDING: "operator" }), /64 hex/u);
  assert.throws(() => readProviderConfig({ AI_TEST_PROJECT: fixtureProject, AI_TEST_FUNDING: "user-key", AI_TEST_OPERATOR_KEY_SHA256: sha256(operatorKey) }), /must be none/u);
});

test("the operator turn oracle checks non-streaming requests against the instance fingerprint", async () => {
  const { base } = servers.operator;
  const before = logged.length;
  const requests = () => logged.slice(before).map(JSON.parse).filter((event) => event.event === "request");
  const nonStream = { ...userTurn("follow-up [nibomo-synthetic-card:0123abcd]"), stream: false };
  await post(base, operatorKey, userTurn("streaming request"));
  await post(base, operatorKey, nonStream);
  assert.deepEqual(requests().map((event) => event.stream), [true, false]);
  assertProviderRequestKeys(requests(), "operator", fingerprint(operatorKey));

  await post(base, `sk-nibomo-test-operator-${randomUUID()}`, nonStream);
  assert.throws(() => assertProviderRequestKeys(requests(), "operator", fingerprint(operatorKey)), /all provider calls/u);
});

test("marker counts only in the newest user message", () => {
  assert.equal(findMarker(userTurn("plain turn")), null);
  assert.deepEqual(findMarker(userTurn("go [nibomo-synthetic-card-retry:0123abcd]")), { nonce: "0123abcd", retry: true });
  const older = userTurn("new turn");
  older.input.splice(1, 0, { role: "user", type: "message", content: "[nibomo-synthetic-card:0123abcd]" });
  assert.equal(findMarker(older), null);
});

test("errors stay errors: no marker, unknown key, fail500, operator-shaped key under user-key funding", async () => {
  const { base } = servers.operator;
  assert.equal((await post(base, operatorKey, userTurn("plain turn"))).status, 401);
  assert.equal((await post(base, `sk-proj-${randomUUID()}`, userTurn("x [nibomo-synthetic-card:0123abcd]"))).status, 401);
  assert.equal((await post(base, `sk-nibomo-test-operator-${randomUUID()}`, userTurn("x [nibomo-synthetic-card:0123abcd]"))).status, 401,
    "only the instance operator key may run the script");
  assert.equal((await post(base, `sk-nibomo-test-fail500-${randomUUID()}`, userTurn("x"))).status, 500);
  assert.equal((await post(base, scriptKey, userTurn("plain turn"))).status, 401);
  const nonStream = await post(base, operatorKey, { ...userTurn("x [nibomo-synthetic-card:0123abcd]"), stream: false });
  assert.equal(nonStream.status, 400);
  assert.match(nonStream.text, /synthetic_stream_only/u);
  const suggestion = JSON.parse(logged.at(-1));
  assert.deepEqual([suggestion.stream, suggestion.simulation, suggestion.keyFp], [false, "0123abcd", fingerprint(operatorKey)]);
  const userKeyServer = servers.userKey.base;
  const refused = await post(userKeyServer, operatorKey, userTurn("x [nibomo-synthetic-card:0123abcd]"));
  assert.equal(refused.status, 401);
  assert.ok(logged.some((line) => line.includes('"keyClass":"operator"') && line.includes('"instanceKey":false')));
});

for (const [name, key] of [["operator-funded", operatorKey], ["personal key", scriptKey]]) {
  test(`${name} scripted card turn: sql_execute call, then labeled final text after the tool output`, async () => {
    const nonce = randomUUID().replaceAll("-", "").slice(0, 16);
    const { base } = servers.operator;
    const requested = once(scriptedRequests, nonce, { signal: AbortSignal.timeout(5_000) });
    const pending = post(base, key, userTurn(`go [nibomo-synthetic-card:${nonce}]`));
    await requested;
    assert.ok(!logged.map(JSON.parse).some((record) => record.event === "simulated" && record.nonce === nonce));
    await release(base, nonce);
    const first = await pending;
    assert.equal(first.status, 200);
    const types = first.frames.map((frame) => frame.event);
    assert.deepEqual(types, ["response.created", "response.output_item.added", "response.function_call_arguments.delta",
      "response.function_call_arguments.done", "response.output_item.done", "response.completed"]);
    const completed = first.frames.at(-1).data.response;
    assert.equal(completed.status, "completed");
    assert.equal(completed.metadata.simulation, LABEL);
    const [call] = completed.output;
    assert.deepEqual([call.type, call.name, call.call_id], ["function_call", "sql_execute", syntheticCallId(nonce)]);
    const sql = JSON.parse(call.arguments).sql;
    assert.ok(sql.startsWith("INSERT INTO cards (front_text, back_text, tags) VALUES (") && sql.includes(syntheticCardFront(nonce)));

    const output = { type: "function_call_output", call_id: call.call_id, output: JSON.stringify({ ok: true, tool: "sql_execute", data: {} }) };
    const second = await post(servers.operator.base, key, userTurn(`go [nibomo-synthetic-card:${nonce}]`,
      [{ type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments }, output]));
    const final = second.frames.at(-1).data.response;
    assert.equal(final.status, "completed");
    assert.equal(final.output[0].type, "message");
    assert.ok(final.output[0].content[0].text.startsWith(SIMULATION_TEXT_PREFIX));
    assert.match(final.output[0].content[0].text, /reported success/u);
    assert.ok(second.frames.some((frame) => frame.event === "response.output_text.delta"));
  });
}

test("retry marker: first call is a synthetic server_is_overloaded stream error, the next runs the script", async () => {
  const nonce = "abcdef0123456789";
  await release(servers.operator.base, nonce);
  const first = await post(servers.operator.base, scriptKey, userTurn(`go [nibomo-synthetic-card-retry:${nonce}]`));
  assert.equal(first.status, 200);
  assert.deepEqual(first.frames.map((frame) => frame.event), ["error"]);
  assert.equal(first.frames[0].data.error.code, "server_is_overloaded");
  const second = await post(servers.operator.base, scriptKey, userTurn(`go [nibomo-synthetic-card-retry:${nonce}]`));
  assert.equal(second.frames.at(-1).data.response.output[0].name, "sql_execute");
});

async function postImage(base, key, body) {
  const res = await fetch(`${base}/v1/images/generations`, {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, requestId: res.headers.get("x-request-id"), label: res.headers.get("x-synthetic-provider") };
}
const imageBody = (prompt, extra = {}) => ({ model: "gpt-image-2", prompt, n: 1, size: "1024x1024", quality: "low", output_format: "jpeg", ...extra });

test("synthetic PNG: valid signature and IHDR, deterministic per seed, distinct across seeds", () => {
  const png = syntheticPng("0123abcd");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.toString("ascii", 12, 16), "IHDR");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]], [32, 32, 8, 2]);
  assert.equal(png.toString("ascii", png.length - 8, png.length - 4), "IEND");
  assert.deepEqual(syntheticPng("0123abcd"), png);
  assert.notDeepEqual(syntheticPng("0123abce"), png);
  assert.ok(png.length < 4096, "tiny");
});

test("image marker counts only in a string prompt", () => {
  assert.equal(findImageMarker({ prompt: "draw [nibomo-synthetic-image:0123abcd] now" }), "0123abcd");
  assert.equal(findImageMarker({ prompt: "draw [nibomo-synthetic-image:0123] now" }), null);
  assert.equal(findImageMarker({ prompt: ["[nibomo-synthetic-image:0123abcd]"] }), null);
  assert.equal(findImageMarker(null), null);
});

test("images/generations: only the instance operator key with a marked single image gets a labeled PNG", async () => {
  const { base } = servers.operator;
  const nonce = randomUUID().replaceAll("-", "").slice(0, 16);
  const ok = await postImage(base, operatorKey, imageBody(`Flat illustration [nibomo-synthetic-image:${nonce}]`));
  assert.equal(ok.status, 200);
  assert.equal(ok.label, LABEL);
  assert.equal(ok.requestId, `req_synthetic_${nonce}`);
  assert.equal(ok.json.data.length, 1);
  assert.deepEqual(Buffer.from(ok.json.data[0].b64_json, "base64"), syntheticPng(nonce));
  assert.ok(ok.json.data[0].revised_prompt.startsWith(SIMULATION_TEXT_PREFIX));
  assert.deepEqual([ok.json.usage.input_tokens, ok.json.usage.output_tokens], [1, 1]);

  const marked = imageBody(`x [nibomo-synthetic-image:${nonce}]`);
  assert.equal((await postImage(base, operatorKey, imageBody("unmarked prompt"))).status, 400);
  assert.equal((await postImage(base, operatorKey, { ...marked, n: 2 })).status, 400);
  assert.equal((await postImage(base, operatorKey, { ...marked, stream: true })).status, 400);
  assert.equal((await postImage(base, scriptKey, marked)).status, 401, "a personal key never funds a queued image");
  assert.equal((await postImage(base, `sk-nibomo-test-operator-${randomUUID()}`, marked)).status, 401);
  assert.equal((await postImage(base, `sk-proj-${randomUUID()}`, marked)).status, 401);
  assert.equal((await postImage(servers.userKey.base, operatorKey, marked)).status, 401, "user-key funding has no operator image");
  const served = logged.map((line) => JSON.parse(line)).filter((record) => record.step === "image" && record.nonce === nonce);
  assert.equal(served.length, 1, "one simulated image for the nonce");
  assert.equal(served[0].imageSha256, sha256(syntheticPng(nonce)), "the log carries the hash of the exact bytes served");
});

test("hang is held until the client aborts, and no key ever appears in the provider log", async () => {
  const hangKey = `sk-nibomo-test-hang-${randomUUID()}`;
  const stall = "fedcba0123456789";
  for (const [base, key, body, keyClass] of [
    [servers.userKey.base, hangKey, userTurn("stall with personal key"), "personal"],
    [servers.operator.base, operatorKey, userTurn(`stall [nibomo-synthetic-stall:${stall}]`), "operator"],
  ]) {
    const start = logged.length;
    const controller = new AbortController();
    const pending = fetch(`${base}/v1/responses`, {
      method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: controller.signal,
    }).catch((error) => error);
    await new Promise((done) => setTimeout(done, 200));
    controller.abort();
    assert.equal((await pending).name, "AbortError");
    await new Promise((done) => setTimeout(done, 200));
    const records = logged.slice(start).map((line) => JSON.parse(line));
    assert.ok(records.some((record) => record.event === "client_closed" && record.keyClass === keyClass
      && record.stall === (keyClass === "operator" ? stall : null)));
  }
  const all = logged.join("\n");
  for (const key of [operatorKey, scriptKey, hangKey]) assert.equal(all.includes(key), false);
});
