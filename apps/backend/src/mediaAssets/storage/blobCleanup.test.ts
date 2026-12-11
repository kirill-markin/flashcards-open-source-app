import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { buildMediaBlobStorageKey } from "../storageKeys";
import {
  deletePermanentMediaBlobWithDependencies,
  MediaBlobCleanupStorageAmbiguousDeleteError,
  MediaBlobCleanupStorageConditionalConflictError,
  MediaBlobCleanupStorageTerminalError,
  MediaBlobCleanupStorageTransientError,
} from "./blobCleanup";
import { getMediaBlobCleanupS3Client } from "./config";
import {
  createS3Error,
  createTestS3Client,
  getTestMediaAssetsStorageConfig,
  testObservationScope,
  testSha256,
} from "./testHelpers";

const storageKey = buildMediaBlobStorageKey(testSha256);

function input() {
  return {
    sha256: testSha256,
    storageKey,
    cleanupGeneration: 7,
    renewLease: async () => {},
    signal: new AbortController().signal,
    observationScope: testObservationScope,
  };
}

async function removeWithSend(send: S3Client["send"]) {
  const client = createTestS3Client();
  client.send = send;
  return deletePermanentMediaBlobWithDependencies(input(), {
    s3Client: client,
    getMediaAssetsStorageConfigFn: getTestMediaAssetsStorageConfig,
  });
}

test("permanent blob cleanup requires exact-key absence after HEAD 404 or AWS HEAD 403", async () => {
  let calls = 0;
  assert.equal(await removeWithSend((async (command: unknown) => {
    calls += 1;
    assert.ok(command instanceof HeadObjectCommand);
    assert.equal(command.input.Key, storageKey);
    throw createS3Error(404, "NotFound", "missing");
  }) as S3Client["send"]), "not_found");
  assert.equal(calls, 1);

  const headError = createS3Error(403, "AccessDenied", "HEAD denied");
  const listError = createS3Error(403, "AccessDenied", "ListObjectsV2 denied");
  const listEcho = {
    $metadata: { httpStatusCode: 200 },
    Prefix: storageKey,
    MaxKeys: 1,
    Name: getTestMediaAssetsStorageConfig().bucketName,
  };
  for (const [response, expectedCause] of [
    [{ KeyCount: 0, IsTruncated: false }, null],
    [{
      KeyCount: 1,
      IsTruncated: true,
      NextContinuationToken: "next-page",
      Contents: [{ Key: `${storageKey}-longer` }],
    }, headError],
    [{ KeyCount: 1, IsTruncated: false, Contents: [{ Key: storageKey }] }, headError],
    [listError, listError],
    [{ KeyCount: 0, IsTruncated: false, $metadata: { httpStatusCode: 206 } }, TypeError],
    [{ KeyCount: 0, IsTruncated: true, NextContinuationToken: "next-page" }, TypeError],
    [{ KeyCount: 0, IsTruncated: false, Contents: [{ Key: storageKey }] }, TypeError],
    [{ KeyCount: 0, IsTruncated: false, Name: undefined }, TypeError],
    [{ KeyCount: 0, IsTruncated: false, Prefix: "another-prefix" }, TypeError],
    [{ IsTruncated: false }, TypeError],
    [{ KeyCount: 1, IsTruncated: false, Contents: [{ Key: "another-key" }] }, TypeError],
  ] as const) {
    const cleanupInput = input();
    const steps: Array<string> = [];
    const client = createTestS3Client();
    client.send = (async (command: unknown, options: { abortSignal: AbortSignal }) => {
      assert.equal(options.abortSignal, cleanupInput.signal);
      if (command instanceof HeadObjectCommand) {
        steps.push("HEAD");
        throw headError;
      }
      assert.ok(command instanceof ListObjectsV2Command);
      steps.push("LIST");
      assert.deepEqual(command.input, {
        Bucket: getTestMediaAssetsStorageConfig().bucketName,
        Prefix: storageKey,
        MaxKeys: 1,
      });
      if (response instanceof Error) throw response;
      return { ...listEcho, ...response };
    }) as S3Client["send"];
    const result = deletePermanentMediaBlobWithDependencies({
      ...cleanupInput,
      renewLease: async (phase) => { steps.push(phase); },
    }, {
      s3Client: client,
      getMediaAssetsStorageConfigFn: getTestMediaAssetsStorageConfig,
    });
    if (expectedCause === null) {
      assert.equal(await result, "not_found");
    } else {
      await assert.rejects(result, (error: unknown) => {
        assert.ok(error instanceof MediaBlobCleanupStorageTerminalError);
        assert.equal(error.operation, expectedCause === headError ? "head_object" : "list_objects");
        if (expectedCause === TypeError) {
          assert.match(String(error.cause), /did not confirm whether the exact cleanup key exists/u);
        } else {
          assert.equal(error.statusCode, 403);
          assert.equal(error.cause, expectedCause);
        }
        return true;
      });
    }
    assert.deepEqual(steps, ["head_object", "HEAD", "head_object", "LIST"]);
  }
});

