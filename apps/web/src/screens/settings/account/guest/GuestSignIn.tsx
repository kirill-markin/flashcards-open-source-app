import { useState, type ReactElement } from "react";
import { buildLoginUrl } from "../../../../api";
import { ApiContractError } from "../../../../apiContracts/core";
import { useAppData } from "../../../../appData";
import { beginGuestSignIn, isReadyForGuestAuth } from "../../../../appData/session/guest/browserGuestConversion";
import { readPendingGuestConversion } from "../../../../appData/session/guest/browserGuestStorage";
import { useOptionalChatDraft } from "../../../../chat/composer/drafts/ChatDraftContext";
import type { GuestChatDraftSelection } from "../../../../chat/composer/drafts/chatDraftStorage";
import { holdCatalogChatDuringGuestSignIn, prepareCatalogChatGuestSignIn } from "../../../../chat/handoff/catalogChatHandoff";
import { withChatSessionWarmStartLock } from "../../../../chat/sessionController/lifecycle/warmStart";
import { useI18n } from "../../../../i18n";
import { GuestAccountAttentionBadge } from "./GuestAccountAttentionBadge";

export function GuestSignIn(props: Readonly<{
  label: string; testId: string; returnUrl?: string; onStarted?: () => void; onPressed?: () => void; guestAccountAttention?: boolean;
  prepareChatTransfer?: (userId: string, workspaceId: string) => GuestChatDraftSelection;
}>): ReactElement {
  const { session, activeWorkspace, isSessionVerified, drainGuestWorkspace, setErrorMessage } = useAppData();
  const { locale, t } = useI18n();
  const chatDraft = useOptionalChatDraft();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function signIn(): Promise<void> {
    if (busy || !isSessionVerified || session === null || activeWorkspace === null) return;
    const isGuest = session.browserGuestCapabilities?.isGuest === true;
    const release = isGuest ? holdCatalogChatDuringGuestSignIn(session.userId) : null;
    if (isGuest && release === null) return;
    setBusy(true); setError("");
    try {
      const workspaceId = activeWorkspace.workspaceId;
      const fromOffer = props.prepareChatTransfer !== undefined;
      if (fromOffer && (!isGuest || readPendingGuestConversion() !== null)) {
        throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
      }
      // Review records the press immediately. The offer must stay open until its editor is captured.
      if (!fromOffer) props.onPressed?.();
      const prepared = isGuest ? await withChatSessionWarmStartLock(() => prepareCatalogChatGuestSignIn(
        session.userId,
        workspaceId,
        props.prepareChatTransfer ?? chatDraft?.prepareGuestChatDraft,
        t("appError.storageUnavailable.title"),
      )) : undefined;
      if (fromOffer) props.onPressed?.();
      const returnUrl = props.returnUrl ?? prepared?.returnUrl;
      const ready = prepared === undefined ? undefined : await beginGuestSignIn(session.userId, workspaceId, drainGuestWorkspace,
        t("chatPanel.errors.currentChatDraftConflict"), prepared);
      const loginUrl = buildLoginUrl(returnUrl ?? window.location.origin + "/", locale);
      props.onStarted?.();
      if (ready !== undefined && !isReadyForGuestAuth(ready, t("chatPanel.errors.currentChatDraftConflict"))) {
        throw new Error(t("chatPanel.transientErrors.sessionRestoring"));
      }
      window.location.assign(loginUrl);
    } catch (failure) {
      const message = failure instanceof ApiContractError && failure.fieldPath === "chatDraftId"
        ? t("chatPanel.errors.currentChatDraftConflict") : failure instanceof Error ? failure.message : String(failure);
      setError(message);
      setErrorMessage(message);
      setBusy(false);
    } finally {
      release?.();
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
