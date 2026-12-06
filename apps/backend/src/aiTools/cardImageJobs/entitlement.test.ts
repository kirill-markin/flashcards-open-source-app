import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../shared/errors";
import {
  assertCardImageJobFundingAdmissible,
  cardImageJobUserKeyUnsupportedCode,
  resolveCardImageJobProviderCredential,
} from "./entitlement";

const standaloneMcp = { NIBOMO_DEPLOYMENT: "standalone", NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" };
const operatorKey = { OPENAI_API_KEY: "sk-test-not-real" };

function refusalCode(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error.code ?? null;
  }
}

test("standalone admission uses the shared operator funding configuration", () => {
  assert.equal(refusalCode(() => assertCardImageJobFundingAdmissible("platform", { ...standaloneMcp, ...operatorKey })), null);
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("platform", standaloneMcp)),
    "AI_PROVIDER_NOT_CONFIGURED",
  );
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("platform", {
      ...standaloneMcp, NIBOMO_AI_PROVIDER: "user-key",
    })),
    "OPENAI_API_KEY_REQUIRED_STANDALONE",
  );
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("user_key", { ...standaloneMcp, ...operatorKey })),
    cardImageJobUserKeyUnsupportedCode,
  );
});

test("hosted admission is unchanged: platform funding passes, a personal key is refused", () => {
  assert.equal(refusalCode(() => assertCardImageJobFundingAdmissible("platform", {})), null);
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("user_key", {})),
    cardImageJobUserKeyUnsupportedCode,
  );
});

test("the standalone worker pays with the platform key only when it really holds operator funding", async () => {
  const item = { userSuppliedKey: false };
  const worker = {
    ...standaloneMcp,
    ...operatorKey,
  };
  assert.deepEqual(await resolveCardImageJobProviderCredential(item, worker), { kind: "platform" });

  const unpaid = [
    { ...worker, OPENAI_API_KEY: "" },
    { ...worker, OPENAI_API_KEY: undefined },
    { ...worker, NIBOMO_AI_PROVIDER: "none" },
    { ...worker, NIBOMO_AI_PROVIDER: "user-key" },
  ];
  for (const env of unpaid) {
    const credential = await resolveCardImageJobProviderCredential(item, env);
    assert.equal(credential.kind, "unavailable", JSON.stringify({ ...env, OPENAI_API_KEY: "<redacted>" }));
    assert.equal(credential.kind === "unavailable" ? credential.code : null, "AI_PROVIDER_NOT_CONFIGURED");
    assert.doesNotMatch(credential.kind === "unavailable" ? credential.message : "", /sk-test/);
  }

  const personal = await resolveCardImageJobProviderCredential({ userSuppliedKey: true }, worker);
  assert.equal(personal.kind === "unavailable" ? personal.code : null, "USER_KEY_UNAVAILABLE");
  // Hosted: the platform credential is not gated on the standalone declaration.
  assert.deepEqual(await resolveCardImageJobProviderCredential(item, {}), { kind: "platform" });
});
