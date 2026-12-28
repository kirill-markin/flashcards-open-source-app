import { AsyncResource } from "node:async_hooks";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { GuestTransferEvent } from "./event";
import { runGuestTransfer } from "./worker";

const lambda = new LambdaClient({
  maxAttempts: 2,
  requestHandler: { connectionTimeout: 1_000, requestTimeout: 3_000, throwOnRequestTimeout: true },
});

// A standalone worker must not inherit request cancellation, database caps or analytics scopes.
const localWorker = new AsyncResource("GuestTransfer");

export async function dispatchGuestTransfer(jobId: string): Promise<void> {
  const functionName = process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (functionName === undefined) {
    localWorker.runInAsyncScope(() => setImmediate(() => {
      void runGuestTransfer(jobId).catch(() => {
        console.error({ domain: "backend", action: "guest_transfer_worker_failed", jobId });
      });
    }));
    return;
  }
  const event: GuestTransferEvent = { source: "nibomo.guest", task: "transfer", version: 1, jobId };
  try {
    const result = await lambda.send(new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify(event)),
    }), { abortSignal: AbortSignal.timeout(8_000) });
    if (result.StatusCode !== 202) throw new Error("Guest transfer invocation was not accepted.");
  } catch (error) {
    // An ambiguous response can still deliver the event. Only the next poll
    // may retire the attempt, under the same row lock as the merge.
    console.warn({
      domain: "backend", action: "guest_transfer_dispatch_failed", jobId,
      errorClass: error instanceof Error ? error.name : null,
    });
  }
}
