#!/usr/bin/env node
// MCP card image acceptance against a disposable Compose project with the SYNTHETIC test provider.
// Start it only through mcp-card-images-acceptance.sh, which checks the instance is a test project and
// exports CARD_IMAGES_TEST_*. Over the real MCP endpoint (HTTPS through the loopback gateway, verified
// against that gateway's Caddy local root CA; the backend serves MCP on mcp.<base>) it signs in a
// fresh fixture account (development-mailbox OTP, agent key), creates a synthetic card, uploads a tiny
// synthetic PNG, attaches, lists and removes it, then queues one operator-funded image job whose prompt
// carries a simulation marker, and follows it through the worker and the backend's media promotion until
// the generated image is attached. The provider's image is a labeled SIMULATION (ai-test-provider.mjs
// syntheticPng): a pass proves upload, storage, the job worker, promotion and the MCP contract, never a
// real model generation. Oracles: MCP results first; then Postgres (`docker compose exec postgres psql`
// in a read-only transaction the query itself proves) for the blob storage keys, the RustFS data volume (`docker compose exec objectstore
// test -e`, no credential) for the stored objects, the provider log for exactly one simulated image, and
// the captured mailbox for mail to the synthetic domain only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LABEL, syntheticPng } from "./ai-test-provider.mjs";
import { createTransport, redact, refuseInsecureTls } from "./smoke-transport.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TERMINAL_ITEM_STATUSES = ["attached", "promotion_failed", "skipped", "failed", "outcome_unknown", "cancelled"];
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let stepCount = 0;
const step = (name) => { stepCount += 1; console.log(`- ${name}`); };

/** The `data` of a tools/call result (structuredContent, or the JSON text block). */
export function toolData(result) {
  const json = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text ?? "null");
  return json?.data ?? json;
}

/** One provider log line per JSON record; non-JSON lines (Compose prefixes are stripped) are skipped. */
export function parseProviderRecords(text) {
  const records = [];
  for (const line of text.split("\n")) {
    const start = line.indexOf("{\"label\":");
    if (start === -1) continue;
    try {
      const record = JSON.parse(line.slice(start));
      if (record?.label === LABEL) records.push(record);
    } catch { /* not a record */ }
  }
  return records;
}

/** RustFS keeps each object under <volume>/<bucket>/<key>; refuse anything that could leave the volume. */
export function objectPath(bucket, storageKey) {
  assert.match(bucket, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u, "bucket name");
  assert.ok(typeof storageKey === "string" && storageKey !== "" && !storageKey.startsWith("/")
    && !storageKey.split("/").includes("..") && /^[A-Za-z0-9/._=-]+$/u.test(storageKey), `storage key ${storageKey}`);
  return `/data/${bucket}/${storageKey}`;
}

/** The synthetic card INSERT in the agent SQL dialect: explicit columns, tags as a parenthesized list. */
export function syntheticCardInsertSql(front) {
  assert.match(front, /^[A-Za-z0-9 :?,.-]+$/u, "fixture front text needs no SQL quoting");
  return `INSERT INTO cards (front_text, back_text, tags) VALUES ('${front}', 'MCP image upload and synthetic generation.', ('nibomo-synthetic')) RETURNING card_id`;
}

/** The one card id in an INSERT ... RETURNING card_id result; the workspace id may also appear. */
export function insertedCardId(result, workspaceId) {
  const ids = new Set((JSON.stringify(result).match(UUID_ANYWHERE) ?? []).filter((id) => id !== workspaceId));
  assert.equal(ids.size, 1, `exactly one card id in ${JSON.stringify(result)}`);
  return [...ids][0];
}

/**
 * Wraps a single-value SELECT so its output also proves the session ran read-only: psql prints
 * `on|<value>` only when transaction_read_only is on (PGOPTIONS default_transaction_read_only).
 */
export const readOnlyQuery = (select) => `SELECT current_setting('transaction_read_only') || '|' || COALESCE((${select}), '')`;
export function readOnlyValue(output) {
  const line = output.trim();
  const bar = line.indexOf("|");
  assert.ok(bar !== -1 && !line.includes("\n"), `one read-only row, got ${JSON.stringify(line)}`);
  assert.equal(line.slice(0, bar), "on", "the oracle query ran in a read-only transaction");
  return line.slice(bar + 1);
}

/**
 * The canonical #3523 topology the harness renders (compose.yml, compose.ai.yml, compose.gateway-bind.yml,
 * compose.devmail.yml, compose.ai-test.yml, compose.card-images-test.yml, profile ai): exactly these
 * services. The backend serves MCP (mcp.<base>) and runs media promotion in process
 * (entrypoints/standalone.ts), so there is no mcp or media-maintenance service, and the AI proxy relay
 * (compose.ai-proxy.yml) is never part of it.
 */
export const EXPECTED_SERVICES = ["ai-test-provider", "auth", "backend", "gateway", "mailpit", "migrate", "objectstore",
  "objectstore-init", "postgres", "worker"];
