import { flushBeforeIdentityTeardown } from "../../../analytics";
import { createBrowserUuidV4 } from "../../../browserUuid";
import { deliverFirstReviewOnboarding } from "../firstReviewOnboardingWrite";
import { completeBrowserGuestUpgrade, forgetBrowserGuestSession, prepareBrowserGuestUpgrade, probeBrowserGuestSession } from "../../../api/endpoints/guestAuth";
import { waitForTransportDelay } from "../../../api/transport/transportSignals";
import { bindSessionIdentitySignal, getOptionalSession, primeGuestSession, resumeVerifiedBrowserSession } from "../../../api/transport/transport";
import { ApiError } from "../../../api/transport/errors";
import type { BrowserGuestProbe, BrowserGuestUpgradeResult, GuestUpgradeSelection } from "../../../apiContracts/guestAuth";
import {
  closeDatabaseAfterWrite, getAllFromStore, getFromStore, runReadwrite, type CloudSettingsRecord, type DatabaseStores,
  type ProgressCacheStateRecord, type StoredPracticeAnswer,
} from "../../../localDb/core/database";
import { reviewModeScope } from "../../../localDb/reviews/reviewModes";
import { isPendingOutboxRecord, type PersistedOutboxRecord } from "../../../localDb/sync/outbox";
import { markProgressCacheDirtyInTransaction } from "../../../localDb/progress/progress";
import type { CardTagRecord } from "../../../localDb/cards/tags";
import type { MediaTransferQueueRecord } from "../../../localDb/mediaTransfers/types";
import { hasHydratedHotState, hasHydratedReviewHistory } from "../../../localDb/cards/workspace";
import {
  checkoutChatDraftScope, guestDraftContentHash, matchesStoredDraft, readGuestDraftsForSignIn, readScopedDraftChanges,
  type GuestChatDraftSelection, type StoredChatDraft,
} from "../../../chat/composer/drafts/chatDraftStorage";
import { saveVerifiedCheckoutChatTransfer, saveVerifiedGuestChatDraft } from "../../../chat/handoff/catalogChatHandoff";
import { withChatSessionWarmStartLock } from "../../../chat/sessionController/lifecycle/warmStart";
import { calculateSha256Hex } from "../../../media/mediaCrypto";
import type { TranslationKey } from "../../../i18n";
import { loadCloudSettings, withSyncCacheOwner, type SyncCacheOwner } from "../../../localDb/sync/cloudSettings";
import type { CloudSettings, SessionInfo } from "../../../types";
import { probeBrowserGuestSessionWithRegisteredRecovery } from "./browserGuestProbe";
import { browserGuestStorageKey, drainBrowserGuestInThisTab, readBrowserGuestState, readPendingGuestConversion, runWithBrowserGuestLock, runWithGuestChatDraftCheck, writeBrowserGuestState, type PendingGuestConversion } from "./browserGuestStorage";

function savePending(pending: PendingGuestConversion): void {
  const state = readBrowserGuestState();
  if (state?.status !== "owned" || state.owner.userId !== pending.sourceUserId || state.owner.workspaceId !== pending.sourceWorkspaceId) {
    throw new Error("Saved browser guest conversion does not match the local owner.");
  }
  writeBrowserGuestState({ ...state, owner: { ...state.owner, pending } });
}

export function guestSignInAttemptKey(pending: PendingGuestConversion): string {
  const draft = pending.chatDraft;
  return JSON.stringify([pending.sourceUserId, pending.sourceWorkspaceId, pending.signInId, pending.checkoutToken,
    pending.chatDraftId, pending.emptyChatSessionId, draft?.unmarkedContentHash, draft?.markedContentHash,
    draft?.draftId, draft?.storage, draft?.sessionId, draft?.updatedAt]);
}

