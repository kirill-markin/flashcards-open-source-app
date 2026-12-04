import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createBackendObservationScope } from "../observability/sentry";
import { createApp } from "../server/app";
import { projectLevelOneDashboardSnapshot } from "./levelOneDashboardProjection";
import { buildLevelOneSnapshotRange } from "./levelOneDashboardSnapshot";
import { firstLaunchSteps } from "./levelOneFunnelSteps";
import type { LevelOneDashboardReportInputs } from "./levelOneReportInputs";
import { writeLevelOneDashboardSnapshotToS3 } from "./storage";

function buildReport(generatedAtUtc: string, lateDelivery: boolean): LevelOneDashboardReportInputs {
  const range = buildLevelOneSnapshotRange(new Date(generatedAtUtc));
  const weeks = Array.from({ length: 19 }, (_, index) => {
    const sunday = new Date(`${range.to}T00:00:00Z`);
    sunday.setUTCDate(sunday.getUTCDate() - 7 * (18 - index));
    const monday = new Date(sunday.getTime());
    monday.setUTCDate(monday.getUTCDate() - 6);
    const key = monday.toISOString().slice(0, 10);
    return { key, from: key < range.from ? range.from : key, to: sunday.toISOString().slice(0, 10) };
  });
  const final = (value: number) => ({ status: "final", value } as const);
  const provisional = (value: number) => ({ status: "provisional", value } as const);
  const unavailable = { status: "unavailable", value: null } as const;
  return {
    today: generatedAtUtc.slice(0, 10),
    generatedAtUtc,
    range,
    period: "week",
    firstLaunch: {
      coverageFrom: "2026-09-01",
      isProvisional: false,
      steps: firstLaunchSteps.map(([id], index) => ({
        id,
        isLowerBound: index >= 4,
        count: final([467, 318, 296, 144, 139, 102, 79, 14][index] + (lateDelivery ? 49 : 0)),
      })),
    },
    whoPaidUs: weeks.map((bucket) => {
      const sourceCovered = bucket.to !== "2026-12-27" || lateDelivery;
      return {
        bucket,
        counts: {
          trial: { ...final(21), sourceCovered, distinctParticipantLowerBound: 20 },
          first: { ...provisional(lateDelivery ? 123 : 79), sourceCovered, distinctParticipantLowerBound: 23 },
          recurring: { ...final(486), sourceCovered, distinctParticipantLowerBound: lateDelivery ? 23 : null },
          cancellations: {
            ...final(90), sourceCovered: true, distinctParticipantLowerBound: bucket.to === "2026-12-27" ? 20 : 19,
          },
        },
      };
    }),
    whoStudied: weeks.map((bucket) => ({
      bucket, counts: { new: final(lateDelivery ? 118 : 97), returning: final(lateDelivery ? 27 : 0) },
    })),
    whoOpenedTheApp: weeks.map((bucket) => ({
      bucket, counts: { new: final(240), returning: final(201) },
    })),
    whoSawUs: weeks.map((bucket) => ({
      bucket,
      counts: {
        "web-engaged": bucket.to < "2026-09-22" ? unavailable
          : bucket.to === "2026-10-04" ? final(0)
          : bucket.to === "2026-10-11" ? final(3)
          : provisional(283),
        "app-store": { ...final(82), storeFreshness: "final", wholeBucketDelivered: bucket.to !== "2026-12-27" || lateDelivery },
        "google-play": bucket.to === "2027-01-03" && !lateDelivery
          ? { ...provisional(189), storeFreshness: "not-final", wholeBucketDelivered: true }
          : { ...final(189), storeFreshness: "final", wholeBucketDelivered: bucket.to !== "2026-12-27" || lateDelivery },
      },
    })),
  };
}

