import { posix } from "node:path";
import { performance } from "node:perf_hooks";
import type { Bash, BashOptions, Command, InMemoryFs } from "just-bash";
import { cutHeadAtCodePoint } from "../shared/codePointCuts";
import { createAnkiImportCommand } from "./ankiImport/command";
import {
  cutToHeadAndTail,
  maximumBashCommandSeconds,
  maximumChatFilePathBytes,
  maximumTransportedStreamChars,
  maximumWorkFiles,
  type ChatSandboxBashRequest,
  type ChatSandboxBashResponse,
} from "./contract";
import { createMagickCommand } from "./magick/command";
import { createPdfRenderCommand } from "./pdfRenderCommand";
import { PresignedObjectReader, PresignedReadOnlyFs, type PresignedFile, type PresignedReadSummary } from "./presignedFs";
import { sha256Hex, uploadToWriteSlots, type SlotFile, type UploadedSlotFile } from "./slotUploads";
import { ChatSandboxMediaBridgeClient } from "./mediaBridge/sandboxClient";
import { ChatSandboxSqlBridgeClient } from "./sqlBridge/sandboxClient";
import { createZstdCommand } from "./zstdCommand";

const filesMountPoint = "/files";
const workMountPoint = "/work";
const mebibyte = 1024 * 1024;
/** Bytes `/work` may hold in memory during one call, which also bounds what one command saves. */
const maximumWorkBytes = 512 * mebibyte;
const commandTimeoutMs = maximumBashCommandSeconds * 1_000;

/**
 * The hardened profile with work, size and time limits raised until a 20 MB CSV goes through grep, rg,
 * awk, sort, xan, sed and python3 over stdin in about 1.5 GB. The Lambda has additional time to upload
 * the command's changed files.
 */
const executionLimits: NonNullable<BashOptions["executionLimits"]> = {
  maxCommandCount: 1_000_000,
  maxLoopIterations: 1_000_000,
  maxAwkIterations: 10_000_000,
  maxSedIterations: 10_000_000,
  maxJqIterations: 10_000_000,
  maxBraceExpansionResults: 1_000_000,
  maxArrayElements: 10_000_000,
  maxCsvRows: 10_000_000,
  maxCsvCells: 100_000_000,
  maxWorkUnits: 1_000_000_000,
  maxStringLength: 256 * mebibyte,
  maxLiveBytes: 1_024 * mebibyte,
  maxInputBytes: 1_024 * mebibyte,
  maxOutputSize: 256 * mebibyte,
  maxHeredocSize: 64 * mebibyte,
  maxDatabaseBytes: 512 * mebibyte,
  maxDatabaseResultBytes: 128 * mebibyte,
  maxWorkerMessageBytes: 128 * mebibyte,
  maxExecutionTimeMs: commandTimeoutMs,
  maxPythonTimeoutMs: commandTimeoutMs,
  maxSqliteTimeoutMs: commandTimeoutMs,
  maxJsTimeoutMs: commandTimeoutMs,
};

/** Thrown by a `/work` file's loader when the change scan reads it at the path it was seeded at. */
class UnchangedWorkFileSignal extends Error {
  public constructor() {
    super("The work file still holds the content it was seeded with.");
    this.name = "UnchangedWorkFileSignal";
  }
}

/** The path the change scan is reading, or null while the command runs. */
type WorkScanState = { readingPath: string | null };

type CommandOutput = Readonly<{
  stdout: string;
  stderr: string;
  exitCode: number;
}>;

type WorkChanges = Readonly<{
  changedFiles: ReadonlyArray<SlotFile>;
  deletedPaths: ReadonlyArray<string>;
  fileCount: number;
}>;

type BashPhase = "setup" | "shell" | "collectWork" | "uploadWork" | "response";
type WorkSaveStatus = "refused" | "noUploads" | "uploaded";

type BashOperationDetails = Readonly<{
  lastPhase: BashPhase;
  phaseMs: Partial<Record<BashPhase, number>>;
  shellBudgetMs: number;
  shellExitCode: number | null;
  objectReads: PresignedReadSummary | null;
  objectReadsAtShellExit124?: PresignedReadSummary;
  changedWorkFileCount: number | null;
  workSaveStatus: WorkSaveStatus | null;
}>;

