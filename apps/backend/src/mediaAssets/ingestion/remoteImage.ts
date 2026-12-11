import { suppressTracing, withScope } from "@sentry/aws-serverless";
import { GuardedFetchErrorCode, guardedFetch, isGuardedFetchError } from "guarded-fetch";
import { HttpError } from "../../shared/errors";
import { maximumImageIngestionOriginalBytes } from "../validators";

const maximumRemoteImageFetchMs = 10_000;
const maximumRemoteImageRedirects = 3;

function createUnsafeImageSourceError(): HttpError {
  return new HttpError(
    400,
    "The image source must be a public HTTPS download URL with public HTTPS redirects. Use a link without a username or password, or upload the file directly.",
    "MEDIA_ASSET_IMAGE_SOURCE_UNSAFE",
  );
}

function createRemoteImageTimeoutError(): HttpError {
  return new HttpError(
    408,
    "The image download timed out or was cancelled. Retry with a fresh link or upload the file directly.",
    "MEDIA_ASSET_IMAGE_SOURCE_TIMEOUT",
  );
}

function createRemoteImageTooLargeError(): HttpError {
  return new HttpError(
    413,
    `The image download exceeds ${maximumImageIngestionOriginalBytes} bytes. Resize the image or provide a smaller file.`,
    "MEDIA_ASSET_IMAGE_BYTES_TOO_LARGE",
  );
}

function createRemoteImageTransportError(error: unknown): HttpError {
  // Transport errors can contain the signed URL or a redirect Location, including in their cause.
  const code = isGuardedFetchError(error) ? error.code : null;
  switch (code) {
    case GuardedFetchErrorCode.INVALID_URL:
    case GuardedFetchErrorCode.PROTOCOL_NOT_ALLOWED:
    case GuardedFetchErrorCode.HOST_NOT_ALLOWED:
    case GuardedFetchErrorCode.HOSTNAME_UNSAFE:
    case GuardedFetchErrorCode.REDIRECT_TO_UNSAFE_HOST:
      return createUnsafeImageSourceError();
    case GuardedFetchErrorCode.TIMEOUT:
      return createRemoteImageTimeoutError();
    case GuardedFetchErrorCode.TOO_MANY_REDIRECTS:
    case GuardedFetchErrorCode.REDIRECT_INVALID:
      return new HttpError(
        422,
        `The source redirect is invalid or exceeds ${maximumRemoteImageRedirects} redirects. Provide a direct public HTTPS download link.`,
        "MEDIA_ASSET_IMAGE_SOURCE_UNAVAILABLE",
      );
    default:
      return new HttpError(
        422,
        "The image source could not be reached or its response could not be read. Use a working public HTTPS download link or upload the file directly.",
        "MEDIA_ASSET_IMAGE_SOURCE_UNAVAILABLE",
      );
  }
}

async function readRemoteImageResponse(response: Response, signal: AbortSignal): Promise<Buffer> {
  const reader = response.body?.getReader();
  const cancelBody = (): void => {
    // An errored stream rejects cancellation. Preserve the download error and its deadline.
    void reader?.cancel().catch(() => {});
  };
  // guardedFetch removes its external abort listener after returning the response headers.
  signal.addEventListener("abort", cancelBody, { once: true });

  try {
    signal.throwIfAborted();
    if (!response.ok) {
      throw new HttpError(
        422,
        `The image source returned HTTP ${response.status}. If the link is temporary, request a fresh one. Otherwise provide a public download link or upload the file directly.`,
        "MEDIA_ASSET_IMAGE_SOURCE_REFUSED",
      );
    }

    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > maximumImageIngestionOriginalBytes) {
      throw createRemoteImageTooLargeError();
    }

    const chunks: Array<Uint8Array> = [];
    let sizeBytes = 0;
    if (reader !== undefined) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sizeBytes += value.byteLength;
        if (sizeBytes > maximumImageIngestionOriginalBytes) {
          throw createRemoteImageTooLargeError();
        }
        chunks.push(value);
      }
    }

    signal.throwIfAborted();
    if (sizeBytes === 0) {
      throw new HttpError(
        400,
        "The image source returned an empty file. Provide a link to the image itself or upload the file directly.",
        "MEDIA_ASSET_IMAGE_EMPTY",
      );
    }
    return Buffer.concat(chunks, sizeBytes);
  } finally {
    signal.removeEventListener("abort", cancelBody);
    cancelBody();
    reader?.releaseLock();
  }
}

export async function fetchRemoteImageBytes(
  url: string,
  deadlineAtMs: number,
  abortSignal: AbortSignal,
): Promise<Buffer> {
  const timeoutMs = Math.min(maximumRemoteImageFetchMs, deadlineAtMs - Date.now());
  if (!Number.isSafeInteger(deadlineAtMs) || timeoutMs <= 0 || abortSignal.aborted) {
    throw createRemoteImageTimeoutError();
  }

  const parsedUrl = URL.parse(url);
  if (parsedUrl === null || parsedUrl.protocol !== "https:" || parsedUrl.username !== "" || parsedUrl.password !== "") {
    throw createUnsafeImageSourceError();
  }

  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)]);
  try {
    const response = await withScope((scope) => {
      // Keep user-supplied URLs out of outbound telemetry and prevent trace headers on public requests.
      scope.setClient(undefined);
      return suppressTracing(() => guardedFetch(url, {
        method: "GET",
        credentials: "omit",
        httpsOnly: true,
        maxRedirects: maximumRemoteImageRedirects,
        opaqueErrors: true,
        timeoutMs,
        signal,
      }));
    });
    return await readRemoteImageResponse(response, signal);
  } catch (error) {
    if (signal.aborted) throw createRemoteImageTimeoutError();
    if (error instanceof HttpError) throw error;
    throw createRemoteImageTransportError(error);
  }
}
