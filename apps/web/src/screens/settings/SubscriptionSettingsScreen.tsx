import { useEffect, useRef, type ReactElement } from "react";
import { Link, useSearchParams } from "react-router";
import { useAppData } from "../../appData";
import { isHeldAiUsageCurrent } from "../../chat/shared/chatAiLimitPolicy";
import { useI18n } from "../../i18n";
import { useEntitlementSnapshot } from "../../premium/entitlementStore";
import { usePremiumUsage } from "../../premium/PremiumOffer";
import { usePremiumPresenter } from "../../premium/PremiumProvider";
import { StripeBillingFeedback } from "../../premium/StripeBillingFeedback";
import { clearStripeEntryParams, readPaywallReturn, readPremiumReturnContinuation } from "../../premium/stripeIntent";
import { canOfferPremium } from "../../premium/styleSettings";
import { StripeLegal, StripeSubscriptions } from "../../premium/StripeSubscriptions";
import { useStripeBilling } from "../../premium/useStripeBilling";
import { settingsOwnOpenAIKeyRoute } from "../../routes";
import { useWorkspacePath } from "../../useWorkspacePath";
import { SettingsGroup, SettingsShell } from "./SettingsShared";

export function SubscriptionSettingsScreen(): ReactElement {
  const { session, isSessionVerified } = useAppData();
  const userId = session?.userId ?? null;
  const billing = useStripeBilling();
  const loadedRef = useRef(false);
  useEffect(() => {
    if (loadedRef.current || billing.busy || !isSessionVerified || session?.profile.email === null) return;
    loadedRef.current = true;
    if (billing.details === null && billing.error === null) void billing.refresh();
  }, [billing.busy, billing.details, billing.error, billing.refresh, isSessionVerified, session?.profile.email]);
  const snapshot = useEntitlementSnapshot(userId);
  const presentPremium = usePremiumPresenter();
  const { t, formatDate, formatNumber, messages, formatCount } = useI18n();
  const workspacePath = useWorkspacePath();
  const { usage, accountChanged, matchesEntitlement, refreshUsage } = usePremiumUsage(session?.profile.email == null ? null : session, snapshot);
  const canUseBilling = isSessionVerified && session?.profile.email != null && usage !== undefined && !accountChanged;
  const currentUsage = usage != null && isHeldAiUsageCurrent(usage) ? usage : null;
  const remaining = matchesEntitlement ? currentUsage?.usage.remainingMessages ?? null : null;
  const entitlement = snapshot ?? currentUsage?.entitlement ?? null;
  const [searchParams, setSearchParams] = useSearchParams();
  const handledReturnRef = useRef<string | null>(null);
  const showOffer = canUseBilling && canOfferPremium(snapshot) && canOfferPremium(currentUsage?.entitlement ?? snapshot)
    && currentUsage?.premiumAiMonthlyMessages !== null;
  useEffect(() => {
    if (searchParams.get("premium") !== "offer" || entitlement === null || !canUseBilling || presentPremium === null) return;
    const returnKey = `${userId}:${searchParams.toString()}`;
    if (handledReturnRef.current === returnKey) return;
    const presentation = readPaywallReturn(searchParams);
    const result = presentPremium({ reason: "offer", entryPoint: presentation?.entryPoint ?? "guest_return", presentation, continuation: readPremiumReturnContinuation(searchParams) });
    if (result === "unavailable") return;
    handledReturnRef.current = returnKey;
    setSearchParams(clearStripeEntryParams(searchParams), { replace: true });
  }, [canUseBilling, entitlement, presentPremium, searchParams, setSearchParams, userId]);

  return (
    <SettingsShell title={t("premium.subscription")} subtitle={t("premium.subscriptionDescription")} activeTab="account">
      <SettingsGroup>
        <article className="content-card content-card-section" data-testid="subscription-status">
          {accountChanged ? <p className="error-banner" role="alert">{t("stripe.subscription.accountChanged")}</p>
            : entitlement === null ? <p className="subtitle">{t("premium.unknown")}</p> : (
            <>
              <h2 className="panel-subtitle">{entitlement.tier === "styles" ? t("paywall.stylesPurchased") : entitlement.tierDisplayName}</h2>
              {entitlement.ownsStyles && entitlement.tier !== "styles" ? <p className="subtitle">{t("paywall.stylesPurchased")}</p> : null}
              <p className="subtitle">
                {entitlement.status === "none" ? t("premium.statusNone")
                  : entitlement.status === "in_grace" ? t("premium.grace") : t("common.active")}
              </p>
              {entitlement.isTrial ? <p className="subtitle">{t("premium.trial")}</p> : null}
              {entitlement.status === "none" ? null : entitlement.until !== null ? (
                <p className="subtitle">
                  {t(entitlement.willRenew && entitlement.status === "active" ? "premium.renews" : "premium.until", {
                    date: formatDate(entitlement.until, { dateStyle: "long" }),
                  })}
                </p>
              ) : entitlement.status === "active" ? <p className="subtitle">{t("premium.noExpiry")}</p> : null}
              {entitlement.limits.aiMonthlyMessages !== null ? (
                <p className="subtitle">
                  {t("premium.monthlyMessages", { count: formatNumber(entitlement.limits.aiMonthlyMessages) })}
                </p>
              ) : null}
            </>
          )}
          {remaining === null ? null : <p className="subtitle">{t("chatPanel.aiUsage.remaining", {
            count: formatCount(remaining, messages.chatPanel.aiUsage.countLabels.aiMessage),
          })}</p>}
          <p className="subtitle">{t("stripe.offer.allowanceWindow")}</p>
        </article>
        {showOffer ? (
          <button type="button" className="ghost-btn" data-testid="subscription-offer" aria-haspopup="dialog"
            disabled={presentPremium === null || billing.busy}
            onClick={() => presentPremium?.({ reason: "offer", entryPoint: "subscription_settings", product: "premium" })}>
            {t(entitlement?.tier === "styles" ? "paywall.moreAiMessages" : "premium.offer")}
          </button>
        ) : null}
        {canUseBilling ? <StripeSubscriptions entitlement={entitlement} /> : null}
        <StripeBillingFeedback recoveryEntryPoint="subscription_settings" allowPurchase={showOffer} allowStyles={entitlement?.ownsStyles !== true && entitlement?.tier !== "styles"} />
        <p className="subtitle">{t("stripe.checkout.restoreAccess")}</p>
        <button type="button" className="ghost-btn" data-testid="subscription-refresh" disabled={billing.busy || !isSessionVerified}
          onClick={() => { refreshUsage(); billing.regional.retry(); void billing.refresh(); }}>{t("stripe.subscription.refresh")}</button>
        <div className="content-card content-card-section">
          <p className="subtitle">{t("stripe.ownKey.explanation")}</p>
          <Link className="ghost-btn" to={workspacePath(settingsOwnOpenAIKeyRoute)} data-testid="subscription-own-key">{t("stripe.ownKey.action")}</Link>
        </div>
        <StripeLegal />
      </SettingsGroup>
    </SettingsShell>
  );
}
