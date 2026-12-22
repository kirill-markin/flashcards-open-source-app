import { useContext, useEffect, useEffectEvent, useRef, type ReactElement } from "react";
import { useLocation } from "react-router";
import { useAppData } from "../../appData";
import { readPendingGuestConversion } from "../../appData/session/guest/browserGuestStorage";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import { hasChatDraftContent } from "../../chat/composer/chatComposerState";
import { useChatDraft } from "../../chat/composer/drafts/ChatDraftContext";
import { readCatalogChatHandoff } from "../../chat/handoff/catalogChatHandoff";
import { useChatLayout } from "../../chat/layout/ChatLayoutContext";
import { useChatSession } from "../../chat/sessionController";
import { ChatCardResultContext } from "../../chat/sessionController/snapshotSync/useToolRunPostSync";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { getBrowserTimeZone } from "../../progress/progressDates";
import { buildWorkspaceRoute, reviewRoute } from "../../routes";
import { useReviewPaywallPresenter } from "../PremiumProvider";
import { hasStripeRecovery } from "../stripeIntent";
import { appOpenAnalytics, type AppOpenBlocker } from "./appOpenAnalytics";
import { hasPaywallBlockingPrompt, type PaywallReservation } from "./useReviewPaywallState";

// Capture the original navigation before the router replaces / with the selected workspace.
function initialLaunchBlocker(): AppOpenBlocker | null {
  const navigation = window.performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (document.referrer !== "" || window.location.href !== window.location.origin + "/") return "navigation";
  if (navigation === undefined) return "not_ready";
  if (navigation.type !== "navigate" || navigation.redirectCount > 0) return "navigation";
  if (document.visibilityState !== "visible") return "interrupted";
  return navigator.onLine ? null : "offline";
}

export function setupAppOpenPaywall(): Readonly<{
  AppOpenLaunchAnalytics: () => null;
  AppOpenPaywallMount: () => ReactElement | null;
}> {
  function observeOrdinaryLaunch(): AbortController {
    const launch = new AbortController();
    const cancel = (reason: AppOpenBlocker) => (): void => {
      launchExclusion = reason;
      launch.abort();
    };
    const options = { capture: true, signal: launch.signal };
    for (const event of ["pointerdown", "keydown", "click", "touchstart", "wheel", "input", "drop"]) {
      window.addEventListener(event, cancel("interaction"), options);
    }
    window.addEventListener("popstate", cancel("navigation"), options);
    window.addEventListener("hashchange", cancel("navigation"), options);
    window.addEventListener("pagehide", cancel("interrupted"), options);
    window.addEventListener("offline", cancel("offline"), options);
    window.addEventListener("blur", cancel("interrupted"), { signal: launch.signal });
    document.addEventListener("visibilitychange", cancel("interrupted"), options);
    return launch;
  }

  let launchExclusion = initialLaunchBlocker();
  const ordinaryLaunch = launchExclusion === null ? observeOrdinaryLaunch() : null;

  // Collect only once the cold open is tracked, including cancellations during locale loading.
  function AppOpenLaunchAnalytics(): null {
    useEffect(() => {
      const report = (): void => {
        if (launchExclusion !== null) appOpenAnalytics.finish(launchExclusion);
      };
      report();
      ordinaryLaunch?.signal.addEventListener("abort", report);
      return () => ordinaryLaunch?.signal.removeEventListener("abort", report);
    }, []);
    return null;
  }

  function AppOpenPaywallMount(): ReactElement | null {
    return ordinaryLaunch === null ? null : <AppOpenPaywall launch={ordinaryLaunch} />;
  }

  return { AppOpenLaunchAnalytics, AppOpenPaywallMount };
}

function currentLaunchBlocker(): AppOpenBlocker | null {
  if (document.visibilityState !== "visible" || !document.hasFocus()) return "interrupted";
  if (!navigator.onLine) return "offline";
  if (hasPaywallBlockingPrompt()) return "other_prompt";
  if (document.querySelector(".review-card-surface:not(.review-loading-card-surface)") !== null) return "review_active";
  return null;
}

