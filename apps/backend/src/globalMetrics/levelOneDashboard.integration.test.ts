import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { firstLaunchSteps } from "../levelOneReports/firstLaunchSteps";
import { createBackendObservationScope } from "../observability/sentry";
import { createApp } from "../server/app";
import { projectLevelOneDashboardSnapshot } from "./levelOneDashboardProjection";
import { projectLevelOneDashboardSnapshotV2 } from "./levelOneDashboardProjectionV2";
import { projectLevelOneDashboardSnapshotV3 } from "./levelOneDashboardProjectionV3";
import { buildLevelOneSnapshotRange } from "./levelOneDashboardSnapshot";
import type { LevelOneDashboardReportInputsV1, LevelOneDashboardReportInputsV2 } from "./levelOneReportInputs";
import {
  confirmLevelOneDashboardWrites,
  writeLevelOneDashboardSnapshotToS3,
  writeLevelOneDashboardSnapshotV2ToS3,
  writeLevelOneDashboardSnapshotV3ToS3,
} from "./storage";

const final = (value: number) => ({ status: "final", value } as const);
const provisional = (value: number) => ({ status: "provisional", value } as const);

function buildSharedReport(
  generatedAtUtc: string,
  lateDelivery: boolean,
): Omit<LevelOneDashboardReportInputsV2, "whoPaidUs"> {
  const range = buildLevelOneSnapshotRange(new Date(generatedAtUtc));
  const weeks = Array.from({ length: 19 }, (_, index) => {
    const sunday = new Date(`${range.to}T00:00:00Z`);
    sunday.setUTCDate(sunday.getUTCDate() - 7 * (18 - index));
    const monday = new Date(sunday.getTime());
    monday.setUTCDate(monday.getUTCDate() - 6);
    const key = monday.toISOString().slice(0, 10);
    return { key, from: key < range.from ? range.from : key, to: sunday.toISOString().slice(0, 10) };
  });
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
    whoStudied: weeks.map((bucket) => ({
      bucket, counts: { new: final(lateDelivery ? 118 : 97), returning: final(lateDelivery ? 27 : 0) },
    })),
    whoOpenedTheApp: weeks.map((bucket) => ({
      bucket, counts: { new: final(240), returning: final(201) },
    })),
    whoSawUs: weeks.map((bucket) => ({
      bucket,
      counts: {
        "web-engaged": bucket.to < "2026-09-22" || bucket.to === "2026-10-18" ? unavailable
          : bucket.to === "2026-10-04" ? final(0)
          : bucket.to === "2026-10-11" ? final(3)
          : provisional(283),
        "app-store": { ...final(82), storeFreshness: "final" },
        "google-play": bucket.to === "2027-01-03" && !lateDelivery
          ? { ...provisional(189), storeFreshness: "not-final" }
          : { ...final(189), storeFreshness: "final" },
      },
    })),
  };
}

