#!/usr/bin/env node
// MCP card image acceptance against a disposable Compose project with the SYNTHETIC test provider.
// Run through ai-acceptance.sh --card-images with a disposable operator-funded fixture. Over the real MCP endpoint (HTTPS through the loopback gateway, verified
// against that gateway's Caddy local root CA; the backend serves MCP on mcp.<base>) it signs in a
// fresh fixture account (development-mailbox OTP, agent key), creates a synthetic card, uploads a tiny
// synthetic PNG, attaches, lists and removes it, then queues one operator-funded image job whose prompt
// carries a simulation marker, and follows it through the worker and the backend's media promotion until
// the generated image is attached. The provider's image is a labeled SIMULATION (ai-test-provider.mjs
// syntheticPng): a pass proves upload, storage, the job worker, promotion and the MCP contract, never a
// real model generation. Oracles: MCP results first; then Postgres (`docker compose exec postgres psql`
// in a read-only transaction the query itself proves) for the blob storage keys, the RustFS data volume (`docker compose exec objectstore
// test -e`, no credential) for the stored objects, the provider log for exactly one simulated image, and
// the captured mailbox for mail to the synthetic domain only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createHarness } from "./ai-acceptance.mjs";
import { LABEL, sha256, syntheticPng } from "./ai-test-provider.mjs";
import { createTransport, redact, refuseInsecureTls } from "./smoke-transport.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TERMINAL_ITEM_STATUSES = ["attached", "promotion_failed", "skipped", "failed", "outcome_unknown", "cancelled"];
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let stepCount = 0;
const step = (name) => { stepCount += 1; console.log(`- ${name}`); };

/** The `data` of a tools/call result (structuredContent, or the JSON text block). */
export function toolData(result) {
  const json = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? "null");
  return json?.data ?? json;
}

/** One provider log line per JSON record; non-JSON lines (Compose prefixes are stripped) are skipped. */
export function parseProviderRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    const start = line.indexOf("{\"label\":");
    if (start === -1) continue;
    try {
      const record = JSON.parse(line.slice(start));
      if (record?.label === LABEL) records.push(record);
    } catch { /* not a record */ }
  }
  return records;
}

/** RustFS keeps each object under <volume>/<bucket>/<key>; refuse anything that could leave the volume. */
export function objectPath(bucket, storageKey) {
  assert.match(bucket, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u, "bucket name");
  assert.ok(typeof storageKey === "string" && storageKey !== "" && !storageKey.startsWith("/")
    && !storageKey.split("/").includes("..") && /^[A-Za-z0-9/._=-]+$/u.test(storageKey), `storage key ${storageKey}`);
  return `/data/${bucket}/${storageKey}`;
}

/** The synthetic card INSERT in the agent SQL dialect: explicit columns, tags as a parenthesized list. */
export function syntheticCardInsertSql(front) {
  assert.match(front, /^[A-Za-z0-9 :?,.-]+$/u, "fixture front text needs no SQL quoting");
  return `INSERT INTO cards (front_text, back_text, tags) VALUES ('${front}', 'MCP image upload and synthetic generation.', ('nibomo-synthetic')) RETURNING card_id`;
}

/** The one card id in an INSERT ... RETURNING card_id result; the workspace id may also appear. */
export function insertedCardId(result, workspaceId) {
  const ids = new Set((JSON.stringify(result).match(UUID_ANYWHERE) ?? []).filter((id) => id !== workspaceId));
  assert.equal(ids.size, 1, `exactly one card id in ${JSON.stringify(result)}`);
  return [...ids][0];
}

/**
 * Wraps a single-value SELECT so its output also proves the session ran read-only: psql prints
 * `on|<value>` only when transaction_read_only is on (PGOPTIONS default_transaction_read_only).
 */
export const readOnlyQuery = (select) => `SELECT current_setting('transaction_read_only') || '|' || COALESCE((${select}), '')`;
export function readOnlyValue(output) {
  const line = output.trim();
  const bar = line.indexOf("|");
  assert.ok(bar !== -1 && !line.includes("\n"), `one read-only row, got ${JSON.stringify(line)}`);
  assert.equal(line.slice(0, bar), "on", "the oracle query ran in a read-only transaction");
  return line.slice(bar + 1);
}