function AppOpenPaywall({ launch }: Readonly<{ launch: AbortController }>): null {
  const recoverySignal = useAppErrorDialog().indexedDbOpenRecoveryState.signal;
  const { activeWorkspace, session, isSessionVerified, sessionLoadState, errorMessage } = useAppData();
  const { draft, composerSendPhase, isAiImportAutoSendPending, isAiImportRestartRequired } = useChatDraft();
  const chat = useChatSession();
  const { isOpen } = useChatLayout();
  const hasCurrentChatResult = useContext(ChatCardResultContext)?.result != null;
  const paywall = useReviewPaywallPresenter();
  const pendingClaim = useRef<"requesting" | PaywallReservation | null>(null);
  const location = useLocation();
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const userId = session?.userId ?? null;
  const accountId = session?.canonicalAccountId ?? userId;
  const home = workspaceId === null ? null : buildWorkspaceRoute(workspaceId, reviewRoute);
  function launchBlocker(): AppOpenBlocker | null {
    if (sessionLoadState === "error" || sessionLoadState === "storage_unavailable" || errorMessage !== "") return "state";
    if (sessionLoadState !== "loading" && sessionLoadState !== "ready") return "not_ready";
    if (location.search !== "" || location.hash !== "" || (location.pathname !== "/" && location.pathname !== home)) return "navigation";
    if (isSessionVerified && paywall?.appOpenStatus === "unavailable") return paywall.appOpenBlocker;
    if (chat.hasHistoryLoadFailed) return "state";
    if (isOpen || hasCurrentChatResult || chat.runState !== "idle" || chat.isHistorySessionSelected || chat.isCurrentSessionStartPending
      || chat.errorDialogMessage !== null || isAiImportAutoSendPending || isAiImportRestartRequired || composerSendPhase !== "idle"
      || hasChatDraftContent(draft.inputText, draft.pendingAttachments) || paywall?.hasConsentPrompt === true) return "other_prompt";
    return null;
  }
  const blocker = launchBlocker();
  const blocked = blocker !== null;
  const latestBlocker = useEffectEvent(() => blocker);
  const ready = sessionLoadState === "ready" && isSessionVerified && location.pathname === home
    && chat.isHistoryLoaded && paywall?.appOpenStatus === "ready";
  const show = useEffectEvent(async (isCurrent: () => boolean): Promise<boolean> => {
    if (paywall === null || paywall.isBusy() || userId === null || readCatalogChatHandoff() !== null || readPendingGuestConversion() !== null
      || hasStripeRecovery(userId)) {
      appOpenAnalytics.finish(paywall === null || userId === null ? "not_ready" : "other_prompt");
      return false;
    }
    const timeZone = getBrowserTimeZone();
    if (!isCurrent()) return false;
    pendingClaim.current = "requesting";
    const claim = await paywall.reserve({ trigger: "app_open", previousReviewDays: [], timeZone, hasCurrentChatResult }, isCurrent);
    if (claim === null) return false;
    // Keep the first-action listeners until the dialog can actually take focus.
    const tryAttach = (): boolean => {
      pendingClaim.current = null;
      const current = isCurrent();
      launch.abort();
      return current;
    };
    if (isCurrent()) {
      try {
        if (paywall.presentAppOpen({ ...claim, tryAttach })) {
          pendingClaim.current = claim;
          return true;
        }
      } catch (error) {
        appOpenAnalytics.finish("presentation");
        throw error;
      }
    }
    claim.release();
    return false;
  });

  useEffect(() => {
    if (!launch.signal.aborted && isSessionVerified && userId !== null) appOpenAnalytics.bind(userId);
  }, [launch, isSessionVerified, userId]);

  useEffect(() => {
    if (launch.signal.aborted) return;
    // Fatal recovery unmounts this tree before the session can render an error.
    const failLaunch = (): void => {
      appOpenAnalytics.finish("state");
      launch.abort();
    };
    if (recoverySignal.aborted) {
      failLaunch();
      return;
    }
    recoverySignal.addEventListener("abort", failLaunch);
    return () => recoverySignal.removeEventListener("abort", failLaunch);
  }, [launch, recoverySignal]);

  useEffect(() => {
    if (launch.signal.aborted) return;
    let active = true;
    const isCurrent = (): boolean => {
      if (!active || launch.signal.aborted) return false;
      const reason = currentLaunchBlocker();
      if (reason !== null) appOpenAnalytics.finish(reason);
      return reason === null;
    };
    if (blocked || !isCurrent()) {
      if (blocker !== null) appOpenAnalytics.finish(blocker);
      launch.abort();
      return;
    }
    if (!ready || userId === null || workspaceId === null) return;
    void show(isCurrent).catch((error: unknown) => {
      appOpenAnalytics.finish("state");
      captureAppOperationError(error, { feature: "settings", operation: "paywall_state_sync",
        userId, workspaceId, installationId: null, entityId: null });
    }).then((presented) => { if (active && !presented) launch.abort(); });
    return () => {
      active = false;
      // The dialog takes ownership on attachment. A cancelled request still consumes this launch.
      const pending = pendingClaim.current;
      if (pending === null) return;
      appOpenAnalytics.finish(latestBlocker() ?? "interrupted");
      launch.abort();
      if (pending !== "requesting") pending.release();
      pendingClaim.current = null;
    };
  }, [launch, blocked, ready, accountId, userId, workspaceId]);
  return null;
}