function buildLegacyReport(generatedAtUtc: string, lateDelivery: boolean): LevelOneDashboardReportInputsV1 {
  const report = buildSharedReport(generatedAtUtc, lateDelivery);
  return {
    ...report,
    whoPaidUs: report.whoStudied.map(({ bucket }) => {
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
    whoSawUs: report.whoSawUs.map(({ bucket, counts }) => {
      const wholeBucketDelivered = bucket.to !== "2026-12-27" || lateDelivery;
      return {
        bucket,
        counts: {
          ...counts,
          "app-store": { ...counts["app-store"], wholeBucketDelivered },
          "google-play": { ...counts["google-play"], wholeBucketDelivered },
        },
      };
    }),
  };
}

function buildExactReport(generatedAtUtc: string, lateDelivery: boolean): LevelOneDashboardReportInputsV2 {
  const report = buildSharedReport(generatedAtUtc, lateDelivery);
  const appStoreGaps = new Map([
    ["2026-10-25", lateDelivery ? 64 : 61],
    ["2026-11-01", 43],
    ["2026-11-15", 37],
  ]);
  return {
    ...report,
    whoPaidUs: report.whoStudied.map(({ bucket }) => {
      if (bucket.from === report.range.from) return { bucket, payers: 2, coverage: "complete" };
      if (bucket.to === "2026-10-25") return { bucket, payers: 2, coverage: "partial" };
      if (bucket.to === "2026-11-01") return { bucket, payers: 0, coverage: "complete" };
      if (bucket.to === "2026-11-15") return { bucket, payers: null, coverage: "unavailable" };
      return { bucket, payers: 3, coverage: "complete" };
    }),
    whoSawUs: report.whoSawUs.map(({ bucket, counts }) => {
      const observed = appStoreGaps.get(bucket.to);
      const appStore = counts["app-store"];
      if (bucket.to === "2026-12-27" && !lateDelivery && appStore.value !== null) {
        return {
          bucket,
          counts: { ...counts, "app-store": { ...appStore, status: "provisional", storeFreshness: "not-final" } },
        };
      }
      return observed === undefined ? { bucket, counts } : {
        bucket,
        counts: {
          ...counts,
          "app-store": { ...counts["app-store"], value: observed, status: "final" },
          "google-play": bucket.to === "2026-11-01"
            ? { status: "unavailable", value: null, storeFreshness: "final" }
            : counts["google-play"],
        },
      };
    }),
  };
}

test("publishes isolated Level 1 snapshots through the S3-backed public route", { timeout: 10_000 }, async (context) => {
  const key = "/snapshot-test/v1/level-1-dashboard.json";
  const exactKey = `${key}.v2`;
  const v1Object = { body: null as string | null, revision: 0 };
  const v2Object = { body: null as string | null, revision: 0 };
  const eventsKey = `${key}.v3`;
  const v3Object = { body: null as string | null, revision: 0 };
  const objects = new Map([[key, v1Object], [exactKey, v2Object], [eventsKey, v3Object]]);
  let reads = 0;
  let conflicts = 0;
  let holdConcurrentSeedReads = false;
  let advanceV1DuringV2Check = false;
  let concurrentSeedReads = 0;
  let releaseFirstSeedRead: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    const object = objects.get(new URL(request.url ?? "/", "http://localhost").pathname);
    if (object === undefined) {
      response.writeHead(400).end();
      return;
    }
    const etag = () => `"fixture-${object.revision}"`;
    if (request.method === "HEAD") {
      if (request.headers["if-match"] !== etag()) {
        response.writeHead(412).end();
        return;
      }
      if (object === v2Object && advanceV1DuringV2Check) {
        v1Object.revision += 1;
      }
      response.writeHead(200, { ETag: etag() }).end();
      return;
    }
    if (request.method === "GET") {
      reads += 1;
      if (object.body === null) {
        if (object === v1Object && holdConcurrentSeedReads) {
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
      response.writeHead(200, { "Content-Type": "application/json", ETag: etag() }).end(object.body);
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const expected = object.body === null ? request.headers["if-none-match"] === "*" : request.headers["if-match"] === etag();
    if (request.method !== "PUT" || !expected) {
      conflicts += 1;
      response.writeHead(412, { "Content-Type": "application/xml" }).end("<Error><Code>PreconditionFailed</Code></Error>");
      return;
    }
    object.revision += 1;
    object.body = Buffer.concat(chunks).toString("utf8");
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
  const publish = (report: LevelOneDashboardReportInputsV1) => writeLevelOneDashboardSnapshotToS3(
    scope, (previous) => projectLevelOneDashboardSnapshot(report, previous),
  );

  const unseeded = await app.request(url, request);
  assert.equal(unseeded.status, 503);
  assert.match(await unseeded.text(), /Global metrics snapshot is unavailable/);

  holdConcurrentSeedReads = true;
  const initialReport = buildLegacyReport("2027-01-11T01:00:00Z", false);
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
  assert.equal(v1Object.revision, 1);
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
  assert.deepEqual(week(first.whoSawUs, "2026-10-18").counts["web-engaged"], withheld);
  assert.deepEqual(week(first.whoSawUs, "2026-12-27").counts["app-store"], unavailable);
  assert.deepEqual(week(first.whoSawUs, "2026-12-27").counts["google-play"], unavailable);
  assert.deepEqual(week(first.whoSawUs, "2027-01-03").counts["google-play"], unavailable);

  const later = (await publish(buildLegacyReport("2027-01-17T23:59:59Z", true))).snapshot;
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

  const next = (await publish(buildLegacyReport("2027-01-18T00:00:00Z", true))).snapshot;
  assert.equal(next.to, "2027-01-17");
  assert.deepEqual(week(next.whoPaidUs, "2026-12-20").counts.first, { status: "provisional", value: 75 });
  assert.deepEqual(week(next.whoPaidUs, "2027-01-03"), week(later.whoPaidUs, "2027-01-03"));
  assert.equal(first.whoPaidUs[1].to, next.whoPaidUs[0].to);
  assert.equal(first.whoPaidUs[1].counts.first.value, 75);
  assert.deepEqual(next.whoPaidUs[0].counts, { trial: withheld, first: withheld, recurring: withheld, cancellations: withheld });
  assert.deepEqual(next.whoStudied[0].counts, { new: withheld, returning: withheld });
  assert.deepEqual((await publish(buildLegacyReport("2027-01-17T22:00:00Z", false))).snapshot, next);

  await context.test("serves exact aggregates, source gaps, and the clipped selection", async () => {
    const exactUrl = `${url}?schemaVersion=2`;
    const empty = await app.request(exactUrl, request);
    assert.equal(empty.status, 503);
    assert.equal(empty.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(await empty.text(), /Global metrics snapshot is unavailable/);

    const report = buildExactReport("2027-01-11T01:00:00Z", false);
    const snapshot = projectLevelOneDashboardSnapshotV2(report);
    const withMaturingEntrant = projectLevelOneDashboardSnapshotV2({
      ...report,
      firstLaunch: {
        ...report.firstLaunch,
        isProvisional: true,
        steps: report.firstLaunch.steps.map((step) => ({
          ...step,
          count: step.count.value === null ? step.count : { ...step.count, status: "provisional" },
        })),
      },
    });
    assert.deepEqual(withMaturingEntrant.firstLaunch, snapshot.firstLaunch);
    const written = await writeLevelOneDashboardSnapshotV2ToS3(scope, snapshot);
    assert.equal(`/${written.bucketName}/${written.objectKey}`, exactKey);
    const response = await app.request(exactUrl, request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
    const served = await response.json() as typeof snapshot;
    assert.deepEqual(served, snapshot);
    assert.deepEqual(Object.keys(served), Object.keys(first));
    assert.equal(served.generatedAtUtc, report.generatedAtUtc);
    assert.equal(served.firstLaunch.isProvisional, true);
    assert.deepEqual(served.firstLaunch.steps, report.firstLaunch.steps.map(({ id, count }) => ({
      id,
      count: { status: "provisional", value: count.value },
    })));
    assert.deepEqual(served.whoPaidUs[0], {
      from: "2026-09-03", to: "2026-09-06", counts: { payers: { status: "final", value: 2 } },
    });
    assert.equal(served.whoPaidUs.length, 19);
    assert.deepEqual(week(served.whoPaidUs, "2026-10-25").counts, { payers: { status: "provisional", value: 2 } });
    assert.deepEqual(week(served.whoPaidUs, "2026-11-01").counts.payers, { status: "final", value: 0 });
    assert.deepEqual(week(served.whoPaidUs, "2026-11-15").counts.payers, unavailable);
    assert.deepEqual(served.whoStudied[0].counts, { new: { status: "final", value: 97 }, returning: { status: "final", value: 0 } });
    assert.deepEqual(served.whoOpenedTheApp[0].counts, report.whoOpenedTheApp[0].counts);
    for (const [to, value] of [["2026-10-25", 61], ["2026-11-01", 43], ["2026-11-15", 37]] as const) {
      assert.deepEqual(week(served.whoSawUs, to).counts["app-store"], { status: "final", value });
    }
    assert.deepEqual(week(served.whoSawUs, "2026-12-27").counts["app-store"], { status: "provisional", value: 82 });
    assert.deepEqual(week(served.whoSawUs, "2026-09-20").counts["web-engaged"], unavailable);
    assert.deepEqual(week(served.whoSawUs, "2026-10-04").counts["web-engaged"], { status: "final", value: 0 });
    assert.deepEqual(week(served.whoSawUs, "2026-10-18").counts["web-engaged"], unavailable);
    assert.deepEqual(week(served.whoSawUs, "2026-11-01").counts["google-play"], unavailable);
    assert.deepEqual(week(served.whoSawUs, "2027-01-03").counts["google-play"], { status: "provisional", value: 189 });

    const newerReport = buildExactReport("2027-01-17T23:59:59Z", true);
    const newer = projectLevelOneDashboardSnapshotV2(newerReport);
    assert.equal(newer.to, snapshot.to);
    assert.deepEqual((await writeLevelOneDashboardSnapshotV2ToS3(scope, newer)).snapshot, newer);
    assert.deepEqual((await writeLevelOneDashboardSnapshotV2ToS3(scope, snapshot)).snapshot, newer);
    assert.equal(v2Object.revision, 2);
    const refreshed = await (await app.request(exactUrl, request)).json() as typeof newer;
    assert.deepEqual(week(refreshed.whoSawUs, "2026-10-25").counts["app-store"], { status: "final", value: 64 });
    assert.deepEqual(week(refreshed.whoSawUs, "2026-12-27").counts["app-store"], { status: "final", value: 82 });
    assert.deepEqual(await (await app.request(url, request)).json(), next);

    const wrongBounds = structuredClone(newer);
    wrongBounds.whoSawUs[0].from = "2026-08-31";
    await assert.rejects(
      writeLevelOneDashboardSnapshotV2ToS3(scope, { ...wrongBounds, generatedAtUtc: "2027-01-17T23:59:59.500Z" }),
      /invalid weekly chart bounds/,
    );
    assert.equal(v2Object.revision, 2);

    for (const invalidCount of [withheld, { status: "final", value: -1 }, { status: "final", value: 2 ** 53 }, { status: "final", value: 1.5 }]) {
      const [row, ...remaining] = newer.whoPaidUs;
      v2Object.body = JSON.stringify({ ...newer, whoPaidUs: [{ ...row, counts: { payers: invalidCount } }, ...remaining] });
      assert.equal((await app.request(exactUrl, request)).status, 503);
    }
    v2Object.body = JSON.stringify({ ...newer, firstLaunch: { ...newer.firstLaunch, participantIds: ["synthetic-private-input"] } });
    const rejected = await app.request(exactUrl, request);
    assert.equal(rejected.status, 503);
    assert.doesNotMatch(await rejected.text(), /synthetic-private-input|participantIds/);

    v2Object.body = JSON.stringify(next);
    assert.equal((await app.request(exactUrl, request)).status, 503);
    v2Object.body = JSON.stringify(newer);

    const nextReport = buildExactReport("2027-01-18T00:00:00Z", true);
    const nextExact = projectLevelOneDashboardSnapshotV2(nextReport);
    const writtenExact = await writeLevelOneDashboardSnapshotV2ToS3(scope, nextExact);
    assert.deepEqual(writtenExact.snapshot, nextExact);
    assert.deepEqual((await writeLevelOneDashboardSnapshotV2ToS3(scope, newer)).snapshot, nextExact);
    const rolledOver = await (await app.request(exactUrl, request)).json() as typeof nextExact;
    assert.equal(rolledOver.to, "2027-01-17");
    assert.deepEqual(rolledOver.whoPaidUs[0], {
      from: "2026-09-10", to: "2026-09-13", counts: { payers: { status: "final", value: 2 } },
    });
    const writtenV1 = await publish(buildLegacyReport(nextReport.generatedAtUtc, true));
    await confirmLevelOneDashboardWrites(scope, writtenV1, writtenExact);
    advanceV1DuringV2Check = true;
    await assert.rejects(
      confirmLevelOneDashboardWrites(scope, writtenV1, writtenExact),
      /changed during publication. Retry the refresh/,
    );
  });

  await context.test("serves only exact numeric subscription event totals and other aggregate counts in v3", async () => {
    const eventsUrl = `${url}?schemaVersion=3`;
    const empty = await app.request(eventsUrl, request);
    assert.equal(empty.status, 503);
    assert.equal(empty.headers.get("Access-Control-Allow-Origin"), "*");
    const previousVersions = [v1Object.body, v2Object.body];
    const buildEvents = (generatedAtUtc: string) => {
      const report = buildExactReport(generatedAtUtc, false);
      const unmeasured = {
        counts: { trial: null, first: null, recurring: null },
        complete: false,
        unclassified: 1,
        nativeRepurchases: 0,
      };
      return projectLevelOneDashboardSnapshotV3({
        ...report,
        whoPaidUs: report.whoStudied.map(({ bucket }, index) => ({
          bucket,
          providers: {
            apple: { ...unmeasured, counts: { trial: 7, first: 3, recurring: null } },
            google: { ...unmeasured, counts: { trial: 2, first: null, recurring: 11 } },
            stripe: unmeasured,
          },
          cancellations: index === 0 ? null
            : index === 1 ? { total: 0, trial: 0, paid: 0, surveyReasons: [] }
            : { total: 5, trial: 2, paid: 3, surveyReasons: [{ reason: "too_expensive", count: 2 }] },
        })),
      });
    };
    const snapshot = buildEvents("2027-01-11T01:00:00Z");
    const written = await writeLevelOneDashboardSnapshotV3ToS3(scope, snapshot);
    assert.equal(`/${written.bucketName}/${written.objectKey}`, eventsKey);
    const response = await app.request(eventsUrl, request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
    const served = await response.json() as typeof snapshot;
    assert.deepEqual(served, snapshot);
    assert.deepEqual(Object.keys(served), Object.keys(first));
    assert.deepEqual(Object.keys(served.firstLaunch), ["from", "to", "steps"]);
    assert.deepEqual(served.firstLaunch.steps[0], { id: "first-launch", count: 467 });
    assert.deepEqual(served.whoPaidUs[0], {
      from: "2026-09-03", to: "2026-09-06", counts: { trial: 9, first: 3, recurring: 11, cancellations: null },
    });
    assert.equal(served.whoPaidUs[1].counts.cancellations, 0);
    assert.equal(served.whoPaidUs[2].counts.cancellations, 5);
    assert.deepEqual(served.whoStudied[0].counts, { new: 97, returning: 0 });
    assert.deepEqual(served.whoOpenedTheApp[0].counts, { new: 240, returning: 201 });
    assert.deepEqual(served.whoSawUs[0].counts, { "web-engaged": null, "app-store": 82, "google-play": 189 });
    assert.equal(week(served.whoSawUs, "2027-01-03").counts["google-play"], 189);
    assert.deepEqual([v1Object.body, v2Object.body], previousVersions);

    const newer = buildEvents("2027-01-18T00:00:00Z");
    await writeLevelOneDashboardSnapshotV3ToS3(scope, newer);
    assert.deepEqual((await writeLevelOneDashboardSnapshotV3ToS3(scope, snapshot)).snapshot, newer);
    assert.equal(v3Object.revision, 2);

    const [row, ...remaining] = newer.whoPaidUs;
    for (const invalidCounts of [
      { ...row.counts, provider: "synthetic-private-input" },
      { ...row.counts, cancellations: -1 },
      { ...row.counts, first: 2 ** 53 },
      { ...row.counts, trial: 0.5 },
      { ...row.counts, recurring: { value: 11, status: "final" } },
    ]) {
      v3Object.body = JSON.stringify({ ...newer, whoPaidUs: [{ ...row, counts: invalidCounts }, ...remaining] });
      const rejected = await app.request(eventsUrl, request);
      assert.equal(rejected.status, 503);
      assert.doesNotMatch(await rejected.text(), /synthetic-private-input|provider/);
    }
    v3Object.body = JSON.stringify(newer);
  });

  const readsBeforeNonDataRequests = reads;
  for (const query of [
    "from=2027-01-01", "schemaVersion=2&platform=ios", "schemaVersion=2&schemaVersion=2",
    "schemaVersion=2&schemaVersion=1", "schemaVersion=1", "schemaVersion=4", "schemaVersion=", "__proto__=2",
    "schemaVersion=3&schemaVersion=3", "schemaVersion=3&period=day",
  ]) {
    assert.equal((await app.request(`${url}?${query}`, request)).status, 400, query);
  }
  const preflight = await app.request(`${url}?schemaVersion=3`, {
    method: "OPTIONS",
    headers: { ...request.headers, "Access-Control-Request-Method": "GET" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(preflight.headers.get("Access-Control-Allow-Credentials"), null);
  process.env.GLOBAL_METRICS_VISIBLE = "false";
  assert.equal((await app.request(url, request)).status, 404);
  assert.equal((await app.request(`${url}?schemaVersion=3`, request)).status, 404);
  assert.equal(reads, readsBeforeNonDataRequests);

  process.env.GLOBAL_METRICS_VISIBLE = "true";
  v1Object.body = JSON.stringify({ ...next, participantIds: ["synthetic-private-input"] });
  const rejected = await app.request(url, request);
  assert.equal(rejected.status, 503);
  assert.doesNotMatch(await rejected.text(), /synthetic-private-input|participantIds/);

  const unsafe = structuredClone(next);
  unsafe.whoPaidUs[18].counts.first = { status: "final", value: 25 };
  v1Object.body = JSON.stringify(unsafe);
  assert.equal((await app.request(url, request)).status, 503);

  v1Object.body = JSON.stringify({ ...later, generatedAtUtc: next.generatedAtUtc });
  assert.equal((await app.request(url, request)).status, 503);
});