test("permanent blob cleanup validates raw S3 LIST responses", { timeout: 10_000 }, async (context) => {
  const { bucketName } = getTestMediaAssetsStorageConfig();
  const validXml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucketName}</Name><Prefix>${storageKey}</Prefix><MaxKeys>1</MaxKeys><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>`;
  let listStatus = 200;
  let listBody = validXml;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.method === "HEAD") {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(listStatus, { "Content-Type": "application/xml" }).end(listBody);
  }).listen(0, "127.0.0.1");
  context.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const client = new S3Client({
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    endpoint: `http://127.0.0.1:${address.port}`,
    forcePathStyle: true,
    maxAttempts: 1,
  });
  context.after(() => client.destroy());
  const leasePhases: string[] = [];
  const attempt = () => deletePermanentMediaBlobWithDependencies({
    ...input(),
    signal: AbortSignal.timeout(3_000),
    renewLease: async (phase) => { leasePhases.push(phase); },
  }, {
    s3Client: client,
    getMediaAssetsStorageConfigFn: getTestMediaAssetsStorageConfig,
  });

  assert.equal(await attempt(), "not_found");
  const blankCount = validXml.replace("<KeyCount>0</KeyCount>", "<KeyCount/>");
  for (const xml of [
    blankCount.replace("<IsTruncated>false</IsTruncated>", "<IsTruncated/>"),
    blankCount,
    validXml.replace("<IsTruncated>false</IsTruncated>", "<IsTruncated/>"),
    validXml.replace("<KeyCount>0</KeyCount>", ""),
    validXml.replace("<KeyCount>0</KeyCount>", "<KeyCount>0.0</KeyCount>"),
    validXml.replace("</ListBucketResult>", `<Contents><Key>${storageKey}</Key></Contents></ListBucketResult>`),
    validXml.replace(
      "</ListBucketResult>",
      `<s3:Contents xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:Key>${storageKey}</s3:Key></s3:Contents></ListBucketResult>`,
    ),
    validXml.replace(
      "</ListBucketResult>",
      `<s3:CommonPrefixes xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:Prefix>${storageKey}</s3:Prefix></s3:CommonPrefixes></ListBucketResult>`,
    ),
    validXml.replace("<KeyCount>0</KeyCount>", "<KeyCount>0</KeyCount><KeyCount>1</KeyCount>"),
    validXml.replace("<IsTruncated>false</IsTruncated>", "<IsTruncated>0</IsTruncated>"),
    validXml.replace("<MaxKeys>1</MaxKeys>", "<MaxKeys>1.0</MaxKeys>"),
    validXml.replace("<ListBucketResult ", '<ListBucketResult KeyCount="0" ').replace(
      "<KeyCount>0</KeyCount>",
      "<KeyCount>1</KeyCount>",
    ),
  ]) {
    listBody = xml;
    await assert.rejects(attempt, (error: unknown) => (
      error instanceof MediaBlobCleanupStorageTerminalError
      && error.operation === "list_objects"
      && error.statusCode === 200
    ), xml);
  }

  listBody = validXml
    .replace("<KeyCount>0</KeyCount>", "<KeyCount>1</KeyCount>")
    .replace("</ListBucketResult>", `<Contents Key="${storageKey}-longer"><Key>${storageKey}</Key></Contents></ListBucketResult>`);
  await assert.rejects(attempt, (error: unknown) => (
    error instanceof MediaBlobCleanupStorageTerminalError
    && error.operation === "head_object"
    && error.statusCode === 403
  ));

  for (const [status, body] of [
    [503, "Service Unavailable"],
    [200, "<Error><Code>InternalError</Code><Message>Service Unavailable</Message></Error>"],
  ] as const) {
    listStatus = status;
    listBody = body;
    requests.length = 0;
    leasePhases.length = 0;
    await assert.rejects(attempt, (error: unknown) => (
      error instanceof MediaBlobCleanupStorageTransientError
      && error.operation === "list_objects"
      && error.statusCode === 503
      && error.cause instanceof Error
    ));
    assert.equal(requests[0], `HEAD /${bucketName}/${storageKey}`);
    const listRequests = requests.slice(1);
    assert.equal(listRequests.length, 3);
    for (const request of listRequests) {
      assert.match(request, /^GET /u);
      const url = new URL(request.slice(4), `http://127.0.0.1:${address.port}`);
      assert.equal(url.pathname, `/${bucketName}/`);
      assert.equal(url.searchParams.get("list-type"), "2");
      assert.equal(url.searchParams.get("prefix"), storageKey);
      assert.equal(url.searchParams.get("max-keys"), "1");
    }
    assert.deepEqual(leasePhases, Array(4).fill("head_object"));
  }
});

