// SYNTHETIC TEST PROVIDER for compose.ai-test.yml only. Every answer it gives is a labeled SIMULATION:
// it never forwards anything, holds no real key, and no run it serves is a real generation.
//
// The bearer key picks the behaviour:
// - personal keys sk-nibomo-test-<fail401|fail500|hang|script>-<uuid>;
// - the instance operator key (operator funding only) is recognised by its SHA-256 in
//   AI_TEST_OPERATOR_KEY_SHA256 and must be a synthetic sk-nibomo-test-operator-<uuid> key. With
//   AI_TEST_FUNDING=user-key there is no operator key: any operator-shaped key is still logged as class
//   "operator" (the harness requires zero of them) and refused 401.
// Operator and `script` keys answer 401 unless the turn's newest user message carries a simulation marker
//   [nibomo-synthetic-card:<8-32 hex>]        stream one sql_execute INSERT INTO cards call, then, once
//                                            the request carries that call's output, a labeled final text
//   [nibomo-synthetic-card-retry:<8-32 hex>]  the same, but the first model call of that nonce gets a
//                                            synthetic server_is_overloaded stream error (runner retry path)
// A valid operator key with [nibomo-synthetic-stall:<8-32 hex>] holds the stream for lifecycle checks.
// The instance operator key alone (card image jobs are operator-funded) also gets, on a non-streaming
//   POST /v1/images/generations with n=1 whose prompt carries [nibomo-synthetic-image:<8-32 hex>],
//   one labeled synthetic PNG (syntheticPng) as b64_json; nothing else on that route succeeds.
// Any other request (non-streaming, other routes, no marker) is a labeled 4xx. Each request and client
// disconnect is one JSON line on stdout with key class and a 12-hex SHA-256 fingerprint, never the key.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { crc32, deflateSync } from "node:zlib";
import { pathToFileURL } from "node:url";

export const LABEL = "SYNTHETIC-TEST-PROVIDER";
export const SIMULATION_TEXT_PREFIX = "[SYNTHETIC-TEST-PROVIDER SIMULATION - not a real model answer]";
export const SYNTHETIC_CARD_TAG = "nibomo-synthetic";
const MARKER = /\[nibomo-synthetic-card(-retry)?:([0-9a-f]{8,32})\]/u;
const IMAGE_MARKER = /\[nibomo-synthetic-image:([0-9a-f]{8,32})\]/u;
const STALL_MARKER = /\[nibomo-synthetic-stall:([0-9a-f]{8,32})\]/u;
const RELEASE_PATH = /^\/__test\/release\/([0-9a-f]{8,32})$/u;
const MAX_BODY_BYTES = 4 << 20;
const MAX_SCRIPT_CALLS = 3;

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export const fingerprint = (key) => sha256(key).slice(0, 12);

/** Refuses anything but a disposable test project and a coherent funding mode. */
export function readProviderConfig(env) {
  const project = env.AI_TEST_PROJECT ?? "";
  if (!/^nibomo-ai-fixture-[0-9a-f]{24}$/u.test(project)) {
    throw new Error(`refused for Compose project ${JSON.stringify(project)}; test projects only`);
  }
  const funding = env.AI_TEST_FUNDING ?? "";
  const operatorSha = env.AI_TEST_OPERATOR_KEY_SHA256 ?? "";
  if (funding === "operator") {
    if (!/^[0-9a-f]{64}$/u.test(operatorSha)) throw new Error("operator funding needs AI_TEST_OPERATOR_KEY_SHA256 (64 hex)");
  } else if (funding === "user-key") {
    if (operatorSha !== "" && operatorSha !== "none") throw new Error("user-key funding has no operator key; AI_TEST_OPERATOR_KEY_SHA256 must be none");
  } else {
    throw new Error("AI_TEST_FUNDING must be operator or user-key");
  }
  const port = Number.parseInt(env.AI_TEST_PORT ?? "8080", 10);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error("AI_TEST_PORT must be a port number");
  return { project, funding, operatorSha: funding === "operator" ? operatorSha : null, port };
}

