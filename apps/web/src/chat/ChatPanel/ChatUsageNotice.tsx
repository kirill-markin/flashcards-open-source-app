import type { ReactElement, ReactNode } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n";
import { getPublicSiteMcpUrl } from "../../publicSiteUrl";
import { chatRoute, settingsOwnOpenAIKeyRoute } from "../../routes";
import { GuestSignIn } from "../../screens/settings/account/guest/GuestSignIn";
import type { AiUsageStatus, BrowserGuestAiRefusal } from "../../types";
import { useWorkspacePath } from "../../useWorkspacePath";
import { formatAiLimitReachedMessageForHeldUsage, formatBrowserGuestAiRefusal } from "../shared/chatAiLimitPolicy";
import type { useChatOfferTab } from "./useChatOfferTab";

export function GuestChatRefusal({ refusal, filesBlocked, onPreviewSignIn }: Readonly<{
  refusal: BrowserGuestAiRefusal;
  filesBlocked: boolean;
  onPreviewSignIn?: () => void;
}>): ReactElement {
  const { t } = useI18n();
  const label = t("paywall.signInAndContinue");
  return (
    <section className="chat-ai-usage-notice" role="status" data-testid="guest-ai-sign-in"
      data-feature="chat" data-scope={refusal.scope}>
      <p>{formatBrowserGuestAiRefusal(refusal, t)}</p>
      {filesBlocked ? <p>{t("chatPanel.guestAttachmentSignIn")}</p> : onPreviewSignIn === undefined ? (
        <GuestSignIn label={label} testId="guest-ai-sign-in-button" returnUrl={window.location.origin + chatRoute} />
      ) : (
        <span className="guest-sign-in-control">
          <button type="button" className="primary-btn" data-testid="guest-ai-sign-in-button" onClick={onPreviewSignIn}>{label}</button>
        </span>
      )}
    </section>
  );
}

export function ChatUsageNotice(props: Readonly<{
  aiUsage: AiUsageStatus | null;
  monthlyLimit: boolean;
  oneLeft: boolean;
  balanceLabel: string | null;
  blocker: ReactNode;
  offerTab: ReturnType<typeof useChatOfferTab>;
  openOffer: (() => void) | null;
  disabled: boolean;
  isTestPreview?: true;
}>): ReactElement {
  const { t, formatDate, locale } = useI18n();
  const workspacePath = useWorkspacePath();
  const { monthlyLimit, oneLeft, offerTab } = props;
  return (
    <div className="chat-ai-usage-notice" role="status" data-testid="chat-ai-usage-remaining">
      {monthlyLimit ? formatAiLimitReachedMessageForHeldUsage({ aiUsage: props.aiUsage, t, formatDate })
        : oneLeft ? t("chatPanel.aiUsage.oneLeft") : props.balanceLabel}
      {props.blocker}
      {props.openOffer !== null && (monthlyLimit || oneLeft) ? <>{" "}
        {offerTab !== null ? (
          <Link className="ghost-btn" {...offerTab} onAuxClick={offerTab.onClick}
            target="_blank" rel="noopener noreferrer" data-testid="chat-ai-premium-new-tab">{t("premium.offer")}</Link>
        ) : (
          <button type="button" className="ghost-btn" disabled={props.disabled}
            data-testid={monthlyLimit ? "chat-ai-limit-premium" : "chat-ai-low-balance-premium"}
            onClick={props.openOffer}>{t("premium.offer")}</button>
        )}
      </> : null}
      {monthlyLimit ? <>{" "}
        {props.isTestPreview ? <>
          <button className="ghost-btn" type="button" disabled data-testid="chat-ai-limit-own-key">{t("stripe.ownKey.action")}</button>{" "}
          <button className="ghost-btn" type="button" disabled data-testid="chat-ai-limit-mcp">{t("paywall.externalAi")}</button>
        </> : <>
          <Link className="ghost-btn" to={workspacePath(settingsOwnOpenAIKeyRoute)} target="_blank"
            rel="noopener noreferrer" data-testid="chat-ai-limit-own-key">{t("stripe.ownKey.action")}</Link>{" "}
          <a className="ghost-btn" href={getPublicSiteMcpUrl(locale).split("?")[0]} target="_blank"
            rel="noopener noreferrer" data-testid="chat-ai-limit-mcp">{t("paywall.externalAi")}</a>
        </>}
      </> : null}
    </div>
  );
}
