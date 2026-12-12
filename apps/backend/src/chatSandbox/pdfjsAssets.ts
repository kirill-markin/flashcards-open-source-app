import { dirname, join } from "node:path";

export function resolvePdfjsDataUrl(directoryName: "cmaps" | "standard_fonts" | "wasm"): string {
  return `${join(dirname(require.resolve("pdfjs-dist/package.json")), directoryName)}/`;
}
