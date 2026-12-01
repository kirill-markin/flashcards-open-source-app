import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../shared/errors";
import {
  assertCardImageJobFundingAdmissible,
  cardImageJobUserKeyUnsupportedCode,
  resolveCardImageJobProviderCredential,
} from "./entitlement";

/**
 * Admission runs in the MCP process, which by design never sees OPENAI_API_KEY or the chat funding; the
 * worker runs with both. These pin that admission decides from the shared declaration alone and that the
 * worker still refuses to pay unless it really holds the operator key.
 */

const standaloneMcp = { NIBOMO_DEPLOYMENT: "standalone", NIBOMO_MCP_CARD_IMAGES_ENABLED: "true" };

function refusalCode(run: () => void): string | null {
  try {
    run();
    return null;
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error.code ?? null;
  }
}

test("an operator-funded declaration admits platform funding in an MCP process without the key", () => {
  const env = { ...standaloneMcp, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator" };
  assert.equal("OPENAI_API_KEY" in env, false);
  assert.equal(refusalCode(() => assertCardImageJobFundingAdmissible("platform", env)), null);
});

test("standalone admission refuses what the declaration does not fund, whatever the process holds", () => {
  const withKey = { OPENAI_API_KEY: "sk-test-not-real" };
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("platform", {
      ...standaloneMcp, ...withKey, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "none",
    })),
    "AI_PROVIDER_NOT_CONFIGURED",
  );
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("platform", {
      ...standaloneMcp, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "user-key",
    })),
    "OPENAI_API_KEY_REQUIRED_STANDALONE",
  );
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("platform", {
      NIBOMO_DEPLOYMENT: "standalone", NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator", ...withKey,
    })),
    "AI_PROVIDER_NOT_CONFIGURED",
  );
  assert.equal(
    refusalCode(() => assertCardImageJobFundingAdmissible("user_key", {
      ...standaloneMcp, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator",
    })),
    cardImageJobUserKeyUnsupportedCode,
  );
  assert.throws(() => assertCardImageJobFundingAdmissible("platform", {
    ...standaloneMcp, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "free",
  }), /must be "none", "operator" or "user-key"/);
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
    NIBOMO_DEPLOYMENT: "standalone",
    NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "operator",
    OPENAI_API_KEY: "sk-test-not-real",
  };
  assert.deepEqual(await resolveCardImageJobProviderCredential(item, worker), { kind: "platform" });

  const unpaid = [
    { ...worker, OPENAI_API_KEY: "" },
    { ...worker, OPENAI_API_KEY: undefined },
    { ...worker, NIBOMO_CARD_IMAGE_GENERATION_FUNDING: "none" },
    { ...worker, NIBOMO_STANDALONE_AI_FUNDING: "user-key" },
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
