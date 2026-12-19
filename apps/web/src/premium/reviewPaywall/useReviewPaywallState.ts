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
  const syncRef = useRef<(() => Promise<void>) | null>(null);

  const reportFailure = useCallback((error: unknown): void => {
    console.error("Paywall display state operation failed", { userId, error });
    captureAppOperationError(error, {
      feature: "settings", operation: "paywall_state_sync", userId,
      workspaceId: null, installationId: null, entityId: null,
    });
  }, [userId]);

  const reserve = useCallback(async (reason: PaywallClaimReason, isCurrent: () => boolean): Promise<PaywallReservation | null> => {
    const sync = syncRef.current;
    if (!isRegistered || userId === null || accountId === null || sync === null || !navigator.onLine || !isCurrent()) return null;
    const identity = { userId, accountId };
    const ownsClaim = (): boolean => !isStripeBillingInvalidated()
      && getCachedSessionAuthKind() === "registered" && getCachedSessionAccountId() === accountId;
    const eligibleState = (): PaywallState | null => {
      if (syncRef.current !== sync || !ownsClaim() || !navigator.onLine || document.visibilityState !== "visible"
        || !canShowAutomaticPaywall(readEntitlementSnapshot(userId))) return null;
      const state = readEffectivePaywallState(idsRef.current);
      return state !== null && isAutomaticPaywallDue(reason, state, new Date()) ? state : null;
    };
    const presentation = { presentationId: createBrowserUuidV4(), entryPoint: reason.trigger, contentVersion: paywallContentVersion };
    let pending = false;
    const release = (): void => {
      if (!pending) return;
      pending = false;
      if (ownsClaim()) void releasePaywallClaim(identity, presentation.presentationId).catch(reportFailure);
    };
    try {
      if (readEffectivePaywallState(idsRef.current) === null) await sync();
      const hasSystemPrompt = hasPaywallBlockingPrompt();
      if (hasSystemPrompt || !isCurrent()) return null;
      const state = eligibleState();
      if (state === null) return null;
      const input = reason.trigger === "app_open"
        ? { ...reason, localAppOpenShownAt: state.appOpenShownAt, localLastShownAt: state.lastShownAt }
        : reason;
      pending = true;
      const claim = await claimPaywall(identity, { ...input, presentationId: presentation.presentationId, hasSystemPrompt });
      if (!claim.granted) return null;
      const expiresAt = Date.parse(claim.expiresAt);
      const isValid = (): boolean => {
        try {
          return pending && Date.now() < expiresAt && !isAnalyticsConsentBannerVisible() && eligibleState() !== null;
        } catch (error) {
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
    let inFlight: Promise<void> | null = null;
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

    function sync(): Promise<void> {
      if (!isCurrent()) return Promise.resolve();
      if (inFlight !== null) return inFlight;
      const next = runSync().catch((error: unknown): void => {
        if (isCurrent()) reportFailure(error);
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
