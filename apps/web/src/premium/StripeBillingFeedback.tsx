import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { useSearchParams } from "react-router";
import { ApiError } from "../api";
import { BrowserGuestSessionInvalidatedError } from "../api/transport/transport";
import { pricePeriod, readPremiumPeriod, type StripeProduct } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { buildPresentationMessages } from "../appError/AppErrorContext";
import { buildAppErrorPresentation } from "../appError/appErrorPresentation";
import { useChatDraft } from "../chat/composer/drafts/ChatDraftContext";
import { useI18n } from "../i18n";
import { GuestSignIn } from "../screens/settings/account/guest/GuestSignIn";
import { usePurchaseColors } from "./accentColor";
import { useEntitlementSnapshot } from "./entitlementStore";
import { usePremiumPresenter, useReviewPaywallPresenter } from "./PremiumProvider";
import { PreviewSelection } from "./PreviewSelection";
import { readPricingCountry } from "./regionalCountry";
import { clearStripeEntryParams, isSamePremiumContinuation, sameStripePrice, type StripeIntent } from "./stripeIntent";
import { readFrozenStylePreview, sameSelection, type StylePreview } from "./stylePreview";
import { canOfferPremium } from "./styleSettings";
import { isPeriodVerified, StripePeriods } from "./StripePeriods";
import { availablePrice, needsRequote, premiumPlan, premiumTermsChanged } from "./stripePlans";
import { formatStripePrice, StripeAmount, StripePriceTerms } from "./StripeSubscriptions";
import { alreadyHasAccess, useStripeBilling, type StripeBilling } from "./useStripeBilling";
import { useStripePriceVisibility } from "./useStripePriceVisibility";

// Billing wraps the chat controller. Read the current composer from inside its draft provider.
export function StripeGuestDraft(): null {
  const { t } = useI18n();
  const { session, setErrorMessage } = useAppData();
  const { prepareGuestDraft, canLeaveChat } = useStripeBilling();
  const { prepareGuestChatDraft, getDraftNavigationBlocker } = useChatDraft();
  useImperativeHandle(canLeaveChat, () => () => {
    const blocker = getDraftNavigationBlocker();
    if (blocker === null) return true;
    const fileMessage = session?.browserGuestCapabilities?.isGuest === true ? "chatPanel.guestAttachmentSignIn" : "chatPanel.attachmentsStayHere";
    setErrorMessage(t(blocker === "files" ? fileMessage : blocker === "dictation" ? "chatPanel.finishDictation" : "chatPanel.errors.draftSaveFailed"));
    return false;
  });
  useImperativeHandle(prepareGuestDraft, () => prepareGuestChatDraft);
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
  const linkedPeriod = readPremiumPeriod(query);
  const styles = query.getAll("offer").length === 1 && query.get("offer") === "styles";
  useEffect(() => {
    if (!afterSignIn && !styles && linkedPeriod === null) {
      handled.current = null;
      return;
    }
    if (billing.accountChanged || session === null || !isSessionVerified || entitlement === null || present === null) return;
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
      if (!styles && linkedPeriod !== null) billing.selectPeriod(linkedPeriod);
      show(null);
      clearEntry();
    }
  }, [afterSignIn, billing, entitlement, isSessionVerified, linkedPeriod, present, query, session, setQuery, styles]);

  if (billing.accountChanged || (!afterSignIn && !styles && linkedPeriod === null)) return props.children;
  return <>
    <StripeBillingFeedback recoveryEntryPoint={afterSignIn ? "guest_return" : "subscription_settings"} />
    {billing.error !== null || entitlement === null ? <button type="button" className="ghost-btn"
      data-testid="stripe-sign-in-refresh" disabled={billing.busy || !isSessionVerified} onClick={() => void billing.refresh()}>
      {t("stripe.subscription.refresh")}
    </button> : null}
  </>;
}

