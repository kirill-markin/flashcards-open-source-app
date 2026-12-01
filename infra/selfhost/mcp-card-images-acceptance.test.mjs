// Pure checks of the MCP card image acceptance oracles and guards: tool result unwrapping, the
// provider-log parser, the RustFS object path guard, the read-only query proof, the card id pick and the
// rendered Compose config confinement. No Docker, no network.
//   node --test infra/selfhost/mcp-card-images-acceptance.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LABEL } from "./ai-test-provider.mjs";
import {
  appImages, checkMailContainment, checkRenderedConfig, cidrRange, imageTagIsDisposable, insertedCardId, objectPath, parseProviderRecords, planSubnets, readOnlyQuery,
  readOnlyValue, subnetOverlay, syntheticCardInsertSql, syntheticMailDomain, toolData,
} from "./mcp-card-images-acceptance.mjs";
// The real auth predicate behind send-code's reserved-domain refusal (Node strips its TypeScript types).
import { isReservedEmailDomain } from "../../apps/auth/src/server/reservedEmailDomains.ts";

const TAG = "test-nbcardimg-fixture01";
const MAIL = "cardimg.nibomo-fixture.internal";
const admissible = () => JSON.parse(readFileSync(new URL("./tests/fixtures/mcp-card-images-rendered-config.json", import.meta.url), "utf8"));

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

test("rendered config: the repository's project-owned internal networks are admissible", () => {
  assert.deepEqual(checkRenderedConfig(admissible(), "nbcardimg", { imageTag: TAG, emailDomain: MAIL }), []);
});

