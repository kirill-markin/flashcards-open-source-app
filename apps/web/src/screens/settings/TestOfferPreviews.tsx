import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { ChatCardResultView, ChatResultHintButton } from "../../chat/ChatPanel/ChatCardResult";
import { ChatUsageNotice, GuestChatRefusal } from "../../chat/ChatPanel/ChatUsageNotice";
import { useI18n } from "../../i18n";
import { PremiumOffer } from "../../premium/PremiumOffer";
import { useReviewPaywallPresenter, type PremiumRequest } from "../../premium/PremiumProvider";
import { ExampleCard } from "../../premium/StripeOfferContent";
import { StripeSubscriptions, SubscriptionStatus } from "../../premium/StripeSubscriptions";
import { previewDurationMs, type StylePreview } from "../../premium/stylePreview";
import { StripeBillingContext } from "../../premium/useStripeBilling";
import { TestGroup } from "./TestGroup";
import { SettingsActionCard } from "./SettingsShared";
import { StylePreviewView, useFormattedPreviewTime } from "./StylePreviewControls";
import { createTestOfferState, type TestScenario } from "./TestOfferState";

export function TestOfferPreviews(): ReactElement {
  const { t } = useI18n();
  const [selected, setSelected] = useState<TestScenario | null>(null);
  const setTestOfferPreviewOpen = useReviewPaywallPresenter()?.setTestOfferPreviewOpen;
  useEffect(() => {
    if (selected === null) return;
    return () => setTestOfferPreviewOpen?.(false);
  }, [selected, setTestOfferPreviewOpen]);

  function openScenario(scenario: TestScenario): void {
    setTestOfferPreviewOpen?.(true);
    setSelected(scenario);
  }

  const premium = t("stripe.product.name");
  const groups = [
    { id: "ai-chat", title: t("chatPanel.providerTitle"), scenarios: [
      ["one-left", t("chatPanel.aiUsage.oneLeft")],
      ["guest-limit", `${t("guest.title")} · ${t("premium.limitTitle")}`],
      ["free-limit", `${t("settingsTest.signedInFree")} · ${t("premium.limitTitle")}`],
      ["premium-limit", `${premium} · ${t("premium.limitTitle")}`],
      ["cards-created", `${t("settingsTest.cardsCreated")} · ${premium}`],
    ] },
    { id: "premium", title: premium, scenarios: [
      ["annual-trial", `${t("paywall.annual")} · ${t("premium.freeTrial")}`],
      ["annual-no-trial", `${t("paywall.annual")} · ${t("settingsTest.withoutTrial")}`],
      ["annual-unavailable", `${t("paywall.annual")} · ${t("common.unavailable")}`],
      ["monthly-unavailable", `${t("paywall.monthly")} · ${t("common.unavailable")}`],
      ["trial", `${t("paywall.monthly")} · ${t("premium.freeTrial")}`],
      ["no-trial", `${t("paywall.monthly")} · ${t("settingsTest.withoutTrial")}`],
      ["styles-owner", `${t("paywall.stylesPurchased")} · ${t("premium.upgrade")}`],
      ["annual-subscription", `${t("stripe.subscription.annualPlan")} · ${t("common.active")}`],
      ["subscription", `${t("paywall.monthly")} · ${t("common.active")}`],
    ] },
    { id: "styles", title: t("settingsHome.groups.style"), scenarios: [
      ["active-preview", t("settingsTest.activePreview")],
      ["expired-preview", t("settingsTest.expiredPreview")],
      ["buy-styles", t("paywall.lifetimeStyles")],
    ] },
  ] satisfies Array<{ id: string; title: string; scenarios: Array<[TestScenario, string]> }>;

  return <>
    {groups.map(({ id, title, scenarios }) => (
      <TestGroup key={id} id={id} title={title}>
        {scenarios.map(([scenario, label]) => (
          <SettingsActionCard key={scenario} title={label} description={null} value={null}
            testId={`test-settings-preview-${scenario}`} onClick={() => openScenario(scenario)} />
        ))}
      </TestGroup>
    ))}
    {selected === null ? null : <TestScenarioPreview scenario={selected} onClose={() => setSelected(null)} />}
  </>;
}

function TestDialog({ title, children, onClose }: Readonly<{
  title: string;
  children: ReactNode;
  onClose: () => void;
}>): ReactElement {
  const { t, direction } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if (modal === null) return;
    const trigger = document.activeElement;
    modal.showModal();
    return () => {
      modal.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={dialog} className="panel premium-dialog" dir={direction} aria-modal="true"
      aria-label={title} data-testid="test-scenario-dialog" onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header className="premium-header settings-test-header">
        <h2 className="panel-subtitle">{title}</h2>
        <button type="button" className="ghost-btn" data-testid="test-scenario-close" onClick={onClose}>{t("premium.close")}</button>
      </header>
      {children}
    </dialog>
  );
}

