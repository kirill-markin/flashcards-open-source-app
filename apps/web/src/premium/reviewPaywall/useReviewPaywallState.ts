import { useCallback, useEffect, useRef } from "react";
import { isAnalyticsConsentBannerVisible } from "../../analytics/consent";
import { claimPaywall, loadPaywallState, recordPaywallShown, releasePaywallClaim } from "../../api/endpoints/paywallState";
import { ApiError } from "../../api/transport/errors";
import { bindSessionIdentitySignal, getCachedSessionAccountId, getCachedSessionAuthKind } from "../../api/transport/transport";
import { createBrowserUuidV4 } from "../../browserUuid";
import type { PaywallClaimReason, PaywallShownInput, PaywallState } from "../../apiContracts/paywallState";
import { useAppData } from "../../appData";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { readEntitlementSnapshot } from "../entitlementStore";
import { isStripeBillingInvalidated, paywallContentVersion, subscribeToStripeBillingInvalidation, type PaywallPresentation } from "../stripeIntent";
import { appOpenAnalytics, type AppOpenBlocker } from "./appOpenAnalytics";
import { canShowAutomaticPaywall, isAutomaticPaywallDue } from "./schedule";
import { acknowledgePaywallShown, readEffectivePaywallState, readPendingPaywallShown, storeFetchedPaywallState, storePaywallShown } from "./storage";

export function hasPaywallBlockingPrompt(): boolean {
  return isAnalyticsConsentBannerVisible() || document.querySelector('dialog[open], [aria-modal="true"]') !== null;
}

export type PaywallReservation = Readonly<{
  presentation: PaywallPresentation;
  expiresAt: number;
  isValid: () => boolean;
  confirm: () => void;
  release: () => void;
}>;

export type PaywallStateAccess = Readonly<{
  reserve: (reason: PaywallClaimReason, isCurrent: () => boolean) => Promise<PaywallReservation | null>;
  recordVisible: (input: PaywallShownInput) => void;
}>;

