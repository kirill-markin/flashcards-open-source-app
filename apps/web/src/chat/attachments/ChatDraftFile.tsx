import type { ReactElement } from "react";
import { useI18n } from "../../i18n";
import { CardPreviewSegments } from "../../components/CardPreviewText";
import { formatCardAttachmentLabel } from "./chatCardParts";
import type { PendingAttachment } from "./FileAttachment";

export type ChatDraftFileContent = PendingAttachment | Readonly<{ type: "text"; inputText: string }>;

type Props = Readonly<{
  attachment: ChatDraftFileContent;
  disabled: boolean;
  isCurrent?: () => boolean;
  onRemove: () => void;
}>;

function saveAttachment(blob: Blob, fileName: string): void {
  const link = document.createElement("a");
  link.download = blob.type === "image/jpeg" && !/\.jpe?g$/iu.test(fileName)
    ? fileName.replace(/\.[^.]+$/u, "") + ".jpg" : fileName;
  link.href = URL.createObjectURL(blob);
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
  }
}

export function ChatDraftFile({ attachment, disabled, isCurrent, onRemove }: Props): ReactElement {
  const { t } = useI18n();
  const label = attachment.type === "text" ? attachment.inputText : attachment.type === "card"
    ? t("chatPanel.pendingAttachmentCardPrefix") : attachment.fileName;
  function save(): void {
    if (isCurrent?.() === false || attachment.type === "card") return;
    if (attachment.type === "text") {
      saveAttachment(new Blob([attachment.inputText], { type: "text/plain;charset=utf-8" }), t("chatMessageContent.request") + ".txt");
    } else saveAttachment(attachment.blob, attachment.fileName);
  }
  return (
    <span className="chat-attachment-chip chat-attachment-chip-card" role="group" aria-label={label}>
      {attachment.type === "card" ? (
        <span className="chat-attachment-card-label">{label}{" · "}<CardPreviewSegments segments={formatCardAttachmentLabel(attachment, t("common.image"))} /></span>
      ) : <>
        <bdi className="chat-attachment-card-label" title={label}>{label}</bdi>
        <button type="button" className="chat-attachment-save" data-testid="chat-attachment-save" onClick={save}>
          {t("common.save")}
        </button>
      </>}
      <button type="button" className="chat-attachment-remove" data-testid="chat-attachment-remove"
        onClick={onRemove} disabled={disabled} aria-label={t(attachment.type === "text" ? "common.delete" : "chatPanel.actions.removeAttachment")}>
        &times;
      </button>
    </span>
  );
}
