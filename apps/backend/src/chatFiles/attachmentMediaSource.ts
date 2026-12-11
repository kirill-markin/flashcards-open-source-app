import { assertChatUploadAttachmentBytes } from "../chat/attachmentPolicy";
import type { WorkspaceDatabaseScope } from "../database";
import { maximumImageIngestionOriginalBytes } from "../mediaAssets/validators";
import { HttpError } from "../shared/errors";
import { readChatFileObjectInto } from "./storage";
import { listChatSessionFiles } from "./workFiles";

export type ChatAttachmentImage = Readonly<{
  fileId: string;
  path: string;
  mediaType: "image/jpeg" | "image/png" | "image/webp";
  bytes: Buffer;
}>;

/** The chat adapter supplies the scope and session from the authenticated run. */
export async function loadChatAttachmentImage(
  scope: WorkspaceDatabaseScope,
  sessionId: string,
  path: string,
  signal: AbortSignal | null,
): Promise<ChatAttachmentImage> {
  signal?.throwIfAborted();
  const files = await listChatSessionFiles(scope, sessionId);
  signal?.throwIfAborted();
  const file = files.find((candidate) => candidate.origin === "attachment" && candidate.path === path);
  if (file === undefined) {
    throw new HttpError(
      404,
      "Attachment not found in this conversation. Use the /files/ path shown for an attached image.",
      "CHAT_ATTACHMENT_NOT_FOUND",
    );
  }

  const { fileId, mediaType, sizeBytes, s3Key } = file;
  if (mediaType !== "image/jpeg" && mediaType !== "image/png" && mediaType !== "image/webp") {
    throw new HttpError(
      415,
      `The attachment is ${mediaType}. Attach a JPEG, PNG, or WebP image to save it as card media.`,
      "CHAT_ATTACHMENT_IMAGE_TYPE_UNSUPPORTED",
    );
  }
  if (sizeBytes <= 0) {
    throw new HttpError(400, "The attachment is empty. Attach the original image again.", "CHAT_ATTACHMENT_IMAGE_EMPTY");
  }
  if (sizeBytes > maximumImageIngestionOriginalBytes) {
    throw new HttpError(
      413,
      `The attachment is ${sizeBytes} bytes. Attach an image of at most ${maximumImageIngestionOriginalBytes} bytes.`,
      "CHAT_ATTACHMENT_IMAGE_TOO_LARGE",
    );
  }

  const bytes = Buffer.allocUnsafe(sizeBytes);
  await readChatFileObjectInto(s3Key, bytes, signal);
  assertChatUploadAttachmentBytes({ type: "image", mediaType }, bytes);
  return { fileId, path: file.path, mediaType, bytes };
}