function readHarnessEnv() {
  const fixture = createHarness();
  assert.equal(fixture.funding, "operator");
  assert.match(fixture.operatorKey, /^sk-nibomo-test-operator-[0-9a-f-]{36}$/u);
  assert.match(fixture.gateway.href, /^https:\/\/127\.0\.0\.1:[0-9]+\/$/u);
  assert.match(fixture.mailbox, /^http:\/\/127\.0\.0\.1:[0-9]+$/u);
  return {
    ...fixture,
    gateway: fixture.gateway.href,
    mailDomain: fixture.emailDomain,
    bucket: "nibomo-media",
    operatorKeySha256: sha256(fixture.operatorKey),
    authHost: `auth.${fixture.baseDomain}`,
    mcpHost: `mcp.${fixture.baseDomain}`,
    promotionTimeoutMs: 180_000,
  };
}

async function run(h) {
  const dc = (args) => execFileSync("docker", ["compose", ...h.compose, ...args], {
    encoding: "utf8", maxBuffer: 64 << 20, env: h.dockerEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
  });
  // Read-only session: every oracle query runs with default_transaction_read_only and proves it.
  const sql = (select) => readOnlyValue(dc(["exec", "-T", "-e", "PGOPTIONS=-c default_transaction_read_only=on", "postgres",
    "psql", "-X", "-U", "flashcards_owner", "-d", "flashcards", "-v", "ON_ERROR_STOP=1", "-Atc", readOnlyQuery(select)]));
  const uuid = (value, what) => { assert.match(String(value), UUID, what); return value; };
  const storageKeyOf = (mediaAssetId) => sql(`SELECT blobs.storage_key FROM content.media_assets AS assets
    JOIN content.media_blobs AS blobs ON blobs.media_blob_id = assets.media_blob_id
    WHERE assets.media_asset_id = '${uuid(mediaAssetId, "mediaAssetId")}' AND assets.deleted_at IS NULL`);
  const assertStoredObject = (mediaAssetId, what) => {
    const key = storageKeyOf(mediaAssetId);
    assert.notEqual(key, "", `${what}: media asset ${mediaAssetId} has a live blob`);
    try {
      dc(["exec", "-T", "objectstore", "test", "-e", objectPath(h.bucket, key)]);
    } catch (error) {
      throw new Error(`${what}: no RustFS object at ${h.bucket}/${key} (exit ${error.status ?? "?"})`);
    }
    return key;
  };

  // The gateway serves *.localhost over HTTPS from Caddy's internal CA; trust exactly that root (read
  // from this project's gateway, as smoke.mjs does), never skip verification.
  refuseInsecureTls(process.env);
  const ca = dc(["exec", "-T", "gateway", "cat", "/data/caddy/pki/authorities/local/root.crt"]);
  assert.match(ca, /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/u, "the gateway's local root CA");
  const { request } = createTransport({ gateway: h.gateway, ca });
  const { request: mailboxRequest } = createTransport({});
  const auth = (path, options = {}) => request(`https://${h.authHost}${path}`, { ...options, host: h.authHost });

  async function latestCode(sentAfter) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const list = await mailboxRequest(`${h.mailbox}/api/v1/messages?limit=50`);
      const message = (list.json?.messages ?? []).find((m) =>
        m.To?.some((to) => to.Address?.toLowerCase() === h.email) && Date.parse(m.Created) >= sentAfter);
      if (message !== undefined) {
        const full = await mailboxRequest(`${h.mailbox}/api/v1/message/${message.ID}`);
        return /sign-in code is (\d{8})/u.exec(full.json.Text)[1];
      }
      await sleep(500);
    }
    throw new Error(`no sign-in mail for ${h.email}`);
  }

  let rpcId = 0;
  const mcp = (token, method, params) => {
    rpcId += 1;
    return request(`https://${h.mcpHost}/mcp`, { host: h.mcpHost, method: "POST", headers: {
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", authorization: `Bearer ${token}`,
    }, body: { jsonrpc: "2.0", id: rpcId, method, params } });
  };
  const call = async (token, name, args) => {
    const response = await mcp(token, "tools/call", { name, arguments: args });
    assert.equal(response.status, 200, response.text);
    assert.notEqual(response.json.result?.isError, true, `${name} ${args.action ?? ""}: ${JSON.stringify(response.json.result)}`);
    return toolData(response.json.result);
  };

  step("fresh fixture account: development-mailbox OTP, agent key");
  const after = Date.now() - 1000;
  const sent = await auth("/api/agent/send-code", { method: "POST", body: { email: h.email } });
  assert.equal(sent.status, 200, sent.text);
  const verified = await auth("/api/agent/verify-code", { method: "POST", body: {
    code: await latestCode(after), otpSessionToken: sent.json.data.otpSessionToken, label: "card images acceptance" } });
  assert.equal(verified.status, 200, verified.text);
  const key = verified.json.data.apiKey;

  step("MCP lists upload_media and the card_images generation actions");
  const init = await mcp(key, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "card-images-acceptance", version: "1" } });
  assert.equal(init.status, 200, init.text);
  const listed = await mcp(key, "tools/list", {});
  assert.equal(listed.status, 200, listed.text);
  const cardImagesTool = listed.json.result.tools.find((entry) => entry.name === "card_images");
  assert.ok(cardImagesTool, "card_images is listed");
  const actions = cardImagesTool.inputSchema?.properties?.action?.enum ?? [];
  assert.ok(listed.json.result.tools.some((entry) => entry.name === "upload_media"), "upload_media is listed");
  assert.ok(!actions.includes("upload"), "card_images has no duplicate upload");
  for (const action of ["attach", "list", "remove", "generate", "status"]) assert.ok(actions.includes(action), `action ${action}`);
  const workspaces = await call(key, "list_workspaces", {});
  const workspaceId = uuid((workspaces.workspaces ?? [])[0]?.workspaceId, "workspace");

  step("synthetic card via sql_execute");
  const nonce = randomUUID().replaceAll("-", "").slice(0, 16);
  const front = `SYNTHETIC card images ${nonce}: what does this fixture card test?`;
  const cardId = uuid(insertedCardId(await call(key, "sql_execute", { workspaceId, sql: syntheticCardInsertSql(front) }), workspaceId), "card id");

  step("upload a synthetic PNG via upload_media and verify the normalized object in RustFS");
  const png = syntheticPng(`upload-${nonce}`);
  const { sessionId, upload } = await call(key, "upload_media", {
    workspaceId,
    begin: { mimeType: "image/png", sizeBytes: png.length, sha256: sha256(png) },
  });
  assert.equal(new URL(upload.url).origin, `https://media.${h.baseDomain}`, "signed upload stays in the fixture");
  const put = await request(upload.url, { method: "PUT", headers: upload.headers, raw: png });
  assert.equal(put.status, 200, put.text);
  const uploaded = await call(key, "upload_media", { workspaceId, complete: uuid(sessionId, "upload session") });
  const uploadedId = uuid(uploaded.mediaAssetId, `upload result ${JSON.stringify(uploaded)}`);
  assert.equal(uploaded.mimeType, "image/jpeg", "ingestion normalizes to JPEG");
  const uploadedKey = assertStoredObject(uploadedId, "upload");

  step("attach it to the back, list it, remove it (the asset is kept)");
  const attached = await call(key, "card_images", { action: "attach", workspaceId, cardId, mediaAssetId: uploadedId,
    altText: "Synthetic fixture: a two-colour checkerboard.", side: "back" });
  assert.equal(attached.applied, true, JSON.stringify(attached));
  const withImage = await call(key, "card_images", { action: "list", workspaceId, cardId });
  const shown = withImage.images.find((image) => image.mediaAssetId === uploadedId);
  assert.ok(shown && shown.side === "back" && shown.position === 1, JSON.stringify(withImage));
  const removed = await call(key, "card_images", { action: "remove", workspaceId, cardId, side: "back",
    position: shown.position, expectedMediaAssetId: uploadedId });
  assert.equal(removed.removed.mediaAssetId, uploadedId);
  assert.equal(removed.remainingImageCount, 0);
  assert.equal(removed.mediaAssetRetained, true);
  assert.equal((await call(key, "card_images", { action: "list", workspaceId, cardId })).images.length, 0);
  assert.notEqual(storageKeyOf(uploadedId), "", "removal keeps the media asset");

  step("queue one synthetic image job: dry run, create, idempotent repeat");
  const generate = { action: "generate", workspaceId, idempotencyKey: randomUUID(), cardIds: [cardId], side: "back",
    imagePrompt: `Flat illustration teaching {{back}} [nibomo-synthetic-image:${nonce}]`,
    altText: "Synthetic simulation image for the fixture card.", maxImages: 1 };
  const plan = await call(key, "card_images", { ...generate, dryRun: true });
  assert.equal(plan.outcome, "dry_run", JSON.stringify(plan));
  const created = await call(key, "card_images", generate);
  assert.equal(created.outcome, "created", JSON.stringify(created));
  const jobId = uuid(created.job.jobId, "jobId");
  assert.equal((await call(key, "card_images", generate)).outcome, "existing");

  step("worker generates through the synthetic provider; the backend promotes and attaches");
  const deadline = Date.now() + h.promotionTimeoutMs;
  let item;
  for (;;) {
    const page = await call(key, "card_images", { action: "status", workspaceId, jobId });
    assert.equal(page.items.length, 1, JSON.stringify(page));
    item = page.items[0];
    if (TERMINAL_ITEM_STATUSES.includes(item.status)) break;
    assert.ok(Date.now() < deadline, `item still ${item.status} after ${h.promotionTimeoutMs} ms`);
    await sleep(3000);
  }
  assert.equal(item.status, "attached", JSON.stringify(item));
  const generatedId = uuid(item.mediaAssetId, "generated mediaAssetId");
  const finalList = await call(key, "card_images", { action: "list", workspaceId, cardId, side: "back" });
  const generatedImage = finalList.images.find((image) => image.mediaAssetId === generatedId);
  assert.ok(generatedImage, `generated image attached: ${JSON.stringify(finalList)}`);
  assert.equal(generatedImage.status, "ready");
  const generatedKey = assertStoredObject(generatedId, "generated image");
  assert.notEqual(generatedId, uploadedId, "the generated image is a new media asset, not the upload");
  assert.notEqual(generatedKey, uploadedKey, "the generated image is a new stored object, not the upload's");
  assert.equal(new Set([cardId, workspaceId, jobId, uploadedId, generatedId]).size, 5, "card, workspace, job and asset ids are distinct");

  step("provider log: exactly one simulated image for this nonce, instance key only, no key value");
  const logs = dc(["logs", "--no-color", "--no-log-prefix", "ai-test-provider"]);
  const records = parseProviderRecords(logs).filter((record) => record.path === "/v1/images/generations");
  const ours = records.filter((record) => record.event === "simulated" && record.nonce === nonce);
  assert.equal(ours.length, 1, `simulated image calls for ${nonce}: ${ours.length}`);
  assert.equal(ours[0].keyClass, "operator");
  const servedSha256 = createHash("sha256").update(syntheticPng(nonce)).digest("hex");
  assert.equal(ours[0].imageSha256, servedSha256, "the provider logged serving the expected fixture bytes");
  const fingerprints = new Set(records.filter((record) => record.event === "request").map((record) => record.keyFp));
  assert.deepEqual([...fingerprints], [h.operatorKeySha256.slice(0, 12)], "only the instance operator key reached the image route");
  assert.equal(logs.includes(key), false, "the agent key never reaches the provider");

  step("mailbox: every captured message is addressed to the synthetic domain only");
  const captured = await mailboxRequest(`${h.mailbox}/api/v1/messages?limit=500`);
  assert.equal(captured.status, 200, captured.text);
  const recipients = (captured.json?.messages ?? []).flatMap((m) => [...(m.To ?? []), ...(m.Cc ?? []), ...(m.Bcc ?? [])].map((to) => String(to.Address ?? "").toLowerCase()));
  assert.ok(recipients.includes(h.email), "the fixture's sign-in mail was captured");
  for (const address of recipients) assert.ok(address.endsWith(`@${h.mailDomain}`), `captured mail to ${address}`);

  // The hash is the provider's logged hash of the PNG it served (checked equal to the local fixture); the
  // stored object is the backend's normalized JPEG of it and is not hashed here.
  console.log(`MCP CARD IMAGES ACCEPTANCE PASS (${stepCount} steps; generated image is a ${LABEL} simulation; provider-served PNG sha256 ${servedSha256.slice(0, 12)}, stored as normalized JPEG ${generatedKey})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run(readHarnessEnv()).catch((error) => {
    console.error(`MCP CARD IMAGES ACCEPTANCE FAIL: ${redact(error.stack ?? error)}`);
    process.exit(1);
  });
}