export function readAuthAttempt(expected: PendingGuestConversion | null): PendingGuestConversion | null {
  const state = readBrowserGuestState();
  if (state?.status !== "owned" || expected === null || state.owner.userId !== expected.sourceUserId
    || state.owner.workspaceId !== expected.sourceWorkspaceId) return null;
  const pending = state.owner.pending;
  if (pending === null || guestSignInAttemptKey(pending) !== guestSignInAttemptKey(expected)) return null;
  if (pending.phase === expected.phase) return pending;
  // Legacy attempts have no identity that can authorize a transition in a different tab.
  return expected.phase === "draining" && pending.phase === "awaiting_auth"
    && (pending.signInId !== undefined || pending.checkoutToken !== undefined) ? pending : null;
}

type GuestDrafts = Readonly<{
  workspace: Readonly<Record<string, StoredChatDraft>>;
  scoped: Readonly<Record<string, StoredChatDraft>>;
  hasPendingEdits: boolean;
}>;

function readGuestDrafts(userId: string, workspaceId: string): GuestDrafts {
  const scope = checkoutChatDraftScope(userId, workspaceId);
  return {
    workspace: readGuestDraftsForSignIn(workspaceId),
    scoped: readGuestDraftsForSignIn(scope),
    hasPendingEdits: readScopedDraftChanges(scope).length !== 0,
  };
}

function hasSettledGuestDraft(drafts: GuestDrafts, selection: GuestChatDraftSelection): boolean {
  const { chatDraft, emptyChatSessionId } = selection;
  if (drafts.hasPendingEdits || Object.keys(drafts.scoped).length !== (chatDraft?.storage === "scoped" ? 1 : 0)) return false;
  if (emptyChatSessionId !== undefined && drafts.workspace[emptyChatSessionId] !== undefined) return false;
  if (chatDraft === undefined) return true;
  const selected = drafts[chatDraft.storage][chatDraft.sessionId];
  const marker = chatDraft.storage === "workspace" && chatDraft.unmarkedContentHash === undefined ? chatDraft.draftId : undefined;
  const hash = chatDraft.unmarkedContentHash ?? chatDraft.markedContentHash;
  return selected?.updatedAt === chatDraft.updatedAt && selected.catalogHandoffId === marker
    && (hash === undefined || guestDraftContentHash(selected) === hash)
    && (marker === undefined || Object.values(drafts.workspace).filter((draft) => draft.catalogHandoffId === marker).length === 1);
}

export function isReadyForGuestAuth(expected: PendingGuestConversion, draftConflictMessage: string): boolean {
  const current = readAuthAttempt(expected);
  if (current?.phase !== "awaiting_auth" || !current.guestWorkspaceSyncedAndOutboxDrained) return false;
  if (!hasSettledGuestDraft(readGuestDrafts(current.sourceUserId, current.sourceWorkspaceId), current)) {
    throw new Error(draftConflictMessage);
  }
  return true;
}

function matchesSignIn(current: PendingGuestConversion | null, expected: PendingGuestConversion): boolean {
  return current?.phase === expected.phase && guestSignInAttemptKey(current) === guestSignInAttemptKey(expected);
}