export function classify(authorization, config) {
  const key = /^Bearer\s+(\S+)$/u.exec(authorization ?? "")?.[1] ?? "";
  const keyFp = key === "" ? null : fingerprint(key);
  if (/^sk-nibomo-test-operator-[0-9a-f-]{36}$/u.test(key)) {
    const instanceKey = config.operatorSha !== null && sha256(key) === config.operatorSha;
    return { keyClass: "operator", mode: instanceKey ? "script" : "fail401", instanceKey, keyFp };
  }
  const mode = /^sk-nibomo-test-(fail401|fail500|hang|script)-[0-9a-f-]{36}$/u.exec(key)?.[1];
  if (mode !== undefined) return { keyClass: "personal", mode, keyFp };
  return { keyClass: "unknown", mode: "fail401", keyFp };
}

const inputItems = (body) => (Array.isArray(body?.input) ? body.input : []);
const textOf = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n") : "");

function newestUserText(body) {
  const users = inputItems(body).filter((item) => item?.role === "user" && (item.type === undefined || item.type === "message"));
  return textOf(users.at(-1)?.content);
}

export function findMarker(body) {
  const match = MARKER.exec(newestUserText(body));
  return match === null ? null : { nonce: match[2], retry: match[1] !== undefined };
}

export const syntheticCallId = (nonce) => `call_synthetic_${nonce}`;
export const syntheticCardFront = (nonce) => `SYNTHETIC ${nonce}: Which provider wrote this card?`;
export const syntheticCardBack = (nonce) => `The labeled synthetic test provider (simulation ${nonce}), not a real model.`;
export const syntheticCardSql = (nonce) =>
  `INSERT INTO cards (front_text, back_text, tags) VALUES ('${syntheticCardFront(nonce)}', '${syntheticCardBack(nonce)}', ('${SYNTHETIC_CARD_TAG}'))`;

/** Pure: what the scripted turn answers to one model call. */
export function planScriptedTurn(body, marker, overloadedNonces) {
  if (marker.retry && !overloadedNonces.has(marker.nonce)) {
    overloadedNonces.add(marker.nonce);
    return { kind: "overloaded" };
  }
  const callId = syntheticCallId(marker.nonce);
  const items = inputItems(body);
  if (items.filter((item) => item?.type === "function_call" && item.call_id === callId).length >= MAX_SCRIPT_CALLS) {
    return { kind: "error", status: 400, code: "synthetic_script_exhausted", message: "Synthetic script already ran" };
  }
  const output = items.find((item) => item?.type === "function_call_output" && item.call_id === callId);
  if (output === undefined) return { kind: "tool_call", callId, arguments: JSON.stringify({ sql: syntheticCardSql(marker.nonce) }) };
  const outputText = typeof output.output === "string" ? output.output : JSON.stringify(output.output ?? null);
  const toolOk = /"ok"\s*:\s*true/u.test(outputText) && !/"ok"\s*:\s*false/u.test(outputText);
  return {
    kind: "final_text",
    text: `${SIMULATION_TEXT_PREFIX} Simulated card ${marker.nonce}: the sql_execute tool ${toolOk ? "reported success" : "did not report success"}.`,
  };
}

/** The nonce of an image prompt's simulation marker, or null. Only a string prompt counts. */
export function findImageMarker(body) {
  const match = typeof body?.prompt === "string" ? IMAGE_MARKER.exec(body.prompt) : null;
  return match === null ? null : match[1];
}

/**
 * A valid, deterministic 32x32 RGB PNG for `seed`: a two-colour checkerboard whose colours come from
 * SHA-256(LABEL + seed), so each nonce yields distinct bytes (no blob deduplication across runs). A
 * still raster the image ingestion decodes and normalizes like any upload; it carries no text.
 */
