import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { MediaAsset, MediaAssetUploadSession } from "../../mediaAssets/types";
import { maximumImageIngestionOriginalBytes } from "../../mediaAssets/validators";
import type { BackendObservationScope } from "../../observability/sentry/events";
import { HttpError } from "../../shared/errors";
import type { CardImageTrustedScope } from "./service";
import {
  beginCardImageUpload,
  cardImageUploadMimeTypes,
  completeCardImageUpload,
  decodeBoundedCardImageBase64,
  maximumCardImageUploadBytes,
  uploadCardImageFromBase64,
  type CardImageUploadDependencies,
  type CardImageUploadRequestContext,
} from "./upload";

const userId = "user-card-image-upload";
const workspaceId = "11111111-1111-4111-8111-111111111111";
const replicaId = "33333333-3333-4333-8333-333333333333";
const generatedMediaAssetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const generatedSessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const generatedClaimToken = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const generatedAttemptToken = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const now = "2026-11-30T12:00:00.000Z";
const scope: CardImageTrustedScope = { userId, workspaceId, replicaId };

// Synthetic bytes: the service never decodes an image itself, so the tests need none.
const sampleBytes = Buffer.from("synthetic card image bytes for the upload slice", "utf8");
const sampleBase64 = sampleBytes.toString("base64");
const sampleSha256 = createHash("sha256").update(sampleBytes).digest("hex");

const observationScope: BackendObservationScope = {
  service: "backend-api",
  requestId: "request-card-image-upload",
  route: "/mcp",
  method: "POST",
  userId,
  workspaceId,
  chatRequestId: null,
  runId: null,
  sessionId: null,
  clientAppVersion: null,
  clientPlatform: null,
};

function createRequestContext(maximumImageBytes?: number): CardImageUploadRequestContext {
  return {
    observationScope,
    signal: new AbortController().signal,
    ...(maximumImageBytes === undefined ? {} : { maximumImageBytes }),
  };
}

function createMediaAsset(overrides: Partial<MediaAsset>): MediaAsset {
  return {
    mediaAssetId: generatedMediaAssetId,
    workspaceId,
    mimeType: "image/jpeg",
    sizeBytes: 1234,
    sha256: "e".repeat(64),
    sourceUrl: null,
    createdAt: now,
    clientUpdatedAt: now,
    lastModifiedByReplicaId: replicaId,
    lastOperationId: `card-image-upload:${generatedMediaAssetId}`,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

function createUploadSession(overrides: Partial<MediaAssetUploadSession>): MediaAssetUploadSession {
  return {
    sessionId: generatedSessionId,
    workspaceId,
    mediaAssetId: generatedMediaAssetId,
    mediaBlobSha256: sampleSha256,
    stagingStorageKey: `media/uploads/workspaces/${workspaceId}/assets/${generatedMediaAssetId}/sessions/${generatedSessionId}`,
    blobStorageKey: `media/blobs/${sampleSha256}`,
    s3UploadId: "synthetic-upload-id",
    mimeType: "image/png",
    sizeBytes: sampleBytes.byteLength,
    partSizeBytes: sampleBytes.byteLength,
    partCount: 1,
    state: "active",
    sourceUrl: null,
    assetCreatedAt: now,
    clientUpdatedAt: now,
    lastModifiedByReplicaId: replicaId,
    lastOperationId: `card-image-upload:${generatedMediaAssetId}`,
    expiresAt: "2026-11-30T13:00:00.000Z",
    createdAt: now,
    completedAt: null,
    abortedAt: null,
    ...overrides,
  };
}

type Call = Readonly<{ name: string; args: ReadonlyArray<unknown> }>;

function createDependencies(overrides: Partial<CardImageUploadDependencies>): Readonly<{
  calls: Array<Call>;
  dependencies: CardImageUploadDependencies;
}> {
  const calls: Array<Call> = [];
  const uuids = [generatedMediaAssetId, generatedSessionId, generatedClaimToken, generatedAttemptToken];
  const record = (name: string, ...args: ReadonlyArray<unknown>): void => {
    calls.push({ name, args });
  };
  const dependencies: CardImageUploadDependencies = {
    assertUserHasWorkspaceAccess: async (...args) => record("assertUserHasWorkspaceAccess", ...args),
    ingestImageMediaAsset: async (input) => {
      record("ingestImageMediaAsset", input);
      return { mediaAsset: createMediaAsset({}), applied: true };
    },
    createUploadSession: async (request) => {
      record("createUploadSession", request);
      return { status: "upload_required", uploadSession: createUploadSession({}) };
    },
    presignUploadPart: async (request) => {
      record("presignUploadPart", request);
      return {
        partNumber: 1,
        method: "PUT",
        url: "https://storage.invalid/synthetic-presigned-part",
        expiresAt: "2026-11-30T12:15:00.000Z",
        headers: { "x-amz-checksum-sha256": "synthetic" },
      };
    },
    loadUploadSession: async (...args) => {
      record("loadUploadSession", ...args);
      return createUploadSession({});
    },
    completeUploadSession: async (request) => {
      record("completeUploadSession", request);
      return { mediaAsset: createMediaAsset({ mimeType: "image/png", sizeBytes: sampleBytes.byteLength, sha256: sampleSha256 }), applied: true };
    },
    createUuid: () => {
      const uuid = uuids.shift();
      assert.ok(uuid !== undefined, "no more synthetic UUIDs");
      return uuid;
    },
    now: () => new Date(now),
    ...overrides,
  };
  return { calls, dependencies };
}

function expectHttpError(statusCode: number, code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, statusCode);
    return true;
  };
}