function TestStylePreview({ preview, onKeep, onClose }: Readonly<{
  preview: StylePreview;
  onKeep: () => void;
  onClose: () => void;
}>): ReactElement {
  const { t } = useI18n();
  const { expiresAt, changes } = preview;
  const [now, setNow] = useState(Date.now);
  const seconds = expiresAt === null ? 0 : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const active = seconds > 0;
  const time = useFormattedPreviewTime(seconds);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return <>
    <ExampleCard changes={active ? changes : {}} isTestPreview />
    <StylePreviewView changes={changes} timer={active ? <>{t("stylePreview.timer", { time })}</> : null}
      disabled={false} onKeep={onKeep} onReset={onClose} />
  </>;
}

function TestScenarioPreview({ scenario, onClose }: Readonly<{
  scenario: TestScenario;
  onClose: () => void;
}>): ReactElement {
  const { t } = useI18n();
  const [now] = useState(() => new Date());
  const [{ usage, entitlement, premiumAllowance, billing }] = useState(() => createTestOfferState(scenario, now));
  const [period, selectPeriod] = useState(billing.period);
  const [showOffer, setShowOffer] = useState(scenario === "premium-limit" || scenario === "free-limit");
  const openOffer = (): void => setShowOffer(true);
  const preview: StylePreview = {
    previewId: "test-styles", expiresAt: scenario === "active-preview" ? now.getTime() + previewDurationMs : null,
    changes: { theme: "light", accent_color: "#4D8DFF" },
  };

  function offer(request: Exclude<PremiumRequest, { reason: "feature" }>, dismiss: () => void): ReactElement {
    return <PremiumOffer request={{ ...request, isTestPreview: true }} entitlement={entitlement} onOpened={null}
      beforeOpen={() => true} onVisible={() => {}} onDismiss={dismiss} onContinueFree={dismiss} />;
  }

  function content(): ReactElement {
    const chat = t("chatPanel.providerTitle");
    const dismissOffer = (): void => setShowOffer(false);
    switch (scenario) {
      case "guest-limit":
        return (
          <TestDialog title={chat} onClose={onClose}>
            <GuestChatRefusal refusal={{ feature: "chat", scope: "guest", resetsAt: null }} filesBlocked={false} onPreviewSignIn={onClose} />
          </TestDialog>
        );
      case "one-left":
      case "free-limit":
      case "premium-limit":
        return <>
          <TestDialog title={chat} onClose={onClose}>
            <ChatUsageNotice aiUsage={usage} monthlyLimit={scenario !== "one-left"} oneLeft={scenario === "one-left"}
              balanceLabel={null} blocker={null} offerTab={null} disabled={false} isTestPreview
              openOffer={scenario === "premium-limit" ? null : openOffer} />
          </TestDialog>
          {showOffer ? offer({ reason: "ai-limit", aiUsage: usage,
            entryPoint: scenario === "one-left" ? "ai_low_balance" : "ai_limit" }, dismissOffer) : null}
        </>;
      case "cards-created":
        return <>
          <TestDialog title={chat} onClose={onClose}>
            <ChatCardResultView createdCardCount={5} startReview={onClose}>
              <ChatResultHintButton allowance={premiumAllowance} onClick={openOffer} />
            </ChatCardResultView>
          </TestDialog>
          {showOffer ? offer({ reason: "offer", entryPoint: "chat_result" }, dismissOffer) : null}
        </>;
      case "annual-trial":
      case "annual-no-trial":
      case "annual-unavailable":
      case "monthly-unavailable":
      case "trial":
      case "no-trial":
      case "styles-owner":
      case "buy-styles":
        return offer({ reason: "offer", entryPoint: "subscription_settings",
          product: scenario === "buy-styles" ? "styles" : "premium" }, onClose);
      case "annual-subscription":
      case "subscription":
        return (
          <TestDialog title={t("premium.subscription")} onClose={onClose}>
            <SubscriptionStatus entitlement={entitlement} accountChanged={false} remaining={usage.usage.remainingMessages} />
            <StripeSubscriptions entitlement={entitlement} isTestPreview />
          </TestDialog>
        );
      case "active-preview":
      case "expired-preview":
        return <>
          <TestDialog title={t("settingsHome.groups.style")} onClose={onClose}>
            <TestStylePreview preview={preview} onKeep={openOffer} onClose={onClose} />
          </TestDialog>
          {showOffer ? offer({ reason: "offer", entryPoint: "theme", product: "styles", preview }, dismissOffer) : null}
        </>;
    }
  }

  return <StripeBillingContext.Provider value={{ ...billing, period, selectPeriod }}>{content()}</StripeBillingContext.Provider>;
}