export function OfferSignIn(props: Readonly<{ label: string; returnPath: string; onDismiss: () => void }>): ReactElement {
  const { prepareGuestDraft, canLeaveChat } = useStripeBilling();
  const { t } = useI18n();
  return <GuestSignIn label={props.label} testId="premium-guest-sign-in"
    returnUrl={window.location.origin + props.returnPath} onPressed={props.onDismiss}
    chatTransfer={{
      canLeaveChat: () => {
        if (canLeaveChat.current === null) throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
        return canLeaveChat.current();
      },
      prepare: (userId, workspaceId) => {
        if (prepareGuestDraft.current === null) throw new Error(t("chatPanel.errors.currentChatDraftConflict"));
        return prepareGuestDraft.current(userId, workspaceId);
      },
    }} />;
}

export function selectedStyleChanges(preview: StylePreview | null, continuation: StripeIntent["continuation"]): StylePreview["changes"] | null {
  if (continuation === null) return preview?.changes ?? null;
  return { ...preview?.changes, ...("theme" in continuation ? { theme: continuation.theme } : { accent_color: continuation.accentColor }) };
}

export function StyleSelection({ preview, continuation }: Pick<CheckoutOption, "preview" | "continuation">): ReactElement {
  const { t } = useI18n();
  const changes = selectedStyleChanges(preview, continuation);
  if (changes === null) return <p>{t("paywall.noStyleChanges")}</p>;
  return <PreviewSelection changes={changes} />;
}

function currentStripePrice(billing: StripeBilling, product: StripeProduct): StripeIntent["price"] {
  const { offer, period, regional } = billing;
  if (product === "premium" && premiumPlan(offer, period).trialEligible === null) return null;
  return availablePrice(offer, product, period, regional.country, "buy", null);
}

type FeedbackProps = Readonly<{
  recoveryEntryPoint?: "subscription_settings" | "guest_return";
  product?: StripeProduct;
  allowPurchase?: boolean;
  allowStyles?: boolean;
  renderStyleExample?: (changes: StylePreview["changes"]) => ReactElement;
  restoredIntent?: StripeIntent | null;
  onDismiss?: () => void;
}>;

type CheckoutOption = Readonly<{
  testId: "stripe-resume-checkout" | "stripe-requote-checkout" | "stripe-confirm-recovery" | "stripe-retry-checkout" | "stripe-current-checkout";
  product: StripeProduct;
  action: "resume" | "requote" | "buy" | "retry" | "purchase";
  price: NonNullable<StripeIntent["price"]>;
  country: string | null;
  trialEligible: boolean | null;
  allowance: number | null | undefined;
  intent: StripeIntent | null;
  preview: StylePreview | null;
  continuation: StripeIntent["continuation"];
  run: (displayedTrial: boolean | null) => Promise<void>;
  cancel?: () => void;
}>;

function matchesLook(look: NonNullable<StripeBilling["selection"]>["currentLook"] | undefined, option: CheckoutOption): boolean {
  return look != null && isSamePremiumContinuation(look.continuation, option.continuation)
    && (look.preview === null ? option.preview === null : option.preview !== null && sameSelection(look.preview, option.preview));
}

function CountryLabel({ country }: Readonly<{ country: string | null }>): ReactElement | null {
  const { t, locale } = useI18n();
  if (country === null) return null;
  return <p>{t("stripe.offer.pricesFor", { country: new Intl.DisplayNames([locale], { type: "region" }).of(country) ?? country })}</p>;
}

