import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "./app.js";
import observation from "./wafObservation.json" with { type: "json" };

test("auth WAF path policy preserves the routes mounted by Hono", () => {
  const plainPath = new RegExp(observation.plainPathPattern);
  const exclusions = observation.excludedPathPatterns.map((pattern) => new RegExp(pattern));
  const isCandidate = (path: string): boolean => plainPath.test(path) && !exclusions.some((pattern) => pattern.test(path));

  const app = createApp("/v1");
  for (const route of app.routes.filter((route) => route.method !== "ALL")) {
    const path = route.path.replace(":provider", "google");
    assert.ok(plainPath.test(path), `Add WAF contract examples for ${route.method} ${route.path}`);
    assert.equal(isCandidate(path), false, `${route.method} ${path}`);
    assert.equal(isCandidate(`/v1${path}`), false, `execute-api stage prefix for ${route.method} ${path}`);
  }
  for (const path of [
    "/", "/v1", "/v1/v1", "/login/", "/%6cogin", "/double//slash", "/a/../login",
    "/api/social/apple/start", "/api/social/unknown-provider/start",
  ]) {
    assert.equal(isCandidate(path), false, path);
  }
  for (const path of [
    "/auth-observation-check", "/v1/auth-observation-check", "/.well-known/unknown",
    "/api/social/apple/unknown", "/api/social/apple/start/extra", "/api/account/login-methods-extra",
  ]) {
    assert.equal(isCandidate(path), true, path);
  }
  for (const pattern of [observation.plainPathPattern, ...observation.excludedPathPatterns]) {
    assert.ok(pattern.length <= 200, `AWS WAF regex quota exceeded: ${pattern}`);
  }
});

test("auth WAF observation records the final status once and identifies matched GET routes", async (t) => {
  const app = createApp("/v1");
  app.get("/registered-get-returning-404", (c) => c.notFound());
  const logger = t.mock.method(console, "log");
  const header = `x-amzn-waf-${observation.headerName}`;
  const headers = { [header]: observation.candidateMarker };
  const requestContext = { stage: "v1" };
  const gatewayGet = { event: { httpMethod: "GET", requestContext } };
  const cases = [
    { path: "/auth-observation-check?ignored=value", statusCode: 404, registeredGetRoute: false, headers },
    { path: "/v1/api/auth-observation-check", statusCode: 403, registeredGetRoute: false,
      headers: { ...headers, origin: "https://unrelated.example" } },
    { path: "/v1/health", statusCode: 200, registeredGetRoute: true, headers },
    { path: "/registered-get-returning-404", statusCode: 404, registeredGetRoute: true, headers },
  ];

  for (const { path, statusCode, registeredGetRoute, headers: requestHeaders } of cases) {
    const response = await app.request(path, { headers: requestHeaders }, gatewayGet);
    assert.equal(response.status, statusCode);
    assert.deepEqual(logger.mock.calls.map((call) => JSON.parse(call.arguments[0])), [{
      domain: "auth",
      action: "waf_unknown_get_outcome",
      requestId: response.headers.get("x-request-id"),
      statusCode,
      registeredGetRoute,
    }]);
    logger.mock.resetCalls();
  }

  await app.request("/health", { headers });
  await app.request("/health", { headers: { [header]: "discard" } }, gatewayGet);
  await app.request("/health", { headers }, { event: { httpMethod: "GET", requestContext: { stage: "test-invoke-stage" } } });
  await app.request("/health", { method: "HEAD", headers }, { event: { httpMethod: "HEAD", requestContext } });
  assert.equal(logger.mock.callCount(), 0);
});