export function useReviewPaywallState(): PaywallStateAccess {
  const { session, isSessionVerified } = useAppData();
  const userId = session?.userId ?? null;
  const accountId = session?.canonicalAccountId ?? userId;
  const isRegistered = isSessionVerified && session !== null && session.profile.email !== null
    && session.browserGuestCapabilities?.isGuest !== true;
  const linkedIds = isSessionVerified && session?.canonicalAccountId !== undefined
    && session.linkedAccountIds?.includes(session.canonicalAccountId) === true
    && session.linkedAccountIds.includes(session.userId) ? session.linkedAccountIds : [];
  const userIds = [...new Set([...(userId === null ? [] : [userId]), ...linkedIds])].sort();
  const identityKey = userIds.join(":");
  const idsRef = useRef<ReadonlyArray<string>>(userIds);
  idsRef.current = userIds;
  const syncRef = useRef<(() => Promise<void | "failed">) | null>(null);

  const reportFailure = useCallback((error: unknown): void => {
    console.error("Paywall display state operation failed", { userId, error });
    captureAppOperationError(error, {
      feature: "settings", operation: "paywall_state_sync", userId,
      workspaceId: null, installationId: null, entityId: null,
    });
  }, [userId]);

  const reserve = useCallback(async (reason: PaywallClaimReason, isCurrent: () => boolean): Promise<PaywallReservation | null> => {
    const analytics = reason.trigger === "app_open" ? appOpenAnalytics : null;
    const stop = (blocker: AppOpenBlocker): null => {
      analytics?.finish(blocker);
      return null;
    };
    const sync = syncRef.current;
    if (!isRegistered || userId === null || accountId === null || sync === null) return stop("not_ready");
    if (!navigator.onLine) return stop("offline");
    if (!isCurrent()) return null;
    const identity = { userId, accountId };
    const ownsClaim = (): boolean => !isStripeBillingInvalidated()
      && getCachedSessionAuthKind() === "registered" && getCachedSessionAccountId() === accountId;
    let loadFailed = false;
    const eligibleState = (): PaywallState | null => {
      if (syncRef.current !== sync || !ownsClaim()) return stop("interrupted");
      if (!navigator.onLine) return stop("offline");
      if (document.visibilityState !== "visible") return stop("interrupted");
      const entitlement = readEntitlementSnapshot(userId);
      if (!canShowAutomaticPaywall(entitlement)) return stop(entitlement === null ? "not_ready" : "access");
      const state = readEffectivePaywallState(idsRef.current);
      if (state === null) return stop(loadFailed ? "state" : "not_ready");
      if (isAutomaticPaywallDue(reason, state, new Date())) return state;
      return stop(reason.trigger === "app_open" && reason.hasCurrentChatResult ? "other_prompt" : "cooldown");
    };
    const presentation = { presentationId: createBrowserUuidV4(), entryPoint: reason.trigger, contentVersion: paywallContentVersion };
    analytics?.requesting(presentation.presentationId);
    let pending = false;
    const release = (): void => {
      if (!pending) return;
      pending = false;
      analytics?.finish("interrupted");
      if (ownsClaim()) void releasePaywallClaim(identity, presentation.presentationId).catch(reportFailure);
    };
    try {
      if (readEffectivePaywallState(idsRef.current) === null) loadFailed = await sync() === "failed";
      const hasSystemPrompt = hasPaywallBlockingPrompt();
      if (hasSystemPrompt) return stop("other_prompt");
      if (!isCurrent()) return null;
      const state = eligibleState();
      if (state === null) return null;
      const input = reason.trigger === "app_open"
        ? { ...reason, localAppOpenShownAt: state.appOpenShownAt, localLastShownAt: state.lastShownAt }
        : reason;
      pending = true;
      const claim = await claimPaywall(identity, { ...input, presentationId: presentation.presentationId, hasSystemPrompt });
      if (!claim.granted) return stop("server_declined");
      analytics?.granted(presentation.presentationId);
      const expiresAt = Date.parse(claim.expiresAt);
      const isValid = (): boolean => {
        try {
          if (!pending) return false;
          if (Date.now() >= expiresAt) {
            analytics?.finish("expired");
            return false;
          }
          if (isAnalyticsConsentBannerVisible()) {
            analytics?.finish("other_prompt");
            return false;
          }
          return eligibleState() !== null;
        } catch (error) {
          analytics?.finish("state");
          reportFailure(error);
          return false;
        }
      };
      if (!isCurrent() || !isValid()) {
        release();
        return null;
      }
      return { presentation, expiresAt, isValid, release, confirm: () => { pending = false; } };
    } catch (error) {
      analytics?.finish(!ownsClaim() ? "interrupted" : pending ? "claim" : "state");
      release();
      reportFailure(error);
      return null;
    }
  }, [accountId, isRegistered, reportFailure, userId]);

  const recordVisible = useCallback((input: PaywallShownInput): void => {
    if (userId === null || isStripeBillingInvalidated()) return;
    try {
      storePaywallShown(userId, input);
      void syncRef.current?.();
    } catch (error) {
      reportFailure(error);
    }
  }, [reportFailure, userId]);

  useEffect(() => {
    if (!isSessionVerified || userId === null || accountId === null) return;
    const controller = new AbortController();
    const { signal, dispose } = bindSessionIdentitySignal(controller.signal);
    const userIds = idsRef.current;
    const identity = { userId, accountId, signal };
    let inFlight: Promise<void | "failed"> | null = null;
    const isCurrent = (): boolean => !signal.aborted && !isStripeBillingInvalidated() && getCachedSessionAccountId() === accountId;

    async function runSync(): Promise<void> {
      let hasLoadedState = false;
      while (isCurrent()) {
        const input = readPendingPaywallShown(userIds)[0];
        if (input === undefined) {
          if (hasLoadedState) return;
          const state = await loadPaywallState(identity);
          if (!isCurrent()) return;
          await storeFetchedPaywallState(identity.userId, state, signal);
        } else {
          let state: PaywallState | null;
          try {
            state = await recordPaywallShown(identity, input);
          } catch (error) {
            if (!(error instanceof ApiError && error.statusCode === 409 && error.code === "PAYWALL_CLAIM_INVALID")) throw error;
            state = null;
          }
          if (!isCurrent()) return;
          await acknowledgePaywallShown(userIds, input, state, signal);
          if (state === null) continue;
        }
        hasLoadedState = true;
      }
    }

    function sync(): Promise<void | "failed"> {
      if (!isCurrent()) return Promise.resolve();
      if (inFlight !== null) return inFlight;
      const next = runSync().catch((error: unknown): void | "failed" => {
        if (!isCurrent()) return;
        reportFailure(error);
        return "failed";
      }).finally((): void => {
        if (inFlight === next) inFlight = null;
      });
      inFlight = next;
      return next;
    }

    function onReconnect(): void { void sync(); }
    function onVisibilityChange(): void { if (document.visibilityState === "visible") void sync(); }
    const unsubscribe = subscribeToStripeBillingInvalidation(() => controller.abort());
    syncRef.current = sync;
    void sync();
    window.addEventListener("online", onReconnect);
    window.addEventListener("focus", onReconnect);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return (): void => {
      controller.abort();
      dispose();
      unsubscribe();
      if (syncRef.current === sync) syncRef.current = null;
      window.removeEventListener("online", onReconnect);
      window.removeEventListener("focus", onReconnect);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [accountId, identityKey, isSessionVerified, reportFailure, session?.csrfToken, userId]);

  return { reserve, recordVisible };
}
