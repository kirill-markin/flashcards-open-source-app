import { lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { suppressTracing } from "@sentry/aws-serverless";
import { assertChatUploadAttachmentBytes, isChatAttachmentUnsupportedTypeError } from "../chat/attachmentPolicy";
import { maximumImageIngestionOriginalBytes } from "../mediaAssets/validators";
import { writeCloudWatchRecord } from "../observability/cloudWatch";
import type { BackendObservationScope } from "../observability/sentry";
import { HttpError } from "../shared/errors";

const maximumImageUrlChars = 4_096;
const maximumRedirects = 3;
const downloadBudgetMs = 15_000;
const retryDelayMs = 250;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const retryableStatuses = new Set([502, 503, 504]);
const retryableNetworkCodes = new Set(["EAI_AGAIN", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);
const dimensionValue = /^[1-9][0-9]{0,4}$/;
const qualityValue = /^(?:[1-9][0-9]?|100)$/;
const formatValue = /^(?:jpeg|jpg|png|webp|auto)$/;
const publicImageTransformValues: ReadonlyMap<string, RegExp> = new Map([
  ["w", dimensionValue],
  ["h", dimensionValue],
  ["width", dimensionValue],
  ["height", dimensionValue],
  ["q", qualityValue],
  ["quality", qualityValue],
  ["fm", formatValue],
  ["format", formatValue],
  ["fit", /^(?:clamp|clip|contain|cover|crop|fill|fillmax|inside|max|min|outside|scale)$/],
  ["crop", /^(?:center|faces|entropy|edges|top|bottom|left|right)$/],
  ["dpr", /^[1-4](?:\.[0-9]{1,2})?$/],
  ["auto", /^(?:format|compress|format,compress|compress,format)$/],
]);

const webImageMediaTypes = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
} as const;

type WebImageExtension = keyof typeof webImageMediaTypes;
type DownloadedWebImage = Readonly<{
  bytes: Buffer;
  mediaType: typeof webImageMediaTypes[WebImageExtension];
}>;

export type WebImageDownloadFailure =
  | "blocked_url"
  | "canceled"
  | "deadline_exceeded"
  | "download_too_large"
  | "http_error"
  | "invalid_image"
  | "network_error"
  | "temporary_download_failure"
  | "unsupported_image";

export class WebImageDownloadError extends Error {
  public constructor(public readonly reason: WebImageDownloadFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WebImageDownloadError";
  }
}

// Keep special-purpose ranges out of egress even when IANA marks some anycast addresses reachable.
const nonPublicAddresses = new BlockList();
const blockedIpv4Subnets: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];
for (const [address, prefix] of blockedIpv4Subnets) {
  nonPublicAddresses.addSubnet(address, prefix, "ipv4");
}
const publicIpv6Allocation = new BlockList();
publicIpv6Allocation.addSubnet("2000::", 3, "ipv6");
const blockedIpv6Subnets: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["2620:4f:8000::", 48], ["3fff::", 20],
];
for (const [address, prefix] of blockedIpv6Subnets) {
  nonPublicAddresses.addSubnet(address, prefix, "ipv6");
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublicAddresses.check(address, "ipv4");
  return family === 6 && publicIpv6Allocation.check(address, "ipv6") && !nonPublicAddresses.check(address, "ipv6");
}

const lookupPublicAddresses: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error !== null) {
      callback(error, "");
      return;
    }
    if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
      callback(new WebImageDownloadError("blocked_url", "The image hostname must resolve only to public IP addresses."), "");
      return;
    }
    const [first] = addresses;
    if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, first.address, first.family);
    }
  });
};