export function syntheticPng(seed) {
  const side = 32;
  const digest = createHash("sha256").update(`${LABEL}:${seed}`).digest();
  const rows = [];
  for (let y = 0; y < side; y += 1) {
    const row = Buffer.alloc(1 + side * 3); // filter byte 0 (None), then RGB
    for (let x = 0; x < side; x += 1) {
      const offset = ((x >> 3) + (y >> 3)) % 2 === 0 ? 0 : 3;
      digest.copy(row, 1 + x * 3, offset, offset + 3);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit depth, truecolour, deflate, adaptive filtering, no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Pure: the answer to one images/generations call. Only the instance operator key with a marked,
 * single-image, non-streaming request gets an image; the response carries the simulation label.
 */
export function planImageGeneration(body, who) {
  if (who.keyClass !== "operator" || who.instanceKey !== true) {
    return { kind: "error", status: 401, code: "invalid_api_key", message: "Incorrect API key provided" };
  }
  const nonce = findImageMarker(body);
  if (nonce === null) {
    return { kind: "error", status: 400, code: "synthetic_image_marker_required", message: "Synthetic provider simulates only marked image prompts" };
  }
  if (body.stream === true || (body.n !== undefined && body.n !== 1)) {
    return { kind: "error", status: 400, code: "synthetic_image_shape", message: "Synthetic provider simulates one non-streaming image" };
  }
  const png = syntheticPng(nonce);
  return {
    kind: "image",
    nonce,
    // The SHA-256 of the exact bytes served, logged so the acceptance can report a hash it observed.
    imageSha256: sha256(png),
    response: {
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: png.toString("base64"), revised_prompt: `${SIMULATION_TEXT_PREFIX} image ${nonce}` }],
      output_format: "png",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { text_tokens: 1, image_tokens: 0 } },
    },
  };
}

const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };

