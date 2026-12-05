import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { writeAdminFirstLaunchSnapshotToS3 } from "../globalMetrics/storage";
import type { AdminFirstLaunchSnapshot } from "../levelOneReports/firstLaunchSnapshot";
import { createBackendObservationScope } from "../observability/sentry";
import { createApp } from "../server/app";

test("the private First launch route serves the exact last successful conditional S3 write", {
  timeout: 10_000,
}, async (context) => {
  const bucketName = "snapshot-test";
  const objectKey = "admin/first-launch-v1.json";
  const objectPath = `/${bucketName}/${objectKey}`;
  let body: string | null = null;
  let publishOnList: string | null = null;
  let hideMissing = true;
  let readDenied = false;
  let revision = 0;
  let storageRequests = 0;
  let conflicts = 0;
  let holdNextPut = false;
  const putBarrier = new EventEmitter();
  const etag = () => `"first-launch-${revision}"`;
  const server = createServer(async (request, response) => {
    storageRequests += 1;
    const url = new URL(request.url ?? "/", "http://localhost");
    const xml = { "Content-Type": "application/xml" };
    if (url.pathname === `/${bucketName}/` && request.method === "GET"
      && url.searchParams.get("list-type") === "2" && url.searchParams.get("prefix") === objectKey
      && url.searchParams.get("max-keys") === "1") {
      if (publishOnList !== null) {
        body = publishOnList;
        publishOnList = null;
        revision += 1;
      }
      const contents = body === null ? "" : `<Contents><Key>${objectKey}</Key></Contents>`;
      response.writeHead(200, xml).end(
        `<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>${Number(body !== null)}</KeyCount>${contents}</ListBucketResult>`,
      );
      return;
    }
    if (url.pathname !== objectPath) {
      response.writeHead(400).end();
      return;
    }
    if (request.method === "GET") {
      if (readDenied || (hideMissing && body === null)) {
        response.writeHead(403, xml).end("<Error><Code>AccessDenied</Code></Error>");
      } else if (body === null) {
        response.writeHead(404, xml).end("<Error><Code>NoSuchKey</Code></Error>");
      } else {
        response.writeHead(200, { "Content-Type": "application/json", ETag: etag() }).end(body);
      }
      return;
    }
    if (request.method !== "PUT") {
      response.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (holdNextPut) {
      holdNextPut = false;
      const released = once(putBarrier, "released");
      putBarrier.emit("held");
      await released;
    }
    const matches = body === null ? request.headers["if-none-match"] === "*" : request.headers["if-match"] === etag();
    if (!matches) {
      conflicts += 1;
      response.writeHead(412, xml).end("<Error><Code>PreconditionFailed</Code></Error>");
      return;
    }
    revision += 1;
    body = Buffer.concat(chunks).toString("utf8");
    response.writeHead(200, { ETag: etag() }).end();
  }).listen(0, "127.0.0.1");
  context.after(() => {
    putBarrier.emit("released");
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");

  const adminOrigin = "https://admin.example.test";
  const environment = {
    AWS_ACCESS_KEY_ID: "fixture",
    AWS_SECRET_ACCESS_KEY: "fixture",
    AWS_REGION: "us-east-1",
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    GLOBAL_METRICS_S3_BUCKET_NAME: bucketName,
    ADMIN_FIRST_LAUNCH_S3_OBJECT_KEY: objectKey,
    AUTH_MODE: "none",
    ALLOW_INSECURE_LOCAL_AUTH: "true",
    BACKEND_ALLOWED_ORIGINS: adminOrigin,
  };
  const oldEnvironment = Object.fromEntries(Object.keys(environment).map((name) => [name, process.env[name]]));
  Object.assign(process.env, environment);
  context.after(() => {
    for (const [name, value] of Object.entries(oldEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const app = createApp("/v1");
  const path = "/v1/admin/reports/first-launch-snapshot";
  const request = () => app.request(`http://localhost${path}?key=another-object`, { headers: { origin: adminOrigin } });
  const denied = await app.request(`https://api.example.test${path}`);
  assert.equal(denied.status, 403);
  assert.equal(storageRequests, 0);

  const missing = await request();
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { code: string }).code, "ADMIN_FIRST_LAUNCH_SNAPSHOT_NOT_READY");
  assert.equal(missing.headers.get("Cache-Control"), "private, no-store");

  const fixture: AdminFirstLaunchSnapshot = {
    schemaVersion: 1,
    from: "2026-09-02",
    to: "2027-01-10",
    report: { generatedAtUtc: "2027-01-10T01:00:00.000Z", groups: [] },
  };
  const scope = createBackendObservationScope(
    "global-metrics-snapshot", null, null, null, null, null, null, null, null, null, null,
  );
  const publish = (snapshot: AdminFirstLaunchSnapshot) => writeAdminFirstLaunchSnapshotToS3(scope, snapshot);
  // The publisher has ListBucket, so an unseeded GET returns NoSuchKey.
  hideMissing = false;
  const seed = await publish(fixture);
  assert.deepEqual(seed.snapshot, fixture);
  const latest: AdminFirstLaunchSnapshot = {
    ...fixture,
    report: {
      generatedAtUtc: "2027-01-10T01:20:00.000Z",
      groups: [{
        key: "all",
        firstLaunchCount: 20,
        reviewScreenCount: 17,
        revealedCount: 12,
        oneReviewCount: 10,
        reviewAndCardAddedCount: 8,
        twoReviewsCount: 5,
        twoReviewDaysCount: 3,
        engagedReturningCount: 1,
        maturingCount: 4,
      }],
    },
  };
  holdNextPut = true;
  const putHeld = once(putBarrier, "held");
  const older = publish({ ...fixture, report: { ...fixture.report, generatedAtUtc: "2027-01-10T01:10:00.000Z" } });
  await putHeld;
  try {
    await publish(latest);
  } finally {
    putBarrier.emit("released");
  }
  assert.deepEqual((await older).snapshot, latest);
  assert.deepEqual((await publish(latest)).snapshot, latest);
  assert.equal(conflicts, 1);
  assert.equal(revision, 2);

  const served = await request();
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("Cache-Control"), "private, no-store");
  assert.equal(served.headers.get("Access-Control-Allow-Origin"), adminOrigin);
  assert.equal(served.headers.get("Access-Control-Allow-Credentials"), "true");
  assert.deepEqual(await served.json(), latest);

  readDenied = true;
  const forbidden = await request();
  assert.equal(forbidden.status, 503);
  assert.equal((await forbidden.json() as { code: string }).code, "ADMIN_FIRST_LAUNCH_SNAPSHOT_UNAVAILABLE");
  readDenied = false;
  body = JSON.stringify({ ...latest, report: { ...latest.report, unexpected: "private-fixture" } });
  const invalid = await request();
  assert.equal(invalid.status, 503);
  assert.doesNotMatch(await invalid.text(), /private-fixture/);
  assert.deepEqual((await publish(latest)).snapshot, latest);
  assert.equal(revision, 3);

  body = JSON.stringify({ ...latest, schemaVersion: 2 });
  await assert.rejects(publish(latest), /newer schema version/);
  assert.equal(revision, 3);

  body = null;
  hideMissing = true;
  publishOnList = JSON.stringify(latest);
  const simultaneousPublication = await request();
  assert.equal(simultaneousPublication.status, 200);
  assert.deepEqual(await simultaneousPublication.json(), latest);
});
