import { useEffect, useImperativeHandle, useRef, type ReactElement } from "react";
import { useSearchParams } from "react-router";
import { ApiError } from "../api";
import { useAppData } from "../appData";
import { buildPresentationMessages } from "../appError/AppErrorContext";
import { buildAppErrorPresentation } from "../appError/appErrorPresentation";
import { hasChatDraftContent } from "../chat/composer/chatComposerState";
import { useChatDraft } from "../chat/composer/drafts/ChatDraftContext";
import { areChatDraftContentsEqual, loadChatDraftWorkspaceState, readStoredChatDraftForSession } from "../chat/composer/drafts/chatDraftStorage";
import { persistCheckoutChatTransfer } from "../chat/handoff/catalogChatHandoff";
import { useI18n } from "../i18n";
import { useEntitlementSnapshot } from "./entitlementStore";
import { usePremiumPresenter } from "./PremiumProvider";
import { readPricingCountry } from "./regionalCountry";
import { clearStripeEntryParams, type StripeIntent } from "./stripeIntent";
import { readFrozenStylePreview } from "./stylePreview";
import { alreadyHasAccess, useStripeBilling } from "./useStripeBilling";

// Billing wraps the chat controller. Read the current composer from inside its draft provider.
export function StripeGuestDraft(): null {
  const { t } = useI18n();
  const { prepareGuestDraft } = useStripeBilling();
  const { readActiveDraft, markActiveDraftForCatalogTransfer } = useChatDraft();
  useImperativeHandle(prepareGuestDraft, () => (userId, workspaceId) => {
    const draft = readActiveDraft();
    if (!hasChatDraftContent(draft.inputText, draft.pendingAttachments)) return undefined;
    if (draft.pendingAttachments.some((item) => item.type === "binary")) throw new Error(t("chatPanel.attachmentsStayHere"));
    const draftId = draft.workspaceId === workspaceId ? markActiveDraftForCatalogTransfer() : null;
    const stored = readStoredChatDraftForSession(loadChatDraftWorkspaceState(workspaceId), draft.sessionId);
    if (draftId === null || stored?.catalogHandoffId !== draftId || stored.updatedAt !== draft.updatedAt
      || !areChatDraftContentsEqual(stored, draft)) throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
    const transfer = { draftId, sourceWorkspaceId: workspaceId, destinationWorkspaceId: null };
    if (!persistCheckoutChatTransfer(userId, transfer)) throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
    return transfer;
  });
  return null;
}

export function StripeCheckoutEntry(props: Readonly<{ children: ReactElement }>): ReactElement {
  const { session, isSessionVerified } = useAppData();
  const { t } = useI18n();
  const entitlement = useEntitlementSnapshot(session?.userId ?? null);
  const [query, setQuery] = useSearchParams();
  const present = usePremiumPresenter();
  const billing = useStripeBilling();
  const handled = useRef<string | null>(null);
  const afterSignIn = query.get("premium") === "checkout";
  const styles = query.getAll("offer").length === 1 && query.get("offer") === "styles";
  useEffect(() => {
    if (!afterSignIn && !styles) {
      handled.current = null;
      return;
    }
    if (session === null || !isSessionVerified || entitlement === null || present === null) return;
    const linkedCountry = readPricingCountry(query);
    const ownsProduct = alreadyHasAccess(entitlement, styles ? "styles" : "premium");
    const entry = JSON.stringify([session.userId, query.toString(), ownsProduct]);
    if ((!afterSignIn && query.has("pricing_country")) || handled.current === entry
      || (!ownsProduct && linkedCountry !== null && linkedCountry !== billing.regional.country)) return;
    const show = (intent: StripeIntent | null): void => {
      handled.current = entry;
      present({ reason: "offer", product: intent?.product ?? (styles ? "styles" : "premium"),
        entryPoint: intent?.presentation?.entryPoint ?? (afterSignIn ? "guest_return" : "subscription_settings"),
        presentation: intent?.presentation ?? null, continuation: intent?.continuation ?? null, restoredIntent: intent,
        preview: intent?.captureId == null ? null : readFrozenStylePreview(session.userId, intent.captureId) });
    };
    const clearEntry = (): void => {
      handled.current = entry;
      setQuery(clearStripeEntryParams(query), { replace: true });
    };
    if (afterSignIn && session.profile.email !== null) {
      if (billing.busy || billing.error !== null) return;
      if (billing.details === null) {
        void billing.refresh();
        return;
      }
      void billing.continueAfterSignIn(query.get("premium_checkout_token"), show, clearEntry);
    } else {
      show(null);
      clearEntry();
    }
  }, [afterSignIn, billing, entitlement, isSessionVerified, present, query, session, setQuery, styles]);

  if (!afterSignIn && !styles) return props.children;
  return <>
    <StripeBillingFeedback />
    {billing.error !== null || entitlement === null ? <button type="button" className="ghost-btn"
      data-testid="stripe-sign-in-refresh" disabled={billing.busy || !isSessionVerified} onClick={() => void billing.refresh()}>
      {t("stripe.subscription.refresh")}
    </button> : null}
  </>;
}