/** Services built from this checkout; every other service runs a pulled base image. */
export const BUILT_SERVICES = ["ai-test-provider", "auth", "backend", "gateway", "worker"];
/** The only services with a routed network: `edge`, which their loopback-published ports need. */
export const EDGE_SERVICES = ["gateway", "mailpit"];
/** Every other service: only internal project networks, so no route out at all (auth included). */
export const CONFINED_SERVICES = EXPECTED_SERVICES.filter((name) => !EDGE_SERVICES.includes(name));
/** compose.yml's fixed media bucket (x-media-storage), served by the gateway's signed-URL route. */
export const MEDIA_BUCKET = "nibomo-media";
/** compose.devmail.yml's default mailbox UI port (the .env may not move it). */
export const MAILBOX_PORT = 18025;
/** The captured mailbox SMTP_URL: plaintext to the overlay's mailpit, no login, no other host. */
export const CAPTURED_SMTP_URL = "smtp://mailpit:1025/?requireTLS=false";
/** The synthetic provider as backend and worker must reach it (compose.ai-test.yml). */
export const SYNTHETIC_PROVIDER_URL = "http://ai-test-provider:8080/v1";
/**
 * The gateway base domain: a *.localhost name (RFC 6761). Caddy issues those from its internal CA and
 * never asks an ACME server, so the gateway (on `edge`) makes no certificate request either.
 */
export const LOCAL_BASE_DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+localhost$/u;

/**
 * Read-only checkout bind mounts, per service and container target -> path under the repository root.
 * Exact: any other bind, a writable one, or a different source is refused.
 */
export const BIND_MOUNTS = {
  auth: { "/selfhost/start.sh": "infra/selfhost/start.sh" },
  backend: { "/selfhost/start.sh": "infra/selfhost/start.sh" },
  worker: { "/selfhost/start.sh": "infra/selfhost/start.sh" },
  objectstore: { "/selfhost/start.sh": "infra/selfhost/start.sh" },
  "objectstore-init": { "/selfhost/objectstore-init.sh": "infra/selfhost/objectstore-init.sh" },
  migrate: {
    "/selfhost/migrate.sh": "infra/selfhost/migrate.sh",
    "/scripts/deploy/migrate.sh": "scripts/deploy/migrate.sh",
    "/db": "db",
  },
};

/** Secrets compose.yml reads from the environment (the .env through Compose), not from secrets/. */
const ENVIRONMENT_SECRETS = { smtp_url: "SMTP_URL", openai_api_key: "OPENAI_API_KEY" };

const isExternal = (value) => value?.external === true || (typeof value?.external === "object" && value.external !== null);
const attachedNetworks = (service) => (Array.isArray(service?.networks) ? service.networks : Object.keys(service?.networks ?? {}));
const unset = (value) => value === undefined || value === null || (typeof value === "object" && Object.keys(value).length === 0);
const sameSet = (a, b) => a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);

/**
 * Problems in the fully rendered `docker compose config --format json` (empty = admissible). Proves the
 * project's identity (name, project-owned networks/volumes, exact service set), its isolation (confined
 * services on internal networks only, gateway and mailpit on `edge` with loopback ports only), its
 * inputs (secrets from <instanceDir>/secrets or the two .env-backed ones, exact read-only checkout
 * binds, app images built from this checkout under fresh names), the captured mailbox and the
 * synthetic provider.
 *   options: imageTag, subnets (plan), emailDomain, repoRoot, instanceDir, httpPort, httpsPort
 */
