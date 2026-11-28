import type { Command, ExecResult, decodeBytesToUtf8 } from "just-bash";
import type { RunTrustedAsync } from "../presignedFs";
import type { ChatSandboxSqlBridgeClient } from "../sqlBridge/sandboxClient";
import { sha256Hex } from "../slotUploads";
import { inspectAnkiCollection, readAnkiImportBatch } from "./collection";
import { ankiCollectionPathPattern, maximumAnkiImportBodyBytes, renderedAnkiCardBatchSchema } from "./contract";

export function createAnkiImportCommand(
  readAttachment: (path: string) => Promise<Uint8Array>,
  sqlBridge: ChatSandboxSqlBridgeClient,
  decode: typeof decodeBytesToUtf8,
  runTrustedAsync: RunTrustedAsync,
): Command {
  return {
    name: "fc-anki-import",
    execute: async (args, context): Promise<ExecResult> => {
      const [mode, path] = args;
      if (args.length !== 2 || (mode !== "inspect" && mode !== "offer" && mode !== "fresh" && mode !== "keep")
        || !ankiCollectionPathPattern.test(path)) {
        return { stdout: "", stderr: "usage: fc-anki-import inspect|offer|fresh|keep /files/FILE.d/collection.sqlite\n", exitCode: 2 };
      }

      try {
        const result = await runTrustedAsync(async () => {
          const bytes = await readAttachment(path);
          const source = { collectionPath: path, collectionSha256: sha256Hex(bytes) };
          if (mode === "inspect") {
            return sqlBridge.callAnkiImport({
              ...source, operation: "inspect", hasStudyProgress: inspectAnkiCollection(bytes),
            }, context.signal);
          }
          if (mode === "offer") {
            return sqlBridge.callAnkiImport({ ...source, operation: "offer" }, context.signal);
          }

          const input = decode(context.stdin);
          if (Buffer.byteLength(input) > maximumAnkiImportBodyBytes) {
            throw new Error(`Anki batch input exceeds ${maximumAnkiImportBodyBytes} bytes; send fewer cards`);
          }
          const cards = renderedAnkiCardBatchSchema.parse(JSON.parse(input));
          return sqlBridge.callAnkiImport({
            ...source, operation: "write", mode, cards: readAnkiImportBatch(bytes, mode, cards),
          }, context.signal);
        });
        return { stdout: `${result}\n`, stderr: "", exitCode: 0 };
      } catch (error) {
        return {
          stdout: "",
          stderr: `fc-anki-import: ${error instanceof Error ? error.message : String(error)}\n`,
          exitCode: 1,
        };
      }
    },
  };
}
