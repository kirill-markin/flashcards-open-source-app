import {
  InvokeCommand,
  LambdaClient,
  ServiceException,
  TooManyRequestsException,
  type InvokeCommandOutput,
} from "@aws-sdk/client-lambda";
import { addAbortListener } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { writeCloudWatchRecord } from "../observability/cloudWatch";
import type { BackendObservationScope } from "../observability/sentry";
import type { ChatSandboxRequest } from "./contract";
import { invokeTimeoutSeconds } from "./timeouts.json";

/**
 * What Lambda returns for a call the sandbox did not answer: a thrown error, a timeout, running out of
 * memory. A payload without `errorType` is named by the invoke's own `FunctionError`.
 */
const sandboxFunctionErrorSchema = z.object({
  errorType: z.string().optional(),
  errorMessage: z.string(),
});
const invokeRetryDelaysMs: ReadonlyArray<number> = [1_000, 2_000, 4_000];
const invokeTimeoutMs = invokeTimeoutSeconds * 1_000;
export const chatSandboxWorkerFinalizationReserveMs = 30_000;
/** Node's codes for a connection that never opened, so the request never reached Lambda. */
const unsentInvokeErrorCodes: ReadonlySet<string> = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
export const answerLostErrorType = "Invoke.AnswerLost";

/**
 * A call the sandbox did not answer. `errorType` is Lambda's name for the failure, such as
 * `Sandbox.Timedout`, or `Invoke.AnswerLost` for an answer lost in transport, and `sandboxErrorMessage`
 * the sandbox's own message or the invoke's, which reaches the model.
 */
export class ChatSandboxFunctionError extends Error {
  public readonly errorType: string;
  public readonly sandboxErrorMessage: string;

  public constructor(errorType: string, sandboxErrorMessage: string, sandboxRequestId: string | null) {
    super(
      `Chat sandbox did not answer the call. errorType=${errorType} `
        + `sandboxRequestId=${String(sandboxRequestId)} errorMessage=${sandboxErrorMessage}`,
    );
    this.name = "ChatSandboxFunctionError";
    this.errorType = errorType;
    this.sandboxErrorMessage = sandboxErrorMessage;
  }
}

/**
 * A call Lambda gave no answer to: still throttled or its answer still lost once the retries ran out,
 * failed with Lambda's own internal error, or answered without a payload. Nothing in it is about the
 * request; `cause` is the send error, when there is one.
 */
export class ChatSandboxUnansweredError extends Error {
  public constructor(message: string, options: ErrorOptions) {
    super(message, options);
    this.name = "ChatSandboxUnansweredError";
  }
}

export class ChatSandboxWorkerDeadlineError extends Error {
  public constructor(public readonly lostBashAnswer: ChatSandboxFunctionError | null) {
    super("The chat worker reached its sandbox deadline.");
    this.name = "ChatSandboxWorkerDeadlineError";
  }
}

export type ChatSandboxInvocation<Response> =
  | Readonly<{
    status: "completed";
    response: Response;
    sandboxRequestId: string | null;
  }>
  | Readonly<{
    status: "failed";
    error: ChatSandboxFunctionError;
    sandboxRequestId: string | null;
  }>;

/**
 * An attempt whose answer is lost may still be running and uploading, so every attempt gets a request
 * of its own, with write slots and URLs no other attempt has.
 */
export type ChatSandboxAttempts<Request extends ChatSandboxRequest> = Readonly<{
  prepare: (signal: AbortSignal) => Promise<Request>;
  /** Called once for each prepared attempt that was not throttled and for which no invocation is returned. */
  abandon: (error: unknown) => void;
}>;

let lambdaClient: LambdaClient | null = null;

function getLambdaClient(): LambdaClient {
  lambdaClient ??= new LambdaClient({
    maxAttempts: 1,
    requestHandler: {
      connectionTimeout: 2_000,
      requestTimeout: invokeTimeoutMs,
      throwOnRequestTimeout: true,
    },
  });
  return lambdaClient;
}

function getChatSandboxFunctionName(): string {
  const functionName = process.env.CHAT_SANDBOX_FUNCTION_NAME;
  if (functionName === undefined || functionName === "") {
    throw new Error("CHAT_SANDBOX_FUNCTION_NAME environment variable is not set");
  }

  return functionName;
}