test("publishes only approved estimates through the S3-backed public route and preserves released bins", { timeout: 10_000 }, async (context) => {
  const key = "/snapshot-test/v1/level-1-dashboard.json";
  let body: string | null = null;
  let revision = 0;
  let reads = 0;
  let conflicts = 0;
  let holdConcurrentSeedReads = false;
  let concurrentSeedReads = 0;
  let releaseFirstSeedRead: (() => void) | undefined;
  const etag = () => `"fixture-${revision}"`;
  const server = createServer(async (request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname !== key) {
      response.writeHead(400).end();
      return;
    }
    if (request.method === "GET") {
      reads += 1;
      if (body === null) {
        if (holdConcurrentSeedReads) {
          concurrentSeedReads += 1;
          if (concurrentSeedReads === 1) {
            await new Promise<void>((resolve) => { releaseFirstSeedRead = resolve; });
          } else {
            releaseFirstSeedRead?.();
          }
        }
        response.writeHead(404, { "Content-Type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json", ETag: etag() }).end(body);
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const expected = body === null ? request.headers["if-none-match"] === "*" : request.headers["if-match"] === etag();
    if (request.method !== "PUT" || !expected) {
      conflicts += 1;
      response.writeHead(412, { "Content-Type": "application/xml" }).end("<Error><Code>PreconditionFailed</Code></Error>");
      return;
    }
    revision += 1;
    body = Buffer.concat(chunks).toString("utf8");
    response.writeHead(200, { ETag: etag() }).end();
  }).listen(0, "127.0.0.1");
  context.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");

  const environment = {
    AWS_ACCESS_KEY_ID: "fixture",
    AWS_SECRET_ACCESS_KEY: "fixture",
    AWS_REGION: "us-east-1",
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    GLOBAL_METRICS_S3_BUCKET_NAME: "snapshot-test",
    LEVEL_ONE_DASHBOARD_S3_OBJECT_KEY: "v1/level-1-dashboard.json",
    GLOBAL_METRICS_VISIBLE: "true",
    AUTH_MODE: "none",
    ALLOW_INSECURE_LOCAL_AUTH: "true",
    BACKEND_ALLOWED_ORIGINS: "https://app.example.test",
    REPORTING_DB_SECRET_ARN: "",
    REPORTING_DATABASE_URL: "",
    DATABASE_URL: "",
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
  const url = "http://localhost/v1/global/level-1-dashboard";
  const request = { headers: { origin: "https://website.example.test" } };
  const scope = createBackendObservationScope("global-metrics-snapshot", null, null, null, null, null, null, null, null, null, null);
  const publish = (report: LevelOneDashboardReportInputs) => writeLevelOneDashboardSnapshotToS3(
    scope, (previous) => projectLevelOneDashboardSnapshot(report, previous),
  );

  const unseeded = await app.request(url, request);
  assert.equal(unseeded.status, 503);
  assert.match(await unseeded.text(), /Global metrics snapshot is unavailable/);

  holdConcurrentSeedReads = true;
  const initialReport = buildReport("2027-01-11T01:00:00Z", false);
  const sparseFunnel = (isProvisional: boolean) => projectLevelOneDashboardSnapshot({
    ...initialReport,
    firstLaunch: {
      ...initialReport.firstLaunch,
      isProvisional,
      steps: initialReport.firstLaunch.steps.map((step, index) => ({
        ...step,
        count: {
          value: isProvisional && index === 0 ? 1 : 0,
          status: isProvisional ? "provisional" : "final",
        },
      })),
    },
  }, null).firstLaunch;
  assert.deepEqual(sparseFunnel(false), sparseFunnel(true));
  const [seed, concurrentSeed] = await Promise.all([publish(initialReport), publish(initialReport)]);
  assert.equal(conflicts, 1);
  assert.equal(revision, 1);
  assert.deepEqual(seed.snapshot, concurrentSeed.snapshot);
  const first = seed.snapshot;
  assert.equal(first.to, "2027-01-10");
  assert.equal(first.from, "2026-09-03");
  const response = await app.request(url, request);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
  const served = await response.json() as typeof first;
  assert.deepEqual(served, first);
  assert.deepEqual(Object.keys(served).sort(), [
    "firstLaunch", "from", "generatedAtUtc", "period", "schemaVersion", "to", "whoOpenedTheApp", "whoPaidUs", "whoSawUs", "whoStudied",
  ]);
  assert.equal(served.firstLaunch.isProvisional, true);
  assert.deepEqual(served.firstLaunch.steps[0].count, { status: "provisional", value: 450 });
  assert.deepEqual(served.firstLaunch.steps[7].count, { status: "withheld", value: null });
  const withheld = { status: "withheld", value: null };
  const unavailable = { status: "unavailable", value: null };
  const week = <Week extends { to: string }>(chart: ReadonlyArray<Week>, to: string): Week => {
    const entry = chart.find((row) => row.to === to);
    assert.ok(entry, `Fixture week ending ${to} is missing.`);
    return entry;
  };
  assert.deepEqual(first.whoPaidUs[0].counts, { trial: withheld, first: withheld, recurring: withheld, cancellations: withheld });
  assert.deepEqual(week(first.whoPaidUs, "2026-12-20").counts, {
    trial: withheld,
    first: { status: "provisional", value: 75 },
    recurring: withheld,
    cancellations: withheld,
  });
  assert.deepEqual(week(first.whoPaidUs, "2026-12-27").counts, {
    trial: unavailable,
    first: unavailable,
    recurring: unavailable,
    cancellations: { status: "final", value: 75 },
  });
  assert.deepEqual(week(first.whoPaidUs, "2027-01-03").counts.first, withheld);
  assert.deepEqual(week(first.whoStudied, "2027-01-03").counts.returning, withheld);
  assert.deepEqual(week(first.whoSawUs, "2026-09-20").counts["web-engaged"], unavailable);
  assert.deepEqual(week(first.whoSawUs, "2026-10-04").counts["web-engaged"], withheld);
  assert.deepEqual(week(first.whoSawUs, "2026-10-11").counts["web-engaged"], withheld);
  assert.deepEqual(week(first.whoSawUs, "2026-12-27").counts["app-store"], unavailable);
  assert.deepEqual(week(first.whoSawUs, "2026-12-27").counts["google-play"], unavailable);
  assert.deepEqual(week(first.whoSawUs, "2027-01-03").counts["google-play"], unavailable);

  const later = (await publish(buildReport("2027-01-17T23:59:59Z", true))).snapshot;
  assert.equal(later.to, first.to);
  assert.deepEqual(later.firstLaunch, first.firstLaunch);
  assert.deepEqual(week(later.whoPaidUs, "2026-12-20"), week(first.whoPaidUs, "2026-12-20"));
  assert.deepEqual(week(later.whoPaidUs, "2026-12-27").counts, {
    trial: withheld,
    first: { status: "provisional", value: 100 },
    recurring: { status: "final", value: 475 },
    cancellations: { status: "final", value: 75 },
  });
  assert.deepEqual(week(later.whoPaidUs, "2027-01-03").counts.first, { status: "provisional", value: 100 });
  assert.deepEqual(week(later.whoStudied, "2027-01-03"), week(first.whoStudied, "2027-01-03"));
  assert.equal(week(later.whoSawUs, "2026-12-27").counts["app-store"].value, 75);
  assert.equal(week(later.whoSawUs, "2026-12-27").counts["google-play"].value, 175);
  assert.equal(week(later.whoSawUs, "2027-01-03").counts["google-play"].value, 175);

  const next = (await publish(buildReport("2027-01-18T00:00:00Z", true))).snapshot;
  assert.equal(next.to, "2027-01-17");
  assert.deepEqual(week(next.whoPaidUs, "2026-12-20").counts.first, { status: "provisional", value: 75 });
  assert.deepEqual(week(next.whoPaidUs, "2027-01-03"), week(later.whoPaidUs, "2027-01-03"));
  assert.equal(first.whoPaidUs[1].to, next.whoPaidUs[0].to);
  assert.equal(first.whoPaidUs[1].counts.first.value, 75);
  assert.deepEqual(next.whoPaidUs[0].counts, { trial: withheld, first: withheld, recurring: withheld, cancellations: withheld });
  assert.deepEqual(next.whoStudied[0].counts, { new: withheld, returning: withheld });
  assert.deepEqual((await publish(buildReport("2027-01-17T22:00:00Z", false))).snapshot, next);

  const readsBeforeNonDataRequests = reads;
  assert.equal((await app.request(`${url}?from=2027-01-01`, request)).status, 400);
  const preflight = await app.request(url, {
    method: "OPTIONS",
    headers: { ...request.headers, "Access-Control-Request-Method": "GET" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "*");
  process.env.GLOBAL_METRICS_VISIBLE = "false";
  assert.equal((await app.request(url, request)).status, 404);
  assert.equal(reads, readsBeforeNonDataRequests);

  process.env.GLOBAL_METRICS_VISIBLE = "true";
  body = JSON.stringify({ ...next, participantIds: ["synthetic-private-input"] });
  const rejected = await app.request(url, request);
  assert.equal(rejected.status, 503);
  assert.doesNotMatch(await rejected.text(), /synthetic-private-input|participantIds/);

  const unsafe = structuredClone(next);
  unsafe.whoPaidUs[18].counts.first = { status: "final", value: 25 };
  body = JSON.stringify(unsafe);
  assert.equal((await app.request(url, request)).status, 503);

  body = JSON.stringify({ ...later, generatedAtUtc: next.generatedAtUtc });
  assert.equal((await app.request(url, request)).status, 503);
});
