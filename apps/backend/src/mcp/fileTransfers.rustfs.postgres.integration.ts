import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CreateBucketCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { serve } from "@hono/node-server";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import sharp from "sharp";
import { request } from "undici";
import { z } from "zod";
import { createCrockfordToken } from "../agent/crockford";
import { getMediaAssetsS3Client } from "../mediaAssets/storage/config";
import { withPostgresIntegrationFixture } from "../testSupport/postgresIntegration";
import { createMcpApp } from "./httpApp";

const host = "mcp.example.test";
const extensions = { "io.modelcontextprotocol/files": { upload: {} } };
const modern = "2026-07-28";
const legacy = "2025-11-25";
const fileMarker = z.object({ "x-mcp-file": z.object({ accept: z.array(z.string()), maxSize: z.number() }) });
const toolsList = z.object({
  resultType: z.string().optional(),
  cacheScope: z.string().optional(),
  tools: z.array(z.looseObject({
    name: z.string(),
    description: z.string(),
    inputSchema: z.object({ properties: z.record(z.string(), z.json()) }),
    _meta: z.record(z.string(), z.json()).optional(),
  })),
});
const target = z.object({ url: z.string(), headers: z.record(z.string(), z.string()) });
const uploadRequired = z.object({
  resultType: z.literal("upload_required"),
  content: z.tuple([]),
  uploads: z.tuple([target.extend({ fileId: z.string(), credentials: z.literal("omit") })]),
  requestState: z.guid(),
});
const receipt = z.object({ mediaAssetId: z.guid(), mimeType: z.literal("image/jpeg"), sizeBytes: z.number().positive() });
const receiptResult = z.object({ structuredContent: z.object({ data: receipt }) });
const protocolError = z.object({ error: z.object({ code: z.number(), data: z.json().optional() }) });
const toolError = z.object({ isError: z.literal(true), content: z.tuple([z.object({ text: z.string() })]) });
const toolErrorEnvelope = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.string(), message: z.string() }),
});
function resultOf<Schema extends z.ZodType>(response: { body: unknown; status: number }, schema: Schema): z.output<Schema> {
  assert.equal(response.status, 200);
  return schema.parse(z.object({ result: z.unknown() }).parse(response.body).result);
}
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must point to a disposable RustFS fixture.`);
  return value;
}

test("native image upload uses the OAuth connection, modern protocol and verified storage", { timeout: 45_000 }, async (t) => {
  const logs = t.mock.method(console, "log", () => {});
  const bucketName = `nibomo-mcp-it-${randomUUID()}`;
  const secretDir = mkdtempSync(join(tmpdir(), "nibomo-mcp-it-"));
  t.after(() => rmSync(secretDir, { recursive: true, force: true }));
  const secretPath = join(secretDir, "rustfs-secret");
  writeFileSync(secretPath, requiredEnv("RUSTFS_IT_SECRET_ACCESS_KEY"), { mode: 0o600 });
  const publicEndpoint = requiredEnv("RUSTFS_IT_PUBLIC_ENDPOINT");
  t.mock.property(process, "env", {
    ...process.env,
    NIBOMO_DEPLOYMENT: "standalone",
    AUTH_MODE: "none",
    ALLOW_INSECURE_LOCAL_AUTH: "true",
    PUBLIC_APP_BASE_URL: "https://app.example.test",
    MEDIA_ASSETS_S3_BUCKET_NAME: bucketName,
    MEDIA_ASSETS_S3_ENDPOINT: requiredEnv("RUSTFS_IT_ENDPOINT"),
    MEDIA_ASSETS_S3_PUBLIC_ENDPOINT: publicEndpoint,
    MEDIA_ASSETS_S3_REGION: "us-east-1",
    MEDIA_ASSETS_S3_ACCESS_KEY_ID: requiredEnv("RUSTFS_IT_ACCESS_KEY_ID"),
    MEDIA_ASSETS_S3_SECRET_ACCESS_KEY_FILE: secretPath,
  });
  const s3 = getMediaAssetsS3Client();
  await s3.send(new CreateBucketCommand({ Bucket: bucketName }));
  const app = createMcpApp();
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/mcp`;

  await withPostgresIntegrationFixture(async ({ ownerPool, userId, workspaceId }) => {
    const clientId = randomUUID();
    const pilotId = randomUUID();
    const ordinaryId = randomUUID();
    const pilotSecret = createCrockfordToken(40);
    const ordinarySecret = createCrockfordToken(40);
    const keyId = createCrockfordToken(8);
    const keySecret = createCrockfordToken(26);
    const pilot = `fco_${pilotSecret}`;
    const ordinary = `fco_${ordinarySecret}`;
    const apiKey = `fca_${keyId}_${keySecret}`;
    await ownerPool.query(
      "INSERT INTO auth.oauth_clients (client_id, redirect_uris, token_endpoint_auth_method) VALUES ($1, ARRAY['https://client.test/callback'], 'none')",
      [clientId],
    );
    try {
      await ownerPool.query(
        `INSERT INTO auth.oauth_connections (connection_id, user_id, client_id, label, selected_workspace_id)
         VALUES ($1, $3, $4, 'File fixture', $5), ($2, $3, $4, 'Other fixture', $5)`,
        [pilotId, ordinaryId, userId, clientId, workspaceId],
      );
      await ownerPool.query(
        `INSERT INTO auth.oauth_access_tokens (token_hash, connection_id, scope, resource, expires_at)
         VALUES ($1, $2, 'flashcards', $5, now() + interval '1 hour'),
                ($3, $4, 'flashcards', $5, now() + interval '1 hour')`,
        [sha256(pilotSecret), pilotId, sha256(ordinarySecret), ordinaryId, `https://${host}/mcp`],
      );
      await ownerPool.query(
        `INSERT INTO auth.agent_api_keys (connection_id, user_id, label, key_id, key_hash, selected_workspace_id)
         VALUES ($1, $2, 'API key fixture', $3, $4, $5)`,
        [randomUUID(), userId, keyId, sha256(keySecret), workspaceId],
      );
      const post = async (
        token: string,
        version: string,
        method: string,
        params: Readonly<Record<string, unknown>>,
        capabilities: unknown,
      ) => {
        const headers = {
          Host: host,
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": version,
          ...(version === modern ? { "Mcp-Method": method } : {}),
          ...(version === modern && typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
        };
        const meta = version === modern ? {
          [PROTOCOL_VERSION_META_KEY]: version,
          [CLIENT_INFO_META_KEY]: { name: "Claude", version: "fixture" },
          [CLIENT_CAPABILITIES_META_KEY]: capabilities,
        } : undefined;
        const response = await request(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
        });
        return { status: response.statusCode, body: await response.body.json() };
      };
      const list = async (token: string, version: string, capabilities: unknown) =>
        resultOf(await post(token, version, "tools/list", {}, capabilities), toolsList);
      const call = (token: string, version: string, args: object, requestState: string | undefined, capabilities: unknown) =>
        post(token, version, "tools/call", { name: "upload_media", arguments: args, requestState }, capabilities);
      const ack = { extensions };
      const ordinaryList = await list(ordinary, modern, ack);
      assert.deepEqual(await list(pilot, modern, ack), ordinaryList);
      await ownerPool.query("UPDATE auth.oauth_connections SET mcp_file_transfer_enabled = TRUE WHERE connection_id = $1", [pilotId]);
      assert.deepEqual(await list(ordinary, modern, ack), ordinaryList);
      assert.deepEqual(await list(apiKey, modern, ack), ordinaryList);
      const nativeList = await list(pilot, modern, {});
      assert.equal(nativeList.cacheScope, "private");
      assert.deepEqual(nativeList, await list(pilot, modern, ack));
      const native = nativeList.tools.filter(({ name }) => name === "upload_media");
      assert.equal(native.length, 1);
      const [nativeTool] = native;
      assert.ok(nativeTool);
      assert.match(nativeTool.description, /host-managed File Transfers.*get_guide\(card_images\)/u);
      assert.equal(nativeTool._meta?.["openai/fileParams"], undefined);
      assert.deepEqual(Object.keys(nativeTool.inputSchema.properties).sort(), ["file", "workspaceId"]);
      assert.deepEqual(fileMarker.parse(nativeTool.inputSchema.properties.file)["x-mcp-file"], {
        accept: ["image/jpeg", "image/png", "image/webp"], maxSize: 4_000_000,
      });
      assert.deepEqual(ordinaryList.tools.find(({ name }) => name === "upload_media")?._meta?.["openai/fileParams"], ["file"]);
      assert.deepEqual(await list(pilot, legacy, {}), await list(ordinary, legacy, {}));
      const guide = resultOf(await post(pilot, modern, "tools/call", {
        name: "get_guide", arguments: { topic: "card_images" },
      }, ack), z.object({ structuredContent: z.object({ data: z.object({ guide: z.string() }) }) }))
        .structuredContent.data.guide;
      assert.match(guide, /x-mcp-file[^\n]*prescribed PUT[^\n]*original arguments and requestState/u);
      assert.match(guide, /when upload_media lists begin[^\n]*sessionId as complete/u);
      const discover = (token: string) => post(token, modern, "server/discover", {}, {});
      const discovery = await discover(pilot);
      assert.deepEqual(discovery, await discover(ordinary));
      assert.deepEqual(resultOf(discovery, z.object({ capabilities: z.object({ extensions: z.json() }) }))
        .capabilities.extensions, extensions);

      const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: "#2c7da0" } }).png().toBuffer();
      const digest = { algorithm: "sha-256", value: createHash("sha256").update(bytes).digest("base64url") };
      const file = { id: "image-1", name: "fixture.png", mimeType: "image/png", size: bytes.length, digest };
      const args = { file };
      for (const capabilities of [{}, { extensions: { "io.modelcontextprotocol/files": { upload: {}, revision: "unknown" } } }]) {
        for (const input of [args, {}]) {
          const missing = await call(pilot, modern, input, undefined, capabilities);
          assert.equal(missing.status, 400);
          assert.deepEqual(protocolError.parse(missing.body).error, { code: -32021, data: { requiredCapabilities: ack } });
        }
      }
      resultOf(await call(ordinary, modern, args, undefined, ack), toolError);
      for (const invalid of [{ size: 0 }, { size: 4_000_001 }, { data: "bytes" }, { mimeType: "image/gif" },
        { digest: { ...digest, value: digest.value + "=" } }]) {
        resultOf(await call(pilot, modern, { file: { ...file, ...invalid } }, undefined, ack), toolError);
      }
      const noSessions = await ownerPool.query("SELECT 1 FROM content.image_upload_sessions WHERE user_id = $1", [userId]);
      assert.equal(noSessions.rowCount, 0);

      const initial = resultOf(await call(pilot, modern, args, undefined, ack), uploadRequired);
      const { requestState, uploads: [upload] } = initial;
      assert.equal(upload.fileId, file.id);
      const signed = new URL(upload.url);
      assert.equal(signed.origin, new URL(publicEndpoint).origin);
      assert.ok(Number(signed.searchParams.get("X-Amz-Expires")) >= 20 * 60);
      assert.match(signed.searchParams.get("X-Amz-SignedHeaders") ?? "", /(?:^|;)content-length(?:;|$)/u);
      assert.equal(upload.headers["content-length"], undefined);
      assert.equal(upload.headers["if-none-match"], "*");
      const abortNative = async () => {
        const response = resultOf(await call(pilot, legacy, { abort: requestState }, undefined, {}), toolError);
        assert.equal(toolErrorEnvelope.parse(JSON.parse(response.content[0].text)).error.code, "IMAGE_UPLOAD_SESSION_NOT_FOUND");
      };
      await abortNative();
      const nativeMissingPut = resultOf(await call(pilot, modern, args, requestState, ack), toolError).content[0].text;
      const nativeRecovery = toolErrorEnvelope.parse(JSON.parse(nativeMissingPut)).error;
      assert.equal(nativeRecovery.code, "IMAGE_UPLOAD_SESSION_PUT_REQUIRED");
      assert.match(nativeRecovery.message, /prescribed PUT[^\n]*original arguments and requestState/u);
      assert.match(nativeRecovery.message, /PUT succeeded or may have reached storage, reuse the existing upload/u);
      assert.doesNotMatch(nativeRecovery.message, /sessionId|retry complete/u);
      assert.ok(!nativeMissingPut.includes(requestState));
      assert.ok(!nativeMissingPut.includes(upload.url));
      const wrongBytes = Buffer.from(bytes);
      wrongBytes[0] ^= 1;
      const rejectedPut = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: wrongBytes });
      assert.equal(rejectedPut.status, 400, await rejectedPut.text());
      const assertInvalidState = async (token: string, arguments_: object, state: string, native = true) => {
        const response = await call(token, modern, arguments_, state, ack);
        assert.equal(response.status, 200);
        assert.deepEqual(protocolError.parse(response.body).error, {
          code: -32602,
          ...(native ? { data: { reason: "invalid_request_state" } } : {}),
        });
        assert.ok(!JSON.stringify(response.body).includes(state));
      };
      await assertInvalidState(pilot, { file: { ...file, name: "other.png" } }, requestState);
      await assertInvalidState(pilot, { ...args, workspaceId: randomUUID() }, requestState);
      await assertInvalidState(pilot, args, "00000000-0000-0000-0000-000000000000");
      await assertInvalidState(ordinary, args, requestState, false);
      await ownerPool.query("UPDATE auth.oauth_connections SET mcp_file_transfer_enabled = TRUE WHERE connection_id = $1", [ordinaryId]);
      await assertInvalidState(ordinary, args, requestState);
      resultOf(await call(pilot, legacy, { complete: requestState }, undefined, {}), toolError);

      const generic = resultOf(await call(pilot, legacy, {
        begin: { mimeType: file.mimeType, sizeBytes: file.size, sha256: sha256(bytes) },
      }, undefined, {}), z.object({ structuredContent: z.object({ data: z.object({ sessionId: z.guid(), upload: target }) }) }))
        .structuredContent.data;
      await assertInvalidState(pilot, args, generic.sessionId);
      assert.equal(new URL(generic.upload.url).searchParams.get("X-Amz-Expires"), "900");
      const legacyMissingPut = resultOf(await call(pilot, legacy, { complete: generic.sessionId }, undefined, {}), toolError);
      const legacyRecovery = toolErrorEnvelope.parse(JSON.parse(legacyMissingPut.content[0].text)).error;
      assert.equal(legacyRecovery.code, nativeRecovery.code);
      assert.match(legacyRecovery.message, /retry complete with the same sessionId/u);
      assert.doesNotMatch(legacyRecovery.message, /requestState/u);
      const put = async (destination: z.output<typeof target>) => {
        const response = await fetch(destination.url, { method: "PUT", headers: destination.headers, body: bytes });
        assert.equal(response.status, 200, await response.text());
      };
      await put(generic.upload);
      const legacyReceipt = resultOf(await call(pilot, legacy, { complete: generic.sessionId }, undefined, {}), receiptResult);
      await put(upload);
      const repeatedPut = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: bytes });
      assert.equal(repeatedPut.status, 412, await repeatedPut.text());
      // JSON field order is free to change between calls.
      const reordered = { file: { size: file.size, digest, mimeType: file.mimeType, name: file.name, id: file.id } };
      const completed = resultOf(await call(pilot, modern, reordered, requestState, ack), receiptResult);
      assert.notEqual(completed.structuredContent.data.mediaAssetId, legacyReceipt.structuredContent.data.mediaAssetId);
      await abortNative();
      const stagingKey = decodeURIComponent(signed.pathname).slice(bucketName.length + 2);
      await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key: stagingKey }));
      assert.deepEqual(resultOf(await call(pilot, modern, args, requestState, ack), receiptResult), completed);
      assert.deepEqual(resultOf(await call(pilot, legacy, { complete: generic.sessionId }, undefined, {}), receiptResult), legacyReceipt);
      await assertInvalidState(pilot, { ...args, workspaceId }, requestState);
      resultOf(await call(pilot, legacy, { complete: requestState }, undefined, {}), toolError);
      await ownerPool.query(
        "UPDATE content.image_upload_sessions SET expires_at = created_at + interval '1 millisecond' WHERE session_id = $1",
        [requestState],
      );
      await assertInvalidState(pilot, args, requestState);
      const assets = await ownerPool.query("SELECT 1 FROM content.media_assets WHERE workspace_id = $1", [workspaceId]);
      assert.equal(assets.rowCount, 2);
      const requestLog = JSON.stringify(logs.mock.calls.map(({ arguments: args }) => args));
      assert.ok(!requestLog.includes(requestState));
      assert.ok(!requestLog.includes(upload.url));
    } finally {
      await ownerPool.query("DELETE FROM auth.oauth_clients WHERE client_id = $1", [clientId]);
    }
  });
});