export async function beginGuestSignIn(
  userId: string, workspaceId: string, drainGuestWorkspace: () => Promise<void>, t: (key: TranslationKey) => string,
  selection: GuestChatDraftSelection, checkout?: Readonly<{ token: string; stillHere: () => boolean }>,
): Promise<PendingGuestConversion> {
  const requireEntry = (): void => {
    if (checkout?.stillHere() === false) throw new DOMException("Guest Checkout was interrupted.", "AbortError");
  };
  const draftConflictMessage = t("chatPanel.errors.currentChatDraftConflict");
  const captured = readGuestDrafts(userId, workspaceId);
  if (!hasSettledGuestDraft(captured, selection)) throw new Error(draftConflictMessage);
  const draining: PendingGuestConversion = {
    phase: "draining", sourceUserId: userId, sourceWorkspaceId: workspaceId,
    chatDraft: selection.chatDraft, emptyChatSessionId: selection.emptyChatSessionId,
    ...(checkout === undefined ? { signInId: createBrowserUuidV4() } : { checkoutToken: checkout.token }),
    guestWorkspaceSyncedAndOutboxDrained: false, destinationUserId: null, selection: null, selectionRequired: false, result: null,
  };
  const requireSettledDrafts = (): void => {
    const current = readGuestDrafts(userId, workspaceId);
    if (!hasSettledGuestDraft(current, selection)) throw new Error(draftConflictMessage);
    for (const storage of ["workspace", "scoped"] as const) {
      if (Object.keys(current[storage]).length !== Object.keys(captured[storage]).length
        || Object.entries(captured[storage]).some(([id, draft]) => !matchesStoredDraft(current[storage][id], draft))) {
        throw new Error(draftConflictMessage);
      }
    }
  };

  async function saveSignInProgress(pending: PendingGuestConversion): Promise<void> {
    const blocker = await withChatSessionWarmStartLock(() => runWithGuestChatDraftCheck(userId, workspaceId, () => {
      requireEntry();
      const current = readPendingGuestConversion();
      if (pending.phase === "draining" ? current !== null : !matchesSignIn(current, draining)) {
        throw new Error("Guest ownership changed while draining sign-in writes.");
      }
      requireSettledDrafts();
      savePending(pending);
      if (!matchesSignIn(readPendingGuestConversion(), pending)) throw new Error(t("chatPanel.errors.draftSaveFailed"));
    }));
    if (blocker === "dictation") throw new Error(t("chatPanel.finishDictation"));
    if (blocker !== null) throw new Error(t(blocker === "files" ? "chatPanel.guestAttachmentSignIn" : "chatPanel.errors.draftSaveFailed"));
  }

  const guestSession = await runWithBrowserGuestLock("exclusive", async () => {
    requireEntry();
    const state = readBrowserGuestState();
    if (state?.status !== "owned" || state.owner.userId !== userId || state.owner.workspaceId !== workspaceId || state.owner.pending !== null) {
      throw new Error("The active guest does not own this workspace or already has a pending sign-in.");
    }
    const probe = await probeBrowserGuestSession();
    requireEntry();
    if (probe.registeredSession.present || probe.guestSession.status !== "active" || probe.guestSession.userId !== userId
      || probe.guestSession.workspaceId !== workspaceId || !probe.guestSession.cookieRoundTripVerified || probe.guestSession.csrfToken === null) {
      throw new Error("Guest sign-in must start under the original active guest cookie.");
    }
    const session = await getOptionalSession();
    requireEntry();
    if (session?.userId !== userId || session.browserGuestCapabilities?.isGuest !== true || session.selectedWorkspaceId !== workspaceId) {
      throw new Error("Guest preference owner differs from the verified sign-in workspace.");
    }
    await saveSignInProgress(draining);
    primeGuestSession(userId, probe.guestSession.csrfToken);
    return session;
  });
  try {
    await drainBrowserGuestInThisTab(async () => {
      requireEntry();
      await drainGuestWorkspace();
      requireEntry();
      await deliverFirstReviewOnboarding(guestSession, new AbortController().signal);
      requireEntry();
      // Sign-in merges and revokes this guest, so its queued events only ship now: the next phase pauses the guest transport.
      try { await flushBeforeIdentityTeardown(); }
      catch { /* The analytics transport reports its own failure; departure must still complete. */ }
    });
    return await runWithBrowserGuestLock("exclusive", async () => {
      const ready: PendingGuestConversion = { ...draining, phase: "awaiting_auth", guestWorkspaceSyncedAndOutboxDrained: true };
      await saveSignInProgress(ready);
      return ready;
    });
  } catch (error) {
    await resumeGuestAfterCancelledSignIn(draining);
    throw error;
  }
}

export function verifyCancelledGuestSignIn(probe: BrowserGuestProbe): void {
  const saved = readBrowserGuestState();
  const guest = probe.guestSession;
  if (saved?.status !== "owned" || saved.owner.pending !== null || probe.registeredSession.present
    || guest.status !== "active" || !guest.cookieRoundTripVerified || !guest.csrfToken
    || guest.userId !== saved.owner.userId || guest.workspaceId !== saved.owner.workspaceId) {
    throw new Error("Cannot verify the original guest after sign-in was cancelled. Restore the saved guest session and retry.");
  }
}