function CheckoutChoices({ options, renderStyleExample }: Readonly<{
  options: ReadonlyArray<CheckoutOption>;
  renderStyleExample: FeedbackProps["renderStyleExample"];
}>): ReactElement | null {
  const { t, formatNumber } = useI18n();
  const billing = useStripeBilling();
  const { busy, selection } = billing;
  const [picked, setPicked] = useState<string | null>(null);
  const name = useId();
  const look = selection?.currentLook;
  const differentLook = look != null && options.some((item) => !matchesLook(look, item));
  const compare = options.length > 1 || differentLook;
  const keyFor = (item: CheckoutOption): string => JSON.stringify([item.testId, item.action, item.product, item.country, item.price, item.trialEligible, item.allowance,
    item.intent?.intentId, item.intent?.captureId, item.preview?.previewId, item.preview?.changes, item.continuation]);
  const chosen = compare ? options.find((item) => keyFor(item) === picked) : options[0];
  if (options.length === 0) return null;
  const amount = chosen === undefined ? null : formatStripePrice(chosen.price, formatNumber);
  const changes = chosen === undefined ? null : selectedStyleChanges(chosen.preview, chosen.continuation);

  function unverifiedPrice(option: CheckoutOption): boolean {
    if (option.product === "premium") {
      if (option.action === "resume") return !billing.verifiedPrices.reservation;
      // A retry without a pending reservation cannot reuse the original session's trial.
      if (option.action === "retry" && billing.retryCheckout?.action === "resume") return true;
      const period = pricePeriod(option.price);
      if (period === undefined || !isPeriodVerified(billing, period)) return true;
    }
    if (option.action !== "retry") return false;
    const plan = premiumPlan(billing.offer, billing.period);
    const available = option.product === "styles" ? billing.offer?.styles?.salesAvailable === true
      : plan.available && option.trialEligible !== null && option.trialEligible === plan.trialEligible
        && option.allowance === billing.offer?.premiumAiMonthlyMessages;
    return !available || option.country !== billing.regional.country
      || !sameStripePrice(option.price, currentStripePrice(billing, option.product));
  }

  const stale = chosen !== undefined && unverifiedPrice(chosen);
  const trial = stale ? null : chosen?.trialEligible ?? null;
  return <section className="premium-plan" data-testid="stripe-recover-purchase"
    data-price-source={chosen?.action} data-unverified-price={stale || undefined}>
    {compare ? <fieldset className="premium-choices" disabled={busy}>
      <legend>{t("paywall.chooseCheckout")}</legend>
      {options.map((option, index) => {
        const key = keyFor(option);
        const price = formatStripePrice(option.price, formatNumber);
        const unverified = unverifiedPrice(option);
        const description = name + index;
        const currentLook = matchesLook(look, option);
        return <div key={key} className="premium-choice">
          <label>
            <input type="radio" name={name} checked={chosen === option} onChange={() => setPicked(key)}
              aria-describedby={description} data-testid={currentLook ? "stripe-current-look" : "stripe-previous-look"} />
            {!differentLook && option.action === "requote" ? t("stripe.checkout.requote")
              : currentLook ? t("stylePreview.keep") : t("paywall.previousCheckout")}
          </label>
          <div id={description} data-price-source={option.action} data-unverified-price={unverified || undefined}>
            <p>{t(option.product === "styles" ? "paywall.lifetimeStyles" : "stripe.offer.title")} · <StripeAmount product={option.product}
              quote={option.price} price={price} trialEligible={unverified ? null : option.trialEligible}>
              {option.product === "styles" ? price : t(pricePeriod(option.price) === "annual" ? "stripe.offer.annualPrice" : "stripe.offer.price", { price })}
            </StripeAmount></p>
            {option.product === "premium" && option.allowance != null
              ? <p>{t("stripe.offer.aiBenefit", { count: formatNumber(option.allowance) })}</p> : null}
            <CountryLabel country={option.country} />
            {differentLook && option.action === "requote" ? <p>{t("stripe.checkout.requote")}</p> : null}
            <StyleSelection {...option} />
          </div>
        </div>;
      })}
    </fieldset> : null}
    {chosen === undefined || amount === null ? null : <>
      {premiumTermsChanged(chosen.intent, chosen.price, chosen.country, chosen.trialEligible, chosen.allowance)
        ? <p role="status" data-testid="stripe-offer-changed">{t("paywall.offerChanged")}</p> : null}
      {changes === null ? null : renderStyleExample?.(changes)}
      {!compare && chosen.action !== "resume" ? <CountryLabel country={chosen.country} /> : null}
      {!compare && (chosen.testId === "stripe-confirm-recovery" || chosen.testId === "stripe-retry-checkout")
        ? <StyleSelection {...chosen} /> : null}
      <StripePriceTerms product={chosen.product} quote={chosen.price} price={amount}
        trialEligible={trial} allowance={chosen.allowance} showHeading />
      <button type="button" className="premium-plan-button premium-paid-button" data-testid={chosen.testId} disabled={busy}
        onClick={() => {
          if (busy) return;
          const run = (): Promise<void> => chosen.run(trial);
          if (selection === null || chosen.action === "purchase") void run();
          else void selection.confirm(chosen.product, trial, pricePeriod(chosen.price), run);
        }}>
        {chosen.action === "requote" ? t("stripe.checkout.requote") : chosen.action === "retry" ? t("common.retry")
          : chosen.testId === "stripe-resume-checkout" || (chosen.product === "premium" && trial === null) ? t("common.continue")
          : trial ? t("paywall.startTrial")
            : <span><StripeAmount product={chosen.product} quote={chosen.price} price={amount} trialEligible={trial}>
              {t(chosen.product === "styles" ? "paywall.buyStyles" : "paywall.subscribe", { price: amount })}
            </StripeAmount></span>}
      </button>
      {chosen.cancel === undefined ? null : <button type="button" className="ghost-btn" data-testid="stripe-cancel-recovery"
        disabled={busy} onClick={chosen.cancel}>{t("common.cancel")}</button>}
    </>}
  </section>;
}

