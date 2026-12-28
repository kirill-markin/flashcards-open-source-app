import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { Link } from "react-router";
import { ApiContractError, ApiError, isAuthRedirectError, loadAiUsage } from "../api";
import { bindSessionIdentitySignal } from "../api/transport/transport";
import type { StripeProduct } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { formatBrowserGuestAiRefusal, getBrowserGuestAiAdmissionRefusal, isHeldAiUsageCurrent } from "../chat/shared/chatAiLimitPolicy";
import { useI18n } from "../i18n";
import { captureAppOperationError } from "../observability/appOperationObservation";
import { getPublicSiteHomeUrl } from "../publicSiteUrl";
import { chatRoute, settingsOwnOpenAIKeyRoute } from "../routes";
import type { AiUsageStatus, SessionInfo } from "../types";
import type { EntitlementSnapshot } from "../types/entitlement";
import { useWorkspacePath } from "../useWorkspacePath";
import { useAccountAccentColor } from "./accentColor";
import { accentForeground } from "./lightThemeAccent";
import { appOpenAnalytics } from "./reviewPaywall/appOpenAnalytics";
import type { PremiumRequest } from "./PremiumProvider";
import { OfferSignIn } from "./StripeBillingFeedback";
import { StripeOfferContent } from "./StripeOfferContent";
import { canOfferPremium } from "./styleSettings";
import { alreadyHasAccess, useStripeBilling } from "./useStripeBilling";

type PremiumOfferProps = Readonly<{
  request: PremiumRequest;
  entitlement: EntitlementSnapshot | null;
  onOpened: (() => void) | null;
  beforeOpen: () => boolean;
  onVisible: () => void;
  onDismiss: () => void;
  onContinueFree: () => void;
}>;

function useUsageRefresh(reset: string | undefined, refresh: (() => void) | null): void {
  useEffect(() => {
    if (refresh === null) return;
    const whenVisible = (): void => {
      if (document.visibilityState === "visible") refresh();
    };
    let timer: number | undefined;
    function schedule(): void {
      if (reset === undefined) return;
      const remaining = Date.parse(reset) - Date.now();
      if (remaining > 0) timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      else whenVisible();
    }
    if (reset !== undefined && Date.parse(reset) > Date.now()) schedule();
    document.addEventListener("visibilitychange", whenVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", whenVisible);
    };
  }, [reset, refresh]);
}

function usageEntitlementKey(value: EntitlementSnapshot | null): string | null {
  if (value === null) return null;
  return JSON.stringify([value.tier, value.tierRank, value.ownsStyles, value.hasPremiumAi, value.status,
    value.until, value.isTrial, value.willRenew, value.limits.aiMonthlyMessages, value.limits.aiMonthlyWeightedTokens]);
}

export function usePremiumUsage(session: SessionInfo | null, entitlement: EntitlementSnapshot | null): Readonly<{
  usage: AiUsageStatus | null | undefined;
  accountChanged: boolean;
  matchesEntitlement: boolean;
  refreshUsage: () => void;
  revision: number;
}> {
  const { activeWorkspace, isSessionVerified, cloudSettings } = useAppData();
  const userId = session?.userId;
  const canonicalAccountId = session?.canonicalAccountId ?? userId;
  const guest = session?.profile.email === null;
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const { accountChanged, beginAccountCheck } = useStripeBilling();
  const [revision, setRevision] = useState(0);
  const refreshUsage = useCallback(() => setRevision((value) => value + 1), []);
  const access = usageEntitlementKey(entitlement);
  // A new request immediately hides the previous allowance, even when both tiers have the same limit.
  const request = useMemo(() => !isSessionVerified || userId === undefined || canonicalAccountId === undefined
    ? null : { userId, canonicalAccountId },
  [isSessionVerified, userId, canonicalAccountId, guest, workspaceId, access, revision]);
  const [result, setResult] = useState<Readonly<{ request: NonNullable<typeof request>; usage: AiUsageStatus | null }> | null>(null);
  const usage = request === null ? null : result?.request !== request ? undefined : accountChanged ? null : result.usage;

  useEffect(() => {
    if (request === null) return;
    const accountCheck = beginAccountCheck(request);
    const controller = new AbortController();
    const binding = bindSessionIdentitySignal(controller.signal);
    const invalidate = (): void => {
      accountCheck.invalidate();
      setResult({ request, usage: null });
    };
    if (binding.signal.aborted) {
      invalidate();
      binding.dispose();
      return;
    }
    binding.signal.addEventListener("abort", invalidate);
    void loadAiUsage({ ...request, signal: binding.signal }).then((next) => {
      if (binding.signal.aborted) return;
      if (next.accountKind !== (guest ? "guest" : "account")) return invalidate();
      accountCheck.confirm();
      setResult({ request, usage: next });
    }).catch((error: unknown) => {
      if (binding.signal.aborted) return;
      if ((error instanceof ApiError && (error.code === "ACCOUNT_SCOPE_CHANGED" || error.code === "SESSION_ACCOUNT_CHANGED"))
        || (error instanceof ApiContractError && error.fieldPath === "canonicalAccountId")) invalidate();
      else setResult({ request, usage: null });
      if (!isAuthRedirectError(error)) captureAppOperationError(error, {
        feature: "chat", operation: "ai_usage_load", userId: request.userId,
        workspaceId, installationId: cloudSettings?.installationId ?? null, entityId: null,
      });
    });
    return () => {
      binding.signal.removeEventListener("abort", invalidate);
      controller.abort();
      binding.dispose();
    };
  }, [request]);
  useUsageRefresh(usage?.browserGuestAiTrial?.sharedResetsAt ?? usage?.usage.monthEndsAt, request === null ? null : refreshUsage);
  const matchesEntitlement = access === null || usage?.entitlement === undefined || usageEntitlementKey(usage.entitlement) === access;
  return { usage, accountChanged, matchesEntitlement, refreshUsage, revision };
}