export async function resumeGuestAfterCancelledSignIn(expected: PendingGuestConversion): Promise<boolean> {
  return runWithBrowserGuestLock("exclusive", async () => {
    const pending = readPendingGuestConversion();
    if (pending === null || !matchesSignIn(pending, expected)) return false;
    const probe = await probeBrowserGuestSession();
    const guest = probe.guestSession;
    if (probe.registeredSession.present || guest.status !== "active" || guest.userId !== pending.sourceUserId
      || guest.workspaceId !== pending.sourceWorkspaceId || (pending.phase !== "draining" && pending.phase !== "awaiting_auth")) {
      throw new Error("Cannot restore guest writes after binding or completion; continue the saved conversion instead.");
    }
    const state = readBrowserGuestState();
    if (state?.status !== "owned" || state.owner.userId !== pending.sourceUserId || state.owner.workspaceId !== pending.sourceWorkspaceId
      || !matchesSignIn(state.owner.pending, pending)) throw new Error("The saved guest owner is unavailable.");
    writeBrowserGuestState({ ...state, owner: { ...state.owner, pending: null } });
    return true;
  });
}

function requirePending(): PendingGuestConversion {
  const pending = readPendingGuestConversion();
  if (pending === null) throw new Error("No saved browser guest conversion is available.");
  return pending;
}

export type PendingGuestConversionProbe = Readonly<{
  probe: BrowserGuestProbe;
  pending: PendingGuestConversion | null;
}>;
export async function probePendingGuestConversion(): Promise<PendingGuestConversionProbe> {
  return { probe: await probeBrowserGuestSessionWithRegisteredRecovery(), pending: readPendingGuestConversion() };
}

type ConversionCookies = Readonly<{ csrf: string; guestCsrf: string }>;

function requireConversionCookies(probe: BrowserGuestProbe, pending: PendingGuestConversion): ConversionCookies {
  const guest = probe.guestSession;
  const csrf = probe.registeredSession.csrfToken;
  if (!probe.registeredSession.present || !csrf || (guest.status !== "active" && guest.status !== "pending_upgrade")
    || !guest.cookieRoundTripVerified || !guest.csrfToken || guest.userId !== pending.sourceUserId
    || (guest.status === "active" && guest.workspaceId !== pending.sourceWorkspaceId)) {
    throw new Error("Registered sign-in and the saved guest cookie are both required to resume conversion.");
  }
  return { csrf, guestCsrf: guest.csrfToken };
}

async function verifyConversionDestination(pending: PendingGuestConversion, cookies: ConversionCookies): Promise<string> {
  // /me takes the worker's account lock. A fresh probe of both cookie-bound CSRF values can
  // prove continuity on reload without persisting either secret or waiting for the merge.
  const hash = await calculateSha256Hex(new TextEncoder().encode(JSON.stringify([
    cookies.csrf, cookies.guestCsrf, pending.destinationUserId, pending.sourceUserId, pending.sourceWorkspaceId,
  ])).buffer);
  if (pending.phase === "completing" && pending.completionSessionHash === hash) return hash;
  const session = await getOptionalSession();
  if (session?.authTransport !== "session" || session.browserGuestCapabilities !== null
    || session.userId !== pending.destinationUserId || session.csrfToken !== cookies.csrf) {
    throw new Error("The signed-in account differs from the saved conversion destination. Restore the original destination account before retrying.");
  }
  return hash;
}