function CheckoutActions(props: FeedbackProps): ReactElement | null {
  const billing = useStripeBilling();
  const { session, isSessionVerified } = useAppData();
  const { t, formatNumber } = useI18n();
  const access = useEntitlementSnapshot(session?.userId ?? null);
  const { details, replacement, retryCheckout, selection, reservation } = billing;
  if (props.allowPurchase === false || access === null || !canOfferPremium(access) || !isSessionVerified || session?.profile.email == null) return null;
  const allowed = (product: StripeProduct): boolean => (props.product === undefined || props.product === product)
    && (product !== "styles" || props.allowStyles !== false) && !alreadyHasAccess(access, product);
  const pending = details === null ? [] : [...details.pendingCheckouts, ...details.pendingStylesCheckouts, ...details.unpricedPendingCheckouts];
  if (pending.length > 1 || (pending.length === 1 && reservation === null)) return <section className="premium-plan" role="status">
    <p>{t("paywall.reconcileCheckouts")}</p>
    <a className="ghost-btn" href="https://nibomo.com/support/" target="_blank" rel="noreferrer">{t("support.actions.openSupport")}</a>
  </section>;

  const plan = premiumPlan(billing.offer, billing.period);
  const options: Array<CheckoutOption> = [];
  const look = selection?.currentLook;
  function addChoice(option: CheckoutOption, useCurrentLook: () => Promise<void>): void {
    const sameAction = (item: CheckoutOption): boolean => item.action === option.action && item.product === option.product;
    if (!options.some((item) => sameAction(item) && matchesLook(option, item))) options.push(option);
    if (look == null || options.some((item) => sameAction(item) && matchesLook(look, item))) return;
    options.push({ ...option, intent: null, preview: look.preview, continuation: look.continuation, run: useCurrentLook, cancel: undefined });
  }

  for (const recovery of billing.recoveries) {
    const { intent, action, preview, country, price, trialEligible } = recovery;
    if (!allowed(intent.product)) continue;
    const restored = intent.intentId !== null && props.restoredIntent?.intentId === intent.intentId;
    options.push({ testId: "stripe-confirm-recovery", action: action.type, product: intent.product, country, price, trialEligible,
      allowance: recovery.premiumAiMonthlyMessages, intent, preview, continuation: intent.continuation, run: () => billing.confirmRecovery(recovery),
      cancel: () => restored && props.onDismiss ? props.onDismiss() : void billing.dismissCheckout(intent) });
  }

  if (pending.length === 0) {
    if (options.length === 0 && retryCheckout !== null && allowed(retryCheckout.product) && retryCheckout.intent.price !== null) {
      const { intent, product, preview, run } = retryCheckout;
      options.push({ testId: "stripe-retry-checkout", action: "retry", product, price: retryCheckout.intent.price,
        allowance: intent.premiumAiMonthlyMessages, country: intent.country, trialEligible: intent.trialEligible, preview, intent, continuation: intent.continuation, run });
    }
    const product = props.product;
    if (options.length > 0 && selection !== null && look != null && product !== undefined && allowed(product)
      && !options.some((item) => matchesLook(look, item))) {
      const price = currentStripePrice(billing, product);
      const trialEligible = product === "premium" ? plan.trialEligible : null;
      if (price !== null) options.push({ testId: "stripe-current-checkout", action: "purchase", product, price,
        allowance: billing.offer?.premiumAiMonthlyMessages, country: billing.regional.country, trialEligible,
        intent: null, preview: look.preview, continuation: look.continuation,
        run: (displayedTrial) => selection.choose(product, displayedTrial) });
    }
    return <>
      {options.some((item) => item.product === "premium") ? <StripePeriods audience="account" /> : null}
      <CheckoutChoices options={options} renderStyleExample={props.renderStyleExample} />
    </>;
  }

  const [attempt] = pending;
  if (details === null || reservation === null) return null;
  const { attemptId } = attempt;
  const product = "offer" in attempt ? attempt.offer.product : attempt.product;
  const changed = replacement?.attemptId === attemptId && replacement.pendingProduct === product ? replacement : null;
  const original = "offer" in attempt ? attempt.offer : changed?.offer ?? null;
  const nextProduct = props.product ?? changed?.product ?? product;
  const { country, quote, loading } = billing.regional;
  const next = allowed(nextProduct) && (nextProduct === "styles" || plan.trialEligible !== null)
    ? availablePrice(details, nextProduct, billing.period, country, "requote", loading ? null : quote) : null;
  const expired = Date.parse(attempt.expiresAt) <= Date.now();
  const canResume = !expired && allowed(product) && "offer" in attempt;
  const checkTrial = canResume && product === "premium" && reservation.trialEligible === null;
  const reservedTrial = canResume && billing.verifiedPrices.reservation ? reservation.trialEligible : null;
  const saved = { intent: reservation.intent, preview: reservation.preview, continuation: reservation.intent?.continuation ?? null };
  if (canResume && !checkTrial && "offer" in attempt) {
    addChoice({ ...saved, action: "resume", testId: "stripe-resume-checkout", product, price: attempt.offer.basePrice,
        allowance: attempt.offer.product === "premium" ? attempt.offer.premiumAiMonthlyMessages : null,
        country: attempt.offer.selectedCountry, trialEligible: reservation.trialEligible, run: () => billing.resumeCheckout(attempt, "reserved") },
    () => billing.resumeCheckout(attempt, look ?? undefined));
  }
  if (!expired && next !== null && (!("offer" in attempt) || needsRequote(original, nextProduct, next, country, details))) {
    addChoice({ ...saved, action: "requote", testId: "stripe-requote-checkout", product: nextProduct, price: next,
      allowance: details.premiumAiMonthlyMessages, country, trialEligible: nextProduct === "premium" ? plan.trialEligible : null,
      run: () => billing.requote(attemptId, nextProduct, "reserved") }, () => billing.requote(attemptId, nextProduct, look ?? undefined));
  }
  const originalPeriod = original === null ? ("period" in attempt ? attempt.period : undefined) : pricePeriod(original.basePrice);
  const price = original === null ? null : formatStripePrice(original.basePrice, formatNumber);
  return <div className="premium-subscriptions" data-testid="stripe-pending-checkout" data-checkout-expires={attempt.expiresAt}>
    <section className="premium-plan" data-testid="stripe-pending-offer" data-price-source="resume"
      data-unverified-price={!("offer" in attempt) || (product === "premium" && reservedTrial === null) || undefined}>
      {price === null || original === null ? <p>{t(product === "styles" ? "paywall.lifetimeStyles" : "stripe.offer.title")}
        {originalPeriod === undefined ? null : <> · {t(originalPeriod === "annual" ? "paywall.annual" : "paywall.monthly")}</>} · {t("common.unavailable")}</p>
        : <p><StripeAmount product={product} quote={original.basePrice} price={price} trialEligible={reservedTrial}>
          {t(product === "styles" ? "stripe.checkout.originalStyles" : originalPeriod === "annual"
            ? "stripe.checkout.originalAnnualOffer" : "stripe.checkout.originalOffer", { price })}
        </StripeAmount></p>}
      {original?.product === "premium" ? <p>{t("stripe.offer.aiBenefit", { count: formatNumber(original.premiumAiMonthlyMessages) })}</p> : null}
      <CountryLabel country={original?.selectedCountry ?? null} />
      {reservation.intent !== null ? <StyleSelection {...saved} /> : null}
      {checkTrial && "offer" in attempt ? <button type="button" className="ghost-btn" disabled={billing.busy}
        data-testid="stripe-check-terms" onClick={() => void billing.checkTrial(attempt)}>{t("paywall.checkTerms")}</button> : null}
      {options.length === 0 && !checkTrial ? <p role="status">{t("stripe.checkout.delayed")}</p> : null}
    </section>
    {nextProduct === "premium" && !expired ? <StripePeriods audience="account" /> : null}
    <CheckoutChoices key={attemptId} options={options} renderStyleExample={props.renderStyleExample} />
  </div>;
}