test("base64 image bytes are decoded only inside the existing ingestion byte limit", () => {
  assert.equal(maximumCardImageUploadBytes, maximumImageIngestionOriginalBytes);
  assert.deepEqual(decodeBoundedCardImageBase64(sampleBase64, maximumCardImageUploadBytes), sampleBytes);
  assert.deepEqual(decodeBoundedCardImageBase64(sampleBase64.replace(/=+$/u, ""), maximumCardImageUploadBytes), sampleBytes);
  for (const mimeType of cardImageUploadMimeTypes) {
    assert.deepEqual(
      decodeBoundedCardImageBase64(`data:${mimeType};base64,${sampleBase64}`, maximumCardImageUploadBytes),
      sampleBytes,
    );
  }

  const eightBytes = Buffer.alloc(8, 7).toString("base64");
  const nineBytes = Buffer.alloc(9, 7).toString("base64");
  assert.equal(decodeBoundedCardImageBase64(eightBytes, 8).byteLength, 8);
  assert.throws(() => decodeBoundedCardImageBase64(nineBytes, 8), expectHttpError(413, "CARD_IMAGE_BYTES_TOO_LARGE"));
  // Refused on length alone, before any character of an oversized payload is examined or decoded.
  assert.throws(
    () => decodeBoundedCardImageBase64("!".repeat(1024), 8),
    expectHttpError(413, "CARD_IMAGE_BYTES_TOO_LARGE"),
  );

  for (const invalid of ["", "====", "AAAA AAAA", "AAAA\nAAAA", "AA-_", "AAAA=AAA", "A", "AAAAA", "AA=", "AAA=="]) {
    assert.throws(
      () => decodeBoundedCardImageBase64(invalid, maximumCardImageUploadBytes),
      expectHttpError(400, "CARD_IMAGE_BASE64_INVALID"),
      JSON.stringify(invalid),
    );
  }
  for (const unsupported of [
    `data:image/svg+xml;base64,${sampleBase64}`,
    `data:text/html;base64,${sampleBase64}`,
    `data:image/png,${sampleBase64}`,
  ]) {
    assert.throws(
      () => decodeBoundedCardImageBase64(unsupported, maximumCardImageUploadBytes),
      (error: unknown) => {
        expectHttpError(415, "CARD_IMAGE_MEDIA_TYPE_UNSUPPORTED")(error);
        // A refusal names the declared type and never echoes payload data back into a message.
        assert.equal((error as HttpError).message.includes(sampleBase64.slice(0, 12)), false);
        return true;
      },
      unsupported.slice(0, 30),
    );
  }
});

