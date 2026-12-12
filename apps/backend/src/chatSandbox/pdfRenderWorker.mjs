// @ts-check

import { parentPort, workerData } from "node:worker_threads";
import { getDocument, PasswordException } from "pdfjs-dist/legacy/build/pdf.mjs";

const maximumEmbeddedImagePixels = 40_000_000;
const maximumPageEdge = 2_048;

/**
 * @typedef {{
 *   bytes: Uint8Array;
 *   pageNumber: number;
 *   cMapUrl: string;
 *   standardFontDataUrl: string;
 *   wasmUrl: string;
 * }} PdfRenderRequest
 * @typedef {{ ok: true; png: Uint8Array } | { ok: false; error: string }} PdfRenderReply
 * @typedef {Parameters<import("pdfjs-dist/legacy/build/pdf.mjs").PDFPageProxy["render"]>[0]} CanvasRenderParameters
 * @typedef {{
 *   canvas: NonNullable<CanvasRenderParameters["canvas"]> & { toBuffer(mimeType: "image/png"): Buffer };
 *   context: NonNullable<CanvasRenderParameters["canvasContext"]>;
 * }} PdfCanvas
 * @typedef {{
 *   create(width: number, height: number): PdfCanvas;
 *   destroy(canvas: PdfCanvas): void;
 * }} PdfCanvasFactory
 */

/**
 * @param {PdfRenderRequest} request
 * @returns {Promise<PdfRenderReply>}
 */
async function renderPdfPage({ bytes, pageNumber, cMapUrl, standardFontDataUrl, wasmUrl }) {
  const task = getDocument({
    data: bytes,
    cMapUrl,
    standardFontDataUrl,
    wasmUrl,
    maxImageSize: maximumEmbeddedImagePixels,
    verbosity: 0,
  });

  try {
    const document = await task.promise;
    if (pageNumber > document.numPages) {
      return { ok: false, error: `the PDF has ${document.numPages} pages, so there is no page ${pageNumber}` };
    }

    const page = await document.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    const { width, height } = baseViewport;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { ok: false, error: `page ${pageNumber} has invalid dimensions` };
    }

    const viewport = baseViewport.clone({ scale: maximumPageEdge / Math.max(width, height) });
    // The published type is object; the Node factory returns a canvas with a PNG encoder.
    const factory = /** @type {PdfCanvasFactory} */ (document.canvasFactory);
    const target = factory.create(
      Math.min(maximumPageEdge, Math.ceil(viewport.width)),
      Math.min(maximumPageEdge, Math.ceil(viewport.height)),
    );
    try {
      await page.render({ canvas: target.canvas, canvasContext: target.context, viewport }).promise;
      return { ok: true, png: target.canvas.toBuffer("image/png") };
    } finally {
      factory.destroy(target);
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof PasswordException
        ? "the PDF needs a password to open"
        : `could not read or render page ${pageNumber}: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await task.destroy();
  }
}

if (parentPort === null) {
  throw new Error("The PDF renderer must run in a worker thread.");
}

const port = parentPort;
renderPdfPage(/** @type {PdfRenderRequest} */ (workerData))
  .then((reply) => port.postMessage(reply))
  .catch((error) => {
    queueMicrotask(() => { throw error; });
  });