export async function resumePendingGuestConversion(): Promise<Readonly<{
  mode: "bound" | "merge_required" | "resume";
  destinationUserId: string;
  pending: PendingGuestConversion;
}>> {
  return runWithBrowserGuestLock("exclusive", async () => {
    const pending = requirePending();
    if (!pending.guestWorkspaceSyncedAndOutboxDrained) throw new Error("Guest writes were not drained before sign-in. Recover guest ownership before retrying.");
    const cookies = requireConversionCookies(await probeBrowserGuestSessionWithRegisteredRecovery(), pending);
    if (pending.phase === "completing" || pending.phase === "completed") {
      if (pending.destinationUserId === null || pending.selection === null) throw new Error("The saved transfer destination or selection is missing.");
      await verifyConversionDestination(pending, cookies);
      return { mode: "resume", destinationUserId: pending.destinationUserId, pending };
    }
    const reusePreparation = pending.phase === "prepared" && pending.destinationUserId !== null && !pending.selectionRequired;
    if (!reusePreparation && pending.destinationUserId !== null) await verifyConversionDestination(pending, cookies);
    const prepared = reusePreparation ? null : await prepareBrowserGuestUpgrade(cookies.csrf, pending.guestWorkspaceSyncedAndOutboxDrained);
    const next: PendingGuestConversion = { ...pending, phase: "prepared" };
    if (pending.phase !== "prepared") savePending(next);
    const session = await getOptionalSession();
    if (session?.authTransport !== "session" || session.browserGuestCapabilities !== null || session.csrfToken !== cookies.csrf) {
      throw new Error("Registered account could not be verified after guest preparation.");
    }
    if (pending.destinationUserId !== null && pending.destinationUserId !== session.userId) throw new Error("The signed-in account differs from the saved conversion destination.");
    if (prepared === null) {
      resumeVerifiedBrowserSession(session);
      return { mode: session.userId === pending.sourceUserId ? "bound" : "merge_required", destinationUserId: session.userId, pending };
    }
    const selection: GuestUpgradeSelection | null = pending.selection ?? (pending.selectionRequired || prepared.demoOnlyDestinationWorkspaceId === undefined ? null : {
      type: "existing", workspaceId: prepared.demoOnlyDestinationWorkspaceId, discardDemoOnly: true,
    });
    const verified = { ...next, destinationUserId: session.userId, selection };
    savePending(verified);
    resumeVerifiedBrowserSession(session);
    return { ...prepared, destinationUserId: session.userId, pending: verified };
  });
}

export async function completePendingGuestConversion(
  selection: GuestUpgradeSelection, destinationUserId: string, signal: AbortSignal, retryFailureId?: string,
): Promise<BrowserGuestUpgradeResult | "failed_in_another_tab" | "selection_required"> {
  // One tab owns completion across the delays. Other tabs reuse its durable result when the lock opens.
  return runWithBrowserGuestLock("exclusive", async () => {
    signal.throwIfAborted();
    const pending = requirePending();
    if (pending.destinationUserId !== destinationUserId || !pending.guestWorkspaceSyncedAndOutboxDrained
      || pending.phase === "awaiting_auth" || pending.phase === "draining") throw new Error("Prepare and verify the saved destination before completing guest conversion.");
    if (pending.selectionRequired && selection.type === "existing" && selection.discardDemoOnly === true) {
      if (pending.selection !== null) throw new Error("The saved transfer requires an explicit workspace choice.");
      return "selection_required";
    }
    if (pending.selection !== null && JSON.stringify(pending.selection) !== JSON.stringify(selection)) throw new Error("The conversion selection differs from the saved destination.");
    if (pending.phase === "completed") {
      if (pending.result === null) throw new Error("The completed guest transfer has no saved result.");
      return pending.result;
    }
    // A tab queued behind the poller may take over on close, but must not retry a failure it never saw.
    if (pending.completionFailureId !== undefined && pending.completionFailureId !== retryFailureId) {
      return "failed_in_another_tab";
    }
    const cookies = requireConversionCookies(await probeBrowserGuestSessionWithRegisteredRecovery(), pending);
    const completionSessionHash = await verifyConversionDestination(pending, cookies);
    signal.throwIfAborted();
    const completing = { ...pending, phase: "completing", selection, completionSessionHash, completionFailureId: undefined } as const;
    if (pending.phase !== "completing" || pending.completionSessionHash !== completionSessionHash || pending.completionFailureId !== undefined) {
      savePending(completing);
    }
    const binding = bindSessionIdentitySignal(signal);
    try {
      while (true) {
        const current = readAuthAttempt(completing);
        if (current?.destinationUserId !== destinationUserId || !current.guestWorkspaceSyncedAndOutboxDrained
          || JSON.stringify(current.selection) !== JSON.stringify(selection)) throw new Error("The saved guest transfer changed. Retry with the original selection.");
        const result = await completeBrowserGuestUpgrade(cookies.csrf, selection, current.guestWorkspaceSyncedAndOutboxDrained, binding.signal);
        if ("workspace" in result) {
          if (selection.type === "existing" && selection.discardDemoOnly === true && result.workspace.workspaceId !== selection.workspaceId) {
            throw new Error("The transfer result differs from the selected workspace. Retry with the saved destination.");
          }
          savePending({ ...completing, phase: "completed", completionSessionHash: undefined, result });
          return result;
        }
        await waitForTransportDelay(result.retryAfterMs, binding.signal);
        // Cookies are HttpOnly and can change outside the ownership lock.
        const proof = requireConversionCookies(await probeBrowserGuestSession(binding.signal), completing);
        if (proof.csrf !== cookies.csrf || proof.guestCsrf !== cookies.guestCsrf) throw new Error("Browser credentials changed during guest transfer. Restore the original sessions and retry.");
      }
    } catch (error) {
      if (selection.type === "existing" && selection.discardDemoOnly === true
        && error instanceof ApiError && error.statusCode === 409 && error.code === "GUEST_UPGRADE_DEMO_ONLY_NOT_ELIGIBLE") {
        savePending({ ...completing, phase: "prepared", completionSessionHash: undefined, selection: null, selectionRequired: true });
      } else if (!signal.aborted) {
        const current = readAuthAttempt(completing);
        if (current !== null) savePending({ ...current, completionFailureId: createBrowserUuidV4() });
      }
      throw error;
    } finally { binding.dispose(); }
  });
}

