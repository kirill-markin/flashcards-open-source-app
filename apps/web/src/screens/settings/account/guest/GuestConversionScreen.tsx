import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactElement } from "react";
import { ApiError, buildLoginUrl, listWorkspaces } from "../../../../api";
import { toAnalyticsAuthGuestUpgradeFailureOutcome, track } from "../../../../analytics";
import { useAppData } from "../../../../appData";
import { bindAcceptedSignIn, consumeAcceptedSignIn, readStoredAcceptedSignIn, recordGuestUpgradeCompleted,
  withdrawGuestUpgradeCompleted, type AcceptedSignInAnswer } from "../../../../appData/session/acceptedSignIn";
import { applyFinalizedGuestConversion, completePendingGuestConversion, guestSignInAttemptKey, isReadyForGuestAuth, probePendingGuestConversion, readAuthAttempt,
  reconcileGuestConversionDrops, resumeGuestAfterCancelledSignIn, resumePendingGuestConversion, retireGuestCredential, verifyCancelledGuestSignIn, verifyRetiredGuestConversion } from "../../../../appData/session/guest/browserGuestConversion";
import { readPendingGuestConversion, runWithBrowserGuestLock, subscribeToBrowserGuestChanges, type PendingGuestConversion } from "../../../../appData/session/guest/browserGuestStorage";
import { captureGuestDemoCards, type GuestDemoCapture } from "../../../../appData/session/guest/demoCardCleanup";
import type { GuestUpgradeSelection } from "../../../../apiContracts/guestAuth";
import { subscribeToChatDraftWorkspaceStateChanges } from "../../../../chat/composer/drafts/chatDraftStorage";
import { withChatSessionWarmStartLock } from "../../../../chat/sessionController/lifecycle/warmStart";
import { bindGuestStripeCheckout, cancelGuestStripeCheckout, guestStripeCheckoutReturnUrl, withStripeCheckoutLock } from "../../../../premium/stripeIntent";
import { StandaloneMessagePage } from "../../../../components/StandaloneMessagePage";
import { useI18n } from "../../../../i18n";
import { captureAppOperationError } from "../../../../observability/appOperationObservation";
import type { WorkspaceSummary } from "../../../../types";

function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof ApiError ? `${message} (${error.code ?? error.statusCode}; ${error.requestId ?? ""})` : message;
}

function canContinueAuth(pending: PendingGuestConversion | null): boolean {
  return pending !== null && pending.phase !== "draining" && pending.guestWorkspaceSyncedAndOutboxDrained;
}

function savedProgressPhase(): "loading" | "transfer" | "hydrate" {
  const phase = readPendingGuestConversion()?.phase;
  return phase === "completed" ? "hydrate" : phase === "completing" ? "transfer" : "loading";
}

// Ownership generation changes during cache installation, even if installation fails.
function readConversionProgress(): string | null {
  const pending = readPendingGuestConversion();
  if (pending === null) return null;
  return JSON.stringify([guestSignInAttemptKey(pending),
    pending.phase, pending.destinationUserId, pending.selectionRequired, pending.completionFailureId, pending.result?.workspace.workspaceId]);
}