test("a location is never fetched: URL-shaped input is refused with no network or storage call", async (context) => {
  // Reserved documentation names only; nothing here resolves or is contacted.
  const locations = [
    "https://images.example.test/diagram.png",
    "http://images.example.test/diagram.png",
    "//images.example.test/diagram.png",
    "ftp://files.example.test/diagram.png",
    "file:///synthetic/diagram.png",
    "  HTTPS://images.example.test/diagram.png",
  ];
  let fetchCalls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    fetchCalls += 1;
    throw new Error("The card image upload slice must never use the network.");
  });
  const { calls, dependencies } = createDependencies({});

  for (const location of locations) {
    assert.throws(
      () => decodeBoundedCardImageBase64(location, maximumCardImageUploadBytes),
      expectHttpError(400, "CARD_IMAGE_REMOTE_FETCH_UNSUPPORTED"),
      location,
    );
    await assert.rejects(
      uploadCardImageFromBase64(scope, { imageBase64: location }, createRequestContext(), dependencies),
      expectHttpError(400, "CARD_IMAGE_REMOTE_FETCH_UNSUPPORTED"),
      location,
    );
  }
  assert.equal(fetchCalls, 0);
  assert.deepEqual(calls, []);
});

test("inline upload hands bounded bytes to the existing image ingestion as the trusted actor", async () => {
  const { calls, dependencies } = createDependencies({});

  const result = await uploadCardImageFromBase64(scope, { imageBase64: sampleBase64 }, createRequestContext(), dependencies);

  assert.deepEqual(calls.map((call) => call.name), ["assertUserHasWorkspaceAccess", "ingestImageMediaAsset"]);
  assert.deepEqual(calls[0]?.args, [userId, workspaceId]);
  assert.deepEqual(calls[1]?.args, [{
    userId,
    workspaceId,
    metadata: {
      mediaAssetId: generatedMediaAssetId,
      // Provenance is never taken from a caller: nothing was fetched, so there is no source.
      sourceUrl: null,
      createdAt: now,
      clientUpdatedAt: now,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: `card-image-upload:${generatedMediaAssetId}`,
    },
    imageBytes: sampleBytes,
    observationScope,
  }]);
  assert.deepEqual(result, {
    workspaceId,
    mediaAssetId: generatedMediaAssetId,
    mimeType: "image/jpeg",
    sizeBytes: 1234,
    sha256: "e".repeat(64),
  });
});

test("inline upload refuses bad input before storage and lets ingestion's own verdict through", async () => {
  const { calls, dependencies } = createDependencies({});
  await assert.rejects(
    uploadCardImageFromBase64(scope, { imageBase64: "not base64!" }, createRequestContext(), dependencies),
    expectHttpError(400, "CARD_IMAGE_BASE64_INVALID"),
  );
  await assert.rejects(
    uploadCardImageFromBase64(scope, { imageBase64: Buffer.alloc(9, 7).toString("base64") }, createRequestContext(8), dependencies),
    expectHttpError(413, "CARD_IMAGE_BYTES_TOO_LARGE"),
  );
  // A surface may lower the ceiling to fit its own request body, never raise it past ingestion's.
  await assert.rejects(
    uploadCardImageFromBase64(
      scope,
      { imageBase64: sampleBase64 },
      createRequestContext(maximumImageIngestionOriginalBytes + 1),
      dependencies,
    ),
    (error: unknown) => error instanceof RangeError,
  );
  await assert.rejects(
    uploadCardImageFromBase64({ ...scope, replicaId: "not-a-replica" }, { imageBase64: sampleBase64 }, createRequestContext(), dependencies),
    (error: unknown) => error instanceof HttpError && error.statusCode === 400,
  );
  assert.deepEqual(calls, []);

  const denied = createDependencies({
    assertUserHasWorkspaceAccess: async () => {
      throw new HttpError(404, "Workspace not found", "WORKSPACE_NOT_FOUND");
    },
  });
  await assert.rejects(
    uploadCardImageFromBase64(scope, { imageBase64: sampleBase64 }, createRequestContext(), denied.dependencies),
    expectHttpError(404, "WORKSPACE_NOT_FOUND"),
  );
  assert.deepEqual(denied.calls, []);

  const undecodable = createDependencies({
    ingestImageMediaAsset: async () => {
      throw new HttpError(400, "Image bytes could not be decoded as JPEG, PNG, or WebP.", "MEDIA_ASSET_IMAGE_DECODE_FAILED");
    },
  });
  await assert.rejects(
    uploadCardImageFromBase64(scope, { imageBase64: sampleBase64 }, createRequestContext(), undecodable.dependencies),
    expectHttpError(400, "MEDIA_ASSET_IMAGE_DECODE_FAILED"),
  );
});