export async function installConvertedGuestCache(
  source: SyncCacheOwner & Readonly<{ workspaceId: string }>,
  destination: CloudSettings,
  throwIfRecoveryFailed: () => void,
): Promise<void> {
  const saved = readBrowserGuestState();
  const pending = saved?.status === "owned" ? saved.owner.pending : null;
  if (saved?.status !== "owned" || saved.owner.userId !== source.userId || saved.owner.workspaceId !== source.workspaceId
    || pending?.phase !== "completed" || !pending.guestWorkspaceSyncedAndOutboxDrained
    || pending.sourceUserId !== source.userId || pending.sourceWorkspaceId !== source.workspaceId
    || destination.cloudState !== "linked" || destination.linkedUserId === null || destination.linkedWorkspaceId === null
    || pending.destinationUserId !== destination.linkedUserId || pending.result?.workspace.workspaceId !== destination.linkedWorkspaceId) {
    throw new Error("The completed guest conversion does not match the saved workspace owners. Local data was preserved.");
  }
  const guest = reviewModeScope(source.workspaceId, source);
  const target = reviewModeScope(destination.linkedWorkspaceId, { userId: destination.linkedUserId });
  await closeDatabaseAfterWrite((database) => runReadwrite(database, [...database.objectStoreNames] as Array<DatabaseStores>, (tx, next) => {
    withSyncCacheOwner(tx, next, source, ({ key, settings }) => {
      if (settings.cloudState !== "guest" || settings.linkedWorkspaceId !== source.workspaceId) {
        throw new Error("Guest cache ownership changed before conversion. Local data was preserved.");
      }
      const outbox = tx.objectStore("outbox");
      const answers = tx.objectStore("practiceAnswers");
      next(outbox.getAll() as IDBRequest<Array<PersistedOutboxRecord>>, (records) => {
        throwIfRecoveryFailed();
        if (records.some(isPendingOutboxRecord)) {
          throw new Error("Guest outbox is not empty. Keep the guest session and retry sync before signing in.");
        }
        // Queue source reads before the clears. Their callbacks enqueue destination writes after the clears, all in one commit.
        for (const record of records) {
          if (record.workspaceId !== guest.workspaceId || record.reviewModeOwnerKey !== guest.ownerKey
            || record.operation.entityType !== "practice_answer" || !record.practiceAnswerRejected) continue;
          const answerKey = [guest.ownerKey, guest.workspaceId, record.operation.entityId];
          next(answers.get(answerKey) as IDBRequest<StoredPracticeAnswer | undefined>, (answer) => {
            throwIfRecoveryFailed();
            if (answer === undefined) throw new Error(`Missing rejected Practice answer ${record.operationId}. Local data was preserved.`);
            answers.add({ ...answer, ...target, answeredAtServer: null, practiceSequenceId: null } satisfies StoredPracticeAnswer);
            outbox.add({ ...record, workspaceId: target.workspaceId, reviewModeOwnerKey: target.ownerKey } satisfies PersistedOutboxRecord);
          });
        }
        for (const name of tx.objectStoreNames) tx.objectStore(name).clear();
        tx.objectStore("meta").put({ key, settings: destination } satisfies CloudSettingsRecord);
      });
    });
    return null;
  }));
}