test("permanent blob cleanup deletes only the validated content-addressed key", async () => {
  const commands: Array<string> = [];
  assert.equal(await removeWithSend((async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      commands.push(`head:${String(command.input.Key)}`);
      return { ETag: "\"exact-etag\"" };
    }
    assert.ok(command instanceof DeleteObjectCommand);
    assert.equal(command.input.IfMatch, "\"exact-etag\"");
    commands.push(`delete:${String(command.input.Key)}`);
    return {};
  }) as S3Client["send"]), "deleted");
  assert.deepEqual(commands, [`head:${storageKey}`, `delete:${storageKey}`]);

  const client = createTestS3Client();
  client.send = (async () => assert.fail("Invalid cleanup input reached S3")) as S3Client["send"];
  for (const invalidInput of [
    { ...input(), storageKey: "media/uploads/staging-object" },
    { ...input(), sha256: "", storageKey: buildMediaBlobStorageKey("") },
  ]) {
    await assert.rejects(
      deletePermanentMediaBlobWithDependencies(invalidInput, {
        s3Client: client,
        getMediaAssetsStorageConfigFn: getTestMediaAssetsStorageConfig,
      }),
      /exact content-addressed storage key/u,
    );
  }
});

test("permanent blob cleanup renews its exact lease before every S3 operation", async () => {
  const commands: Array<string> = [];
  let renewals = 0;
  const client = createTestS3Client();
  client.send = (async (command: unknown) => {
    assert.ok(
      command instanceof HeadObjectCommand
      || command instanceof DeleteObjectCommand,
    );
    commands.push(command.constructor.name);
    return command instanceof HeadObjectCommand
      ? { ETag: "\"exact-etag\"" }
      : {};
  }) as S3Client["send"];
  assert.equal(
    await deletePermanentMediaBlobWithDependencies(
      {
        ...input(),
        renewLease: async () => {
          renewals += 1;
          if (renewals === 2) {
            throw new Error("exact cleanup lease was lost");
          }
        },
      },
      {
        s3Client: client,
        getMediaAssetsStorageConfigFn: getTestMediaAssetsStorageConfig,
      },
    ).then(
      () => "unexpected success",
      (error: unknown) => {
        assert.match(String(error), /exact cleanup lease was lost/u);
        return "lease rejected";
      },
    ),
    "lease rejected",
  );
  assert.equal(renewals, 2);
  assert.deepEqual(commands, ["HeadObjectCommand"]);
});