export function StripeBillingFeedback(): ReactElement {
  const { t, formatNumber, locale } = useI18n();
  const { session, isSessionVerified } = useAppData();
  const billing = useStripeBilling();
  const selection = billing.selection;
  const styles = billing.offer?.styles;
  function formatPrice(price: NonNullable<StripeIntent["price"]>): string {
    const total = formatNumber(price.unitAmount / 100, { style: "currency", currency: price.currency.toUpperCase(), currencyDisplay: "code" });
    return `\u2068${total}\u2069`;
  }
  const price = styles?.price == null ? null : formatPrice(styles.price);
  const quote = billing.regional.quote;
  const hasPrice = billing.regional.country !== null && (billing.offer?.basePrice != null
    || (quote?.state === "offer" && quote.offer.basePrice !== null) || (selection?.product === "styles" && price !== null));
  useEffect(() => {
    if (selection === null || !hasPrice) return;
    selection.setPriceVisible(true);
    return () => selection.setPriceVisible(false);
  }, [hasPrice, selection]);
  const error = billing.error ?? billing.regional.error;
  const presentation = error === null ? null : buildAppErrorPresentation(error, buildPresentationMessages(t));
  const accountChanged = billing.error instanceof ApiError && ["STRIPE_IDENTITY_MISMATCH", "STRIPE_ACCOUNT_RETIRED", "SESSION_ACCOUNT_CHANGED"].includes(billing.error.code ?? "");
  return <div aria-live="polite" aria-busy={billing.busy} data-testid="stripe-feedback">
    {selection?.product === "styles" && billing.regional.country !== null ? <>
      {price !== null ? <>
        <p>{t("stripe.offer.stylesDisclosure")}</p>
        {session?.profile.email === null ? <p>{t("stripe.offer.guestExplanation")}</p> : null}
        <button type="button" className="primary-btn" data-testid="stripe-buy-styles"
          disabled={billing.busy || !isSessionVerified || !styles?.salesAvailable}
          onClick={() => void selection.choose("styles")}>{t("paywall.buyStyles", { price })}</button>
      </> : billing.offerPending ? null : <p>{t("common.unavailable")}</p>}
    </> : null}
    {billing.recoveries.map((recovery) => {
      const { intent, action, preview, country, price, trialEligible } = recovery;
      const amount = { price: formatPrice(price) };
      const styles = intent.product === "styles";
      const changes = preview?.changes;
      const attemptId = action.type === "resume" ? action.attempt.attemptId : action.type === "requote" ? action.attemptId : "";
      const original = action.type === "resume" ? action.attempt.offer
        : action.type === "requote" && billing.details !== null
          ? [...billing.details.pendingCheckouts, ...billing.details.pendingStylesCheckouts].find((item) => item.attemptId === attemptId)?.offer
          : undefined;
      return <div key={`${intent.intentId}:${action.type}:${attemptId}`} data-testid="stripe-recover-purchase">
        {original === undefined ? null : <p>{t(original.product === "styles" ? "stripe.checkout.originalStyles" : "stripe.checkout.originalOffer",
          { price: formatPrice(original.basePrice) })}</p>}
        {action.type === "requote" ? <p>{t("stripe.checkout.requote")}</p> : null}
        {country === null ? null : <p>{t("stripe.offer.pricesFor", { country: new Intl.DisplayNames([locale], { type: "region" }).of(country) ?? country })}</p>}
        {styles ? <p>{t("stripe.offer.stylesDisclosure")}</p> : <>
          <p>{t(trialEligible ? "stripe.offer.trialDisclosure" : "stripe.offer.chargeToday", amount)}</p>
          <p>{t("stripe.offer.renewalDisclosure")}</p>
        </>}
        {changes === undefined ? null : <ul>
          {changes.theme === undefined ? null : <li>{t("themeSettings.title")} · {t(`themeSettings.${changes.theme}`)}</li>}
          {changes.accent_color === undefined ? null : <li>{t("accentColorSettings.title")} · <bdi>{changes.accent_color}</bdi></li>}
          {changes.review_animations === undefined ? null : <li>{t("reviewAnimationsSettings.title")} · {t("common.off")}</li>}
          {changes.ai_chat_suggestions === undefined ? null : <li>{t("aiChatSuggestionsSettings.title")} · {t("common.off")}</li>}
        </ul>}
        <button type="button" className="primary-btn" data-testid="stripe-confirm-recovery"
          disabled={billing.busy || !isSessionVerified} onClick={() => void billing.confirmRecovery(recovery)}>
          {t(styles ? "paywall.buyStyles" : trialEligible ? "paywall.startTrial" : "paywall.subscribe", amount)}
        </button>
        <button type="button" className="ghost-btn" data-testid="stripe-cancel-recovery"
          disabled={billing.busy || !isSessionVerified} onClick={() => void billing.dismissCheckout(intent)}>{t("common.cancel")}</button>
      </div>;
    })}
    {billing.status === "idle" ? null : <p className="subtitle" role="status" data-testid="stripe-status">
      {billing.status === "loading" ? t("common.loading") : t(`stripe.checkout.${billing.status}`)}
    </p>}
    {presentation === null ? null : <>
      <p className="error-banner" role="alert" data-testid="stripe-error">
        {t(accountChanged ? "stripe.subscription.accountChanged" : "stripe.subscription.unknown")}
      </p>
      {billing.retryCheckout === null ? null : <button type="button" className="primary-btn" data-testid="stripe-retry-checkout"
        disabled={billing.busy || !isSessionVerified} onClick={() => void billing.retryCheckout?.run()}>{t("common.retry")}</button>}
      <details className="app-error-dialog-details" data-testid="stripe-error-details">
        <summary>{t("appError.technicalError.detailsToggle")}</summary>
        <pre>{presentation.technicalDetails}</pre>
      </details>
    </>}
  </div>;
}
