// Checks of the image smoke test oracles.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LABEL } from "./ai-test-provider.mjs";
import {
  insertedCardId, objectPath, parseProviderRecords, readOnlyQuery, readOnlyValue, syntheticCardInsertSql, toolData,
} from "./mcp-card-images-acceptance.mjs";

test("toolData reads structuredContent.data, else the JSON text block", () => {
  assert.deepEqual(toolData({ structuredContent: { data: { action: "list", images: [] } } }), { action: "list", images: [] });
  assert.deepEqual(toolData({ content: [{ type: "text", text: JSON.stringify({ data: { outcome: "dry_run" } }) }] }), { outcome: "dry_run" });
  assert.deepEqual(toolData({ content: [{ type: "text", text: JSON.stringify({ workspaces: [] }) }] }), { workspaces: [] });
});

test("provider records: JSON lines with the label only, Compose prefixes tolerated", () => {
  const record = { label: LABEL, event: "simulated", path: "/v1/images/generations", nonce: "0123abcd" };
  const text = [
    `ai-test-provider-1  | ${JSON.stringify(record)}`,
    JSON.stringify({ label: "OTHER", event: "simulated" }),
    "{\"label\": broken",
    "plain line",
  ].join("\n");
  assert.deepEqual(parseProviderRecords(text), [record]);
});

test("objectPath stays inside the RustFS volume", () => {
  assert.equal(objectPath("nibomo-media", "media/blobs/sha256/ab/cd/abcdef"), "/data/nibomo-media/media/blobs/sha256/ab/cd/abcdef");
  for (const key of ["", "/etc/passwd", "a/../../x", "a b", "a;rm"]) assert.throws(() => objectPath("nibomo-media", key));
  assert.throws(() => objectPath("../x", "k"));
});

test("read-only proof: the value is returned only when the session reports transaction_read_only on", () => {
  assert.equal(readOnlyQuery("SELECT 1"), "SELECT current_setting('transaction_read_only') || '|' || COALESCE((SELECT 1), '')");
  assert.equal(readOnlyValue("on|media/blobs/ab\n"), "media/blobs/ab");
  assert.equal(readOnlyValue("on|"), "");
  assert.throws(() => readOnlyValue("off|media/blobs/ab"), /read-only transaction/u);
  assert.throws(() => readOnlyValue("media/blobs/ab"));
  assert.throws(() => readOnlyValue("on|a\non|b"));
});

test("card id: the one UUID besides the workspace id; tags use the dialect's parenthesized list", () => {
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const cardId = "22222222-2222-4222-8222-222222222222";
  assert.equal(insertedCardId({ workspaceId, rows: [{ card_id: cardId }] }, workspaceId), cardId);
  assert.throws(() => insertedCardId({ workspaceId, rows: [] }, workspaceId));
  assert.throws(() => insertedCardId({ rows: [{ card_id: cardId }, { card_id: "33333333-3333-4333-8333-333333333333" }] }, workspaceId));
  assert.match(syntheticCardInsertSql("SYNTHETIC x: q?"), /\('nibomo-synthetic'\)\) RETURNING card_id$/u);
  assert.throws(() => syntheticCardInsertSql("it's"), /quoting/u);
});
