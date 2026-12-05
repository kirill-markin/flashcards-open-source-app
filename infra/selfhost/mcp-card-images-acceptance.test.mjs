// Pure checks of the MCP card image acceptance oracles and guards: tool result unwrapping, the
// provider-log parser, the RustFS object path guard, the read-only query proof, the card id pick and the
// rendered Compose config confinement of the canonical topology. No Docker, no network.
//   node --test infra/selfhost/mcp-card-images-acceptance.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LABEL } from "./ai-test-provider.mjs";
import {
  appImages, checkMailContainment, checkProviderContainment, CONFINED_SERVICES, EXPECTED_SERVICES, checkRenderedConfig, cidrRange, imageTagIsDisposable, insertedCardId, objectPath, parseProviderRecords, planSubnets, readOnlyQuery,
  readOnlyValue, subnetOverlay, syntheticCardInsertSql, syntheticMailDomain, toolData,
} from "./mcp-card-images-acceptance.mjs";
// The real auth predicate behind send-code's reserved-domain refusal (Node strips its TypeScript types).
import { isReservedEmailDomain } from "../../apps/auth/src/server/reservedEmailDomains.ts";

const TAG = "test-nbcardimg-fixture01";
const MAIL = "cardimg.nibomo-fixture.internal";
// The fixture is a real `docker compose config --format json` of the harness's file list for a
// tests/mcp-card-images-instance.sh instance, with the checkout as /repo and the instance as /instance.
const OPTS = { imageTag: TAG, emailDomain: MAIL, repoRoot: "/repo", instanceDir: "/instance", httpPort: "18080", httpsPort: "18443" };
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


test("rendered config: the canonical topology with the test overlays is admissible", () => {
  assert.deepEqual(checkRenderedConfig(admissible(), "nbcardimg", OPTS), []);
  assert.deepEqual(Object.keys(admissible().services).sort(), [...EXPECTED_SERVICES].sort());
  for (const name of ["mcp", "media-maintenance", "ai-relay"]) assert.equal(EXPECTED_SERVICES.includes(name), false, name);
  assert.ok(CONFINED_SERVICES.includes("auth") && !CONFINED_SERVICES.includes("gateway"));
});