/** Pure: the Responses API stream (SSE frames) for one plan step. */
export function scriptedEvents(plan, model, responseId) {
  const base = {
    id: responseId, object: "response", created_at: Math.floor(Date.now() / 1000), model, error: null,
    incomplete_details: null, instructions: null, metadata: { simulation: LABEL }, parallel_tool_calls: false,
    temperature: null, tool_choice: "auto", tools: [], top_p: null,
  };
  let sequence = 0;
  const event = (type, fields) => ({ event: type, data: { type, sequence_number: sequence++, ...fields } });
  if (plan.kind === "overloaded") {
    return [{ event: "error", data: { error: { type: "service_unavailable_error", code: "server_is_overloaded", message: `Synthetic overload (${LABEL} simulation)`, param: null } } }];
  }
  const events = [event("response.created", { response: { ...base, status: "in_progress", output: [], usage: null } })];
  let item;
  if (plan.kind === "tool_call") {
    item = { type: "function_call", id: `fc_${plan.callId}`, call_id: plan.callId, name: "sql_execute", arguments: plan.arguments, status: "completed" };
    events.push(
      event("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } }),
      event("response.function_call_arguments.delta", { item_id: item.id, output_index: 0, delta: plan.arguments }),
      event("response.function_call_arguments.done", { item_id: item.id, output_index: 0, arguments: plan.arguments }),
      event("response.output_item.done", { output_index: 0, item }),
    );
  } else {
    const part = { type: "output_text", text: plan.text, annotations: [] };
    item = { type: "message", id: `msg_${responseId}`, role: "assistant", status: "completed", phase: "final_answer", content: [part] };
    events.push(
      event("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }),
      event("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: { ...part, text: "" } }),
      event("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: plan.text, logprobs: [] }),
      event("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: plan.text, logprobs: [] }),
      event("response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part }),
      event("response.output_item.done", { output_index: 0, item }),
    );
  }
  events.push(event("response.completed", { response: { ...base, status: "completed", output: [item], usage } }));
  return events;
}

export function createProviderServer(config, log) {
  const held = new Set();
  const overloadedNonces = new Set();
  const releasedNonces = new Set();
  const releases = new EventEmitter();
  const sendError = (res, status, message, code) => {
    res.writeHead(status, { "content-type": "application/json", "x-synthetic-provider": LABEL });
    res.end(JSON.stringify({ error: { message: `${message} (${LABEL})`, type: "invalid_request_error", code, param: null } }));
  };

  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/__test/health") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, label: LABEL, funding: config.funding }));
      return;
    }
    const release = RELEASE_PATH.exec(path);
    if (release !== null && req.method === "POST" && req.socket.remoteAddress === "127.0.0.1") {
      const nonce = release[1];
      releasedNonces.add(nonce);
      releases.emit(nonce);
      res.writeHead(204).end();
      return;
    }
    const who = classify(req.headers.authorization, config);
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => { size += chunk.length; if (size <= MAX_BODY_BYTES) chunks.push(chunk); });
    req.on("end", () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
      if (path === "/v1/images/generations" && req.method === "POST" && size <= MAX_BODY_BYTES) {
        const plan = planImageGeneration(body, who);
        log({ event: "request", method: req.method, path, ...who, stream: body?.stream === true, simulation: plan.kind === "image" ? plan.nonce : null });
        if (plan.kind === "error") {
          sendError(res, plan.status, plan.message, plan.code);
          return;
        }
        log({ event: "simulated", path, keyClass: who.keyClass, keyFp: who.keyFp, nonce: plan.nonce, step: "image", imageSha256: plan.imageSha256 });
        res.writeHead(200, { "content-type": "application/json", "x-synthetic-provider": LABEL, "x-request-id": `req_synthetic_${plan.nonce}` });
        res.end(JSON.stringify(plan.response));
        return;
      }
      const responsesRequest = path === "/v1/responses" && req.method === "POST" && size <= MAX_BODY_BYTES;
      const marker = responsesRequest ? findMarker(body) : null;
      const stall = responsesRequest && body?.stream === true && who.instanceKey
        ? STALL_MARKER.exec(newestUserText(body))?.[1] ?? null
        : null;
      // Only streamed turns are scripted: a non-streamed call (e.g. follow-up suggestions, which quote the
      // user's text) gets the labeled 400 below and counts as no simulation.
      const scripted = marker !== null && who.mode === "script" && body?.stream === true;
      log({ event: "request", method: req.method, path, ...who, stream: body?.stream === true, simulation: marker?.nonce ?? null, stall });
      if (marker !== null && who.mode === "script" && !scripted) {
        sendError(res, 400, "Synthetic provider simulates only streaming chat turns", "synthetic_stream_only");
        return;
      }
      if (scripted) {
        const respond = () => {
          const plan = planScriptedTurn(body, marker, overloadedNonces);
          log({ event: "simulated", path, keyClass: who.keyClass, keyFp: who.keyFp, nonce: marker.nonce, step: plan.kind });
          if (plan.kind === "error") {
            sendError(res, plan.status, plan.message, plan.code);
            return;
          }
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-synthetic-provider": LABEL });
          const model = typeof body.model === "string" ? body.model.slice(0, 64) : "synthetic";
          for (const frame of scriptedEvents(plan, model, `resp_synthetic_${marker.nonce}_${Date.now()}`)) {
            res.write(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
          }
          res.end();
        };
        // The smoke runner releases the first response after its real live stream has attached.
        if (releasedNonces.has(marker.nonce)) {
          respond();
        } else {
          held.add(res);
          releases.once(marker.nonce, respond);
          const timer = setTimeout(() => sendError(res, 400, "Live client did not release the simulation", "synthetic_release_timeout"), 60_000);
          res.once("close", () => {
            clearTimeout(timer);
            releases.off(marker.nonce, respond);
            held.delete(res);
          });
        }
        return;
      }
      if (who.mode === "hang" || stall !== null) {
        // Accept and never answer, like a stalled provider; the caller must cancel, stop or time out.
        held.add(res);
        res.on("close", () => {
          held.delete(res);
          log({ event: "client_closed", path, ...who, stall });
        });
        return;
      }
      if (who.mode === "fail500") {
        sendError(res, 500, "Synthetic provider failure", "server_error");
        return;
      }
      sendError(res, 401, "Incorrect API key provided", "invalid_api_key");
    });
  });
  server.destroyHeld = () => { for (const res of held) res.destroy(); };
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let config;
  try {
    config = readProviderConfig(process.env);
  } catch (error) {
    console.error(`${LABEL}: ${error.message}`);
    process.exit(78);
  }
  const log = (record) => console.log(JSON.stringify({ label: LABEL, at: new Date().toISOString(), ...record }));
  const server = createProviderServer(config, log);
  server.listen(config.port, "0.0.0.0", () => log({ event: "listening", port: server.address().port, project: config.project, funding: config.funding }));
  process.on("SIGTERM", () => {
    server.destroyHeld();
    server.close(() => process.exit(0));
  });
}