export function checkRenderedConfig(config, project, options = {}) {
  const { imageTag, subnets, emailDomain, repoRoot, instanceDir, httpPort, httpsPort } = options;
  const problems = [...checkMailContainment(config, emailDomain), ...checkProviderContainment(config, project)];
  if (!imageTagIsDisposable(imageTag, project)) problems.push(`image tag ${imageTag} is not test-${project}-<8-32 [a-z0-9]>`);
  if (typeof repoRoot !== "string" || !repoRoot.startsWith("/")) problems.push("repository root is not an absolute path");
  if (typeof instanceDir !== "string" || !instanceDir.startsWith("/")) problems.push("instance directory is not an absolute path");
  if (config?.name !== project) problems.push(`rendered project name is ${config?.name}, not ${project}`);

  const networks = config?.networks ?? {};
  for (const [key, network] of Object.entries(networks)) {
    if (isExternal(network)) problems.push(`network ${key} is external`);
    if (network?.name !== `${project}_${key}`) problems.push(`network ${key} is named ${network?.name}, not ${project}_${key}`);
    if (network?.driver !== undefined && network.driver !== "bridge") problems.push(`network ${key} uses driver ${network.driver}`);
    if (network?.driver_opts !== undefined) problems.push(`network ${key} sets driver_opts`);
    if (key !== "edge" && network?.internal !== true) problems.push(`network ${key} is not internal (only edge may route)`);
    const rendered = JSON.stringify(network?.ipam?.config ?? []);
    const wanted = subnets === undefined ? "[]" : JSON.stringify(subnets[key] === undefined ? [] : [{ subnet: subnets[key] }]);
    if (rendered !== wanted) problems.push(`network ${key} renders ipam ${rendered}, expected ${wanted}`);
  }
  if (networks.edge === undefined) problems.push("network edge is not rendered");

  // Volumes: project-owned local volumes only (driver_opts could bind a host directory).
  const volumes = config?.volumes ?? {};
  for (const [key, volume] of Object.entries(volumes)) {
    if (isExternal(volume)) problems.push(`volume ${key} is external`);
    if (volume?.name !== `${project}_${key}`) problems.push(`volume ${key} is named ${volume?.name}, not ${project}_${key}`);
    if (volume?.driver !== undefined && volume.driver !== "local") problems.push(`volume ${key} uses driver ${volume.driver}`);
    if (volume?.driver_opts !== undefined) problems.push(`volume ${key} sets driver_opts`);
  }

  // Secrets: files of this instance only, or the two .env-backed ones under their own variable.
  for (const [key, secret] of Object.entries(config?.secrets ?? {})) {
    if (isExternal(secret)) { problems.push(`secret ${key} is external`); continue; }
    const fields = Object.keys(secret ?? {}).filter((field) => field !== "name").sort();
    if (ENVIRONMENT_SECRETS[key] !== undefined) {
      if (fields.join() !== "environment" || secret.environment !== ENVIRONMENT_SECRETS[key]) problems.push(`secret ${key} is not environment ${ENVIRONMENT_SECRETS[key]}`);
    } else if (fields.join() !== "file" || secret.file !== `${instanceDir}/secrets/${key}`) {
      problems.push(`secret ${key} is not the instance file secrets/${key}`);
    }
  }

  const services = config?.services ?? {};
  const names = Object.keys(services);
  for (const name of EXPECTED_SERVICES) if (services[name] === undefined) problems.push(`service ${name} is not rendered`);
  for (const name of names) if (!EXPECTED_SERVICES.includes(name)) problems.push(`unexpected service ${name} (not the canonical test topology)`);
  const built = names.filter((name) => services[name].build !== undefined);
  if (!sameSet(built, BUILT_SERVICES)) problems.push(`built services are [${built.sort()}], expected [${BUILT_SERVICES}]`);

  for (const [name, service] of Object.entries(services)) {
    if (service.network_mode !== undefined) problems.push(`service ${name} sets network_mode`);
    if (service.privileged === true) problems.push(`service ${name} is privileged`);
    for (const field of ["pid", "ipc", "devices", "cap_add", "extra_hosts", "dns", "volumes_from", "env_file"]) {
      if (!unset(service[field])) problems.push(`service ${name} sets ${field}`);
    }
    const attached = attachedNetworks(service);
    if (attached.length === 0) problems.push(`service ${name} has no explicit network`);
    for (const key of attached) if (networks[key] === undefined) problems.push(`service ${name} uses undeclared network ${key}`);
    if (CONFINED_SERVICES.includes(name)) {
      for (const key of attached) if (networks[key]?.internal !== true) problems.push(`confined service ${name} is on non-internal network ${key}`);
      if ((service.ports ?? []).length > 0) problems.push(`confined service ${name} publishes a port`);
    } else {
      for (const key of attached) if (networks[key]?.internal !== true && key !== "edge") problems.push(`service ${name} is on routed network ${key}`);
    }

    const binds = BIND_MOUNTS[name] ?? {};
    const seen = new Set();
    for (const mount of service.volumes ?? []) {
      if (typeof mount !== "object" || mount === null) { problems.push(`service ${name} has an unparsed mount`); continue; }
      if (mount.type === "volume") {
        if (volumes[mount.source] === undefined) problems.push(`service ${name} mounts undeclared volume ${mount.source}`);
      } else if (mount.type === "bind") {
        const wanted = binds[mount.target];
        if (wanted === undefined || mount.source !== `${repoRoot}/${wanted}` || mount.read_only !== true) {
          problems.push(`service ${name} mounts a bind ${mount.source} -> ${mount.target} (only the read-only checkout scripts are allowed)`);
        }
        seen.add(mount.target);
      } else problems.push(`service ${name} mounts a ${mount.type} (only project volumes and the checkout scripts are allowed)`);
    }
    for (const target of Object.keys(binds)) if (!seen.has(target)) problems.push(`service ${name} lacks the read-only checkout mount ${target}`);

    const ownImage = typeof service.image === "string" && (service.image.startsWith("nibomo-selfhost-") || service.image.startsWith(`${project}-`));
    if (service.build !== undefined) {
      const context = String(service.build?.context ?? "");
      if (!(context === repoRoot || context.startsWith(`${repoRoot}/`))) problems.push(`service ${name} builds from ${context}, outside this checkout`);
      if (service.image !== undefined && service.image !== `nibomo-selfhost-${name}:${imageTag}`) {
        problems.push(`service ${name} app image ${service.image} is not nibomo-selfhost-${name}:${imageTag} or the project default`);
      }
    } else if (ownImage || typeof service.image !== "string" || service.image === "") {
      problems.push(`service ${name} runs ${service.image ?? "no image"} without building it`);
    }

    for (const port of service.ports ?? []) {
      if (typeof port !== "object" || port.host_ip !== "127.0.0.1") problems.push(`service ${name} publishes a port beyond 127.0.0.1`);
    }
  }
  const portsOf = (name) => JSON.stringify((services[name]?.ports ?? []).map((port) => [port?.host_ip, Number(port?.target), String(port?.published), port?.protocol ?? "tcp"]));
  const wantGateway = JSON.stringify([["127.0.0.1", 80, String(httpPort), "tcp"], ["127.0.0.1", 443, String(httpsPort), "tcp"]]);
  if (portsOf("gateway") !== wantGateway) problems.push(`gateway ports ${portsOf("gateway")} are not 127.0.0.1:${httpPort}->80 and 127.0.0.1:${httpsPort}->443`);
  const wantMailbox = JSON.stringify([["127.0.0.1", 8025, String(MAILBOX_PORT), "tcp"]]);
  if (portsOf("mailpit") !== wantMailbox) problems.push(`mailpit ports ${portsOf("mailpit")} are not 127.0.0.1:${MAILBOX_PORT}->8025`);
  if (!LOCAL_BASE_DOMAIN.test(String(services.gateway?.environment?.NIBOMO_BASE_DOMAIN ?? ""))) {
    problems.push("gateway NIBOMO_BASE_DOMAIN is not a *.localhost name (Caddy would request a public certificate)");
  }
  return problems;
}