test("an upload URL is issued for one declared image through the existing upload session flow", async () => {
  const { calls, dependencies } = createDependencies({});
  const requestContext = createRequestContext();

  const result = await beginCardImageUpload(scope, {
    mimeType: "IMAGE/PNG",
    sizeBytes: sampleBytes.byteLength,
    sha256: sampleSha256.toUpperCase(),
  }, requestContext, dependencies);

  assert.deepEqual(calls.map((call) => call.name), ["assertUserHasWorkspaceAccess", "createUploadSession", "presignUploadPart"]);
  assert.deepEqual(calls[1]?.args, [{
    userId,
    workspaceId,
    sessionId: generatedSessionId,
    claimToken: generatedClaimToken,
    input: {
      mediaAssetId: generatedMediaAssetId,
      mimeType: "image/png",
      sizeBytes: sampleBytes.byteLength,
      sha256: sampleSha256,
      // One part carrying the whole file, so its checksum is the file's and one ETag completes it.
      partSizeBytes: sampleBytes.byteLength,
      partCount: 1,
      sourceUrl: null,
      createdAt: now,
      clientUpdatedAt: now,
      lastModifiedByReplicaId: replicaId,
      lastOperationId: `card-image-upload:${generatedMediaAssetId}`,
    },
    observationScope,
    signal: requestContext.signal,
  }]);
  assert.deepEqual(calls[2]?.args, [{
    session: createUploadSession({}),
    part: { partNumber: 1, sha256: sampleSha256 },
    observationScope,
  }]);
  assert.deepEqual(result, {
    status: "upload_required",
    workspaceId,
    mediaAssetId: generatedMediaAssetId,
    uploadSessionId: generatedSessionId,
    expiresAt: "2026-11-30T13:00:00.000Z",
    upload: {
      method: "PUT",
      url: "https://storage.invalid/synthetic-presigned-part",
      expiresAt: "2026-11-30T12:15:00.000Z",
      headers: { "x-amz-checksum-sha256": "synthetic" },
    },
  });
});

test("an upload whose bytes the workspace already stores is ready without a URL", async () => {
  const { calls, dependencies } = createDependencies({
    createUploadSession: async () => ({
      status: "already_available",
      mediaAsset: createMediaAsset({ mimeType: "image/png" }),
      applied: true,
    }),
  });

  const result = await beginCardImageUpload(scope, {
    mimeType: "image/png",
    sizeBytes: sampleBytes.byteLength,
    sha256: sampleSha256,
  }, createRequestContext(), dependencies);

  assert.deepEqual(calls.map((call) => call.name), ["assertUserHasWorkspaceAccess"]);
  assert.deepEqual(result, {
    status: "ready",
    workspaceId,
    mediaAssetId: generatedMediaAssetId,
    mimeType: "image/png",
    sizeBytes: 1234,
    sha256: "e".repeat(64),
  });
});

