import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { useLocation, useNavigate } from "react-router";
import { track } from "../../analytics";
import { useAppData } from "../../appData";
import { useI18n } from "../../i18n";
import { usePremiumPresenter, useReviewPaywallPresenter } from "../../premium/PremiumProvider";
import type { PaywallReservation } from "../../premium/reviewPaywall/useReviewPaywallState";
import { canCollectPaywallAnalytics } from "../../premium/stripeIntent";
import { reviewRoute } from "../../routes";
import { useWorkspacePath } from "../../useWorkspacePath";
import { ChatReviewContext } from "../handoff/ChatReviewHandoff";
import { useChatLayout } from "../layout/ChatLayoutContext";
import { useChatSession } from "../sessionController";
import { ChatCardResultContext } from "../sessionController/snapshotSync/useToolRunPostSync";

type HintProps = Readonly<{
  anchor: RefObject<HTMLButtonElement | null>;
  createdCardCount: number;
  consumeHintAttempt: () => boolean;
  isRequestingPermission: boolean;
  paywall: NonNullable<ReturnType<typeof useReviewPaywallPresenter>>;
}>;

function ChatResultHint({ anchor, createdCardCount, consumeHintAttempt, isRequestingPermission, paywall }: HintProps): ReactElement | null {
  const { reserve, isBusy, confirmHint, premiumAiMonthlyMessages: allowance, hasConsentPrompt } = paywall;
  const blocked = isRequestingPermission || hasConsentPrompt || allowance === null;
  const present = usePremiumPresenter();
  const [claim, setClaim] = useState<PaywallReservation | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const confirmed = useRef(false);

  useLayoutEffect(() => {
    if (confirmed.current) return;
    if (blocked || anchor.current === null || typeof IntersectionObserver === "undefined" || document.visibilityState !== "visible" || isBusy()) {
      consumeHintAttempt();
      setClaim(null);
      return;
    }
    let active = true;
    let reserved: PaywallReservation | null = null;
    let expiry: number | undefined;
    const isCurrent = (): boolean => active && anchor.current?.isConnected === true && !isBusy();
    const skip = (): void => {
      if (confirmed.current) return;
      consumeHintAttempt();
      active = false;
      observer.disconnect();
      reserved?.release();
      setClaim(null);
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (!active || !entry.isIntersecting || entry.intersectionRatio <= 0) return;
      observer.disconnect();
      if (!consumeHintAttempt() || !isCurrent()) return;
      void reserve({ trigger: "chat_result", createdCardCount }, isCurrent).then((next) => {
        if (next === null) return;
        reserved = next;
        if (!isCurrent()) return skip();
        setClaim(next);
        expiry = window.setTimeout(skip, Math.max(0, next.expiresAt - Date.now()));
      });
    });
    observer.observe(anchor.current);
    window.addEventListener("pagehide", skip);
    document.addEventListener("visibilitychange", skip);
    return () => {
      active = false;
      observer.disconnect();
      reserved?.release();
      window.clearTimeout(expiry);
      window.removeEventListener("pagehide", skip);
      document.removeEventListener("visibilitychange", skip);
    };
  }, [anchor, blocked, consumeHintAttempt, createdCardCount, isBusy, reserve]);

  function confirmVisible(): boolean {
    if (claim === null) return false;
    if (confirmed.current) return true;
    confirmed.current = confirmHint(claim, createdCardCount);
    if (!confirmed.current) {
      claim.release();
      setClaim(null);
    }
    return confirmed.current;
  }

  useEffect(() => {
    if (button.current === null || claim === null) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || entry.intersectionRatio <= 0 || !entry.target.isConnected) return;
      if (confirmVisible()) observer.disconnect();
    });
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [claim, confirmHint, createdCardCount]);

  if (claim === null || allowance === null || (blocked && !confirmed.current)) return null;
  return (
    <ChatResultHintButton button={button} allowance={allowance} onClick={() => {
      if (isBusy() || !confirmVisible()) return;
      const { presentationId, contentVersion } = claim.presentation;
      if (canCollectPaywallAnalytics()) {
        track({ name: "paywall_hint_tapped", screen: "ai", entryPoint: "chat_result", presentationId, contentVersion });
      }
      if (present?.({ reason: "offer", entryPoint: "chat_result", presentation: claim.presentation }) === "presented") {
        anchor.current?.focus({ preventScroll: true });
        setClaim(null);
      }
    }} />
  );
}

export function ChatResultHintButton({ button, allowance, onClick }: Readonly<{
  button?: RefObject<HTMLButtonElement | null>;
  allowance: number;
  onClick: () => void;
}>): ReactElement {
  const { messages, formatPluralMessage } = useI18n();
  return (
    <button ref={button} className="ghost-btn" type="button" data-testid="chat-result-premium" onClick={onClick}>
      {formatPluralMessage(allowance, messages.paywall.premiumMessages)}
    </button>
  );
}

export function ChatCardResult({ isRequestingPermission }: Readonly<{ isRequestingPermission: boolean }>): ReactElement | null {
  const context = useContext(ChatCardResultContext);
  const result = context?.result;
  const review = useContext(ChatReviewContext);
  const { activeWorkspace, session, isSessionVerified } = useAppData();
  const { currentSessionId, messages, runState, isHistoryLoaded } = useChatSession();
  const { setIsOpen } = useChatLayout();
  const paywall = useReviewPaywallPresenter();
  const workspacePath = useWorkspacePath();
  const location = useLocation();
  const navigate = useNavigate();
  const anchor = useRef<HTMLButtonElement>(null);
  const last = messages.at(-1);
  if (review === null || context === null || result == null || !isSessionVerified || session?.userId !== result.userId
    || (session.canonicalAccountId ?? session.userId) !== result.accountId || activeWorkspace?.workspaceId !== result.workspaceId
    || currentSessionId !== result.sessionId || !isHistoryLoaded || runState !== "idle"
    || last?.role !== "assistant" || last.itemId !== result.assistantItemId || last.isError || last.isStopped) return null;

  const startReview = (): void => {
    track({ name: "chat_review_requested", screen: "ai" });
    const path = workspacePath(reviewRoute);
    setIsOpen(false);
    review.start();
    if (location.pathname !== path) navigate(path);
  };

  return (
    <ChatCardResultView anchor={anchor} createdCardCount={result.createdCardCount} startReview={startReview}>
      {paywall === null ? null : (
        <ChatResultHint key={result.runId} anchor={anchor} createdCardCount={result.createdCardCount}
          consumeHintAttempt={context.consumeHintAttempt} isRequestingPermission={isRequestingPermission} paywall={paywall} />
      )}
    </ChatCardResultView>
  );
}

export function ChatCardResultView({ anchor, createdCardCount, startReview, children }: Readonly<{
  anchor?: RefObject<HTMLButtonElement | null>;
  createdCardCount: number;
  startReview: () => void;
  children: ReactNode;
}>): ReactElement {
  const { t, messages, formatPluralMessage } = useI18n();
  return (
    <section className="chat-msg chat-msg-assistant" data-testid="chat-card-result">
      <p role="status">{formatPluralMessage(createdCardCount, messages.chatPanel.cardsReady)}</p>
      <div className="screen-actions">
        <button ref={anchor} className="primary-btn" type="button" data-testid="chat-result-review" onClick={startReview}>{t("chatPanel.startReview")}</button>
        {children}
      </div>
    </section>
  );
}