/**
 * The fixture sign-in domain. Auth's send-code routes refuse RFC 2606/6761 reserved domains (.test,
 * .example, .invalid, .localhost, example.com/net/org; apps/auth/src/server/reservedEmailDomains.ts),
 * so the fixture uses a non-delegated special-use name instead: `.internal` (ICANN private-use TLD) or
 * `.home.arpa` (RFC 8375). Neither resolves publicly; containment of the code itself is proven
 * separately by checkMailContainment (SMTP pinned to the captured mailpit, no relay).
 */
export const SYNTHETIC_MAIL_DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:internal|home\.arpa)$/u;
export const syntheticMailDomain = (domain) => typeof domain === "string" && domain.length <= 253 && SYNTHETIC_MAIL_DOMAIN.test(domain);

/**
 * Problems proving sign-in mail stays in the captured development mailbox (empty = contained). The
 * SMTP target is the smtp_url secret, which compose.yml takes from SMTP_URL in the .env (the shell
 * harness pins that value to CAPTURED_SMTP_URL; Compose renders only the variable name): auth must
 * read it through start.sh as local identity, carry no other SMTP_* setting, let only the one
 * synthetic domain register, send from a synthetic address, and mailpit must have no environment,
 * command, entrypoint or env_file through which a relay (MP_SMTP_RELAY_*, --smtp-relay-*) could be set.
 */
export function checkMailContainment(config, emailDomain) {
  const problems = [];
  if (!syntheticMailDomain(emailDomain)) problems.push(`email domain ${emailDomain} is not a synthetic .internal/.home.arpa domain`);
  const auth = config?.services?.auth;
  const env = auth?.environment ?? {};
  const want = { AUTH_IDENTITY_PROVIDER: "local", LOCAL_AUTH_ALLOWED_EMAILS: "", LOCAL_AUTH_ALLOWED_EMAIL_DOMAINS: emailDomain };
  for (const [name, value] of Object.entries(want)) {
    if (String(env[name] ?? "") !== value) problems.push(`auth ${name} does not render as the captured-mailbox value`);
  }
  const from = String(env.SMTP_FROM ?? "");
  if (!/^[a-z0-9._+-]+@[^@]+$/u.test(from) || !syntheticMailDomain(from.split("@")[1])) problems.push("auth SMTP_FROM is not a synthetic .internal/.home.arpa address");
  for (const name of Object.keys(env)) {
    if (/^SMTP_/u.test(name) && name !== "SMTP_FROM") problems.push(`auth sets ${name} (the SMTP target is the smtp_url secret only)`);
  }
  if (JSON.stringify(auth?.entrypoint) !== JSON.stringify(["/bin/sh", "/selfhost/start.sh"]) || auth?.command?.[0] !== "auth") {
    problems.push("auth does not start through start.sh (which reads SMTP_URL from the smtp_url secret)");
  }
  if (!(auth?.secrets ?? []).some((secret) => (typeof secret === "string" ? secret : secret?.source) === "smtp_url")) problems.push("auth does not mount the smtp_url secret");
  if (config?.secrets?.smtp_url?.environment !== "SMTP_URL") problems.push("secret smtp_url is not environment SMTP_URL");
  const mailpit = config?.services?.mailpit;
  if (mailpit === undefined) problems.push("service mailpit is not rendered");
  else {
    if (!/^axllent\/mailpit:v[0-9.]+(?:@sha256:[0-9a-f]{64})?$/u.test(String(mailpit.image))) problems.push(`mailpit image ${mailpit.image} is not axllent/mailpit:v<version>`);
    if (mailpit.build !== undefined) problems.push("mailpit is built locally");
    for (const field of ["environment", "command", "entrypoint", "env_file", "volumes"]) {
      if (!unset(mailpit[field])) problems.push(`mailpit sets ${field} (a relay could be configured)`);
    }
  }
  return problems;
}

/**
 * Problems proving AI traffic can only reach the synthetic provider (empty = contained): backend and
 * worker point at it, run operator-funded card images, use the fixed bucket, and the provider is the
 * labelled test image for this project with operator funding.
 */