test("rendered config refusals: identity, networks, ports, mounts, images, secrets", () => {
  const cases = {
    "project name": (c) => { c.name = "other"; },
    "external network": (c) => { c.networks.storage.external = true; },
    "shared network name": (c) => { c.networks.database.name = "shared_database"; },
    "foreign driver": (c) => { c.networks.app.driver = "macvlan"; },
    "network driver_opts": (c) => { c.networks.edge.driver_opts = { "com.docker.network.bridge.name": "docker0" }; },
    "egress network back": (c) => { c.networks.egress = { name: "nbcardimg_egress", ipam: {} }; },
    "app internal flag off": (c) => { delete c.networks.app.internal; },
    "auth on egress (no test overlay)": (c) => { c.networks.egress = { name: "nbcardimg_egress", ipam: {} }; c.services.auth.networks.egress = null; },
    "auth on edge": (c) => { c.services.auth.networks.edge = null; },
    "backend on edge": (c) => { c.services.backend.networks.edge = null; },
    "worker on edge": (c) => { c.services.worker.networks.edge = null; },
    "objectstore host network": (c) => { delete c.services.objectstore.networks; c.services.objectstore.network_mode = "host"; },
    "provider shares a container namespace": (c) => { c.services["ai-test-provider"].network_mode = "container:x"; },
    "undeclared network": (c) => { c.services.backend.networks.bogus = null; },
    "backend default network": (c) => { delete c.services.backend.networks; },
    "gateway on 0.0.0.0": (c) => { c.services.gateway.ports[0].host_ip = "0.0.0.0"; },
    "gateway on another https port": (c) => { c.services.gateway.ports[1].published = "443"; },
    "gateway extra port": (c) => { c.services.gateway.ports.push({ host_ip: "127.0.0.1", target: 2019, published: "12019", protocol: "tcp" }); },
    "port without host ip": (c) => { delete c.services.mailpit.ports[0].host_ip; },
    "mailbox moved": (c) => { c.services.mailpit.ports[0].published = "8025"; },
    "confined service publishes": (c) => { c.services.postgres.ports = [{ host_ip: "127.0.0.1", target: 5432, published: "15432" }]; },
    "worker missing (no ai profile)": (c) => { delete c.services.worker; },
    "mcp service back": (c) => { c.services.mcp = structuredClone(c.services.backend); },
    "media-maintenance service": (c) => { c.services["media-maintenance"] = structuredClone(c.services.worker); },
    "ai-relay (proxy overlay)": (c) => { c.services["ai-relay"] = { image: "nibomo-selfhost-ai-relay:x", networks: { app: null } }; },
    "external volume": (c) => { c.volumes.pgdata.external = true; },
    "shared volume name": (c) => { c.volumes.objectdata.name = "objectdata"; },
    "volume driver_opts bind": (c) => { c.volumes.pgdata.driver_opts = { type: "none", o: "bind", device: "/srv" }; },
    "undeclared volume": (c) => { c.services.postgres.volumes[0].source = "other"; },
    "host bind mount": (c) => { c.services.objectstore.volumes.push({ type: "bind", source: "/srv", target: "/x", read_only: true }); },
    "writable start.sh": (c) => { c.services.backend.volumes[0].read_only = false; },
    "start.sh from another checkout": (c) => { c.services.auth.volumes[0].source = "/other/infra/selfhost/start.sh"; },
    "start.sh bind missing": (c) => { c.services.worker.volumes = []; },
    "db bind on backend": (c) => { c.services.backend.volumes.push({ type: "bind", source: "/repo/db", target: "/db", read_only: true }); },
    "docker socket bind": (c) => { c.services.gateway.volumes.push({ type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" }); },
    "tmpfs as a volume": (c) => { c.services.postgres.volumes.push({ type: "tmpfs", target: "/x" }); },
    "reused release image": (c) => { c.services.backend.image = "nibomo-selfhost-backend:abc123"; },
    "built image under a foreign name": (c) => { c.services.gateway.image = `evil/gateway:${TAG}`; },
    "provider image another tag": (c) => { c.services["ai-test-provider"].image = "nibomo-selfhost-ai-test-provider:local"; },
    "app image without build": (c) => { delete c.services.gateway.build; },
    "project image pulled": (c) => { c.services.postgres.image = "nbcardimg-backend"; },
    "remote build context": (c) => { c.services.auth.build.context = "https://example.invalid/repo.git"; },
    "build outside the checkout": (c) => { c.services.auth.build.context = "/elsewhere/apps/auth"; },
    "extra built service": (c) => { c.services.migrate.build = { context: "/repo" }; },
    "secret from another instance": (c) => { c.secrets.db_owner_password.file = "/prod/secrets/db_owner_password"; },
    "smtp_url from a file": (c) => { c.secrets.smtp_url = { name: "nbcardimg_smtp_url", file: "/instance/secrets/smtp_url" }; },
    "operator key from another variable": (c) => { c.secrets.openai_api_key.environment = "REAL_OPENAI_API_KEY"; },
    "external secret": (c) => { c.secrets.oidc_signing_key = { external: true }; },
    "privileged service": (c) => { c.services.worker.privileged = true; },
    "extra_hosts redirect": (c) => { c.services.backend.extra_hosts = ["ai-test-provider=203.0.113.9"]; },
    "env_file on backend": (c) => { c.services.backend.env_file = [{ path: "/x" }]; },
    "public gateway domain": (c) => { c.services.gateway.environment.NIBOMO_BASE_DOMAIN = "example.test"; },
    "unplanned subnet": (c) => { c.networks.edge.ipam = { config: [{ subnet: "10.9.0.0/28" }] }; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = admissible();
    mutate(config);
    assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", OPTS), [], name);
  }
  for (const missing of ["imageTag", "repoRoot", "instanceDir", "httpPort"]) {
    assert.notDeepEqual(checkRenderedConfig(admissible(), "nbcardimg", { ...OPTS, [missing]: undefined }), [], `no ${missing} given`);
  }
});

test("provider containment: backend and worker reach only the synthetic provider, operator-funded", () => {
  assert.deepEqual(checkProviderContainment(admissible(), "nbcardimg"), []);
  const cases = {
    "backend real provider": (c) => { c.services.backend.environment.OPENAI_BASE_URL = "https://api.openai.com/v1"; },
    "worker base url unset": (c) => { c.services.worker.environment.OPENAI_BASE_URL = null; },
    "card images off": (c) => { c.services.backend.environment.NIBOMO_MCP_CARD_IMAGES_ENABLED = "false"; },
    "user-key funding overlay": (c) => { c.services.worker.environment.NIBOMO_STANDALONE_AI_FUNDING = "user-key"; c.services.worker.environment.NIBOMO_CARD_IMAGE_GENERATION_FUNDING = "user-key"; },
    "no operator key": (c) => { c.services.backend.environment.NIBOMO_CARD_IMAGE_GENERATION_FUNDING = ""; },
    "other bucket": (c) => { c.services.worker.environment.MEDIA_ASSETS_S3_BUCKET_NAME = "prod-media"; },
    "provider unlabelled": (c) => { delete c.services["ai-test-provider"].labels; },
    "provider for another project": (c) => { c.services["ai-test-provider"].environment.AI_TEST_PROJECT = "nibomo"; },
    "provider user-key funding": (c) => { c.services["ai-test-provider"].environment.AI_TEST_FUNDING = "none"; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = admissible();
    mutate(config);
    assert.notDeepEqual(checkProviderContainment(config, "nbcardimg"), [], name);
    assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", OPTS), [], `rendered: ${name}`);
  }
});

test("image tag and app images: explicit test tag or Compose's default <project>-<service>", () => {
  assert.equal(imageTagIsDisposable(TAG, "nbcardimg"), true);
  for (const tag of ["abc123", "test-nbcardimg-short", "test-other-fixture01", "test-nbcardimg-UPPERCASE1", "test-nbcardimg-fixture01-x", `test-nbcardimg-${"a".repeat(33)}`]) {
    assert.equal(imageTagIsDisposable(tag, "nbcardimg"), false, tag);
  }
  assert.deepEqual(appImages(admissible()), ["nbcardimg-auth", "nbcardimg-backend", "nbcardimg-gateway", "nbcardimg-worker",
    `nibomo-selfhost-ai-test-provider:${TAG}`]);
});

test("subnet plan: private aligned /24, sorted keys get consecutive /28s, no overlap with existing networks", () => {
  const keys = Object.keys(admissible().networks);
  const plan = planSubnets("10.213.7.0/24", keys, ["172.17.0.0/16", "fd00::/64", "10.213.8.0/24"]);
  assert.deepEqual(plan, {
    "ai-test": "10.213.7.0/28", app: "10.213.7.16/28", database: "10.213.7.32/28", edge: "10.213.7.48/28", storage: "10.213.7.64/28",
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
  assert.deepEqual(checkRenderedConfig(config, "nbcardimg", { ...OPTS, subnets: plan }), []);
  assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", OPTS), [], "subnets rendered without a plan");
  config.networks.edge.ipam.config.push({ subnet: "10.213.7.96/28" });
  assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", { ...OPTS, subnets: plan }), [], "extra subnet");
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


test("mail containment: auth mail is the smtp_url secret through start.sh, one synthetic domain, mailpit cannot relay", () => {
  assert.deepEqual(checkMailContainment(admissible(), MAIL), []);
  const cases = {
    "SMTP setting beside the secret": (c) => { c.services.auth.environment.SMTP_HOST = "smtp.example.net"; },
    "SMTP_URL in the environment": (c) => { c.services.auth.environment.SMTP_URL = "smtps://relay.example.net"; },
    "smtp_url secret from a file": (c) => { c.secrets.smtp_url = { file: "/instance/secrets/smtp_url" }; },
    "smtp_url secret not mounted": (c) => { c.services.auth.secrets = c.services.auth.secrets.filter((s) => s.source !== "smtp_url"); },
    "auth bypasses start.sh": (c) => { c.services.auth.entrypoint = null; },
    "auth guest-only": (c) => { c.services.auth.environment.AUTH_IDENTITY_PROVIDER = "none"; },
    "real sender": (c) => { c.services.auth.environment.SMTP_FROM = "ops@nibomo.com"; },
    "named real address": (c) => { c.services.auth.environment.LOCAL_AUTH_ALLOWED_EMAILS = "someone@gmail.com"; },
    "second domain": (c) => { c.services.auth.environment.LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS = `${MAIL},gmail.com`; },
    "auth environment missing": (c) => { delete c.services.auth.environment; },
    "mailpit missing": (c) => { delete c.services.mailpit; },
    "mailpit relay env": (c) => { c.services.mailpit.environment = { MP_SMTP_RELAY_HOST: "smtp.example.net" }; },
    "mailpit relay flag": (c) => { c.services.mailpit.command = ["--smtp-relay-all"]; },
    "mailpit entrypoint": (c) => { c.services.mailpit.entrypoint = ["/bin/sh"]; },
    "mailpit env_file": (c) => { c.services.mailpit.env_file = [{ path: "/x" }]; },
    "mailpit relay config volume": (c) => { c.services.mailpit.volumes = [{ type: "bind", source: "/srv/relay.yml", target: "/relay.yml" }]; },
    "mailpit other image": (c) => { c.services.mailpit.image = "evil/mailpit:latest"; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const config = admissible();
    mutate(config);
    assert.notDeepEqual(checkMailContainment(config, MAIL), [], name);
    assert.notDeepEqual(checkRenderedConfig(config, "nbcardimg", OPTS), [], `rendered: ${name}`);
  }
  const pinned = admissible();
  pinned.services.mailpit.image = "axllent/mailpit:v1.34.1@sha256:1c0beb8db617aa61841cfcbb166529a6c246f606059038e3b0bf08d609fbfb3d";
  assert.deepEqual(checkMailContainment(pinned, MAIL), [], "a digest-pinned mailpit is accepted");
  assert.notDeepEqual(checkMailContainment(admissible(), "example.test"), [], "reserved domain");
  assert.notDeepEqual(checkRenderedConfig(admissible(), "nbcardimg", { ...OPTS, emailDomain: undefined }), [], "no email domain given");
});
