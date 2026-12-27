import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { toAnalyticsAttachmentFormat, track } from "../../../../analytics";
import { useAppData } from "../../../../appData";
import { useAppErrorDialog } from "../../../../appError/AppErrorContext";
import { isChatAttachmentUnsupportedTypeError } from "../../../../chat/attachments/attachmentMediaTypes";
import {
  CHAT_ATTACHMENT_ACCEPT,
  EXTRA_AGGRESSIVE_IMAGE_COMPRESSION,
  checkFileSize,
  findPendingAttachmentLimitViolation,
  isChatAttachmentTooLargeError,
  isExpectedImageAttachmentPreparationError,
  prepareAttachment,
  recompressImageAttachment,
  type BinaryPendingAttachment,
} from "../../../../chat/attachments/FileAttachment";
import { useOpenAiImportChat } from "../../../../chat/handoff/useOpenAiImportChat";
import {
  AI_CHAT_MAXIMUM_FILE_UPLOAD_BYTES,
  AI_CHAT_MAXIMUM_UPLOADS_PER_TURN,
  formatChatAttachmentLimitMessages,
} from "../../../../chat/shared/chatSizePolicy";
import { useI18n } from "../../../../i18n";
import { isImageMediaType } from "../../../../media/imagePreparation";
import { aiImportSourceTitle, type AiImportSource } from "./aiImportSources";
import { WorkspaceImportFileField } from "./WorkspaceImportFileField";
import { WorkspaceImportShell } from "./WorkspaceImportShell";

type WorkspaceAiImportProps = Readonly<{
  source: AiImportSource;
}>;

const QUIZLET_ATTACHMENT_FILE_NAME = "quizlet.txt";