function AiOffer({ request, entitlement, heading, onDismiss }: Pick<PremiumOfferProps, "request" | "entitlement" | "onDismiss">
  & Readonly<{ heading: ReactElement }>): ReactElement {
  const { t, formatDate, formatNumber, formatCount, messages, locale } = useI18n();
  const { session, activeWorkspace, isSessionVerified } = useAppData();
  const workspacePath = useWorkspacePath();
  const billing = useStripeBilling();
  const isPreview = request.reason !== "feature" && request.isTestPreview === true;
  const guest = !isPreview && session?.profile.email === null;
  const { usage: loaded, accountChanged, refreshUsage, revision } = usePremiumUsage(isPreview ? null : session, entitlement);
  const usage = isPreview && request.reason === "ai-limit" ? request.aiUsage : loaded;
  const current = usage?.accountKind === (guest ? "guest" : "account") && isHeldAiUsageCurrent(usage)
    && (usage.browserGuestAiTrial == null || Date.parse(usage.browserGuestAiTrial.sharedResetsAt) > Date.now()) ? usage : null;
  const access = current?.entitlement ?? (isPreview ? entitlement : null);
  const loading = usage === undefined && isSessionVerified && !isPreview;
  const allowance = current?.usage;
  const remaining = allowance?.remainingMessages;
  const trial = current?.browserGuestAiTrial;
  const refusal = getBrowserGuestAiAdmissionRefusal(current, current?.browserGuestCapabilities ?? session?.browserGuestCapabilities ?? null, "chat");
  const premiumLimit = current?.premiumAiMonthlyMessages === undefined ? billing.offer?.premiumAiMonthlyMessages : current.premiumAiMonthlyMessages;
  const canUpgrade = canOfferPremium(access) && canOfferPremium(entitlement) && !guest && remaining != null && premiumLimit !== null
    && (remaining === 0 || request.entryPoint === "ai_low_balance" || (request.reason === "offer" && request.restoredIntent != null))
    && (premiumLimit == null || allowance?.usedMessages === undefined || allowance.usedMessages < premiumLimit);
  const canSignIn = guest && current !== null && (current.standaloneGuestChatBudget === undefined
    || current.standaloneGuestChatCanSignIn === true);

  const usageSummary = (
    <div className="premium-usage" role="status" data-testid="premium-ai-usage">
      {current === null ? isPreview ? null : <>
        <p>{t(accountChanged ? "stripe.subscription.accountChanged" : loading ? "common.loading" : "stripe.subscription.unknown")}</p>
        {!loading || revision > 0 ? <button type="button" className="ghost-btn" disabled={!isSessionVerified}
          aria-disabled={loading} onClick={() => { if (!loading) refreshUsage(); }}
          data-testid="premium-usage-retry">{t("common.retry")}</button> : null}
      </> : guest && current.standaloneGuestChatBudget === undefined ? <>
        {refusal !== null ? <p>{formatBrowserGuestAiRefusal(refusal, t)}</p> : null}
        {trial?.enabled ? <>
          {!trial.chat.sharedAvailable ? <p>{t("paywall.sharedReset", { date: formatDate(trial.sharedResetsAt, {
            year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
          }) })}</p> : null}
          <p><strong>{t("paywall.guestTrial")}</strong> · {t("paywall.messageUsage", {
            used: formatNumber(trial.chat.lifetimeLimit - trial.chat.lifetimeRemaining), remaining: formatNumber(trial.chat.lifetimeRemaining),
          })}</p>
        </> : null}
      </> : allowance !== undefined && remaining != null ? <>
        <strong>{allowance.usedMessages === undefined
          ? t("chatPanel.aiUsage.remaining", { count: formatCount(remaining, messages.chatPanel.aiUsage.countLabels.aiMessage) })
          : t("paywall.messageUsage", { used: formatNumber(allowance.usedMessages), remaining: formatNumber(remaining) })}</strong>
        {allowance.usedMessages !== undefined && allowance.usedMessages + remaining > 0 ? (
          <span className="premium-meter" aria-hidden="true">
            <span style={{ inlineSize: `${100 * allowance.usedMessages / (allowance.usedMessages + remaining)}%` }} />
          </span>
        ) : null}
        <p>{t("stripe.limit.paidExplanation", { date: formatDate(allowance.monthEndsAt, {
          year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short",
        }) })}</p>
      </> : null}
      {access !== null && alreadyHasAccess(access, "premium") && current?.premiumAiMonthlyMessages !== null ? (
        <p>{access.tierDisplayName} · {t(access.status === "in_grace" ? "premium.grace"
          : access.isTrial ? "premium.trial" : "common.active")}</p>
      ) : !guest && current !== null && (access === null || (canOfferPremium(access) && !canOfferPremium(entitlement))) ? (
        <>
          <p>{t("premium.unknown")}</p>
          <button type="button" className="ghost-btn" disabled={billing.busy || !isSessionVerified}
            onClick={() => { refreshUsage(); void billing.refresh(); }}>{t("stripe.subscription.refresh")}</button>
        </>
      ) : null}
    </div>
  );
  const alternatives = (
    <div className="premium-key-context" inert={billing.busy && billing.status === "opening"}>
      <p className="subtitle">{t(guest ? "guest.ownKeySignIn" : "stripe.ownKey.explanation")}</p>
      {isPreview ? <button type="button" disabled className="ghost-btn" data-testid="premium-own-key">{t("stripe.ownKey.action")}</button>
        : !guest && activeWorkspace !== null ? <Link className="ghost-btn" to={workspacePath(settingsOwnOpenAIKeyRoute)}
        data-testid="premium-own-key" onClick={onDismiss}>{t("stripe.ownKey.action")}</Link> : null}
      <a className="ghost-btn" aria-disabled={isPreview || undefined} href={isPreview ? undefined : getPublicSiteHomeUrl(locale) + "mcp/"} target="_blank" rel="noreferrer"
        data-testid="premium-mcp" onClick={isPreview ? undefined : onDismiss}>{t("paywall.externalAi")}</a>
      <button type="button" className="ghost-btn" data-testid="premium-back-to-draft" onClick={onDismiss}>{t("paywall.backToDraft")}</button>
    </div>
  );
  if (canUpgrade) return <StripeOfferContent request={request} product="premium" onDismiss={onDismiss}
    heading={heading} chat={{ usage: usageSummary, alternatives }} refreshUsage={refreshUsage} />;
  return <>
    {heading}
    {usageSummary}
    {canSignIn && !isPreview ? <OfferSignIn label={t("paywall.signInAndContinue")} returnPath={chatRoute} onDismiss={onDismiss} /> : null}
    {alternatives}
  </>;
}