export async function applyFinalizedGuestConversion(hydrateDestination: (session: SessionInfo, result: BrowserGuestUpgradeResult) => Promise<void>): Promise<void> {
  const pending = requirePending();
  if (pending.phase !== "completed" || pending.result === null || pending.destinationUserId === null) throw new Error("Guest conversion has no durable completion to hydrate.");
  const session = await getOptionalSession();
  if (session?.authTransport !== "session" || session.browserGuestCapabilities !== null
    || session.userId !== pending.destinationUserId) throw new Error("The signed-in account does not own the completed conversion.");
  await hydrateDestination(session, pending.result);
  const settings = await loadCloudSettings();
  if (settings?.cloudState !== "linked" || settings.linkedUserId !== pending.destinationUserId || settings.linkedWorkspaceId !== pending.result.workspace.workspaceId
    || !await hasHydratedHotState(pending.result.workspace.workspaceId) || !await hasHydratedReviewHistory(pending.result.workspace.workspaceId)) throw new Error("Destination workspace must be durably owned and hydrated before retiring the guest cookie.");
}

async function verifyRetiredDestination(destinationUserId: string | null): Promise<void> {
  const settings = await loadCloudSettings();
  const probe = await probeBrowserGuestSessionWithRegisteredRecovery();
  const session = await getOptionalSession();
  if (readPendingGuestConversion() !== null || !probe.registeredSession.present || probe.guestSession.status !== "absent"
    || session?.authTransport !== "session" || session.browserGuestCapabilities !== null
    || (destinationUserId !== null && session.userId !== destinationUserId)
    || settings?.cloudState !== "linked" || settings.linkedUserId !== session.userId || settings.linkedWorkspaceId === null
    || !await hasHydratedHotState(settings.linkedWorkspaceId) || !await hasHydratedReviewHistory(settings.linkedWorkspaceId)) {
    throw new Error("The completed registered destination is not verified, durably installed and hydrated in this browser.");
  }
  resumeVerifiedBrowserSession(session);
}

export async function verifyRetiredGuestConversion(destinationUserId: string | null): Promise<void> {
  await runWithBrowserGuestLock("exclusive", () => verifyRetiredDestination(destinationUserId));
}

