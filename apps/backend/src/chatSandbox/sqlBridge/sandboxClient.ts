import { setTimeout as sleep } from "node:timers/promises";
import type { Command, ExecResult, decodeBytesToUtf8 } from "just-bash";
import { z } from "zod";
import { ankiImportBridgeSuffix, maximumAnkiImportBodyBytes, type AnkiImportRequest } from "../ankiImport/contract";
import {
  bridgeRetryDelaysMs,
  describeBridgeOutcome,
  isBridgeAttemptRetryable,
  isUnsentRequestError,
  sendBridgeAttempt,
  type BridgeAttemptOutcome,
} from "../bridgeTransport";
import { maximumSqlCallsPerCommand, type ChatSandboxSqlBridge } from "../contract";
import { chatKeyedSqlRecovery, chatKeyedSqlUnavailable, chatSqlBatchKeySchema } from "./batchKey";

type SqlCallKind = "query" | "execute" | "batchStatus";
type BridgeCallKind = SqlCallKind | "anki_inspect" | "anki_import";
type BridgeCall = Readonly<{ kind: BridgeCallKind; url: string; body: string; batchKey?: string }>;

const sqlCallArgumentsSchema = z.object({
  sql: z.string(),
  workspaceId: z.string().optional(),
}).strict();

const sqlExecuteArgumentsSchema = sqlCallArgumentsSchema.extend({ batchKey: chatSqlBatchKeySchema.optional() });
const sqlBatchStatusArgumentsSchema = sqlCallArgumentsSchema.extend({ batchKey: chatSqlBatchKeySchema });
type SqlCallArguments = z.infer<typeof sqlExecuteArgumentsSchema>;

const sqlCallKindByToolPath: ReadonlyMap<string, SqlCallKind> = new Map<string, SqlCallKind>([
  ["sql.query", "query"],
  ["sql.execute", "execute"],
  ["sql.batchStatus", "batchStatus"],
]);

const toolEnvelopeSchema = z.object({ ok: z.boolean() });

/** A call that did not return the tool's success result; its message is what the command's code sees. */
class ChatSandboxSqlCallError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ChatSandboxSqlCallError";
  }
}

function isWriteOutcomeUnknown(kind: BridgeCallKind, outcome: BridgeAttemptOutcome): boolean {
  if (kind !== "execute") {
    return false;
  }

  return outcome.answered ? outcome.status >= 500 : !isUnsentRequestError(outcome.error);
}

/** The success envelope travels on as it arrived, for js-exec to parse; a failure envelope becomes the error. */
function readToolResult(body: string): string {
  if (!toolEnvelopeSchema.parse(JSON.parse(body)).ok) {
    throw new ChatSandboxSqlCallError(body);
  }

  return body;
}

/**
 * The host end of the chat sandbox's SQL bridge for one `bash` command: the `tools.sql` functions
 * in js-exec and the `fc-sql-query` and `fc-sql-execute` commands, all sent to the
 * bridge route with the command's capability. The interpreter's own network stays disabled; python3
 * reaches neither, because just-bash gives its CPython no tool or command bridge.
 */