export type BashOperationProgress = {
  reader: PresignedObjectReader | null;
  shellExitCode: number | null;
  readsAtShellExit124: PresignedReadSummary | null;
  changedWorkFileCount: number | null;
  workSaveStatus: WorkSaveStatus | null;
  startPhase: (phase: BashPhase) => void;
  summarize: (now: number) => BashOperationDetails;
};

export function createBashOperationProgress(startedAt: number): BashOperationProgress {
  let phase: BashPhase = "setup";
  let phaseStartedAt = startedAt;
  const phaseMs: Partial<Record<BashPhase, number>> = {};
  const progress: BashOperationProgress = {
    reader: null,
    shellExitCode: null,
    readsAtShellExit124: null,
    changedWorkFileCount: null,
    workSaveStatus: null,
    startPhase(nextPhase) {
      const now = performance.now();
      phaseMs[phase] = Math.round(now - phaseStartedAt);
      phase = nextPhase;
      phaseStartedAt = now;
    },
    summarize(now) {
      return {
        lastPhase: phase,
        // Shell time includes lazy reads, so object read times are reported alongside it.
        phaseMs: { ...phaseMs, [phase]: Math.round(now - phaseStartedAt) },
        shellBudgetMs: commandTimeoutMs,
        shellExitCode: progress.shellExitCode,
        objectReads: progress.reader?.summarizeDownloads(now) ?? null,
        ...(progress.readsAtShellExit124 === null ? {} : { objectReadsAtShellExit124: progress.readsAtShellExit124 }),
        changedWorkFileCount: progress.changedWorkFileCount,
        workSaveStatus: progress.workSaveStatus,
      };
    },
  };
  return progress;
}

/** Session files keyed by their path inside the mount, such as `/book.pdf` for `/files/book.pdf`. */
function selectMountedFiles(
  request: ChatSandboxBashRequest,
  mountPoint: string,
): ReadonlyMap<string, PresignedFile> {
  const prefix = `${mountPoint}/`;
  return new Map(request.files.flatMap((file) => file.path.startsWith(prefix)
    ? [[file.path.slice(mountPoint.length), { sizeBytes: file.sizeBytes, getUrl: file.getUrl }] as const]
    : []));
}

async function listFilePaths(fs: InMemoryFs, directory: string): Promise<ReadonlyArray<string>> {
  const entries = await fs.readdirWithFileTypes(directory);
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = posix.join(directory, entry.name);
    if (entry.isDirectory) {
      return listFilePaths(fs, path);
    }

    return entry.isFile ? [path] : [];
  }));
  return nested.flat();
}

/**
 * Null when `path` still holds what it was seeded with. A seeded file nothing replaced is still lazy, so
 * its loader answers with the signal instead of downloading it; a seeded file the command read is
 * compared with what was downloaded.
 */
async function readChangedWorkFile(
  work: InMemoryFs,
  path: string,
  seeded: boolean,
  reader: PresignedObjectReader,
  scan: WorkScanState,
): Promise<Uint8Array | null> {
  let bytes: Uint8Array;
  scan.readingPath = path;
  try {
    bytes = await work.readFileBuffer(path);
  } catch (error) {
    if (error instanceof UnchangedWorkFileSignal) {
      return null;
    }

    throw error;
  } finally {
    scan.readingPath = null;
  }

  if (!seeded) {
    return bytes;
  }

  const seededSha256 = await reader.readDownloadedSha256(`${workMountPoint}${path}`);
  return seededSha256 === sha256Hex(bytes) ? null : bytes;
}

/** Symlinks and empty directories are not kept: a chat file is a path with bytes. */
async function collectWorkChanges(
  work: InMemoryFs,
  seededFiles: ReadonlyMap<string, PresignedFile>,
  reader: PresignedObjectReader,
  scan: WorkScanState,
): Promise<WorkChanges> {
  const paths = await listFilePaths(work, "/");
  const changedFiles: Array<SlotFile> = [];
  for (const path of paths) {
    const bytes = await readChangedWorkFile(work, path, seededFiles.has(path), reader, scan);
    if (bytes !== null) {
      changedFiles.push({ path: `${workMountPoint}${path}`, bytes });
    }
  }

  const presentPaths = new Set(paths);
  return {
    changedFiles,
    deletedPaths: [...seededFiles.keys()]
      .filter((path) => !presentPaths.has(path))
      .map((path) => `${workMountPoint}${path}`),
    fileCount: paths.length,
  };
}