function hasPublicImageQuery(url: URL): boolean {
  if (url.search === "") return true;

  // MoMA's public collection pages publish /media images with a 16-hex sha checksum.
  if (url.hostname === "www.moma.org" && /^\/media\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp)$/.test(url.pathname)
    && /^\?sha=[0-9a-f]{16}$/.test(url.search)) {
    return true;
  }

  const seen = new Set<string>();
  for (const part of url.search.slice(1).split("&")) {
    const [key, value, extra] = part.split("=");
    if (value === undefined || extra !== undefined || seen.has(key)
      || publicImageTransformValues.get(key)?.test(value) !== true) {
      return false;
    }
    seen.add(key);
  }
  return true;
}

function parsePublicHttpsUrl(value: string, base: URL | undefined): URL {
  const url = value.length <= maximumImageUrlChars ? URL.parse(value, base?.href) : null;
  if (url === null || url.href.length > maximumImageUrlChars || url.protocol !== "https:" || url.port !== ""
    || url.username !== "" || url.password !== "") {
    throw new WebImageDownloadError("blocked_url", "Use a public HTTPS image URL on port 443 without credentials.");
  }
  if (!hasPublicImageQuery(url)) {
    throw new WebImageDownloadError("blocked_url", "Use an image URL without authentication or unsupported query parameters.");
  }
  // Node skips the lookup hook for IP literals.
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) ? !isPublicAddress(hostname) : !hostname.replace(/\.$/, "").includes(".")) {
    throw new WebImageDownloadError("blocked_url", "The image URL must use a public IP address or a public DNS hostname.");
  }
  return url;
}

function requestImage(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // A fresh direct socket uses only the addresses from this lookup and keeps TLS bound to the URL host.
    // Third-party hosts must not receive the worker's tracing baggage.
    suppressTracing(() => get(url, {
      agent: false,
      lookup: lookupPublicAddresses,
      rejectUnauthorized: true,
      signal,
      headers: {
        Accept: "image/jpeg, image/png, image/webp",
        "Accept-Encoding": "identity",
        "User-Agent": "Nibomo-Image-Import/1.0 (+https://nibomo.com/)",
      },
    }, resolve).once("error", reject));
  });
}

function imageTooLarge(): WebImageDownloadError {
  return new WebImageDownloadError("download_too_large", `The image exceeds ${maximumImageIngestionOriginalBytes} bytes.`);
}

