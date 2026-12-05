// Static checks of the Dockerfiles the self-host Compose project builds: every bare `FROM <name>` must
// name a stage declared earlier in the same file. A dropped `AS runtime` (e.g. a version-bump merge that
// takes the other side's FROM line) otherwise turns `FROM runtime` into a registry pull of
// docker.io/library/runtime:latest. No Docker, no network.
//   node --test infra/selfhost/dockerfile-stages.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Returns the problems found in a Dockerfile's FROM lines.
export function stageProblems(text) {
  const stages = new Set();
  const problems = [];
  for (const raw of text.split("\n")) {
    const m = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(raw);
    if (!m) continue;
    const [, base, alias] = m;
    // A bare, untagged, unqualified name is only ever meant as a stage reference here.
    const bare = !/[:/@]/.test(base) && base.toLowerCase() !== "scratch";
    if (bare && !stages.has(base.toLowerCase())) problems.push(`FROM ${base}: no earlier stage named ${base}`);
    if (alias) stages.add(alias.toLowerCase());
  }
  return problems;
}

for (const file of ["apps/auth/Dockerfile", "apps/backend/Dockerfile"]) {
  test(`${file}: every stage reference resolves to an earlier stage`, () => {
    const text = readFileSync(resolve(repo, file), "utf8");
    assert.deepEqual(stageProblems(text), []);
  });

  test(`${file}: standalone and default targets build on the named runtime stage`, () => {
    const text = readFileSync(resolve(repo, file), "utf8");
    assert.match(text, /^FROM node:\S+ AS runtime$/m);
    assert.match(text, /^FROM runtime AS standalone$/m);
    const froms = text.split("\n").filter((l) => /^FROM\s/i.test(l));
    assert.equal(froms.at(-1), "FROM runtime", "default (last) stage is the runtime image");
  });
}

test("stageProblems flags an unnamed runtime stage (the docker.io/library/runtime:latest pull)", () => {
  const broken = "FROM node:24-alpine AS builder\nFROM node:24-alpine\nFROM runtime AS standalone\nFROM runtime\n";
  assert.deepEqual(stageProblems(broken), [
    "FROM runtime: no earlier stage named runtime",
    "FROM runtime: no earlier stage named runtime",
  ]);
  assert.deepEqual(stageProblems(broken.replace("FROM node:24-alpine\n", "FROM node:24-alpine AS runtime\n")), []);
});
