import OpenAI from "openai";
import { OpenAIGeneratedCardImageProvider } from "../../chat/cardImages/provider/openaiAdapter";
import { createBackendObservationScope } from "../../observability/sentry";

/**
 * The error the real adapter maps a provider failure to, produced by the adapter itself: its brand is
 * private, so only a real single-attempt request through a failing client can make one. A null status
 * is a connection that dropped without any answer.
 */
export async function createMappedProviderError(
  status: number | null,
  code: string | null,
  headers: Headers | null,
): Promise<unknown> {
  const failure = status === null
    ? new OpenAI.APIConnectionError({ message: "connection reset" })
    : OpenAI.APIError.generate(
      status, { error: { code, type: "test_error", message: "provider failure" } },
      "provider failure", headers ?? new Headers(),
    );
  const client = {
    images: { generate: () => ({ asResponse: async (): Promise<never> => { throw failure; } }) },
  } as unknown as OpenAI;
  try {
    await new OpenAIGeneratedCardImageProvider(client).generate({
      maximumAttempts: 1,
      userId: "card-image-job-test-user",
      imagePrompt: "Draw a cell.",
      observationContext: {
        scope: createBackendObservationScope(
          "generated-media-promotion", "card-image-job-test", null, null, null, null, null, null, null,
          null, null,
        ),
      },
      signal: new AbortController().signal,
      operationDeadlineMs: Date.now() + 120_000,
    });
  } catch (error) {
    return error;
  }
  throw new Error("The failing provider client unexpectedly produced an image.");
}