function findWorkSaveRefusal(changes: WorkChanges, slotCount: number): string | null {
  if (changes.changedFiles.length > slotCount) {
    return `the command changed ${changes.changedFiles.length} files, and one command can save at most ${slotCount}`;
  }

  if (changes.fileCount > maximumWorkFiles) {
    return `/work would hold ${changes.fileCount} files, and a chat keeps at most ${maximumWorkFiles}; delete files you no longer need`;
  }

  const longPath = changes.changedFiles.find((file) => Buffer.byteLength(file.path) > maximumChatFilePathBytes);
  return longPath === undefined
    ? null
    : `a path is longer than ${maximumChatFilePathBytes} bytes: ${cutHeadAtCodePoint(longPath.path, 120)}`;
}

/**
 * just-bash 3.6 lets the file system error of a failed output redirect, such as `> /files/x`, escape
 * `exec` instead of failing the command, so it is reported the way bash reports a failed redirect.
 * Changes the command made under /work before that point are kept, as a shell would keep them.
 */
async function execCommand(bash: Bash, command: string): Promise<CommandOutput> {
  try {
    // rawScript keeps the indentation of a heredoc, which a python3 script depends on.
    return await bash.exec(command, { rawScript: true });
  } catch (error) {
    if (error instanceof Error && /^E[A-Z]+: /u.test(error.message)) {
      return { stdout: "", stderr: `bash: ${error.message}\n`, exitCode: 1 };
    }

    throw error;
  }
}

function cutStream(text: string): string {
  const { head, tail } = cutToHeadAndTail(text, maximumTransportedStreamChars);
  return `${head}${tail}`;
}

function appendLine(text: string, line: string): string {
  return text === "" || text.endsWith("\n") ? `${text}${line}\n` : `${text}\n${line}\n`;
}

/**
 * Counts each bridge command's failures by name into `failures`. A failed upload's exit code lasts only
 * until the next command of a list, loop or pipeline, so `fc-media-put a.jpg; cat ids` would otherwise
 * end with exit code 0.
 */
function countFailures(commands: ReadonlyArray<Command>, failures: Map<string, number>): ReadonlyArray<Command> {
  return commands.map((command) => ({
    ...command,
    execute: async (args, context) => {
      const result = await command.execute(args, context);
      if (result.exitCode !== 0) {
        failures.set(command.name, (failures.get(command.name) ?? 0) + 1);
      }

      return result;
    },
  }));
}

function describeBridgeFailures(failures: ReadonlyMap<string, number>): string {
  const counts = [...failures].map(([name, count]) => `${name} failed ${count === 1 ? "once" : `${count} times`}`);
  return `bash: exit code 1, because ${counts.join(" and ")}; the messages are above.`;
}

/**
 * Runs one command over a fresh in-memory file system: `/files` read-only, `/work` writable and seeded
 * with the session's work files, which load only when read. Afterwards the changed `/work` files are
 * uploaded to the write slots, all of them or, when a limit refuses the save, none.
 */