test("an upload URL is refused for anything but a bounded raster image", async () => {
  const { calls, dependencies } = createDependencies({});
  const valid = { mimeType: "image/webp", sizeBytes: 2048, sha256: sampleSha256 };
  const begin = (input: Readonly<{ mimeType: string; sizeBytes: number; sha256: string }>): Promise<unknown> =>
    beginCardImageUpload(scope, input, createRequestContext(), dependencies);

  for (const mimeType of ["image/svg+xml", "image/gif", "text/html", "application/octet-stream", "image/png; charset=utf-8", ""]) {
    await assert.rejects(begin({ ...valid, mimeType }), expectHttpError(415, "CARD_IMAGE_MEDIA_TYPE_UNSUPPORTED"), mimeType);
  }
  for (const sizeBytes of [0, -1, 1.5, Number.NaN, maximumCardImageUploadBytes + 1]) {
    await assert.rejects(
      begin({ ...valid, sizeBytes }),
      sizeBytes === maximumCardImageUploadBytes + 1
        ? expectHttpError(413, "CARD_IMAGE_BYTES_TOO_LARGE")
        : expectHttpError(400, "CARD_IMAGE_UPLOAD_SIZE_INVALID"),
      String(sizeBytes),
    );
  }
  for (const sha256 of ["", "abc", "g".repeat(64), `${sampleSha256}00`]) {
    await assert.rejects(begin({ ...valid, sha256 }), expectHttpError(400, "CARD_IMAGE_UPLOAD_SHA256_INVALID"), sha256);
  }
  assert.deepEqual(calls, []);
});

test("completion finishes the caller's own single-part image session with the stored checksum", async () => {
  const { calls, dependencies } = createDependencies({});
  const requestContext = createRequestContext();

  const result = await completeCardImageUpload(scope, {
    uploadSessionId: generatedSessionId.toUpperCase(),
    eTag: "\"synthetic-etag\"",
  }, requestContext, dependencies);

  assert.deepEqual(calls.map((call) => call.name), ["assertUserHasWorkspaceAccess", "loadUploadSession", "completeUploadSession"]);
  assert.deepEqual(calls[1]?.args, [userId, workspaceId, generatedSessionId]);
  assert.deepEqual(calls[2]?.args, [{
    userId,
    session: createUploadSession({}),
    // The checksum is the one the session was opened with, never one supplied at completion.
    parts: [{ partNumber: 1, eTag: "\"synthetic-etag\"", sha256: sampleSha256 }],
    attemptToken: generatedMediaAssetId,
    observationScope,
  }]);
  assert.deepEqual(result, {
    workspaceId,
    mediaAssetId: generatedMediaAssetId,
    mimeType: "image/png",
    sizeBytes: sampleBytes.byteLength,
    sha256: sampleSha256,
  });
});

test("completion refuses sessions this flow did not open and malformed input", async () => {
  const foreignSessions: ReadonlyArray<Partial<MediaAssetUploadSession>> = [
    { mimeType: "video/mp4" },
    { mimeType: "image/svg+xml" },
    { partCount: 2 },
    { sizeBytes: maximumCardImageUploadBytes + 1, partSizeBytes: maximumCardImageUploadBytes + 1 },
    { workspaceId: "99999999-9999-4999-8999-999999999999" },
    { lastModifiedByReplicaId: "55555555-5555-4555-8555-555555555555" },
  ];
  for (const overrides of foreignSessions) {
    const { calls, dependencies } = createDependencies({
      loadUploadSession: async () => createUploadSession(overrides),
    });
    await assert.rejects(
      completeCardImageUpload(scope, { uploadSessionId: generatedSessionId, eTag: "etag" }, createRequestContext(), dependencies),
      expectHttpError(409, "CARD_IMAGE_UPLOAD_SESSION_UNSUPPORTED"),
      JSON.stringify(overrides),
    );
    assert.equal(calls.some((call) => call.name === "completeUploadSession"), false);
  }

  const { calls, dependencies } = createDependencies({});
  await assert.rejects(
    completeCardImageUpload(scope, { uploadSessionId: "not-a-uuid", eTag: "etag" }, createRequestContext(), dependencies),
    (error: unknown) => error instanceof HttpError && error.statusCode === 400,
  );
  for (const eTag of ["", "   ", "x".repeat(257), "line\nbreak"]) {
    await assert.rejects(
      completeCardImageUpload(scope, { uploadSessionId: generatedSessionId, eTag }, createRequestContext(), dependencies),
      expectHttpError(400, "CARD_IMAGE_UPLOAD_ETAG_INVALID"),
      JSON.stringify(eTag.slice(0, 12)),
    );
  }
  assert.deepEqual(calls, []);
});