export function StripeBillingFeedback(props: FeedbackProps): ReactElement {
  const { t } = useI18n();
  const guest = useAppData().session?.profile.email === null;
  const billing = useStripeBilling();
  const paywall = useReviewPaywallPresenter();
  const colors = usePurchaseColors();
  const feedback = useRef<HTMLDivElement>(null);
  const shown = useRef<ReadonlyArray<string>>([]);
  const entryPoint = props.recoveryEntryPoint;
  const recoveries = billing.reservation !== null ? [billing.reservation.attemptId]
    : billing.recoveries.length > 0 ? billing.recoveries.map(({ intent }) => intent.intentId).filter((id) => id !== null)
      : billing.retryCheckout?.intent.intentId == null ? [] : [billing.retryCheckout.intent.intentId];
  useLayoutEffect(() => {
    if (recoveries.some((id) => shown.current.includes(id))) shown.current = recoveries;
    else if (recoveries.length > 0) shown.current = [];
  }, [recoveries]);
  useStripePriceVisibility(feedback, undefined, false,
    entryPoint === undefined || recoveries.length === 0 || paywall === null || paywall.isPresented || props.allowPurchase === false
      ? undefined : (visible, price) => {
        if (visible && price !== undefined && shown.current.length === 0 && paywall.recordRecoveryPrice(entryPoint, price)) {
          shown.current = recoveries;
        }
      });
  const error = billing.error ?? billing.regional.error;
  const restoring = guest && error instanceof BrowserGuestSessionInvalidatedError;
  const presentation = guest || error === null ? null : buildAppErrorPresentation(error, buildPresentationMessages(t));
  const accountChanged = billing.error instanceof ApiError && ["STRIPE_IDENTITY_MISMATCH", "STRIPE_ACCOUNT_RETIRED", "SESSION_ACCOUNT_CHANGED"].includes(billing.error.code ?? "");
  return <div ref={feedback} className="premium-feedback" style={colors} data-testid="stripe-feedback" data-unverified-price={accountChanged || undefined}>
    {billing.status === "idle" || (guest && billing.status === "opening") || (props.product !== undefined && billing.status === "loading" && billing.offerPending) ? null
      : <p className="subtitle" role="status" data-testid="stripe-status">
      {billing.status === "loading" ? t("common.loading") : t(`stripe.checkout.${billing.status}`)}
    </p>}
    {restoring ? <p role="status">{t("app.sessionRestoringActionLocked")}</p> : error === null ? null : (
      <p className="error-banner" role="alert" data-testid="stripe-error">
        {error instanceof Error && (error.message === t("chatPanel.attachmentsStayHere") || error.message === t("chatPanel.errors.currentChatDraftConflict"))
          ? error.message : t(accountChanged ? "stripe.subscription.accountChanged" : "stripe.subscription.unknown")}
      </p>
    )}
    {presentation === null ? null : (
      <details className="app-error-dialog-details" data-testid="stripe-error-details">
        <summary>{t("appError.technicalError.detailsToggle")}</summary>
        <pre>{presentation.technicalDetails}</pre>
      </details>
    )}
    <CheckoutActions {...props} />
  </div>;
}