/** Node's code of a failed request, such as `ECONNRESET`. */
function readErrorCode(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

/** Throttling, or a connection that never opened: the sandbox did not run the call. */
function isRefusedInvokeError(error: unknown): boolean {
  if (error instanceof TooManyRequestsException) {
    return true;
  }

  const code = readErrorCode(error);
  return code !== null && unsentInvokeErrorCodes.has(code);
}

/**
 * The sandbox may have run if no HTTP status arrived or if collecting the HTTP 200 body failed.
 */
function isAnswerLostInvokeError(error: unknown): boolean {
  const metadata = typeof error === "object" && error !== null && "$metadata" in error ? error.$metadata : null;
  const statusCode = typeof metadata === "object" && metadata !== null && "httpStatusCode" in metadata
    ? metadata.httpStatusCode
    : undefined;
  return (statusCode === undefined || statusCode === 200) && !isRefusedInvokeError(error);
}

/** The name and code only: a network error's message can carry the host, and this one reaches the model. */
function createAnswerLostError(error: unknown): ChatSandboxFunctionError {
  const name = error instanceof Error ? error.name : "UnknownError";
  const code = readErrorCode(error);
  return new ChatSandboxFunctionError(
    answerLostErrorType,
    `its answer was lost in transport (errorName=${name}${code === null ? "" : ` errorCode=${code}`}), `
      + "so the command may have run in full",
    null,
  );
}

function createUnansweredError(error: unknown, attempts: number): ChatSandboxUnansweredError {
  return new ChatSandboxUnansweredError(
    `Chat sandbox did not answer the call. attempts=${attempts} `
      + `errorName=${error instanceof Error ? error.name : "UnknownError"} errorCode=${String(readErrorCode(error))} `
      + `errorMessage=${error instanceof Error ? error.message : String(error)}`,
    { cause: error },
  );
}

function readInvocationOutput<Response>(
  output: InvokeCommandOutput,
  responseSchema: z.ZodType<Response>,
): ChatSandboxInvocation<Response> {
  const sandboxRequestId = output.$metadata.requestId ?? null;
  if (output.StatusCode !== 200 || output.Payload === undefined) {
    throw new ChatSandboxUnansweredError(
      `Chat sandbox invoke returned no payload. statusCode=${String(output.StatusCode)} sandboxRequestId=${String(sandboxRequestId)}`,
      {},
    );
  }

  const payload: unknown = JSON.parse(Buffer.from(output.Payload).toString("utf8"));
  if (output.FunctionError !== undefined) {
    const error = sandboxFunctionErrorSchema.parse(payload);
    return {
      status: "failed",
      error: new ChatSandboxFunctionError(
        error.errorType ?? output.FunctionError,
        error.errorMessage,
        sandboxRequestId,
      ),
      sandboxRequestId,
    };
  }

  return { status: "completed", response: responseSchema.parse(payload), sandboxRequestId };
}

async function prepareSandboxRequest<Request extends ChatSandboxRequest>(
  attempts: ChatSandboxAttempts<Request>,
  signal: AbortSignal,
): Promise<Request> {
  signal.throwIfAborted();
  // S3 presigning does not accept an abort signal. A late signature can never reach an invoke.
  let listener: Disposable | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([attempts.prepare(signal), aborted]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function invokeChatSandbox<Request extends ChatSandboxRequest, Response>(
  attempts: ChatSandboxAttempts<Request>,
  responseSchema: z.ZodType<Response>,
  deadlineAtMs: number,
  signal: AbortSignal | null,
  observationScope: BackendObservationScope,
): Promise<ChatSandboxInvocation<Response>> {
  signal?.throwIfAborted();
  const workerBudgetMs = deadlineAtMs - Date.now();
  if (workerBudgetMs <= 0) {
    throw new ChatSandboxWorkerDeadlineError(null);
  }

  const functionName = getChatSandboxFunctionName();
  const workerDeadline = AbortSignal.timeout(workerBudgetMs);
  const preparationSignal = signal === null ? workerDeadline : AbortSignal.any([signal, workerDeadline]);
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    if (Date.now() >= deadlineAtMs) {
      throw new ChatSandboxWorkerDeadlineError(null);
    }

    let request: Request;
    try {
      request = await prepareSandboxRequest(attempts, preparationSignal);
    } catch (error) {
      signal?.throwIfAborted();
      if (workerDeadline.aborted && error === workerDeadline.reason) {
        throw new ChatSandboxWorkerDeadlineError(null);
      }
      throw error;
    }

    const command = new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify(request)),
    });
    signal?.throwIfAborted();
    if (workerDeadline.aborted || Date.now() >= deadlineAtMs) {
      throw new ChatSandboxWorkerDeadlineError(null);
    }

    // Smithy's request timeout ends at the response headers. Aborting also closes a stalled body.
    const attemptTimeout = AbortSignal.timeout(invokeTimeoutMs);
    const abortSignal = AbortSignal.any([preparationSignal, attemptTimeout]);
    let output: InvokeCommandOutput;
    try {
      output = await getLambdaClient().send(command, { abortSignal });
      signal?.throwIfAborted();
    } catch (error) {
      const answerLost = isAnswerLostInvokeError(error);
      const workerCutoff = answerLost && workerDeadline.aborted && abortSignal.reason === workerDeadline.reason;
      // Bash may have sent writes outside the filesystem, so it cannot be retried after a lost answer.
      const lostBashAnswer = answerLost && request.operation === "bash" ? createAnswerLostError(error) : null;
      if (signal?.aborted !== true && !workerCutoff && lostBashAnswer !== null) {
        return { status: "failed", error: lostBashAnswer, sandboxRequestId: null };
      }

      if (!(error instanceof TooManyRequestsException)) {
        attempts.abandon(error);
      }

      signal?.throwIfAborted();
      if (workerCutoff) {
        throw new ChatSandboxWorkerDeadlineError(lostBashAnswer);
      }
      const isRetried = isRefusedInvokeError(error) || answerLost;
      if (!isRetried && !(error instanceof ServiceException)) {
        throw error;
      }

      const retryDelayMs = invokeRetryDelaysMs[attempt - 1];
      if (!isRetried || retryDelayMs === undefined) {
        throw createUnansweredError(error, attempt);
      }
      if (Date.now() + retryDelayMs >= deadlineAtMs) {
        throw new ChatSandboxWorkerDeadlineError(null);
      }

      writeCloudWatchRecord({
        action: "chat_sandbox_invoke_retried",
        message: "Chat sandbox invoke will retry after throttling or a transport error.",
        scope: observationScope,
        details: {
          attempt,
          retryDelayMs,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        },
      }, "warning");
      await sleep(retryDelayMs, undefined, signal === null ? {} : { signal });
      continue;
    }

    try {
      return readInvocationOutput(output, responseSchema);
    } catch (error) {
      attempts.abandon(error);
      throw error;
    }
  }
}