export function GuestConversionScreen(props: Readonly<{ returnUrl: string }>): ReactElement {
  const app = useAppData();
  const latest = useRef(app); latest.current = app;
  const { locale, t } = useI18n();
  const [phase, setPhase] = useState<"loading" | "auth" | "choose" | "transfer" | "hydrate" | "error">(savedProgressPhase);
  const [workspaces, setWorkspaces] = useState<ReadonlyArray<WorkspaceSummary>>([]);
  const [isNamingWorkspace, setIsNamingWorkspace] = useState(false);
  const [workspaceName, setWorkspaceName] = useState("");
  const [error, setError] = useState("");
  const running = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const bootstrapSettled = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const progress = useSyncExternalStore(subscribeToBrowserGuestChanges, readConversionProgress);
  const observedProgress = useRef(progress);
  const [probedAttempt, setProbedAttempt] = useState(readPendingGuestConversion);
  const authAttempt = phase === "auth" ? readAuthAttempt(probedAttempt) : null;
  const returnUrl = authAttempt === null ? null : guestStripeCheckoutReturnUrl(authAttempt.sourceUserId);
  const authError = useSyncExternalStore(subscribeToChatDraftWorkspaceStateChanges, () => {
    if (authAttempt?.phase !== "awaiting_auth") return "";
    try {
      return isReadyForGuestAuth(authAttempt, t("chatPanel.errors.currentChatDraftConflict"))
        ? "" : t("chatPanel.transientErrors.sessionRestoring");
    } catch (failure) {
      return describeFailure(failure);
    }
  });
  const visibleError = authError || error;
  const fresh = useRef(probedAttempt?.phase === "awaiting_auth");
  const demo = useRef<GuestDemoCapture | null>(null);
  const destination = useRef<string | null>(null);
  const warning = useRef("");
  // In memory until the destination is verified: the bridge answers for whoever owns the session cookie.
  const signInAnswer = useRef<Promise<AcceptedSignInAnswer | null> | null>(null);

  function reportSignInStorageFailure(failure: unknown): void {
    latest.current.setErrorMessage(describeFailure(failure));
  }

  function bindVerifiedDestination(userId: string | null): void {
    destination.current = userId;
    if (userId === null) return;
    void signInAnswer.current?.then((answer) => {
      try { if (answer !== null) bindAcceptedSignIn(userId, answer); } catch (failure) { reportSignInStorageFailure(failure); }
    });
  }

  function reportUpgradeFailure(failure: unknown): void {
    const outcome = toAnalyticsAuthGuestUpgradeFailureOutcome(failure);
    const destinationUserId = destination.current;
    void signInAnswer.current?.then((answer) => {
      try { if (destinationUserId !== null) withdrawGuestUpgradeCompleted(destinationUserId); } catch (storageFailure) { reportSignInStorageFailure(storageFailure); }
      if (answer !== null) track({ name: "auth_guest_upgrade_finished", screen: "signin", method: answer.method, outcome });
    });
  }

  function reportCleanupFailure(failure: unknown): void {
    warning.current = `${t("guest.cleanupFailed")} ${describeFailure(failure)}`;
    captureAppOperationError(failure, { feature: "sync", operation: "card_delete", userId: destination.current,
      workspaceId: readPendingGuestConversion()?.result?.workspace.workspaceId ?? null, installationId: null, entityId: null });
  }

  async function complete(selection: GuestUpgradeSelection, retryFailureId?: string): Promise<void> {
    if (destination.current === null) throw new Error("Verified conversion destination is unavailable.");
    const pending = readPendingGuestConversion();
    if (fresh.current && pending?.phase === "prepared" && !(selection.type === "existing" && selection.discardDemoOnly === true)) {
      try {
        demo.current = await runWithBrowserGuestLock("exclusive", () => captureGuestDemoCards(pending.sourceWorkspaceId, pending.sourceUserId));
      } catch (failure) { reportCleanupFailure(failure); }
    }
    fresh.current = false;
    const signal = lifetime.current?.signal;
    if (signal === undefined || signal.aborted) return;
    setPhase("transfer");
    const result = await completePendingGuestConversion(selection, destination.current, signal, retryFailureId);
    if (signal.aborted) return;
    if (result === "selection_required") {
      setPhase("loading");
      await prepareAndContinue();
      return;
    }
    if (result === "failed_in_another_tab") {
      demo.current = null;
      setError(t("app.syncFailed")); setPhase("error");
      return;
    }
    setPhase("hydrate");
    await latest.current.initialize();
  }

  async function prepareAndContinue(retryFailureId?: string): Promise<void> {
    const prepared = await resumePendingGuestConversion();
    bindVerifiedDestination(prepared.destinationUserId);
    if (prepared.mode === "bound" || prepared.pending.selection !== null) {
      if (prepared.mode === "bound") fresh.current = false;
      await complete(prepared.pending.selection ?? { type: "create_new" }, retryFailureId);
    } else {
      const visibleWorkspaces = (await listWorkspaces()).filter((workspace) => workspace.isVisible !== false);
      if (prepared.pending.selectionRequired || visibleWorkspaces.length > 1) {
        setWorkspaces(visibleWorkspaces);
        setPhase("choose");
      } else {
        await complete(visibleWorkspaces.length === 0 ? { type: "create_new" } : { type: "existing", workspaceId: visibleWorkspaces[0].workspaceId });
      }
    }
  }

  async function resume(retryFailureId?: string): Promise<void> {
    if (running.current) return;
    running.current = true; setError("");
    try {
      setPhase(savedProgressPhase());
      if (!bootstrapSettled.current) {
        // Bootstrap owns the transport pause until its full initialization has settled.
        await latest.current.initialize();
        bootstrapSettled.current = true;
      }
      if (lifetime.current?.signal.aborted) return;
      const probing = readPendingGuestConversion();
      const { probe, pending } = await probePendingGuestConversion();
      if (lifetime.current?.signal.aborted) return;
      if (pending === null) {
        fresh.current = false; demo.current = null;
        if (probe.registeredSession.present) await verifyRetiredGuestConversion(destination.current);
        else verifyCancelledGuestSignIn(probe);
        setPhase("hydrate");
        await latest.current.initialize();
        return;
      }
      if (!probe.registeredSession.present) {
        setProbedAttempt(probing);
        setPhase("auth");
        return;
      }
      if (pending.phase === "completed") {
        fresh.current = false;
        bindVerifiedDestination(pending.destinationUserId);
        setPhase("hydrate");
        await latest.current.initialize();
        return;
      }
      await prepareAndContinue(retryFailureId);
    } catch (failure) {
      if (lifetime.current?.signal.aborted) return;
      fresh.current = false; demo.current = null;
      reportUpgradeFailure(failure);
      setError(describeFailure(failure)); setPhase("error");
    } finally { running.current = false; setAttempt((value) => value + 1); }
  }

  // Read before the attempt, so a failed upgrade still reports its method. A failed read is retried
  // and reported by the session lifecycle once the account session is accepted.
  useEffect(() => {
    if (signInAnswer.current !== null) return;
    const savedDestinationUserId = probedAttempt?.destinationUserId ?? null;
    signInAnswer.current = (async (): Promise<AcceptedSignInAnswer | null> => {
      // Bound under a destination verified earlier, so the bridge context stays for its own reader.
      const stored = readStoredAcceptedSignIn();
      if (stored !== null && stored.userId === savedDestinationUserId) return stored;
      return consumeAcceptedSignIn();
    })().catch((): null => null);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void resume(probedAttempt?.completionFailureId);
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (progress === observedProgress.current || (running.current && phase !== "hydrate")) return;
    observedProgress.current = progress;
    if (phase === "hydrate") return;
    const pending = readPendingGuestConversion();
    // Another tab can replace an attempt without this tab seeing the intervening cancellation.
    if (pending === null || pending.phase === "completed"
      || (pending.phase === "prepared" && phase === "auth" && readAuthAttempt(probedAttempt) === null)
      || (pending.phase === "completing" && (phase === "auth" || phase === "choose"
        || (phase === "error" && pending.completionFailureId === undefined)))
      || (pending.phase === "awaiting_auth" && readAuthAttempt(probedAttempt) === null)) void resume();
  }, [progress, attempt, phase, probedAttempt]);

  useEffect(() => {
    const pending = readPendingGuestConversion();
    if (phase !== "hydrate" || running.current || app.sessionLoadState === "loading") return;
    if (app.sessionLoadState === "guest_conversion" && pending?.phase === "completed") {
      setProbedAttempt(pending);
      setPhase("auth");
      return;
    }
    if (pending?.phase !== "completed" || pending.result === null || pending.destinationUserId === null
      || app.sessionLoadState !== "ready" || !app.isSessionVerified || app.session?.userId !== pending.destinationUserId
      || app.activeWorkspace?.workspaceId !== pending.result.workspace.workspaceId) {
      demo.current = null; fresh.current = false;
      setError(app.sessionErrorMessage || t("app.workspaceUnavailable")); setPhase("error");
      return;
    }
    const result = pending.result;
    const destinationUserId = pending.destinationUserId;
    running.current = true;
    void (async () => {
      try {
        await applyFinalizedGuestConversion(async () => { await latest.current.runSync(); });
        await reconcileGuestConversionDrops(result);
        await latest.current.refreshLocalData();
        if (demo.current !== null) {
          const capture = demo.current; demo.current = null;
          try { await latest.current.cleanUpMergedGuestDemoCards(result.workspace.workspaceId, capture); }
          catch (failure) { reportCleanupFailure(failure); }
        }
        await latest.current.refreshLocalData();
        if (warning.current !== "") latest.current.setErrorMessage(warning.current);
        if (!await withChatSessionWarmStartLock(() => bindGuestStripeCheckout(pending.sourceUserId, destinationUserId))) {
          latest.current.setErrorMessage("The saved Premium choice changed in this browser. Open the Premium offer again to continue purchasing.");
        }
        // Recorded first: account readiness, which reports it, waits only for this retirement.
        try {
          await signInAnswer.current;
          await recordGuestUpgradeCompleted(destinationUserId);
        } catch (failure) { reportSignInStorageFailure(failure); }
        await retireGuestCredential(destinationUserId);
      } catch (failure) {
        demo.current = null; fresh.current = false;
        try {
          if (readPendingGuestConversion() !== null) throw failure;
          await verifyRetiredGuestConversion(destinationUserId);
          await latest.current.initialize();
        } catch (retirementFailure) {
          reportUpgradeFailure(retirementFailure);
          setError(describeFailure(retirementFailure)); setPhase("error");
        }
      } finally { running.current = false; setAttempt((value) => value + 1); }
    })();
  }, [app.sessionLoadState, app.isSessionVerified, app.session?.userId, app.activeWorkspace?.workspaceId, app.localReadVersion, phase, attempt]);

  async function choose(selection: GuestUpgradeSelection): Promise<void> {
    if (running.current) return;
    running.current = true; setPhase("loading"); setError("");
    try { await complete(selection); }
    catch (failure) {
      if (lifetime.current?.signal.aborted) return;
      demo.current = null; fresh.current = false; reportUpgradeFailure(failure); setError(describeFailure(failure)); setPhase("error");
    }
    finally { running.current = false; setAttempt((value) => value + 1); }
  }

  function checkAuthLink(event: MouseEvent<HTMLAnchorElement>): void {
    // A user action can precede the storage event from another tab.
    try {
      const pending = readAuthAttempt(authAttempt);
      if (!running.current && canContinueAuth(pending)
        && (pending?.phase !== "awaiting_auth" || isReadyForGuestAuth(pending, t("chatPanel.errors.currentChatDraftConflict")))) return;
      setAttempt((value) => value + 1);
    } catch (failure) {
      setError(describeFailure(failure));
    }
    event.preventDefault();
  }

  async function cancel(): Promise<void> {
    const pending = authAttempt;
    if (running.current || pending === null) return;
    running.current = true;
    try {
      const { sourceUserId, checkoutToken } = pending;
      const href = window.location.href;
      const key = window.history.state?.key;
      const cancelled = checkoutToken === undefined
        ? await resumeGuestAfterCancelledSignIn(pending)
        : await withStripeCheckoutLock(sourceUserId, new AbortController().signal, async () => {
          if (!await resumeGuestAfterCancelledSignIn(pending)) return false;
          cancelGuestStripeCheckout(sourceUserId, checkoutToken, () =>
            window.location.href === href && window.history.state?.key === key);
          return true;
        });
      if (cancelled) await latest.current.initialize();
    }
    catch (failure) { setError(describeFailure(failure)); setPhase("error"); }
    finally { running.current = false; setAttempt((value) => value + 1); }
  }

  const stage = phase === "loading" ? savedProgressPhase() : phase;
  const isSyncing = stage === "loading" || stage === "transfer" || stage === "hydrate";
  const panel = (
    <section className="panel state-panel guest-conversion-panel" aria-busy={isSyncing}>
      <h1 className="title">{isSyncing ? t("guest.accountSyncTitle") : t("guest.saveProgress")}</h1>
      {isSyncing ? <>
        <p className="subtitle">{t("guest.accountSyncDescription")}</p>
        <p className="subtitle" role="status" data-stage={stage}>
          <span className="sign-out-link-spinner" aria-hidden="true" />
          {t(stage === "transfer" ? "guest.transferring" : stage === "hydrate" ? "loading.currentWorkspace" : "app.syncing")}
        </p>
      </> : null}
      {phase === "choose" ? <p className="subtitle">{t("guest.mergeExplanation")}</p> : null}
      {phase === "choose" ? <div className="workspace-choice-list" data-testid="guest-destinations">
        {workspaces.map((workspace) => <button type="button" className="workspace-choice-btn" key={workspace.workspaceId}
          data-testid="guest-destination" data-workspace-id={workspace.workspaceId}
          onClick={() => void choose({ type: "existing", workspaceId: workspace.workspaceId })}>{workspace.name}</button>)}
        {isNamingWorkspace ? <form className="settings-workspace-create-form" onSubmit={(event) => {
          event.preventDefault();
          if (workspaceName.trim() !== "") void choose({ type: "create_new", name: workspaceName.trim() });
        }}>
          <input className="settings-input" type="text" autoComplete="off" autoFocus data-testid="guest-create-workspace-name-input"
            aria-label={t("settingsCurrentWorkspace.workspaceNamePlaceholder")} placeholder={t("settingsCurrentWorkspace.workspaceNamePlaceholder")}
            value={workspaceName} onChange={(event) => setWorkspaceName(event.currentTarget.value)} />
          <div className="settings-workspace-create-actions">
            <button type="submit" className="primary-btn" data-testid="guest-create-workspace-submit" disabled={workspaceName.trim() === ""}>
              {t("settingsCurrentWorkspace.createWorkspace")}</button>
            <button type="button" className="ghost-btn" data-testid="guest-create-workspace-cancel"
              onClick={() => { setIsNamingWorkspace(false); setWorkspaceName(""); }}>{t("common.cancel")}</button>
          </div>
        </form> : <button type="button" className="primary-btn" data-testid="guest-create-workspace" onClick={() => setIsNamingWorkspace(true)}>
          {t("accountMenu.newWorkspace")}</button>}
      </div> : null}
      {phase === "auth" ? <div className="screen-actions">
        {authError === "" && canContinueAuth(authAttempt) ? <a className="primary-btn" data-testid="guest-continue-auth"
          href={buildLoginUrl(returnUrl ?? props.returnUrl, locale)} onClick={checkAuthLink} onAuxClick={checkAuthLink}>{t("guest.signIn")}</a> : null}
        <button className="ghost-btn" type="button" data-testid="guest-cancel-auth" disabled={authAttempt?.phase !== "awaiting_auth" && authAttempt?.phase !== "draining"}
          onClick={() => void cancel()}>{t("common.cancel")}</button>
      </div> : null}
      {visibleError === "" ? null : <p role="alert" className="error-banner" data-testid="guest-conversion-error">{visibleError}</p>}
      {phase === "error" ? <button type="button" className="primary-btn" data-testid="guest-conversion-retry"
        onClick={() => void resume(readPendingGuestConversion()?.completionFailureId)}>{t("common.retry")}</button> : null}
    </section>
  );

  return phase === "choose"
    ? <main className="page-state" data-testid="guest-conversion">{panel}</main>
    : <StandaloneMessagePage locale={locale} className="page-state" data-testid="guest-conversion">{panel}</StandaloneMessagePage>;
}