export function PremiumOffer(props: PremiumOfferProps): ReactElement {
  const { request, entitlement, onDismiss } = props;
  const { t, direction } = useI18n();
  const { isSessionVerified } = useAppData();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement | null>(null);
  const [selected, setSelected] = useState<StripeProduct>(request.product ?? "premium");
  const billing = useStripeBilling();
  const preview = request.reason !== "feature" && request.isTestPreview === true;
  const opening = !preview && billing.busy && billing.status === "opening";
  const ai = request.reason === "ai-limit" || request.entryPoint === "ai_limit" || request.entryPoint === "ai_low_balance";
  const ownsStyles = entitlement?.ownsStyles === true || entitlement?.tier === "styles";
  const product = ownsStyles ? "premium" : selected;
  function switchProduct(next: StripeProduct): void {
    setSelected(next);
    if (dialogRef.current !== null) dialogRef.current.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }
  const { channels, hoverChannels } = useAccountAccentColor();
  const colors = {
    "--purchase-text": accentForeground(channels, "automatic").color,
    "--purchase-hover-text": accentForeground(hoverChannels, "automatic").color,
  } as CSSProperties;
  const title = ai ? "paywall.continueChatHeading" : ownsStyles ? "paywall.moreAiMessages"
    : product === "styles" ? request.preview == null ? "paywall.lifetimeStyles" : "stylePreview.keep"
      : request.entryPoint === "chat_result" ? "paywall.nextLectureHeading" : "paywall.notesHeading";

  // AppOpenPaywall cancels an interrupted launch in its passive cleanup before this effect runs.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null || !props.beforeOpen()) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    // The launch check treats any aria-modal element as a competing prompt.
    dialog.setAttribute("aria-modal", "true");
    try {
      dialog.showModal();
      props.onVisible();
    } catch (error) {
      if (request.reason === "offer" && request.appOpenClaim !== undefined) appOpenAnalytics.finish("presentation");
      throw error;
    }
    document.body.style.overflow = "hidden";
    return (): void => {
      dialog.close();
      dialog.removeAttribute("aria-modal");
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  // At the Premium limit the chat dialog only offers alternatives to upgrading.
  const onOpened = ai && !canOfferPremium(entitlement) ? null : props.onOpened;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null || onOpened === null) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!active || !entry.isIntersecting || entry.intersectionRatio <= 0
        || document.visibilityState !== "visible" || !dialog.open || !dialog.isConnected
        || dialog.closest('[hidden], [inert], [aria-hidden="true"]') !== null
        || dialog.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return;
      const { left, top, width, height } = entry.intersectionRect;
      if (document.elementFromPoint(left + width / 2, top + height / 2)?.closest("dialog") !== dialog) return;
      stop();
      onOpened();
    });
    const observe = (): void => {
      observer.disconnect();
      if (document.visibilityState === "visible") observer.observe(dialog);
    };
    const stop = (): void => {
      active = false;
      observer.disconnect();
      document.removeEventListener("visibilitychange", observe);
      dialog.removeEventListener("focusin", observe);
    };
    observe();
    document.addEventListener("visibilitychange", observe);
    dialog.addEventListener("focusin", observe);
    return stop;
  }, [onOpened]);

  const headline = <h2 ref={heading} id={titleId} tabIndex={-1} className="title premium-heading">{t(title)}</h2>;
  return <dialog ref={dialogRef} className="panel premium-dialog premium-paywall" dir={direction} style={colors}
    aria-labelledby={titleId} data-testid="premium-dialog"
    onCancel={(event) => { event.preventDefault(); if (!opening) onDismiss(); }}>
    <header className="premium-header">
      <button type="button" className="ghost-btn premium-close" aria-label={t("premium.close")} data-testid="premium-close"
        disabled={opening} onClick={onDismiss}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      </button>
      <strong>{t(ai ? "chatPanel.providerTitle" : product === "styles" ? "stripe.product.accentFeature" : "stripe.product.name")}</strong>
      <button type="button" className="ghost-btn premium-continue" data-testid="premium-continue-free" disabled={opening}
        onClick={ai ? onDismiss : props.onContinueFree}>{t(ai ? "paywall.backToDraft" : "paywall.continueFree")}</button>
    </header>
    {ai ? <AiOffer {...props} heading={headline} />
      : !preview && billing.accountChanged ? <>{headline}<p role="alert">{t("stripe.subscription.accountChanged")}</p></>
      : preview || canOfferPremium(entitlement) ? <StripeOfferContent request={request} product={product} heading={headline}
          onSwitch={ownsStyles ? undefined : switchProduct} onDismiss={onDismiss} />
        : <>
          {headline}
          <p role="status">{entitlement?.tierDisplayName ?? t("premium.unknown")}</p>
          <button type="button" className="ghost-btn" disabled={billing.busy || !isSessionVerified}
            onClick={() => void billing.refresh()}>{t("stripe.subscription.refresh")}</button>
        </>}
  </dialog>;
}