export class ChatSandboxSqlBridgeClient {
  private sentCalls = 0;
  private sentExecuteCalls = 0;
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly bridge: ChatSandboxSqlBridge,
    private readonly sessionId: string,
    private readonly keyedSandboxSql?: boolean,
  ) {}

  public get callCount(): number {
    return this.sentCalls;
  }

  public get executeCallCount(): number {
    return this.sentExecuteCalls;
  }

  /** js-exec's tool hook: returns the tool's success JSON and throws on every other answer. */
  public async invokeTool(path: string, argsJson: string, signal: AbortSignal): Promise<string> {
    const kind = sqlCallKindByToolPath.get(path);
    if (kind === undefined) {
      const names = this.keyedSandboxSql === false
        ? "tools.sql.query or tools.sql.execute"
        : "tools.sql.query, tools.sql.execute, or tools.sql.batchStatus";
      throw new ChatSandboxSqlCallError(`There is no tool tools.${path}: use ${names}.`);
    }

    if (kind === "batchStatus" && this.keyedSandboxSql === false) {
      throw new ChatSandboxSqlCallError(chatKeyedSqlUnavailable);
    }

    const input = argsJson === "" ? undefined : JSON.parse(argsJson);
    if (this.keyedSandboxSql === false && typeof input === "object" && input !== null && "batchKey" in input) {
      throw new ChatSandboxSqlCallError(chatKeyedSqlUnavailable);
    }

    const schema = kind === "batchStatus"
      ? sqlBatchStatusArgumentsSchema
      : kind === "execute" ? sqlExecuteArgumentsSchema : sqlCallArgumentsSchema;
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const batchKeyArgument = kind === "batchStatus"
        ? ", batchKey: string"
        : kind === "execute" && this.keyedSandboxSql !== false ? ", batchKey?: string" : "";
      throw new ChatSandboxSqlCallError(`tools.${path} takes one object: { sql: string, workspaceId?: string${batchKeyArgument} }.`);
    }

    return this.call(kind, parsed.data, signal);
  }

  public createCommands(decode: typeof decodeBytesToUtf8): ReadonlyArray<Command> {
    return [
      this.createCommand("fc-sql-query", "query", decode),
      this.createCommand("fc-sql-execute", "execute", decode),
    ];
  }

  /** Prints the tool's JSON result, or the failure on stderr with exit code 1. */
  private createCommand(name: string, kind: "query" | "execute", decode: typeof decodeBytesToUtf8): Command {
    return {
      name,
      execute: async (args, context): Promise<ExecResult> => {
        const keyed = kind === "execute" && args[0] === "--batch-key";
        if (keyed && this.keyedSandboxSql === false) {
          return { stdout: "", stderr: `${chatKeyedSqlUnavailable}\n`, exitCode: 1 };
        }
        const batchKey = keyed ? chatSqlBatchKeySchema.safeParse(args[1]) : null;
        if (batchKey?.success === false) {
          return { stdout: "", stderr: `${name}: pass a valid key after --batch-key\n`, exitCode: 2 };
        }
        const sqlArgs = keyed ? args.slice(2) : args;
        if (sqlArgs.length > 1) {
          return { stdout: "", stderr: `${name}: pass the statement as one quoted argument or on stdin\n`, exitCode: 2 };
        }

        const sql = sqlArgs.length === 1 ? sqlArgs[0] : decode(context.stdin);
        try {
          return { stdout: `${await this.call(kind, { sql, batchKey: batchKey?.data }, context.signal)}\n`, stderr: "", exitCode: 0 };
        } catch (error) {
          if (error instanceof ChatSandboxSqlCallError) {
            return { stdout: "", stderr: `${error.message}\n`, exitCode: 1 };
          }

          throw error;
        }
      },
    };
  }

  private async call(kind: SqlCallKind, args: SqlCallArguments, signal: AbortSignal | undefined): Promise<string> {
    this.countCall(kind);
    const { sql, workspaceId, batchKey } = args;
    const body = JSON.stringify({ kind, sql, workspaceId: workspaceId ?? null, batchKey });
    return this.runAlone(() => this.send({ kind, url: this.bridge.url, body, batchKey }, signal));
  }

  public async callAnkiImport(request: AnkiImportRequest, signal: AbortSignal | undefined): Promise<string> {
    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > maximumAnkiImportBodyBytes) {
      throw new ChatSandboxSqlCallError(`Anki batch including scheduling exceeds ${maximumAnkiImportBodyBytes} bytes; send fewer cards`);
    }
    const kind = request.operation === "inspect" ? "anki_inspect" : "anki_import";
    this.countCall(kind);
    return this.runAlone(() => this.send({ kind, url: `${this.bridge.url}${ankiImportBridgeSuffix}`, body }, signal));
  }

  private countCall(kind: BridgeCallKind): void {
    if (this.sentCalls >= maximumSqlCallsPerCommand) {
      throw new ChatSandboxSqlCallError(
        `This bash command already made ${maximumSqlCallsPerCommand} SQL calls, the most one command may make: continue the work in another bash command.`,
      );
    }

    this.sentCalls += 1;
    if (kind === "execute" || kind === "anki_import") {
      this.sentExecuteCalls += 1;
    }
  }

  /**
   * One call at a time, because `xargs -P` could otherwise send many at once into the API's shared
   * throttle. The queue only orders the calls: each caller still receives its own failure.
   */
  private runAlone(run: () => Promise<string>): Promise<string> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async send({ kind, url, body, batchKey }: BridgeCall, signal: AbortSignal | undefined): Promise<string> {
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await sendBridgeAttempt({
        url,
        method: "POST",
        authorization: this.bridge.authorization,
        contentType: "application/json",
        body,
      }, signal);
      if (outcome.answered && outcome.status === 200) {
        return readToolResult(outcome.body);
      }

      const failure = describeBridgeOutcome(outcome);
      const retryDelayMs = bridgeRetryDelaysMs[attempt - 1];
      if (retryDelayMs === undefined || !isBridgeAttemptRetryable(kind !== "execute", outcome)) {
        if (kind === "anki_import") {
          throw new ChatSandboxSqlCallError(`The Anki batch was not confirmed (${failure}). Repeating the batch cannot overwrite an imported card.`);
        }
        if (kind === "anki_inspect") {
          throw new ChatSandboxSqlCallError(`The Anki inspection was not confirmed (${failure}).`);
        }
        throw new ChatSandboxSqlCallError(isWriteOutcomeUnknown(kind, outcome)
          ? `The SQL bridge did not confirm this write (${failure}), so it may have been applied: ${batchKey === undefined
            ? "read back with a SELECT before sending it again."
            : chatKeyedSqlRecovery}`
          : `The SQL bridge did not complete this ${kind} call: ${failure}`);
      }

      console.warn({ action: "chat_sandbox_sql_retried", sessionId: this.sessionId, kind, attempt, failure, retryDelayMs });
      await sleep(retryDelayMs, undefined, signal === undefined ? {} : { signal });
    }
  }
}