export function checkProviderContainment(config, project) {
  const problems = [];
  const services = config?.services ?? {};
  for (const name of ["backend", "worker"]) {
    const env = services[name]?.environment ?? {};
    if (env.OPENAI_BASE_URL !== SYNTHETIC_PROVIDER_URL) problems.push(`${name} OPENAI_BASE_URL is not the synthetic provider`);
    if (env.NIBOMO_MCP_CARD_IMAGES_ENABLED !== "true") problems.push(`${name} NIBOMO_MCP_CARD_IMAGES_ENABLED is not true`);
    if (env.NIBOMO_CARD_IMAGE_GENERATION_FUNDING !== "operator") problems.push(`${name} card image funding is not operator`);
    if (env.MEDIA_ASSETS_S3_BUCKET_NAME !== MEDIA_BUCKET) problems.push(`${name} media bucket is not ${MEDIA_BUCKET}`);
    if (env.NIBOMO_STANDALONE_AI_FUNDING !== undefined && env.NIBOMO_STANDALONE_AI_FUNDING !== null) problems.push(`${name} sets NIBOMO_STANDALONE_AI_FUNDING (user-key overlay)`);
  }
  const provider = services["ai-test-provider"];
  const env = provider?.environment ?? {};
  if (provider?.labels?.["com.nibomo.test"] !== "synthetic-ai-provider") problems.push("ai-test-provider is not the labelled synthetic provider");
  if (env.AI_TEST_PROJECT !== project || env.AI_TEST_FUNDING !== "operator" || !/^[0-9a-f]{64}$/u.test(String(env.AI_TEST_OPERATOR_KEY_SHA256 ?? ""))) {
    problems.push("ai-test-provider is not set for this project's operator-funded synthetic key");
  }
  return problems;
}

/** The disposable tag of this run's explicitly named images: test-<project>-<8-32 lowercase letters/digits>. */
export const imageTagIsDisposable = (tag, project) =>
  typeof tag === "string" && tag.length <= 128 && tag.startsWith(`test-${project}-`) && /^[a-z0-9]{8,32}$/u.test(tag.slice(`test-${project}-`.length));

/**
 * The exact app images the rendered config builds (sorted, unique): the explicit image, else Compose's
 * default <project>-<service> (compose.yml names none for auth, backend, worker and gateway). Base
 * images are not listed.
 */
export const appImages = (config) =>
  [...new Set(Object.entries(config?.services ?? {}).filter(([, s]) => s.build !== undefined)
    .map(([name, s]) => (typeof s.image === "string" && s.image !== "" ? s.image : `${config.name}-${name}`)))].sort();

const PRIVATE_V4 = [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]];
function ipv4ToInt(text) {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(text);
  if (parts === null) return undefined;
  const octets = parts.slice(1).map(Number);
  if (octets.some((o, i) => o > 255 || String(o) !== parts[i + 1])) return undefined;
  return octets.reduce((acc, o) => acc * 256 + o, 0);
}
/** [first, last] of an aligned IPv4 CIDR, else undefined. */
export function cidrRange(cidr) {
  const match = /^([0-9.]+)\/(\d{1,2})$/u.exec(String(cidr));
  if (match === null) return undefined;
  const base = ipv4ToInt(match[1]);
  const prefix = Number(match[2]);
  if (base === undefined || prefix > 32 || String(prefix) !== match[2]) return undefined;
  const size = 2 ** (32 - prefix);
  return base % size === 0 ? [base, base + size - 1] : undefined;
}
const intToIpv4 = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join(".");

/**
 * Deterministic project-owned subnets for hosts whose default Docker address pools are exhausted: the
 * pool must be one aligned private IPv4 /24 overlapping no existing Docker network; the network keys,
 * sorted, get consecutive /28s from it. Throws with the reason; never touches Docker.
 */
export function planSubnets(pool, networkKeys, existingSubnets) {
  const range = cidrRange(pool);
  if (range === undefined || !String(pool).endsWith("/24")) throw new Error(`subnet pool ${pool} must be an aligned IPv4 /24`);
  if (!PRIVATE_V4.some(([base, prefix]) => { const [f, l] = cidrRange(`${base}/${prefix}`); return range[0] >= f && range[1] <= l; })) {
    throw new Error(`subnet pool ${pool} is not inside 10/8, 172.16/12 or 192.168/16`);
  }
  for (const other of existingSubnets) {
    const theirs = cidrRange(other);
    if (theirs === undefined) continue; // IPv6 or unparsable: cannot collide with an IPv4 pool
    if (theirs[0] <= range[1] && range[0] <= theirs[1]) throw new Error(`subnet pool ${pool} overlaps existing Docker network subnet ${other}`);
  }
  const keys = [...networkKeys].sort();
  if (keys.length === 0 || keys.length > 16) throw new Error(`a /24 holds 16 /28s; ${keys.length} networks rendered`);
  if (keys.some((key) => !/^[a-z][a-z0-9-]*$/u.test(key))) throw new Error("unexpected network key");
  return Object.fromEntries(keys.map((key, index) => [key, `${intToIpv4(range[0] + index * 16)}/28`]));
}

/** The generated overlay: subnets only, nothing else (keys and CIDRs come from planSubnets). */
export const subnetOverlay = (subnets) =>
  `networks:\n${Object.entries(subnets).map(([key, cidr]) => `  ${key}:\n    ipam:\n      config:\n        - subnet: ${cidr}\n`).join("")}`;

