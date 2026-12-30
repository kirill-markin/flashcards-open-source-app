import { createHash } from "node:crypto";
import type { DatabaseExecutor } from "../../../database";
import { unsafeQuery } from "../../../database/unsafe";
import type { CompleteMediaAssetUploadPartInput } from "../../types";

/**
 * RustFS ListParts omits part SHA-256. The durable writer keeps the exact JSON
 * whose digest is its completed-parts fingerprint.
 */
export type CompletedPartsManifestStore = Readonly<{
  read: (
    attemptToken: string,
    leaseToken: string,
  ) => Promise<string | null>;
}>;

export type CompletedPartsManifestPart = CompleteMediaAssetUploadPartInput;

const sha256Pattern = /^[0-9a-f]{64}$/u;
const printableAsciiPattern = /^[ -~]+$/u;
export const maximumMultipartPartCount = 10_000;

export function isValidMultipartPartCount(partCount: number): boolean {
  return partCount >= 1
    && partCount <= maximumMultipartPartCount
    && Number.isSafeInteger(partCount);
}

export function isLowercaseSha256Digest(value: string): boolean {
  return sha256Pattern.test(value);
}

export class CompletedPartsManifestInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompletedPartsManifestInvalidError";
  }
}

export function createCompletedPartsManifest(
  parts: ReadonlyArray<CompletedPartsManifestPart>,
): string {
  return JSON.stringify(
    [...parts]
      .sort((left, right) => left.partNumber - right.partNumber)
      .map((part) => [part.partNumber, part.eTag, part.sha256] as const),
  );
}

export function digestCompletedPartsManifest(manifest: string): string {
  return createHash("sha256").update(manifest, "utf8").digest("hex");
}

export function createMultipartCompletedPartsFingerprint(
  parts: ReadonlyArray<CompletedPartsManifestPart>,
): string {
  return digestCompletedPartsManifest(createCompletedPartsManifest(parts));
}

export function parseCompletedPartsManifest(
  manifest: string,
  completedPartsFingerprint: string,
  partCount: number,
): ReadonlyArray<CompletedPartsManifestPart> {
  if (
    isLowercaseSha256Digest(completedPartsFingerprint) === false
    || printableAsciiPattern.test(manifest) === false
    || digestCompletedPartsManifest(manifest) !== completedPartsFingerprint
  ) {
    throw new CompletedPartsManifestInvalidError(
      "Completed-parts manifest does not hash to its fingerprint.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifest);
  } catch {
    throw new CompletedPartsManifestInvalidError(
      "Completed-parts manifest is not JSON.",
    );
  }
  if (
    Array.isArray(parsed) === false
    || parsed.length !== partCount
    || isValidMultipartPartCount(partCount) === false
  ) {
    throw new CompletedPartsManifestInvalidError(
      "Completed-parts manifest has the wrong part count.",
    );
  }
  return parsed.map((entry: unknown, index): CompletedPartsManifestPart => {
    if (
      Array.isArray(entry) === false
      || entry.length !== 3
      || entry[0] !== index + 1
      || typeof entry[1] !== "string"
      || entry[1].length < 1
      || entry[1].length > 256
      || typeof entry[2] !== "string"
      || isLowercaseSha256Digest(entry[2]) === false
    ) {
      throw new CompletedPartsManifestInvalidError(
        "Completed-parts manifest lists an invalid part.",
      );
    }
    return { partNumber: index + 1, eTag: entry[1], sha256: entry[2] };
  });
}

export async function recordCompletedPartsManifestInExecutor(
  executor: DatabaseExecutor,
  attemptToken: string,
  reservationToken: string,
  manifest: string,
): Promise<void> {
  await executor.query(
    "SELECT content.record_media_multipart_completed_parts_manifest($1, $2, $3)",
    [attemptToken, reservationToken, manifest],
  );
}

type ReadRow = Readonly<{ manifest: string }>;

export const postgresCompletedPartsManifestStore: CompletedPartsManifestStore =
  Object.freeze({
    async read(
      attemptToken: string,
      leaseToken: string,
    ): Promise<string | null> {
      const result = await unsafeQuery<ReadRow>(
        `SELECT manifest
         FROM content.read_media_multipart_completed_parts_manifest($1, $2)`,
        [attemptToken, leaseToken],
      );
      if (result.rows.length === 0) return null;
      if (result.rows.length !== 1) {
        throw new TypeError(
          "PostgreSQL returned an invalid completed-parts manifest row count.",
        );
      }
      return result.rows[0].manifest;
    },
  });
