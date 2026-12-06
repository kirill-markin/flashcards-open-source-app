// Module boundary: the self-hosted acceptance's SYNTHETIC provider (infra/selfhost/ai-test-provider.mjs)
// against the real card image adapter and the real image normalization, on a loopback port only. Proves
// that the simulated image the provider returns is what the worker can decode and store, so
// infra/selfhost/mcp-card-images-acceptance.mjs fails only on the stack, not on its fixture. No key, no
// network beyond 127.0.0.1, no database (aiConsentId is null, as the job worker passes it).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { join } from "node:path";
import test from "node:test";
import OpenAI from "openai";
import { normalizeImageBytesForCard } from "../../../mediaAssets/ingestion/imageNormalization";
import { createBackendObservationScope } from "../../../observability/sentry";
import { OpenAIGeneratedCardImageProvider } from "./openaiAdapter";
import type { OpenAIImageGenerationInput } from "./providerTypes";

type SyntheticProviderModule = Readonly<{
  createProviderServer: (config: unknown, log: (record: Readonly<Record<string, unknown>>) => void) => Server;
  readProviderConfig: (env: Readonly<Record<string, string>>) => unknown;
  sha256: (value: string) => string;
  syntheticPng: (seed: string) => Buffer;
  LABEL: string;
}>;

const providerModulePath = join(__dirname, "../../../../../../infra/selfhost/ai-test-provider.mjs");

function providerInput(imagePrompt: string): OpenAIImageGenerationInput {
  return {
    userId: "synthetic-provider-contract-user",
    imagePrompt,
    aiConsentId: null,
    maximumAttempts: 1,
    observationContext: {
      scope: createBackendObservationScope(
        "chat-worker", "synthetic-provider-contract", null, null, "synthetic-provider-contract-user",
        "synthetic-provider-contract-workspace", null, null, null, null, null,
      ),
    },
    signal: new AbortController().signal,
    operationDeadlineMs: Date.now() + 60_000,
  };
}

test("the synthetic provider's marked image passes the real adapter and normalizes to a card JPEG", async (t) => {
  const provider = (await import(providerModulePath)) as SyntheticProviderModule;
  const operatorKey = `sk-nibomo-test-operator-${randomUUID()}`;
  const logged: Array<string> = [];
  const server = provider.createProviderServer(
    provider.readProviderConfig({
      AI_TEST_PROJECT: "nibomo-ai-fixture-0123456789abcdef01234567",
      AI_TEST_FUNDING: "operator",
      AI_TEST_OPERATOR_KEY_SHA256: provider.sha256(operatorKey),
      AI_TEST_PORT: "0",
    }),
    (record) => logged.push(JSON.stringify(record)),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  const adapter = (key: string): OpenAIGeneratedCardImageProvider =>
    new OpenAIGeneratedCardImageProvider(new OpenAI({ apiKey: key, baseURL, maxRetries: 0 }));

  const nonce = randomUUID().replaceAll("-", "").slice(0, 16);
  const generated = await adapter(operatorKey).generate(providerInput(`Flat illustration [nibomo-synthetic-image:${nonce}] of a card`));
  assert.deepEqual(generated.bytes, provider.syntheticPng(nonce), "the adapter returns the provider's exact bytes");
  assert.equal(generated.providerRequestId, `req_synthetic_${nonce}`);
  assert.deepEqual([generated.usageCounters?.inputTokens, generated.usageCounters?.outputTokens], [1, 1]);

  const normalized = await normalizeImageBytesForCard(generated.bytes);
  assert.equal(normalized.mimeType, "image/jpeg");
  assert.deepEqual([...normalized.bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], "normalized output is a JPEG");
  assert.equal(normalized.sizeBytes, normalized.bytes.byteLength);

  // The adapter surfaces refusals as errors, never as an image: unmarked prompt and a non-instance key.
  await assert.rejects(adapter(operatorKey).generate(providerInput("Flat illustration of a card")));
  await assert.rejects(adapter(`sk-nibomo-test-operator-${randomUUID()}`).generate(providerInput(`x [nibomo-synthetic-image:${nonce}]`)));
  assert.equal(logged.join("\n").includes(operatorKey), false, "the provider log never carries the key");
  assert.ok(logged.some((line) => line.includes('"step":"image"') && line.includes(nonce)));
});