function readHarnessEnv() {
  const env = (name) => {
    const value = process.env[name] ?? "";
    if (value === "") throw new Error(`${name} is required`);
    return value;
  };
  const base = env("CARD_IMAGES_TEST_BASE_DOMAIN");
  const mailDomain = env("CARD_IMAGES_TEST_EMAIL_DOMAIN");
  if (!syntheticMailDomain(mailDomain)) throw new Error("CARD_IMAGES_TEST_EMAIL_DOMAIN must be a synthetic .internal/.home.arpa domain");
  if (!LOCAL_BASE_DOMAIN.test(base)) throw new Error("CARD_IMAGES_TEST_BASE_DOMAIN must be a *.localhost name");
  if (!/^https:\/\/127\.0\.0\.1:[0-9]{1,5}$/u.test(env("CARD_IMAGES_TEST_GATEWAY"))) throw new Error("CARD_IMAGES_TEST_GATEWAY must be https://127.0.0.1:<port>");
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/u.test(env("CARD_IMAGES_TEST_MAILBOX"))) throw new Error("CARD_IMAGES_TEST_MAILBOX must be http://127.0.0.1:<port>");
  return {
    compose: JSON.parse(env("CARD_IMAGES_TEST_COMPOSE")),
    gateway: env("CARD_IMAGES_TEST_GATEWAY"),
    mailbox: env("CARD_IMAGES_TEST_MAILBOX"),
    mailDomain,
    bucket: MEDIA_BUCKET,
    operatorKeySha256: env("CARD_IMAGES_TEST_OPERATOR_KEY_SHA256"),
    authHost: `auth.${base}`,
    mcpHost: `mcp.${base}`,
    email: `card-images-${randomUUID().slice(0, 8)}@${mailDomain}`,
    promotionTimeoutMs: 360_000,
  };
}