async function readImageBody(response: IncomingMessage): Promise<Buffer> {
  if (Number(response.headers["content-length"]) > maximumImageIngestionOriginalBytes) {
    throw imageTooLarge();
  }
  const encoding = response.headers["content-encoding"];
  if (encoding !== undefined && encoding.toLowerCase() !== "identity") {
    throw new WebImageDownloadError("unsupported_image", "The image server returned an unsupported HTTP content encoding.");
  }
  let bytes = 0;
  const chunks: Array<Buffer> = [];
  for await (const chunk of response) {
    bytes += chunk.byteLength;
    if (bytes > maximumImageIngestionOriginalBytes) throw imageTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function fetchImage(initialUrl: URL, signal: AbortSignal): Promise<Buffer> {
  let url = initialUrl;
  for (let redirects = 0; ; redirects += 1) {
    signal.throwIfAborted();
    const response = await requestImage(url, signal);
    try {
      const { statusCode, headers } = response;
      if (statusCode === 200) return await readImageBody(response);
      if (!redirectStatuses.has(statusCode ?? 0)) {
        const reason = retryableStatuses.has(statusCode ?? 0) ? "temporary_download_failure" : "http_error";
        throw new WebImageDownloadError(reason, `The image server returned HTTP ${statusCode}.`);
      }
      if (redirects >= maximumRedirects || headers.location === undefined) {
        throw new WebImageDownloadError("http_error", "The image server returned too many redirects or a redirect without a location.");
      }
      url = parsePublicHttpsUrl(headers.location, url);
    } finally {
      response.destroy();
    }
  }
}

function downloadFailure(error: unknown): WebImageDownloadError {
  if (error instanceof WebImageDownloadError) return error;
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null;
  const reason = code !== null && retryableNetworkCodes.has(code) ? "temporary_download_failure" : "network_error";
  return new WebImageDownloadError(reason, `The HTTPS image request failed (${code ?? "unknown network error"}).`, { cause: error });
}

async function fetchImageWithRetry(url: URL, signal: AbortSignal, scope: BackendObservationScope): Promise<Buffer> {
  try {
    return await fetchImage(url, signal);
  } catch (error) {
    const failure = downloadFailure(error);
    if (signal.aborted || failure.reason !== "temporary_download_failure") throw failure;
    writeCloudWatchRecord({
      action: "chat_web_image_download_retry",
      scope,
      details: { imageHost: url.hostname, reason: failure.reason, errorMessage: failure.message },
    }, "warning");
    await sleep(retryDelayMs, undefined, { signal });
  }
  try {
    return await fetchImage(url, signal);
  } catch (error) {
    throw downloadFailure(error);
  }
}

function detectImageExtension(bytes: Buffer): WebImageExtension {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  throw new WebImageDownloadError("unsupported_image", "The response body is not a JPEG, PNG, or WebP image.");
}

function assertStaticImage(bytes: Buffer, extension: WebImageExtension): void {
  // libvips can decode the default frame of an APNG as an ordinary PNG.
  if (extension === "png") {
    for (let offset = 8; offset + 12 <= bytes.length; offset += bytes.readUInt32BE(offset) + 12) {
      if (bytes.toString("latin1", offset + 4, offset + 8) === "acTL") {
        throw new WebImageDownloadError("unsupported_image", "Animated PNG images are unsupported.");
      }
    }
  }
  if (extension === "webp" && bytes.toString("latin1", 12, 16) === "VP8X" && (bytes[20] & 2) !== 0) {
    throw new WebImageDownloadError("unsupported_image", "Animated WebP images are unsupported.");
  }
}

export async function downloadWebImage(
  imageUrl: string,
  deadlineAtMs: number,
  signal: AbortSignal | null,
  observationScope: BackendObservationScope,
): Promise<DownloadedWebImage> {
  const downloadDeadline = Math.min(deadlineAtMs, Date.now() + downloadBudgetMs);
  const timeout = AbortSignal.timeout(Math.max(0, downloadDeadline - Date.now()));
  const downloadSignal = signal === null ? timeout : AbortSignal.any([signal, timeout]);
  try {
    if (Date.now() >= downloadDeadline) {
      throw new WebImageDownloadError("deadline_exceeded", "There is no time left to download the image.");
    }
    downloadSignal.throwIfAborted();
    const bytes = await fetchImageWithRetry(parsePublicHttpsUrl(imageUrl, undefined), downloadSignal, observationScope);
    const extension = detectImageExtension(bytes);
    const mediaType = webImageMediaTypes[extension];
    assertChatUploadAttachmentBytes({ type: "image", mediaType }, bytes);
    assertStaticImage(bytes, extension);
    // Validate a full decode in the existing killable worker. The sandbox gets the original bytes.
    const { normalizeImageBytesForCardUntilDeadline } = await import("../mediaAssets/ingestion/imageNormalization");
    await normalizeImageBytesForCardUntilDeadline(bytes, downloadDeadline, downloadSignal);
    downloadSignal.throwIfAborted();
    return { bytes, mediaType };
  } catch (error) {
    if (signal?.aborted) throw new WebImageDownloadError("canceled", "The chat canceled the image download.");
    if (timeout.aborted || (error instanceof HttpError && error.code === "MEDIA_ASSET_INGESTION_DEADLINE_EXCEEDED")) {
      throw new WebImageDownloadError("deadline_exceeded", "The image download or validation ran out of time.");
    }
    if (isChatAttachmentUnsupportedTypeError(error)) {
      throw new WebImageDownloadError("invalid_image", "The downloaded image is incomplete or malformed.", { cause: error });
    }
    if (error instanceof HttpError && error.statusCode < 500) {
      throw new WebImageDownloadError(error.statusCode === 415 ? "unsupported_image" : "invalid_image", error.message, { cause: error });
    }
    throw error;
  }
}
