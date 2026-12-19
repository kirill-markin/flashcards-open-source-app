import { useState, type ReactElement } from "react";
import { buildLoginUrl } from "../../../../api";
import { ApiContractError } from "../../../../apiContracts/core";
import { useAppData } from "../../../../appData";
import { beginGuestSignIn } from "../../../../appData/session/guest/browserGuestConversion";
import { readPendingGuestConversion } from "../../../../appData/session/guest/browserGuestStorage";
import { useOptionalChatDraft } from "../../../../chat/composer/drafts/ChatDraftContext";
import { cancelCatalogChatDraftTransfer, hasStoredCheckoutChatTransfer, holdCatalogChatDuringGuestSignIn,
  prepareCatalogChatGuestSignIn, type CatalogChatDraftTransfer } from "../../../../chat/handoff/catalogChatHandoff";
import { useI18n } from "../../../../i18n";
import { GuestAccountAttentionBadge } from "./GuestAccountAttentionBadge";

export function GuestSignIn(props: Readonly<{
  label: string; testId: string; returnUrl?: string; onStarted?: () => void; onPressed?: () => void; guestAccountAttention?: boolean;
  prepareChatTransfer?: (userId: string, workspaceId: string) => CatalogChatDraftTransfer | undefined;
}>): ReactElement {
  const { session, activeWorkspace, isSessionVerified, drainGuestWorkspace, setErrorMessage } = useAppData();
  const { locale, t } = useI18n();
  const chatDraft = useOptionalChatDraft();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function signIn(): Promise<void> {
    if (busy || !isSessionVerified || session === null || activeWorkspace === null) return;
    const isGuest = session.browserGuestCapabilities?.isGuest === true;
    if (isGuest && !holdCatalogChatDuringGuestSignIn(session.userId)) return;
    setBusy(true); setError("");
    try {
      const workspaceId = activeWorkspace.workspaceId;
      if (props.prepareChatTransfer !== undefined && (!isGuest || readPendingGuestConversion() !== null)) {
        throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
      }
      const transfer = props.prepareChatTransfer?.(session.userId, workspaceId);
      props.onPressed?.();
      let returnUrl = props.returnUrl;
      if (isGuest) {
        if (props.prepareChatTransfer === undefined) {
          const catalogReturnUrl = prepareCatalogChatGuestSignIn(session.userId, workspaceId, chatDraft?.markActiveDraftForCatalogTransfer);
          returnUrl ??= catalogReturnUrl;
        }
        await beginGuestSignIn(session.userId, workspaceId, drainGuestWorkspace, transfer);
        if (props.prepareChatTransfer !== undefined) {
          const pending = readPendingGuestConversion();
          if (pending?.phase !== "awaiting_auth" || pending.sourceUserId !== session.userId || pending.sourceWorkspaceId !== workspaceId
            || pending.chatDraftId !== transfer?.draftId || (transfer !== undefined && !hasStoredCheckoutChatTransfer(session.userId, transfer))) {
            throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
          }
        }
      }
      props.onStarted?.();
      window.location.assign(buildLoginUrl(returnUrl ?? window.location.origin + "/", locale));
    } catch (failure) {
      if (isGuest && readPendingGuestConversion() === null) {
        cancelCatalogChatDraftTransfer(session.userId, activeWorkspace.workspaceId);
      }
      const message = failure instanceof ApiContractError && failure.fieldPath === "chatDraftId"
        ? t("chatPanel.errors.currentChatDraftConflict") : failure instanceof Error ? failure.message : String(failure);
      setError(message);
      setErrorMessage(message);
      setBusy(false);
    }
  }
  return <span className="guest-sign-in-control">
    <button type="button" className={`primary-btn${props.guestAccountAttention ? " guest-account-attention-target" : ""}`} data-testid={props.testId} disabled={busy || !isSessionVerified}
      aria-busy={busy} onClick={() => void signIn()}>
      {busy ? t("accentColorSettings.saving") : props.label}
      {props.guestAccountAttention ? <GuestAccountAttentionBadge /> : null}
    </button>
    {error === "" ? null : <span role="alert" className="error-banner">{error}</span>}
  </span>;
}
