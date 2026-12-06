import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { HttpError } from "../../../shared/errors";
import { USER_OPENAI_API_KEY_HEADER } from "../../../shared/userOpenAIApiKeyNames";
import {
  aiUsageAllowanceTestOptions,
  createRequestContext,
  createRoutesWithHttpErrorJson,
  SESSION_ONE,
} from "./testSupport";

test("standalone BYOK-only API starts without a shared key and sends only funding metadata to run preparation", async () => {
  // Node's test runner isolates this file from hosted routes, whose deployment switch stays unset.
  process.env.NIBOMO_DEPLOYMENT = "standalone";
  process.env.NIBOMO_AI_PROVIDER = "user-key";
  delete process.env.OPENAI_API_KEY;
  const { createChatRoutes } = await import("../../../routes/chat");
  const { assertStandaloneChatTurnAdmissible } = await import("../../deployment");
  const syntheticKey = `sk-synthetic-${randomUUID()}`;
  function options() {
    return {
      ...aiUsageAllowanceTestOptions,
      allowedOrigins: [],
      loadRequestContextFromRequestFn: async () => ({ requestAuthInputs: {} as never, requestContext: createRequestContext() }),
      resolveAccessibleChatWorkspaceIdFn: async () => "workspace-1",
    };
  }
  const app = createRoutesWithHttpErrorJson();
  app.route("/", createChatRoutes({
    ...options(),
    assertAiUsageAllowanceNotReachedFn: async () => {
      throw new Error("Personal-key turns must bypass the shared monthly cap");
    },
    prepareChatRunFn: async (...args) => {
      const funding = args[15];
      assert.ok(funding === "operator" || funding === "user-key");
      assert.equal(JSON.stringify(args).includes(syntheticKey), false);
      assertStandaloneChatTurnAdmissible(funding);
      await args[11]({
        query: async () => { throw new Error("Unexpected query from admission callback"); },
      }, SESSION_ONE);
      throw new HttpError(418, "probe reached prepareChatRun", "PROBE_REACHED_PREPARE");
    },
  }));
  function postTurn(withKey: boolean) {
    return app.request("http://localhost/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(withKey ? { [USER_OPENAI_API_KEY_HEADER]: syntheticKey } : {}),
      },
      body: JSON.stringify({
        sessionId: SESSION_ONE,
        clientRequestId: randomUUID(),
        content: [{ type: "text", text: "Make one card about diffusion." }],
        timezone: "UTC",
      }),
    });
  }

  const keyless = await postTurn(false);
  assert.equal(keyless.status, 400);
  assert.equal((await keyless.json() as { code: string }).code, "OPENAI_API_KEY_REQUIRED_STANDALONE");
  const keyed = await postTurn(true);
  assert.equal(keyed.status, 418);
  assert.equal((await keyed.json() as { code: string }).code, "PROBE_REACHED_PREPARE");

  process.env.OPENAI_API_KEY = "sk-synthetic-operator";
  assert.throws(() => createChatRoutes(options()), /NIBOMO_AI_PROVIDER must be openai or unset when OPENAI_API_KEY is set/);
});