export async function retireGuestCredential(destinationUserId: string): Promise<void> {
  return runWithBrowserGuestLock("exclusive", async () => {
    const pending = readPendingGuestConversion();
    if (pending === null) {
      await verifyRetiredDestination(destinationUserId);
      return;
    }
    const settings = await loadCloudSettings();
    if (pending.destinationUserId !== destinationUserId || pending.phase !== "completed" || pending.result === null
      || settings?.cloudState !== "linked" || settings.linkedUserId !== pending.destinationUserId
      || settings?.linkedWorkspaceId !== pending.result.workspace.workspaceId || !await hasHydratedHotState(pending.result.workspace.workspaceId) || !await hasHydratedReviewHistory(pending.result.workspace.workspaceId)) {
      throw new Error("Keep the guest cookie until the finalized destination is durably hydrated.");
    }
    const probe = await probeBrowserGuestSessionWithRegisteredRecovery();
    const session = await getOptionalSession();
    if (session?.authTransport !== "session" || session.browserGuestCapabilities !== null
      || session.userId !== pending.destinationUserId) throw new Error("The signed-in account changed before credential retirement.");
    // A lost forget response can leave the original cookie revoked.
    if (probe.guestSession.status === "active" || probe.guestSession.status === "pending_upgrade") requireConversionCookies(probe, pending);
    const { chatDraft, chatDraftId, sourceUserId, sourceWorkspaceId, result } = pending;
    if (chatDraft !== undefined || chatDraftId !== undefined) {
      await withChatSessionWarmStartLock(() => {
        const confirmed = readAuthAttempt(pending);
        if (confirmed?.destinationUserId !== destinationUserId || !confirmed.guestWorkspaceSyncedAndOutboxDrained
          || confirmed.result?.workspace.workspaceId !== result.workspace.workspaceId) {
          throw new Error("The confirmed guest chat destination changed before credential retirement.");
        }
        if (chatDraft !== undefined) {
          saveVerifiedGuestChatDraft(sourceUserId, sourceWorkspaceId, chatDraft, destinationUserId, result.workspace.workspaceId);
        } else if (chatDraftId !== undefined) {
          // Older offer sign-ins saved only the catalog marker.
          saveVerifiedCheckoutChatTransfer(destinationUserId, { draftId: chatDraftId,
            sourceWorkspaceId, destinationWorkspaceId: result.workspace.workspaceId });
        }
        // A retry after a lost retirement response must not recreate an already accepted claim.
        savePending({ ...confirmed, chatDraft: undefined, chatDraftId: undefined });
      });
    }
    await forgetBrowserGuestSession(probe.guestSession.csrfToken ?? probe.registeredSession.csrfToken);
    window.localStorage.removeItem(browserGuestStorageKey);
    window.dispatchEvent(new Event(browserGuestStorageKey));
    // The ownership event resets transport before the conversion gate releases registered consumers.
    resumeVerifiedBrowserSession(session);
  });
}

export async function reconcileGuestConversionDrops(result: BrowserGuestUpgradeResult): Promise<void> {
  const drops = result.droppedEntities;
  if (drops === undefined) return;
  await runWithBrowserGuestLock("exclusive", async () => {
    const pending = requirePending();
    const owner = await loadCloudSettings();
    const workspaceId = result.workspace.workspaceId;
    if (pending.phase !== "completed" || owner?.cloudState !== "linked" || owner.linkedUserId !== pending.destinationUserId
      || owner?.linkedWorkspaceId !== workspaceId) throw new Error("Dropped entities require the installed conversion destination.");
    await closeDatabaseAfterWrite(async (database) => {
      const [tags, transfers, progress] = await Promise.all([
        getAllFromStore<CardTagRecord>(database, "cardTags"),
        getAllFromStore<MediaTransferQueueRecord>(database, "mediaTransferQueue"),
        getFromStore<ProgressCacheStateRecord>(database, "meta", "progress_cache_state"),
      ]);
      const cardIds = new Set(drops.cardIds);
      const mediaIds = new Set(drops.mediaAssetIds ?? []);
      await runReadwrite(database, ["cards", "cardTags", "decks", "reviewEvents", "mediaAssets", "mediaTransferQueue", "meta"], (transaction) => {
        for (const id of drops.cardIds) transaction.objectStore("cards").delete([workspaceId, id]);
        for (const tag of tags) {
          if (tag.workspaceId === workspaceId && cardIds.has(tag.cardId)) transaction.objectStore("cardTags").delete([workspaceId, tag.cardId, tag.tag]);
        }
        for (const id of drops.deckIds) transaction.objectStore("decks").delete([workspaceId, id]);
        for (const id of drops.reviewEventIds) transaction.objectStore("reviewEvents").delete([workspaceId, id]);
        for (const id of mediaIds) transaction.objectStore("mediaAssets").delete([workspaceId, id]);
        for (const transfer of transfers) {
          if (transfer.workspaceId === workspaceId && mediaIds.has(transfer.mediaAssetId)) transaction.objectStore("mediaTransferQueue").delete(transfer.transferId);
        }
        markProgressCacheDirtyInTransaction(transaction, progress?.timeZone ?? null);
        return null;
      });
    });
  });
}