test("permanent blob cleanup treats DELETE 404 after HEAD success as idempotent success", async () => {
  const commands: Array<string> = [];
  assert.equal(await removeWithSend((async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      commands.push("head");
      return { ETag: "\"exact-etag\"" };
    }
    assert.ok(command instanceof DeleteObjectCommand);
    commands.push("delete");
    throw createS3Error(404, "NoSuchKey", "removed concurrently");
  }) as S3Client["send"]), "not_found");
  assert.deepEqual(commands, ["head", "delete"]);
});

test("permanent blob cleanup preserves an ambiguous conditional delete for durable reconciliation", async () => {
  let headCalls = 0;
  let deleteCalls = 0;
  await assert.rejects(
    removeWithSend((async (command: unknown) => {
      if (command instanceof HeadObjectCommand) {
        headCalls += 1;
        return { ETag: "\"exact-etag\"" };
      }
      assert.ok(command instanceof DeleteObjectCommand);
      assert.equal(command.input.IfMatch, "\"exact-etag\"");
      deleteCalls += 1;
      throw createS3Error(503, "SlowDown", "commit outcome unknown");
    }) as S3Client["send"]),
    (error: unknown) => (
      error instanceof MediaBlobCleanupStorageAmbiguousDeleteError
      && error.operation === "delete_object"
      && error.statusCode === 503
    ),
  );
  assert.equal(headCalls, 1);
  assert.equal(deleteCalls, 1);
});

test("permanent blob cleanup bounds retries for each non-mutating request", async () => {
  const headUnavailable = createS3Error(503, "SlowDown", "retry");
  const invalidListResponse = Object.assign(new Error("LIST response was not XML"), {
    $metadata: { httpStatusCode: 503 },
  });
  for (const operation of ["head_object", "list_objects"] as const) {
    const retryableError = operation === "head_object" ? headUnavailable : invalidListResponse;
    let headCalls = 0;
    let listCalls = 0;
    await assert.rejects(
      removeWithSend((async (command: unknown) => {
        if (command instanceof HeadObjectCommand) {
          headCalls += 1;
          if (operation === "list_objects") throw createS3Error(403, "AccessDenied", "HEAD denied");
        } else {
          assert.ok(command instanceof ListObjectsV2Command);
          listCalls += 1;
        }
        throw retryableError;
      }) as S3Client["send"]),
      (error: unknown) => (
        error instanceof MediaBlobCleanupStorageTransientError
        && error.operation === operation
        && error.statusCode === 503
        && error.cause === retryableError
      ),
    );
    assert.equal(headCalls, operation === "head_object" ? 3 : 1);
    assert.equal(listCalls, operation === "list_objects" ? 3 : 0);
  }
});

test("permanent blob cleanup retains its fence on a conditional delete conflict", async () => {
  await assert.rejects(
    removeWithSend((async (command: unknown) => {
      if (command instanceof HeadObjectCommand) {
        return { ETag: "\"replaced-object\"" };
      }
      assert.ok(command instanceof DeleteObjectCommand);
      throw createS3Error(
        412,
        "PreconditionFailed",
        "object no longer matches the observed ETag",
      );
    }) as S3Client["send"]),
    (error: unknown) => (
      error instanceof MediaBlobCleanupStorageConditionalConflictError
      && error.statusCode === 412
      && error.storageKey === storageKey
    ),
  );
});

test("permanent blob cleanup requires an exact ETag and disables SDK retries", async () => {
  let calls = 0;
  await assert.rejects(
    removeWithSend((async (command: unknown) => {
      calls += 1;
      assert.ok(command instanceof HeadObjectCommand);
      return {};
    }) as S3Client["send"]),
    (error: unknown) => (
      error instanceof MediaBlobCleanupStorageTerminalError
      && error.operation === "head_object"
    ),
  );
  assert.equal(calls, 1);
  assert.equal(await getMediaBlobCleanupS3Client().config.maxAttempts(), 1);
});