async function run(h) {
  const dc = (args) => execFileSync("docker", [...h.compose, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  // Read-only session: every oracle query runs with default_transaction_read_only and proves it.
  const sql = (select) => readOnlyValue(dc(["exec", "-T", "-e", "PGOPTIONS=-c default_transaction_read_only=on", "postgres",
    "psql", "-X", "-U", "flashcards_owner", "-d", "flashcards", "-v", "ON_ERROR_STOP=1", "-Atc", readOnlyQuery(select)]));
  const uuid = (value, what) => { assert.match(String(value), UUID, what); return value; };
  const storageKeyOf = (mediaAssetId) => sql(`SELECT blobs.storage_key FROM content.media_assets AS assets
    JOIN content.media_blobs AS blobs ON blobs.media_blob_id = assets.media_blob_id
    WHERE assets.media_asset_id = '${uuid(mediaAssetId, "mediaAssetId")}' AND assets.deleted_at IS NULL`);
  const assertStoredObject = (mediaAssetId, what) => {
    const key = storageKeyOf(mediaAssetId);
    assert.notEqual(key, "", `${what}: media asset ${mediaAssetId} has a live blob`);
    try {
      dc(["exec", "-T", "objectstore", "test", "-e", objectPath(h.bucket, key)]);
    } catch (error) {
      throw new Error(`${what}: no RustFS object at ${h.bucket}/${key} (exit ${error.status ?? "?"})`);
    }
    return key;
  };

  // The gateway serves *.localhost over HTTPS from Caddy's internal CA; trust exactly that root (read
  // from this project's gateway, as smoke.mjs does), never skip verification.
  refuseInsecureTls(process.env);
  const ca = dc(["exec", "-T", "gateway", "cat", "/data/caddy/pki/authorities/local/root.crt"]);
  assert.match(ca, /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/u, "the gateway's local root CA");
  const { request } = createTransport({ gateway: h.gateway, ca });
  const { request: mailboxRequest } = createTransport({});
  const auth = (path, options = {}) => request(`https://${h.authHost}${path}`, { ...options, host: h.authHost });

  async function latestCode(sentAfter) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const list = await mailboxRequest(`${h.mailbox}/api/v1/messages?limit=50`);
      const message = (list.json?.messages ?? []).find((m) =>
        m.To?.some((to) => to.Address?.toLowerCase() === h.email) && Date.parse(m.Created) >= sentAfter);
      if (message !== undefined) {
        const full = await mailboxRequest(`${h.mailbox}/api/v1/message/${message.ID}`);
        return /sign-in code is (\d{8})/u.exec(full.json.Text)[1];
      }
      await sleep(500);
    }
    throw new Error(`no sign-in mail for ${h.email}`);
  }

  let rpcId = 0;
  const mcp = (token, method, params) => {
    rpcId += 1;
    return request(`https://${h.mcpHost}/mcp`, { host: h.mcpHost, method: "POST", headers: {
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", authorization: `Bearer ${token}`,
    }, body: { jsonrpc: "2.0", id: rpcId, method, params } });
  };
  const call = async (token, name, args) => {
    const response = await mcp(token, "tools/call", { name, arguments: args });
    assert.equal(response.status, 200, response.text);
    assert.notEqual(response.json.result?.isError, true, `${name} ${args.action ?? ""}: ${JSON.stringify(response.json.result)}`);
    return toolData(response.json.result);
  };

  step("fresh fixture account: development-mailbox OTP, agent key");
  const after = Date.now() - 1000;
  const sent = await auth("/api/agent/send-code", { method: "POST", body: { email: h.email } });
  assert.equal(sent.status, 200, sent.text);
  const verified = await auth("/api/agent/verify-code", { method: "POST", body: {
    code: await latestCode(after), otpSessionToken: sent.json.data.otpSessionToken, label: "card images acceptance" } });
  assert.equal(verified.status, 200, verified.text);
  const key = verified.json.data.apiKey;

  step("MCP lists card_images with upload and generate");
  const init = await mcp(key, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "card-images-acceptance", version: "1" } });
  assert.equal(init.status, 200, init.text);
  const listed = await mcp(key, "tools/list", {});
  assert.equal(listed.status, 200, listed.text);
  const cardImagesTool = listed.json.result.tools.find((entry) => entry.name === "card_images");
  assert.ok(cardImagesTool, "card_images is listed");
  const actions = cardImagesTool.inputSchema?.properties?.action?.enum ?? [];
  for (const action of ["upload", "attach", "list", "remove", "generate", "status"]) assert.ok(actions.includes(action), `action ${action}`);
  const workspaces = await call(key, "list_workspaces", {});
  const workspaceId = uuid((workspaces.workspaces ?? [])[0]?.workspaceId, "workspace");

  step("synthetic card via sql_execute");
  const nonce = randomUUID().replaceAll("-", "").slice(0, 16);
  const front = `SYNTHETIC card images ${nonce}: what does this fixture card test?`;
  const cardId = uuid(insertedCardId(await call(key, "sql_execute", { workspaceId, sql: syntheticCardInsertSql(front) }), workspaceId), "card id");

  step("upload a tiny synthetic PNG inline; it is stored as a normalized object in RustFS");
  const png = syntheticPng(`upload-${nonce}`);
  const uploaded = await call(key, "card_images", { action: "upload", workspaceId, imageBase64: png.toString("base64") });
  const uploadedId = uuid(uploaded.mediaAssetId, `upload result ${JSON.stringify(uploaded)}`);
  assert.equal(uploaded.mimeType, "image/jpeg", "ingestion normalizes to JPEG");
  const uploadedKey = assertStoredObject(uploadedId, "upload");

  step("attach it to the back, list it, remove it (the asset is kept)");
  const attached = await call(key, "card_images", { action: "attach", workspaceId, cardId, mediaAssetId: uploadedId,
    altText: "Synthetic fixture: a two-colour checkerboard.", side: "back" });
  assert.equal(attached.applied, true, JSON.stringify(attached));
  const withImage = await call(key, "card_images", { action: "list", workspaceId, cardId });
  const shown = withImage.images.find((image) => image.mediaAssetId === uploadedId);
  assert.ok(shown && shown.side === "back" && shown.position === 1, JSON.stringify(withImage));
  const removed = await call(key, "card_images", { action: "remove", workspaceId, cardId, side: "back",
    position: shown.position, expectedMediaAssetId: uploadedId });
  assert.equal(removed.removed.mediaAssetId, uploadedId);
  assert.equal(removed.remainingImageCount, 0);
  assert.equal(removed.mediaAssetRetained, true);
  assert.equal((await call(key, "card_images", { action: "list", workspaceId, cardId })).images.length, 0);
  assert.notEqual(storageKeyOf(uploadedId), "", "removal keeps the media asset");

  step("queue one synthetic image job: dry run, create, idempotent repeat");
  const generate = { action: "generate", workspaceId, idempotencyKey: randomUUID(), cardIds: [cardId], side: "back",
    imagePrompt: `Flat illustration teaching {{back}} [nibomo-synthetic-image:${nonce}]`,
    altText: "Synthetic simulation image for the fixture card.", maxImages: 1 };
  const plan = await call(key, "card_images", { ...generate, dryRun: true });
  assert.equal(plan.outcome, "dry_run", JSON.stringify(plan));
  const created = await call(key, "card_images", generate);
  assert.equal(created.outcome, "created", JSON.stringify(created));
  const jobId = uuid(created.job.jobId, "jobId");
  assert.equal((await call(key, "card_images", generate)).outcome, "existing");

  step("worker generates through the synthetic provider; the backend promotes and attaches");
  const deadline = Date.now() + h.promotionTimeoutMs;
  let item;
  for (;;) {
    const page = await call(key, "card_images", { action: "status", workspaceId, jobId });
    assert.equal(page.items.length, 1, JSON.stringify(page));
    item = page.items[0];
    if (TERMINAL_ITEM_STATUSES.includes(item.status)) break;
    assert.ok(Date.now() < deadline, `item still ${item.status} after ${h.promotionTimeoutMs} ms`);
    await sleep(3000);
  }
  assert.equal(item.status, "attached", JSON.stringify(item));
  const generatedId = uuid(item.mediaAssetId, "generated mediaAssetId");
  const finalList = await call(key, "card_images", { action: "list", workspaceId, cardId, side: "back" });
  const generatedImage = finalList.images.find((image) => image.mediaAssetId === generatedId);
  assert.ok(generatedImage, `generated image attached: ${JSON.stringify(finalList)}`);
  assert.equal(generatedImage.status, "ready");
  const generatedKey = assertStoredObject(generatedId, "generated image");
  assert.notEqual(generatedId, uploadedId, "the generated image is a new media asset, not the upload");
  assert.notEqual(generatedKey, uploadedKey, "the generated image is a new stored object, not the upload's");
  assert.equal(new Set([cardId, workspaceId, jobId, uploadedId, generatedId]).size, 5, "card, workspace, job and asset ids are distinct");

  step("provider log: exactly one simulated image for this nonce, instance key only, no key value");
  const logs = dc(["logs", "--no-color", "--no-log-prefix", "ai-test-provider"]);
  const records = parseProviderRecords(logs).filter((record) => record.path === "/v1/images/generations");
  const ours = records.filter((record) => record.event === "simulated" && record.nonce === nonce);
  assert.equal(ours.length, 1, `simulated image calls for ${nonce}: ${ours.length}`);
  assert.equal(ours[0].keyClass, "operator");
  const servedSha256 = createHash("sha256").update(syntheticPng(nonce)).digest("hex");
  assert.equal(ours[0].imageSha256, servedSha256, "the provider logged serving the expected fixture bytes");
  const fingerprints = new Set(records.filter((record) => record.event === "request").map((record) => record.keyFp));
  assert.deepEqual([...fingerprints], [h.operatorKeySha256.slice(0, 12)], "only the instance operator key reached the image route");
  assert.equal(logs.includes(key), false, "the agent key never reaches the provider");

  step("mailbox: every captured message is addressed to the synthetic domain only");
  const captured = await mailboxRequest(`${h.mailbox}/api/v1/messages?limit=500`);
  assert.equal(captured.status, 200, captured.text);
  const recipients = (captured.json?.messages ?? []).flatMap((m) => [...(m.To ?? []), ...(m.Cc ?? []), ...(m.Bcc ?? [])].map((to) => String(to.Address ?? "").toLowerCase()));
  assert.ok(recipients.includes(h.email), "the fixture's sign-in mail was captured");
  for (const address of recipients) assert.ok(address.endsWith(`@${h.mailDomain}`), `captured mail to ${address}`);

  // The hash is the provider's logged hash of the PNG it served (checked equal to the local fixture); the
  // stored object is the backend's normalized JPEG of it and is not hashed here.
  console.log(`MCP CARD IMAGES ACCEPTANCE PASS (${stepCount} steps; generated image is a ${LABEL} simulation; provider-served PNG sha256 ${servedSha256.slice(0, 12)}, stored as normalized JPEG ${generatedKey})`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
const refuseAndExit = (message) => { console.error(`REFUSED: ${message}`); process.exit(2); };
const parseConfig = (text) => { try { return JSON.parse(text); } catch { return refuseAndExit("docker compose config did not render JSON"); } };
if (isMain && process.argv[2] === "--check-rendered-config") {
  // Called by the .sh before `up`: --check-rendered-config <project> <image tag> <email domain> <instance dir>
  // <http port> <https port> [<subnet plan JSON>]. Prints only the app image names (stdout) and problems
  // (stderr), never the config (it holds env values). The repository root is this file's checkout.
  const [project = "", imageTag = "", emailDomain = "", instanceDir = "", httpPort = "", httpsPort = "", plan] = process.argv.slice(3);
  const repoRoot = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
  readStdin().then((text) => {
    const config = parseConfig(text);
    if (!imageTagIsDisposable(imageTag, project)) refuseAndExit(`image tag must be test-${project}-<8-32 [a-z0-9]>`);
    let subnets;
    try { subnets = plan === undefined ? undefined : JSON.parse(plan); } catch { refuseAndExit("subnet plan is not JSON"); }
    const problems = checkRenderedConfig(config, project, { imageTag, subnets, emailDomain, repoRoot, instanceDir, httpPort, httpsPort });
    for (const problem of problems) console.error(`REFUSED: ${problem}`);
    if (problems.length > 0) process.exit(2);
    for (const image of appImages(config)) console.log(image);
  }, () => process.exit(2));
} else if (isMain && process.argv[2] === "--plan-subnets") {
  // --plan-subnets <pool> [<existing subnet>...], stdin = rendered config: prints the plan JSON.
  const [pool = "", ...existing] = process.argv.slice(3);
  readStdin().then((text) => {
    try { console.log(JSON.stringify(planSubnets(pool, Object.keys(parseConfig(text)?.networks ?? {}), existing))); }
    catch (error) { refuseAndExit(error.message); }
  }, () => process.exit(2));
} else if (isMain && process.argv[2] === "--subnet-overlay") {
  // --subnet-overlay <plan JSON>: the overlay YAML, regenerated from the plan (re-validated keys and CIDRs).
  try {
    const plan = JSON.parse(process.argv[3] ?? "");
    for (const [key, cidr] of Object.entries(plan)) {
      if (!/^[a-z][a-z0-9-]*$/u.test(key) || cidrRange(cidr) === undefined || !cidr.endsWith("/28")) throw new Error(`bad plan entry ${key}`);
    }
    process.stdout.write(subnetOverlay(plan));
  } catch (error) { refuseAndExit(error.message); }
} else if (isMain) {
  run(readHarnessEnv()).catch((error) => {
    console.error(`MCP CARD IMAGES ACCEPTANCE FAIL: ${redact(error.stack ?? error)}`);
    process.exit(1);
  });
}
