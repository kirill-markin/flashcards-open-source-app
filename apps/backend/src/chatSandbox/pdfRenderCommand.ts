import { addAbortListener } from "node:events";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { Command, ExecResult, ResolvedCommandContext } from "just-bash";
import type { PdfRenderReply, PdfRenderRequest } from "./pdfRenderWorker.mjs";
import { resolvePdfjsDataUrl } from "./pdfjsAssets";
import type { RunTrustedAsync } from "./presignedFs";

const name = "pdf-render";
const maximumInputMebibytes = 128;
const maximumInputBytes = maximumInputMebibytes * 1024 * 1024;

function createRenderSignal(remainingMs: number | undefined, signal: AbortSignal | undefined): AbortSignal | undefined {
  if (remainingMs === undefined) {
    return signal;
  }

  const deadline = AbortSignal.timeout(remainingMs);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

async function renderPdfPage(
  bytes: Uint8Array,
  pageNumber: number,
  context: ResolvedCommandContext,
): Promise<PdfRenderReply> {
  const remainingMs = context.executionScope?.remainingTimeMs();
  context.signal?.throwIfAborted();
  if (remainingMs === 0) {
    return { ok: false, error: "exceeded its execution deadline" };
  }

  const signal = createRenderSignal(remainingMs, context.signal);
  // Transfer a private copy because later commands may read the cached attachment.
  const workerBytes = new Uint8Array(bytes);
  const request: PdfRenderRequest = {
    bytes: workerBytes,
    pageNumber,
    cMapUrl: resolvePdfjsDataUrl("cmaps"),
    standardFontDataUrl: resolvePdfjsDataUrl("standard_fonts"),
    wasmUrl: resolvePdfjsDataUrl("wasm"),
  };
  const worker = new Worker(join(__dirname, "pdfRenderWorker.mjs"), {
    execArgv: [],
    workerData: request,
    transferList: [workerBytes.buffer],
  });

  let abortListener: Disposable | undefined;
  try {
    return await new Promise<PdfRenderReply>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("messageerror", reject);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`PDF renderer exited before replying (code ${code})`)));
      if (signal !== undefined) {
        abortListener = addAbortListener(signal, () => reject(signal.reason));
      }
    });
  } finally {
    abortListener?.[Symbol.dispose]();
    // PDF.js can continue decoding after its document teardown has completed.
    await worker.terminate();
  }
}

function fail(message: string, exitCode: number): ExecResult {
  return { stdout: "", stderr: `${name}: ${message}\n`, exitCode };
}

export function createPdfRenderCommand(runTrustedAsync: RunTrustedAsync): Command {
  let queue = Promise.resolve();
  return {
    name,
    trusted: false,
    execute: async (args, context): Promise<ExecResult> => {
      const [input, rawPage, output] = args;
      const pageNumber = Number(rawPage);
      if (args.length !== 3 || !/^[1-9][0-9]*$/u.test(rawPage) || !Number.isSafeInteger(pageNumber)) {
        return fail("usage: pdf-render INPUT.pdf PAGE OUTPUT.png (PAGE must be a positive integer)", 2);
      }

      const inputPath = context.fs.resolvePath(context.cwd, input);
      const outputPath = context.fs.resolvePath(context.cwd, output);
      if (!outputPath.toLowerCase().endsWith(".png")) {
        return fail("output must be a .png path", 2);
      }

      // Keep only one PDF renderer active in this shell.
      const result = queue.then(async (): Promise<ExecResult> => {
        context.executionScope?.throwIfAborted(name);
        context.signal?.throwIfAborted();
        try {
          const stat = await context.fs.stat(inputPath);
          if (!stat.isFile) {
            return fail(`input is not a file: ${inputPath}`, 1);
          }
          if (stat.size > maximumInputBytes) {
            return fail(`${inputPath} exceeds the ${maximumInputMebibytes} MiB PDF limit`, 1);
          }

          const bytes = await context.fs.readFileBuffer(inputPath);
          context.executionScope?.throwIfAborted(name);
          const rendered = await runTrustedAsync(() => renderPdfPage(bytes, pageNumber, context));
          context.executionScope?.throwIfAborted(name);
          context.signal?.throwIfAborted();
          if (!rendered.ok) {
            return fail(rendered.error, 1);
          }

          await context.fs.writeFile(outputPath, rendered.png);
          return { stdout: "", stderr: "", exitCode: 0 };
        } catch (error) {
          if (error instanceof Error && /^E[A-Z]+: /u.test(error.message)) {
            return fail(error.message, 1);
          }

          throw error;
        }
      });
      queue = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}
