import { track } from "../../analytics";
import { createChatFileUpload, putChatFileUpload } from "../../api";
import type { ChatFileUploadAccount } from "../../api/endpoints/chatFileUploads";
import type { ChatAttachmentLimitViolation } from "../shared/chatSizePolicy";
import {
  binaryPendingAttachmentExceedsSizeLimit,
  isBinaryPendingAttachment,
  type BinaryPendingAttachment,
  type PendingAttachment,
} from "./FileAttachment";

export function reportChatAttachmentSendRejection(
  attachments: ReadonlyArray<PendingAttachment>,
  violation: ChatAttachmentLimitViolation,
): void {
  if (violation === "attachment_too_large") {
    for (const attachment of attachments.filter(isBinaryPendingAttachment).filter(binaryPendingAttachmentExceedsSizeLimit)) {
      track({ name: "chat_file_upload_attempted", outcome: "selection_failed", sizeBytes: attachment.blob.size });
    }
  } else {
    track({ name: "chat_attachment_send_rejected", reason: violation });
  }
}

/**
 * Stages one file at a time so the browser only has one active file body to send. The turn names each
 * completed upload by id.
 */
export async function uploadPendingAttachments(
  attachments: ReadonlyArray<PendingAttachment>,
  account: ChatFileUploadAccount,
  signingSignal: AbortSignal,
  signal: AbortSignal,
): Promise<ReadonlyMap<BinaryPendingAttachment, string>> {
  const uploads = new Map<BinaryPendingAttachment, string>();
  for (const attachment of attachments.filter(isBinaryPendingAttachment)) {
    signal.throwIfAborted();
    const sizeBytes = attachment.blob.size;
    try {
      const response = await createChatFileUpload({
        fileName: attachment.fileName,
        mediaType: attachment.mediaType,
        sizeBytes,
      }, account, signingSignal);
      signal.throwIfAborted();
      await putChatFileUpload(response.upload, attachment.blob, signal);
      signal.throwIfAborted();
      uploads.set(attachment, response.uploadId);
    } catch (error) {
      signal.throwIfAborted();
      track({ name: "chat_file_upload_attempted", outcome: "upload_failed", sizeBytes });
      throw error;
    }
    track({ name: "chat_file_upload_attempted", outcome: "uploaded", sizeBytes });
  }

  return uploads;
}