export function WorkspaceAiImport({ source }: WorkspaceAiImportProps): ReactElement {
  const { isSessionVerified, activeWorkspace, session, cloudSettings } = useAppData();
  const { indexedDbOpenRecoveryState, showTechnicalError } = useAppErrorDialog();
  const { t, formatNumber } = useI18n();
  const { isOpening, errorMessage, start } = useOpenAiImportChat(source);
  const [attachments, setAttachments] = useState<ReadonlyArray<BinaryPendingAttachment>>([]);
  const [pastedText, setPastedText] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const [isValidating, setIsValidating] = useState(false);
  const isDisabled = !isSessionVerified || isOpening || isValidating || indexedDbOpenRecoveryState.hasFailed();
  const hasPastedText = source.id === "quizlet" && pastedText.trim() !== "";
  const attachmentCount = attachments.length + (hasPastedText ? 1 : 0);
  const limitMessages = formatChatAttachmentLimitMessages({ t, formatNumber });

  const scopeActiveRef = useRef(false);
  useLayoutEffect(() => {
    scopeActiveRef.current = true;
    return () => {
      scopeActiveRef.current = false;
    };
  }, []);

  function canCompleteSelection(): boolean {
    return scopeActiveRef.current && !indexedDbOpenRecoveryState.hasFailed();
  }

  function rejectSelection(file: Blob, message: string): void {
    track({ name: "chat_file_upload_attempted", outcome: "selection_failed", sizeBytes: file.size });
    setSelectionError(message);
  }

  async function prepareFile(
    file: File,
    previous: ReadonlyArray<BinaryPendingAttachment>,
  ): Promise<BinaryPendingAttachment | null> {
    if (checkFileSize(file) !== null) {
      rejectSelection(file, limitMessages.attachment_too_large);
      return null;
    }

    try {
      let attachment = await prepareAttachment(file);
      if (!canCompleteSelection()) return null;

      let violation = findPendingAttachmentLimitViolation([...previous, attachment]);
      if (violation === "images_too_large" && isImageMediaType(attachment.mediaType)) {
        attachment = await recompressImageAttachment(attachment, EXTRA_AGGRESSIVE_IMAGE_COMPRESSION);
        if (!canCompleteSelection()) return null;
        violation = findPendingAttachmentLimitViolation([...previous, attachment]);
      }
      if (violation !== null) {
        rejectSelection(file, limitMessages[violation]);
        return null;
      }
      return attachment;
    } catch (error) {
      if (!canCompleteSelection()) return null;
      if (isChatAttachmentTooLargeError(error)) {
        rejectSelection(file, limitMessages.attachment_too_large);
      } else if (isChatAttachmentUnsupportedTypeError(error) || isExpectedImageAttachmentPreparationError(error)) {
        rejectSelection(file, t("workspaceImport.ai.invalidAttachment", { file: file.name }));
      } else {
        rejectSelection(file, t("appError.technicalError.message"));
        showTechnicalError(error, {
          feature: "settings",
          operation: "workspace_import",
          userId: session?.userId ?? null,
          workspaceId: activeWorkspace?.workspaceId ?? null,
          installationId: cloudSettings?.installationId ?? null,
          entityId: null,
        });
      }
      return null;
    }
  }

  async function handleSelection(files: ReadonlyArray<File>): Promise<void> {
    if (isDisabled) {
      return;
    }

    if (attachmentCount + files.length > AI_CHAT_MAXIMUM_UPLOADS_PER_TURN) {
      for (const file of files) {
        track({ name: "chat_file_upload_attempted", outcome: "selection_failed", sizeBytes: file.size });
      }
      setSelectionError(limitMessages.too_many_attachments);
      return;
    }

    setSelectionError("");
    setIsValidating(true);
    try {
      const prepared: Array<BinaryPendingAttachment> = [];
      for (const file of files) {
        const attachment = await prepareFile(file, [...attachments, ...prepared]);
        if (attachment === null || !canCompleteSelection()) return;
        prepared.push(attachment);
      }

      setAttachments([...attachments, ...prepared]);
      for (const attachment of prepared) {
        track({
          name: "file_attached",
          screen: "library_import_source",
          origin: "import",
          source: source.id,
          format: isImageMediaType(attachment.mediaType) ? "image" : toAnalyticsAttachmentFormat(attachment.fileName),
          sizeBytes: attachment.blob.size,
        });
      }
    } finally {
      setIsValidating(false);
    }
  }

  function handleStart(): void {
    setSelectionError("");
    if (!hasPastedText) {
      start(attachments, null);
      return;
    }

    const blob = new Blob([pastedText], { type: "text/plain" });
    if (attachmentCount > AI_CHAT_MAXIMUM_UPLOADS_PER_TURN) {
      rejectSelection(blob, limitMessages.too_many_attachments);
      return;
    }
    if (blob.size > AI_CHAT_MAXIMUM_FILE_UPLOAD_BYTES) {
      rejectSelection(blob, t("workspaceImport.ai.fileTooLarge", {
        file: QUIZLET_ATTACHMENT_FILE_NAME,
        limit: formatNumber(AI_CHAT_MAXIMUM_FILE_UPLOAD_BYTES / (1024 * 1024)),
      }));
      return;
    }
    start(attachments, { type: "binary", fileName: QUIZLET_ATTACHMENT_FILE_NAME, mediaType: blob.type, blob });
  }

  return (
    <WorkspaceImportShell title={aiImportSourceTitle(source, t)}>
      <article className="content-card workspace-export-format-card" data-testid="workspace-ai-import-card">
        <p className="subtitle">
          {t("workspaceImport.ai.filesHint", { count: formatNumber(AI_CHAT_MAXIMUM_UPLOADS_PER_TURN) })}
        </p>
        {!isSessionVerified ? <p className="subtitle" role="status">{t("loading.restoringSession")}</p> : null}
        <WorkspaceImportFileField
          source={source.id}
          accept={CHAT_ATTACHMENT_ACCEPT}
          multiple
          label={t("workspaceImport.ai.chooseFiles")}
          isDisabled={isDisabled}
          isBusy={isValidating}
          inputTestId="workspace-ai-import-file-input"
          pickerTestId="workspace-ai-import-select"
          onSelect={(files) => void handleSelection(files)}
        >
          {attachments.length === 0 ? null : (
            <div className="chat-attachment-preview">
              {attachments.map((attachment, index) => (
                <span className="chat-attachment-chip chat-attachment-chip-card" key={`${attachment.fileName}-${index}`}>
                  <bdi className="chat-attachment-card-label" title={attachment.fileName}>{attachment.fileName}</bdi>
                  <button
                    className="chat-attachment-remove"
                    type="button"
                    disabled={isDisabled}
                    aria-label={`${t("chatPanel.actions.removeAttachment")}: ${attachment.fileName}`}
                    data-testid="workspace-ai-import-remove-file"
                    onClick={() => {
                      setAttachments(attachments.filter((_, fileIndex) => fileIndex !== index));
                      setSelectionError("");
                    }}
                  >
                    &times;
                  </button>
                </span>
              ))}
            </div>
          )}
        </WorkspaceImportFileField>
        {source.id === "quizlet" ? (
          <>
            <p className="subtitle" id="workspace-ai-import-paste-help">{t("workspaceImport.ai.quizletDescription")}</p>
            <label className="workspace-text-import-source">
              <span>{t("workspaceImport.ai.quizletTextLabel")}</span>
              <textarea
                className="settings-input workspace-text-import-textarea"
                aria-describedby="workspace-ai-import-paste-help"
                value={pastedText}
                disabled={isDisabled}
                data-testid="workspace-ai-import-text-input"
                onChange={(event) => {
                  setPastedText(event.currentTarget.value);
                  setSelectionError("");
                }}
              />
            </label>
          </>
        ) : null}
        <div className="workspace-export-actions">
          <button
            className="primary-btn"
            type="button"
            disabled={isDisabled || attachmentCount === 0}
            aria-busy={isOpening}
            data-testid="workspace-ai-import-start"
            onClick={handleStart}
          >
            {isOpening ? t("loading.aiChat") : t("workspaceImport.ai.start")}
          </button>
        </div>
        {selectionError || errorMessage ? <p className="error-banner" role="alert">{selectionError || errorMessage}</p> : null}
      </article>
    </WorkspaceImportShell>
  );
}