test("rendered config refusals: shared, external, non-internal or host networking and public ports", () => {
  const cases = {
    "project name": (c) => { c.name = "other"; },
    "external network": (c) => { c.networks.storage.external = true; },
    "shared network name": (c) => { c.networks.internal.name = "shared_internal"; },
    "foreign driver": (c) => { c.networks.app.driver = "macvlan"; },
    "backend on egress": (c) => { c.services.backend.networks.egress = null; },
    "worker on edge": (c) => { c.services.worker.networks.edge = null; },
    "mcp internal flag off": (c) => { delete c.networks.app.internal; },
    "media-maintenance host network": (c) => { delete c.services["media-maintenance"].networks; c.services["media-maintenance"].network_mode = "host"; },
    "provider shares a container namespace": (c) => { c.services["ai-test-provider"].network_mode = "container:x"; },
    "undeclared network": (c) => { c.services.mcp.networks.bogus = null; },
    "gateway on 0.0.0.0": (c) => { c.services.gateway.ports[0].host_ip = "0.0.0.0"; },
    "port without host ip": (c) => { delete c.services.mailpit.ports[0].host_ip; },
    "confined service publishes": (c) => { c.services.postgres.ports = [{ host_ip: "127.0.0.1", target: 5432, published: "5432" }]; },
    "worker missing": (c) => { delete c.services.worker; },
    "external volume": (c) => { c.volumes.pgdata.external = true; },
    "shared volume name": (c) => { c.volumes.objectdata.name = "objectdata"; },
    "volume driver_opts bind": (c) => { c.volumes.pgdata.driver_opts = { type: "none", o: "bind", device: "/srv" }; },
    "host bind mount": (c) => { c.services.objectstore.volumes.push({ type: "bind", source: "/srv", target: "/x" }); },
    "undeclared volume": (c) => { c.services.postgres.volumes[0].source = "other"; },
    "reused production tag": (c) => { c.services.backend.image = "nibomo-selfhost-backend:abc123"; },
    "app image without build": (c) => { delete c.services.gateway.build; },
    "foreign built image": (c) => { c.services.gateway.image = `evil/gateway:${TAG}`; },
    "unplanned subnet": (c) => { c.networks.edge.ipam = { config: [{ subnet: "10.9.0.0/28" }] }; },
    "network driver_opts": (c) => { c.networks.edge.driver_opts = { "com.docker.network.bridge.name": "docker0" }; },
    "backend default network": (c) => { delete c.services.backend.networks; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = admissible();
    mutate(config);
    assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", { imageTag: TAG, emailDomain: MAIL }), [], name);
  }
  assert.notDeepEqual(checkRenderedConfig(admissible(), "nbcardimg"), [], "no image tag given");
});

test("image tag: test-<project>-<8-32 [a-z0-9]> only; app images are the built ones, base images excluded", () => {
  assert.equal(imageTagIsDisposable(TAG, "nbcardimg"), true);
  for (const tag of ["abc123", "test-nbcardimg-short", "test-other-fixture01", "test-nbcardimg-UPPERCASE1", "test-nbcardimg-fixture01-x", `test-nbcardimg-${"a".repeat(33)}`]) {
    assert.equal(imageTagIsDisposable(tag, "nbcardimg"), false, tag);
  }
  assert.deepEqual(appImages(admissible()), ["auth", "backend", "gateway", "migrate", "objectstore-init", "ai-test-provider"]
    .map((n) => `nibomo-selfhost-${n}:${TAG}`).sort());
});

test("subnet plan: private aligned /24, sorted keys get consecutive /28s, no overlap with existing networks", () => {
  const keys = Object.keys(admissible().networks);
  const plan = planSubnets("10.213.7.0/24", keys, ["172.17.0.0/16", "fd00::/64", "10.213.8.0/24"]);
  assert.deepEqual(plan, {
    "ai-test": "10.213.7.0/28", app: "10.213.7.16/28", edge: "10.213.7.32/28",
    egress: "10.213.7.48/28", internal: "10.213.7.64/28", storage: "10.213.7.80/28",
  });
  assert.deepEqual(planSubnets("10.213.7.0/24", [...keys].reverse(), []), plan, "deterministic");
  for (const [pool, existing, reason] of [
    ["8.8.8.0/24", [], /not inside/u], ["10.213.7.0/23", [], /\/24/u], ["10.213.7.5/24", [], /\/24/u], ["10.213.07.0/24", [], /\/24/u],
    ["172.32.0.0/24", [], /not inside/u], ["10.213.7.0/24", ["10.0.0.0/8"], /overlaps/u], ["10.213.7.0/24", ["10.213.7.240/28"], /overlaps/u],
  ]) assert.throws(() => planSubnets(pool, keys, existing), reason, pool);
  assert.throws(() => planSubnets("10.213.7.0/24", Array.from({ length: 17 }, (_, i) => `n${i}`), []), /16/u);
  assert.deepEqual(cidrRange("10.213.7.16/28"), [181733136, 181733151]);

  const config = admissible();
  for (const [key, cidr] of Object.entries(plan)) config.networks[key].ipam = { config: [{ subnet: cidr }] };
  assert.deepEqual(checkRenderedConfig(config, "nbcardimg", { imageTag: TAG, emailDomain: MAIL, subnets: plan }), []);
  assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", { imageTag: TAG, emailDomain: MAIL }), [], "subnets rendered without a plan");
  config.networks.edge.ipam.config.push({ subnet: "10.213.7.96/28" });
  assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", { imageTag: TAG, emailDomain: MAIL, subnets: plan }), [], "extra subnet");
  assert.equal(subnetOverlay({ app: "10.213.7.16/28" }), "networks:\n  app:\n    ipam:\n      config:\n        - subnet: 10.213.7.16/28\n");
});

test("sign-in domain: synthetic .internal/.home.arpa passes auth's reserved-domain refusal; reserved ones are refused here first", () => {
  for (const domain of [MAIL, "cardimg.nibomo-fixture.home.arpa", "a.internal"]) {
    assert.equal(syntheticMailDomain(domain), true, domain);
    assert.equal(isReservedEmailDomain(`card-images-0123abcd@${domain}`), false, `auth accepts ${domain}`);
  }
  // Every RFC 2606/6761 domain auth refuses (the previous harness guard) is refused before docker now.
  for (const domain of ["example.test", "study.example.test", "x.example", "x.invalid", "x.localhost", "example.com", "a.example.org"]) {
    assert.equal(isReservedEmailDomain(`card-images-0123abcd@${domain}`), true, `auth refuses ${domain}`);
    assert.equal(syntheticMailDomain(domain), false, domain);
  }
  for (const domain of ["internal", "home.arpa", "gmail.com", "nibomo.com", "x.internal.com", "x.lan", "X.internal", "-a.internal",
    "a.internal,b.internal", "a..internal", "a.internal.", ""]) assert.equal(syntheticMailDomain(domain), false, JSON.stringify(domain));
});

test("mail containment: auth SMTP is the captured mailpit, nothing else may register, mailpit cannot relay", () => {
  assert.deepEqual(checkMailContainment(admissible(), MAIL), []);
  const cases = {
    "real SMTP host": (c) => { c.services.auth.environment.SMTP_HOST = "smtp.example.net"; },
    "other port": (c) => { c.services.auth.environment.SMTP_PORT = "587"; },
    "TLS to a relay": (c) => { c.services.auth.environment.SMTP_TLS_MODE = "starttls"; },
    "SMTP login": (c) => { c.services.auth.environment.SMTP_USER = "relay-user"; },
    "dev mailbox off": (c) => { c.services.auth.environment.LOCAL_AUTH_DEV_MAILBOX = "false"; },
    "named real address": (c) => { c.services.auth.environment.LOCAL_AUTH_ALLOWED_EMAILS = "someone@gmail.com"; },
    "second domain": (c) => { c.services.auth.environment.LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS = `${MAIL},gmail.com`; },
    "auth environment missing": (c) => { delete c.services.auth.environment; },
    "mailpit missing": (c) => { delete c.services.mailpit; },
    "mailpit relay env": (c) => { c.services.mailpit.environment = { MP_SMTP_RELAY_HOST: "smtp.example.net" }; },
    "mailpit relay flag": (c) => { c.services.mailpit.command = ["--smtp-relay-all"]; },
    "mailpit entrypoint": (c) => { c.services.mailpit.entrypoint = ["/bin/sh"]; },
    "mailpit env_file": (c) => { c.services.mailpit.env_file = [{ path: "/x" }]; },
    "mailpit other image": (c) => { c.services.mailpit.image = "evil/mailpit:latest"; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = admissible();
    mutate(config);
    assert.notDeepEqual(checkMailContainment(config, MAIL), [], name);
    assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", { imageTag: TAG, emailDomain: MAIL }), [], `rendered: ${name}`);
  }
  assert.notDeepEqual(checkMailContainment(admissible(), "example.test"), [], "reserved domain");
  assert.notDeepEqual(checkRenderedConfig(admissible(), "nbcardimg", { imageTag: TAG }), [], "no email domain given");
});
