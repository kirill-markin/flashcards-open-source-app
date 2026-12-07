import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { resetAuthConfigForTests } from "../auth/config";
import { unsafeQuery } from "../database/unsafe";
import { createApp } from "../server/app";
import type { AdminChartAnnotation, AdminChartAnnotationInput, AdminChartAnnotationListResponse } from "./chartAnnotationContract";

const route = "http://localhost/v1/admin/chart-annotations";
const input: AdminChartAnnotationInput = {
  at: "2030-01-02T03:04:05.343Z",
  shortText: "New report",
  longText: "Résumé: 新しい report\nA second line with an apostrophe: it's ready.",
  sourceUrl: "https://example.com/note?label=new#details",
  targetKeys: ["web-engaged", "app-store"],
};

test("admin annotation routes manage instance-local PostgreSQL rows", async (context) => {
  const authMode = process.env.AUTH_MODE;
  const allowInsecureLocalAuth = process.env.ALLOW_INSECURE_LOCAL_AUTH;
  const allowedOrigins = process.env.BACKEND_ALLOWED_ORIGINS;
  const adminOrigin = "http://localhost:3001";
  process.env.AUTH_MODE = "none";
  process.env.ALLOW_INSECURE_LOCAL_AUTH = "true";
  process.env.BACKEND_ALLOWED_ORIGINS = adminOrigin;
  resetAuthConfigForTests();
  context.after(() => {
    if (authMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = authMode;
    if (allowInsecureLocalAuth === undefined) delete process.env.ALLOW_INSECURE_LOCAL_AUTH;
    else process.env.ALLOW_INSECURE_LOCAL_AUTH = allowInsecureLocalAuth;
    if (allowedOrigins === undefined) delete process.env.BACKEND_ALLOWED_ORIGINS;
    else process.env.BACKEND_ALLOWED_ORIGINS = allowedOrigins;
    resetAuthConfigForTests();
  });
  const app = createApp("/v1");
  const send = (method: "POST" | "PUT", url: string, value: object): Promise<Response> =>
    Promise.resolve(app.request(url, { method, body: JSON.stringify(value), headers: { "Content-Type": "application/json" } }));
  const list = async (filters: Record<string, string>): Promise<ReadonlyArray<AdminChartAnnotation>> => {
    const response = await app.request(`${route}?${new URLSearchParams(filters)}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    return (await response.json() as AdminChartAnnotationListResponse).annotations;
  };

  assert.deepEqual(await list({}), []);
  const forbidden = await send("POST", route.replace("localhost", "admin.example.com"), input);
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json() as { code: string }).code, "ADMIN_LOCALHOST_ONLY");

  const invalidFields = [
    { at: "2030-02-29T03:04:05.343Z" },
    { at: "2030-01-02T03:04:05Z" },
    { at: "2030-01-02T03:04:05.343+00:00" },
    { shortText: " \n\t" },
    { longText: "x".repeat(2_001) },
    { sourceUrl: "javascript:alert(1)" },
    { sourceUrl: "https://exa\nmple.com" },
    { targetKeys: [] },
    { targetKeys: ["web-engaged", "web-engaged"] },
    { targetKeys: ["web"] },
  ];
  for (const fields of invalidFields) {
    const response = await send("POST", route, { ...input, ...fields });
    assert.equal(response.status, 400, JSON.stringify(fields));
    assert.equal((await response.json() as { code: string }).code, "ADMIN_CHART_ANNOTATION_INVALID");
  }
  assert.equal((await app.request(`${route}?from=${input.at}`)).status, 400);

  const createdResponse = await send("POST", route, input);
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json() as AdminChartAnnotation;
  assert.deepEqual(created, {
    ...input, id: created.id, createdAt: created.createdAt, updatedAt: created.createdAt,
    createdBy: "local-admin@localhost", updatedBy: "local-admin@localhost",
  });
  const importId = "00000000-0000-4000-8000-000000000001";
  const importSql = `INSERT INTO analytics.chart_annotations
    (annotation_id, at, short_text, long_text, target_keys, created_by, updated_by)
    VALUES ($1, $2, 'Imported', 'An existing annotation', $3, 'operator@example.com', 'operator@example.com')
    ON CONFLICT (annotation_id) DO NOTHING`;
  await assert.rejects(unsafeQuery(importSql, [importId, input.at, ["web-engaged", "web-engaged"]]), { code: "23514" });
  await assert.rejects(unsafeQuery(importSql, [importId, input.at, ["web"]]), { code: "23514" });
  assert.equal((await unsafeQuery(importSql, [importId, input.at, ["google-play"]])).rowCount, 1);
  assert.equal((await unsafeQuery(importSql, [importId, input.at, ["google-play"]])).rowCount, 0);

  assert.deepEqual((await list({})).map(({ id }) => id), [importId, created.id].sort());
  assert.deepEqual(await list({ target: "app-store", from: input.at, to: "2030-01-02T03:04:05.344Z" }), [created]);
  assert.deepEqual(await list({ target: "web-engaged" }), [created]);
  assert.deepEqual(await list({ target: "web-engaged", from: "2030-01-02T03:04:05.342Z", to: input.at }), []);

  const [imported] = await list({ target: "google-play" });
  const updatedInput = {
    at: "2030-01-02T03:04:05.344Z",
    shortText: "Edited import",
    longText: imported.longText,
    targetKeys: ["app-store"],
  };
  const updatedResponse = await send("PUT", `${route}/${importId}`, updatedInput);
  assert.equal(updatedResponse.status, 200);
  const updated = await updatedResponse.json() as AdminChartAnnotation;
  assert.deepEqual(updated, { ...imported, ...updatedInput, sourceUrl: null, updatedAt: updated.updatedAt, updatedBy: created.createdBy });
  assert.ok(updated.updatedAt >= imported.createdAt);
  assert.deepEqual(await list({ target: "google-play" }), []);
  assert.deepEqual(await list({ target: "app-store" }), [created, updated]);
  await assert.rejects(unsafeQuery("UPDATE analytics.chart_annotations SET created_by = $1 WHERE annotation_id = $2",
    ["different-operator@example.com", importId]), { code: "42501" });

  const ownerUrl = process.env.TEST_DATABASE_ADMIN_URL;
  assert.ok(ownerUrl, "TEST_DATABASE_ADMIN_URL must target the isolated migrated database.");
  const reporter = new pg.Client({ connectionString: ownerUrl });
  await reporter.connect();
  try {
    await reporter.query("SET ROLE reporting_readonly");
    const result = await reporter.query("SELECT source_url, target_keys FROM analytics.chart_annotations WHERE annotation_id = $1", [importId]);
    assert.deepEqual(result.rows, [{ source_url: null, target_keys: ["app-store"] }]);
    await assert.rejects(reporter.query("DELETE FROM analytics.chart_annotations WHERE annotation_id = $1", [importId]), { code: "42501" });
  } finally {
    await reporter.end();
  }

  const preflight = await app.request(`${route}/${importId}/delete`, {
    method: "OPTIONS",
    headers: {
      Origin: adminOrigin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "x-csrf-token",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), adminOrigin);
  assert.ok(preflight.headers.get("Access-Control-Allow-Methods")?.split(",").includes("POST"));

  assert.equal((await app.request(`${route}/bad-id/delete`, { method: "POST" })).status, 400);
  assert.equal((await app.request(`${route}/${importId}/delete`, { method: "POST" })).status, 204);
  assert.equal((await send("PUT", `${route}/${importId}`, input)).status, 404);
  assert.deepEqual(await list({}), [created]);
  assert.equal((await app.request(`${route}/${created.id}/delete`, { method: "POST" })).status, 204);
  assert.deepEqual(await list({}), []);
});
