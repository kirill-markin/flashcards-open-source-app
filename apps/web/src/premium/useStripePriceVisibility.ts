import { useLayoutEffect, type RefObject } from "react";
import type { StripeProduct } from "../apiContracts/stripeBilling";
import { useAppData } from "../appData";
import { useStripeBilling, type StripeBilling } from "./useStripeBilling";

type PriceVisibility = NonNullable<StripeBilling["selection"]>["setPriceVisible"];

function canSeePrices(root: HTMLElement, product: StripeProduct | undefined): boolean {
  if (!root.isConnected || document.visibilityState !== "visible") return false;
  const dialog = root.closest("dialog[open]");
  const modals = document.querySelectorAll('dialog[open], [aria-modal="true"]');
  return product === undefined ? modals.length === 0 : dialog !== null && modals.length === 1 && modals[0] === dialog;
}

function isCurrentAmount(node: Element, verified: StripeBilling["verifiedPrices"], blockers: Set<Element>): boolean {
  const frozen = node.closest("[data-price-source]")?.getAttribute("data-price-source") === "resume";
  if (frozen ? !verified.reservation : verified.offer !== "all" && verified.offer !== node.getAttribute("data-paywall-price")) return false;
  if (node.closest('[hidden], [inert], [aria-hidden="true"], [data-unverified-price]') !== null
    || node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
  if (typeof document.elementFromPoint === "function") {
    const rect = node.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!node.contains(hit)) {
      if (hit !== null) blockers.add(hit);
      return false;
    }
  }
  const expiry = node.closest("[data-checkout-expires]")?.getAttribute("data-checkout-expires");
  return expiry == null || Date.parse(expiry) > Date.now();
}

// Observe amounts themselves, including those in action labels below the fold.
export function useStripePriceVisibility(
  ref: RefObject<HTMLElement | null>, product: StripeProduct | undefined, premiumOnly: boolean, report: PriceVisibility | undefined,
): void {
  const { isSessionVerified } = useAppData();
  const billing = useStripeBilling();
  const ready = isSessionVerified && !billing.accountChanged && !billing.busy && !billing.offerPending
    && billing.status !== "loading"
    && (!billing.regional.loading || billing.regional.country !== null);
  useLayoutEffect(() => {
    const root = ref.current;
    if (root === null || !ready || report === undefined) return;
    let observer: IntersectionObserver | null = null;
    let pageActive = true;
    const blockers = new Set<Element>();
    const visible = new Set<Element>();
    const selector = premiumOnly ? '[data-paywall-price="premium"]' : '[data-paywall-price="premium"], [data-paywall-price="styles"]';
    const stop = (): void => {
      observer?.disconnect();
      observer = null;
      visible.clear();
      blockers.clear();
      report(false);
    };
    const reportAmounts = (): void => {
      blockers.clear();
      const amounts = [...visible].filter((node) => root.contains(node) && node.matches(selector)
        && isCurrentAmount(node, billing.verifiedPrices, blockers));
      const selected = amounts.filter((node) => product === undefined || node.getAttribute("data-paywall-price") === product);
      const amount = selected.find((node) => node.hasAttribute("data-paywall-trial")) ?? selected[0] ?? amounts[0];
      if (amount === undefined) return report(false);
      const trial = amount.getAttribute("data-paywall-trial");
      report(true, {
        product: amount.getAttribute("data-paywall-price") === "styles" ? "styles" : "premium",
        trialEligible: trial === "true" || trial === "false" ? trial === "true" : null,
      });
    };
    const observe = (): void => {
      stop();
      if (!pageActive || !canSeePrices(root, product)) return;
      // A disconnected observer can still deliver a queued intersection for a reused node.
      const current = new IntersectionObserver((entries) => {
        if (observer !== current || !canSeePrices(root, product)) return;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 1) visible.add(entry.target);
          else visible.delete(entry.target);
        }
        reportAmounts();
      }, { threshold: 1 });
      observer = current;
      root.querySelectorAll(selector).forEach((node) => current.observe(node));
    };
    const hide = (): void => { pageActive = false; stop(); };
    const show = (): void => { pageActive = true; observe(); };
    const updates = new MutationObserver(observe);
    updates.observe(root, { subtree: true, childList: true, characterData: true,
      attributeFilter: ["data-paywall-price", "data-paywall-trial", "data-checkout-expires", "data-unverified-price", "data-price-source"] });
    const modals = new MutationObserver(() => {
      if (!pageActive) return;
      if (canSeePrices(root, product) !== (observer !== null)) observe();
      else if (blockers.size > 0 && [...blockers].some((hit) => !hit.isConnected)) observe();
    });
    modals.observe(document.body, { subtree: true, childList: true, attributeFilter: ["open", "aria-modal"] });
    observe();
    document.addEventListener("visibilitychange", observe);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => {
      updates.disconnect();
      modals.disconnect();
      document.removeEventListener("visibilitychange", observe);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      stop();
    };
  }, [ref, product, premiumOnly, report, ready, billing.verifiedPrices, billing.offer, billing.details, billing.regional.country]);
}