export async function runChatSandboxBash(
  request: ChatSandboxBashRequest,
  progress: BashOperationProgress,
): Promise<ChatSandboxBashResponse> {
  // The package's CommonJS build cannot locate its python3 and sqlite3 workers, so its ES module
  // build is loaded; esbuild keeps this import() as it is in the CommonJS bundle.
  const { Bash, DefenseInDepthBox, InMemoryFs, MountableFs, decodeBytesToUtf8 } = await import("just-bash");
  const startedAt = Date.now();
  const mountedAt = new Date(startedAt);
  const runTrustedAsync = DefenseInDepthBox.runTrustedAsync;
  const reader = new PresignedObjectReader(runTrustedAsync);
  progress.reader = reader;
  const scan: WorkScanState = { readingPath: null };

  const seededWorkFiles = selectMountedFiles(request, workMountPoint);
  const sessionFiles = selectMountedFiles(request, filesMountPoint);
  const work = new InMemoryFs({}, { maxTotalBytes: maximumWorkBytes });
  for (const [path, file] of seededWorkFiles) {
    work.writeFileLazy(path, async () => {
      if (scan.readingPath === path) {
        throw new UnchangedWorkFileSignal();
      }

      return reader.read(`${workMountPoint}${path}`, file);
    }, { mtime: mountedAt });
  }

  const root = new InMemoryFs();
  root.mkdirSync("/tmp");
  const fs = new MountableFs({
    base: root,
    mounts: [
      {
        mountPoint: filesMountPoint,
        filesystem: new PresignedReadOnlyFs(
          filesMountPoint,
          sessionFiles,
          reader,
          mountedAt,
        ),
      },
      { mountPoint: workMountPoint, filesystem: work },
    ],
  });
  const sqlBridge = new ChatSandboxSqlBridgeClient(
    request.sqlBridge,
    request.sessionId,
    request.keyedSandboxSql === true,
  );
  const mediaBridge = new ChatSandboxMediaBridgeClient(request.mediaBridge, request.sessionId);
  const ankiImport = createAnkiImportCommand(async (path) => {
    const file = sessionFiles.get(path.slice(filesMountPoint.length));
    if (file === undefined) {
      throw new Error(`No derived Anki collection at ${path}`);
    }
    return reader.read(path, file);
  }, sqlBridge, decodeBytesToUtf8, runTrustedAsync);
  const bridgeFailures = new Map<string, number>();
  const bash = new Bash({
    fs,
    cwd: workMountPoint,
    env: { HOME: workMountPoint },
    python: true,
    javascript: { invokeTool: async (path, argsJson, signal) => sqlBridge.invokeTool(path, argsJson, signal) },
    customCommands: [
      ...countFailures([...sqlBridge.createCommands(decodeBytesToUtf8), ...mediaBridge.createCommands(), ankiImport], bridgeFailures),
      createMagickCommand(),
      createPdfRenderCommand(runTrustedAsync),
      createZstdCommand(),
    ],
    executionLimitProfile: "hardened",
    executionLimits,
  });
  progress.startPhase("shell");
  const result = await execCommand(bash, request.command);
  progress.shellExitCode = result.exitCode;
  if (result.exitCode === 124) {
    progress.readsAtShellExit124 = reader.summarizeDownloads(performance.now());
  }
  reader.throwIfAnyDownloadFailed();

  progress.startPhase("collectWork");
  const changes = await collectWorkChanges(work, seededWorkFiles, reader, scan);
  progress.changedWorkFileCount = changes.changedFiles.length;
  const refusal = findWorkSaveRefusal(changes, request.writeSlots.length);
  let writtenFiles: ReadonlyArray<UploadedSlotFile> = [];
  if (refusal === null) {
    progress.startPhase("uploadWork");
    writtenFiles = await uploadToWriteSlots(changes.changedFiles, request.writeSlots);
    progress.workSaveStatus = writtenFiles.length === 0 ? "noUploads" : "uploaded";
  } else {
    progress.workSaveStatus = "refused";
  }
  progress.startPhase("response");
  // A command that already failed keeps its own exit code; one that ended with 0 still fails for a
  // failed bridge call or a refused save.
  const hidesBridgeFailure = result.exitCode === 0 && bridgeFailures.size > 0;
  const commandStderr = hidesBridgeFailure
    ? appendLine(result.stderr, describeBridgeFailures(bridgeFailures))
    : result.stderr;
  const stderr = refusal === null
    ? commandStderr
    : appendLine(commandStderr, `bash: nothing under /work was saved: ${refusal}.`);

  return {
    stdout: cutStream(result.stdout),
    stdoutBytes: Buffer.byteLength(result.stdout),
    stderr: cutStream(stderr),
    stderrBytes: Buffer.byteLength(stderr),
    exitCode: result.exitCode === 0 && (hidesBridgeFailure || refusal !== null) ? 1 : result.exitCode,
    durationMs: Date.now() - startedAt,
    writtenFiles: [...writtenFiles],
    deletedPaths: refusal === null ? [...changes.deletedPaths] : [],
    sqlCallCount: sqlBridge.callCount,
    sqlExecuteCallCount: sqlBridge.executeCallCount,
    mediaGetCount: mediaBridge.getCount,
    mediaPutCount: mediaBridge.putCount,
  };
}
