import { useCallback, useEffect, useRef, useState } from "react";
import { bindSessionIdentitySignal, readAccountSession, updateAccountPreferences } from "../../api";
import {
  isCardAdditionAfterReset,
  loadLocalCardAdditionReset,
  loadPendingCardAddition,
  rememberCardAdditionReset,
} from "../../localDb/sync/cardAdditionOnboarding";
import { createBrowserUuidV4 } from "../../browserUuid";
import { loadCloudSettings, type SyncCacheOwner } from "../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { readEntitlementIdentityGeneration } from "../../premium/entitlementStore";
import type { AccountPreferences, SessionInfo } from "../../types";
import {
  beginAccountPreferenceWrite,
  finishAccountPreferenceWrite,
  isCurrentAccountPreferenceWrite,
  readCardAdditionPreferences,
} from "./accentColorWrite";
import { readPendingGuestConversion, requireBrowserGuestWritesReady, runWithBrowserGuestWorkLock } from "./guest/browserGuestStorage";
import { readBrowserGuestVerificationGeneration, requireBrowserGuestVerificationGeneration } from "./guest/browserGuestSession";

type Options = Readonly<{
  session: SessionInfo | null;
  verifiedAndReady: boolean;
  cachedLegacyOwner: boolean;
  localReadVersion: number;
  owner: SyncCacheOwner | null;
  signal: AbortSignal;
  unavailableMessage: string;
  applyPreferences: (userId: string, preferences: Partial<AccountPreferences>, canApply?: () => boolean) => void;
}>;

function reportReadFailure(error: unknown, userId: string): void {
  console.error("Card addition onboarding preference could not be refreshed", { userId, error });
  captureAppOperationError(error, { feature: "settings", operation: "account_preferences_refresh",
    userId, workspaceId: null, installationId: null, entityId: null });
}

const reconciliationKeyPrefix = "flashcards-first-card-addition-reconcile:";
const unsavedReconciliations = new Map<string, string>();

function reconciliationKey(owner: SyncCacheOwner): string {
  return `${reconciliationKeyPrefix}${JSON.stringify([owner.userId, owner.installationId])}`;
}

function readReconciliationValue(key: string): string | null {
  const unsaved = unsavedReconciliations.get(key);
  if (unsaved !== undefined) return unsaved;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeReconciliationValue(key: string, value: string, userId: string): void {
  try {
    window.localStorage.setItem(key, value);
    unsavedReconciliations.delete(key);
  } catch (error) {
    unsavedReconciliations.set(key, value);
    reportReadFailure(error, userId);
  }
}

function hasPendingReconciliation(key: string, marker: string | null): boolean {
  return marker !== null && readReconciliationValue(`${key}:ack`) !== marker;
}

function hasPendingSettingsWrite(revision: string | null): boolean {
  return revision?.startsWith("pending:") === true;
}

function hasUnsettledSettingsWrite(revision: string | null): boolean {
  return hasPendingSettingsWrite(revision) || revision?.startsWith("ambiguous:") === true;
}

type GuidePreferences = ReturnType<typeof readCardAdditionPreferences>;
type ReadFence = Readonly<{
  key: string;
  generation: number;
  marker: string | null;
  settingsRevision: string | null;
}>;

type ReadGroup = {
  fence: ReadFence;
  signal: AbortSignal;
  inFlight: number;
  observed: GuidePreferences | null;
  disagreed: boolean;
  hasLifecycleResult: boolean;
};

function captureReadFence(owner: SyncCacheOwner): ReadFence {
  const key = reconciliationKey(owner);
  return { key, generation: readEntitlementIdentityGeneration(), marker: readReconciliationValue(key),
    settingsRevision: readReconciliationValue(`${key}:settings`) };
}

function isCurrentReadFence(fence: ReadFence): boolean {
  return fence.generation === readEntitlementIdentityGeneration()
    && readReconciliationValue(fence.key) === fence.marker
    && readReconciliationValue(`${fence.key}:settings`) === fence.settingsRevision;
}

function sameReadOwner(fence: ReadFence | null, key: string, generation: number): fence is ReadFence {
  return fence?.key === key && fence.generation === generation;
}

export type BeginCardAdditionPreferenceRead = (owner: SyncCacheOwner | null) => (
  fresh: SessionInfo | null,
  replacementOwner?: SyncCacheOwner,
) => void;

export function useFirstCardAdditionOnboarding(options: Options): Readonly<{
  completed: boolean | null;
  setCompleted: (completed: boolean) => Promise<void>;
  reconcileRemoteAddition: (owner: SyncCacheOwner) => void;
  onSyncSettled: (owner: SyncCacheOwner, signal: AbortSignal, acknowledgedCreations: ReadonlyArray<string>) => void;
  beginPreferenceRead: BeginCardAdditionPreferenceRead;
}> {
  const { session, cachedLegacyOwner, verifiedAndReady, localReadVersion, owner, signal } = options;
  const userId = session?.userId ?? null;
  const generation = readEntitlementIdentityGeneration();
  const remoteCompleted = session?.preferences.firstCardAdditionOnboardingCompleted;
  const remoteResetAt = session?.preferences.firstCardAdditionOnboardingResetAt;
  const current = useRef(options);
  current.current = options;
  const [pending, setPending] = useState<Readonly<{
    key: string; generation: number; cutoff: string | null | undefined;
    localReadVersion: number; settingsRevision: string | null; exists: boolean;
  }> | null>(null);
  const [reconcileVersion, setReconcileVersion] = useState(0);
  const refreshing = useRef<ReadFence | null>(null);
  const group = useRef<ReadGroup | null>(null);
  const followUp = useRef<ReadFence | null>(null);
  const isSaving = useRef(false);
  const mounted = useRef(false);
  const ownerKey = owner === null ? null : reconciliationKey(owner);
  const marker = ownerKey === null ? null : readReconciliationValue(ownerKey);
  const settingsRevision = ownerKey === null ? null : readReconciliationValue(`${ownerKey}:settings`);
  // An ACK is shared, but it does not refresh another tab's session snapshot.
  const observed = useRef<ReadFence | null>(null);
  const observedForOwner = ownerKey !== null && sameReadOwner(observed.current, ownerKey, generation) ? observed.current : null;
  const settingsUnconfirmed = (observedForOwner?.settingsRevision ?? null) !== settingsRevision;
  const awaitingReconciliation = (observedForOwner?.marker ?? null) !== marker;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const installationId = owner?.installationId ?? null;
  useEffect(() => {
    if (userId === null || installationId === null || ownerKey === null || remoteCompleted !== false
      || settingsUnconfirmed || signal.aborted) return;
    let active = true;
    void loadPendingCardAddition({ userId, installationId }, remoteResetAt).then(({ exists }) => {
      if (active && !signal.aborted && generation === readEntitlementIdentityGeneration()
        && readReconciliationValue(`${ownerKey}:settings`) === settingsRevision) {
        setPending({ key: ownerKey, generation, cutoff: remoteResetAt, localReadVersion, settingsRevision, exists });
      }
    }).catch((error: unknown) => { if (active && !signal.aborted) reportReadFailure(error, userId); });
    return () => { active = false; };
  }, [generation, installationId, localReadVersion, ownerKey, reconcileVersion, remoteCompleted, remoteResetAt,
    settingsRevision, settingsUnconfirmed, signal, userId]);

  const scheduleRead = useCallback((fence: ReadFence): void => {
    followUp.current = fence;
    setReconcileVersion((version) => version + 1);
  }, []);

  const beginRead = useCallback((owner: SyncCacheOwner, source: "lifecycle" | "targeted"): ((fresh: SessionInfo | null) => void) => {
    const fence = captureReadFence(owner);
    const signal = current.current.signal;
    const previous = group.current;
    const batch = previous?.fence.key === fence.key && previous.signal === signal && isCurrentReadFence(previous.fence)
      ? previous : { fence, signal, inFlight: 0, observed: null, disagreed: false, hasLifecycleResult: false };
    group.current = batch;
    batch.inFlight += 1;
    const canApply = (): boolean => mounted.current && !signal.aborted && current.current.signal === signal && !isSaving.current
      && isCurrentReadFence(fence)
      && (current.current.session === null || current.current.session.userId === owner.userId)
      && (current.current.owner === null || reconciliationKey(current.current.owner) === fence.key);
    return (fresh): void => {
      if (group.current !== batch) return;
      if (fresh?.userId === owner.userId && canApply()) {
        const candidate = readCardAdditionPreferences(fresh.preferences);
        const previousCandidate = batch.observed;
        const previousCutoff = previousCandidate?.firstCardAdditionOnboardingResetAt;
        const cutoff = candidate.firstCardAdditionOnboardingResetAt;
        if (previousCandidate !== null
          && (previousCandidate.firstCardAdditionOnboardingCompleted !== candidate.firstCardAdditionOnboardingCompleted
            || (previousCutoff !== undefined && cutoff !== undefined && previousCutoff !== cutoff))) {
          batch.disagreed = true;
        }
        batch.observed = { ...previousCandidate, ...candidate };
        if (source === "lifecycle") batch.hasLifecycleResult = true;
      } else if (fresh?.userId === owner.userId && mounted.current && !signal.aborted && current.current.signal === signal
        && fence.generation === readEntitlementIdentityGeneration()) {
        const latest = captureReadFence(owner);
        if (latest.settingsRevision !== fence.settingsRevision && !hasPendingSettingsWrite(latest.settingsRevision)
          && (!sameReadOwner(observed.current, latest.key, latest.generation)
            || observed.current.settingsRevision !== latest.settingsRevision)) {
          scheduleRead(latest);
        }
      }
      batch.inFlight -= 1;
      if (batch.inFlight !== 0) return;
      group.current = null;
      const candidate = batch.observed;
      if (candidate === null || !canApply()) return;
      if (batch.disagreed) {
        // Transport retries can reverse server-read order. Resolve a conflicting batch with one new read.
        scheduleRead(fence);
        return;
      }
      const last = current.current.session?.preferences;
      const cutoff = candidate.firstCardAdditionOnboardingResetAt;
      // An immediate recovery GET can beat the PATCH commit. A lifecycle result can refresh
      // the displayed snapshot, but only the PATCH response can settle the shared revision.
      if (hasUnsettledSettingsWrite(fence.settingsRevision) && !batch.hasLifecycleResult
        && candidate.firstCardAdditionOnboardingCompleted === last?.firstCardAdditionOnboardingCompleted
        && (cutoff === undefined || cutoff === last?.firstCardAdditionOnboardingResetAt)) return;
      observed.current = fence;
      current.current.applyPreferences(owner.userId, candidate, canApply);
      if (hasPendingReconciliation(fence.key, fence.marker) && fence.marker !== null) {
        writeReconciliationValue(`${fence.key}:ack`, fence.marker, owner.userId);
      }
      setReconcileVersion((version) => version + 1);
    };
  }, [scheduleRead]);

  const beginPreferenceRead = useCallback<BeginCardAdditionPreferenceRead>((owner) => {
    const finish = owner === null ? null : beginRead(owner, "lifecycle");
    const generation = readEntitlementIdentityGeneration();
    return (fresh, replacementOwner): void => {
      if (replacementOwner !== undefined && mounted.current && generation === readEntitlementIdentityGeneration()) {
        if (owner !== null && group.current?.fence.key === reconciliationKey(owner)) group.current = null;
        scheduleRead(captureReadFence(replacementOwner));
        return;
      }
      finish?.(fresh);
    };
  }, [beginRead, scheduleRead]);

  const refreshCompleted = useCallback((owner: SyncCacheOwner, reason: "sync" | "owner"): void => {
    const state = current.current;
    const session = state.session;
    if (!mounted.current || session?.userId !== owner.userId || state.owner?.userId !== owner.userId
      || state.owner.installationId !== owner.installationId
      || !state.verifiedAndReady || isSaving.current || state.signal.aborted
      || (session.browserGuestCapabilities?.isGuest === true && readPendingGuestConversion() !== null)) return;
    const fence = captureReadFence(owner);
    const last = sameReadOwner(observed.current, fence.key, fence.generation) ? observed.current : null;
    if (reason === "sync" && session.preferences.firstCardAdditionOnboardingCompleted !== false
      && !hasPendingReconciliation(fence.key, fence.marker) && (last?.marker ?? null) === fence.marker) return;
    if (refreshing.current?.key === fence.key && isCurrentReadFence(refreshing.current)) return;

    const binding = bindSessionIdentitySignal(state.signal);
    const finish = beginRead(owner, "targeted");
    refreshing.current = fence;
    void readAccountSession(owner.userId, binding.signal).then((fresh) => {
      if (refreshing.current === fence) refreshing.current = null;
      finish(binding.signal.aborted ? null : fresh);
    }, (error: unknown) => {
      if (refreshing.current === fence) refreshing.current = null;
      finish(null);
      if (mounted.current && !binding.signal.aborted && current.current.owner?.userId === owner.userId) {
        reportReadFailure(error, owner.userId);
      }
    }).finally(binding.dispose);
  }, [beginRead]);

  const reconcileRemoteAddition = useCallback((owner: SyncCacheOwner): void => {
    const key = reconciliationKey(owner);
    writeReconciliationValue(key, createBrowserUuidV4(), owner.userId);
    if (mounted.current && current.current.owner !== null && reconciliationKey(current.current.owner) === key) {
      setReconcileVersion((version) => version + 1);
      refreshCompleted(owner, "sync");
    }
  }, [refreshCompleted]);

  const onSyncSettled = useCallback((owner: SyncCacheOwner, signal: AbortSignal, acknowledgedCreations: ReadonlyArray<string>): void => {
    if (signal.aborted) return;
    if (acknowledgedCreations.length === 0) {
      refreshCompleted(owner, "sync");
      return;
    }
    const key = reconciliationKey(owner);
    const generation = readEntitlementIdentityGeneration();
    const readCutoff = (): string | null | undefined => current.current.owner !== null
      && reconciliationKey(current.current.owner) === key
      ? current.current.session?.preferences.firstCardAdditionOnboardingResetAt : undefined;
    const reconcile = (localResetAt: string | null): void => {
      if (signal.aborted || generation !== readEntitlementIdentityGeneration()) return;
      const cutoff = readCutoff();
      const resetAt = cutoff === undefined ? localResetAt : cutoff;
      if (acknowledgedCreations.some((createdAt) => isCardAdditionAfterReset(createdAt, resetAt))) {
        if (mounted.current && current.current.owner !== null && reconciliationKey(current.current.owner) === key) setPending(null);
        reconcileRemoteAddition(owner);
      } else {
        refreshCompleted(owner, "owner");
      }
    };
    const cutoff = readCutoff();
    if (cutoff !== undefined) reconcile(cutoff);
    else void loadLocalCardAdditionReset(owner).then(reconcile, (error: unknown) => {
      if (!signal.aborted && generation === readEntitlementIdentityGeneration()) {
        reportReadFailure(error, owner.userId);
        refreshCompleted(owner, "owner");
      }
    });
  }, [reconcileRemoteAddition, refreshCompleted]);

  useEffect(() => {
    if (!verifiedAndReady || userId === null || installationId === null || ownerKey === null) return;
    const owner = { userId, installationId };
    function retryPending(): void {
      if (!navigator.onLine || document.visibilityState !== "visible") return;
      const fence = captureReadFence(owner);
      const last = sameReadOwner(observed.current, fence.key, fence.generation) ? observed.current : null;
      if ((last?.marker ?? null) !== fence.marker || hasPendingReconciliation(fence.key, fence.marker)
        || ((last?.settingsRevision ?? null) !== fence.settingsRevision && !hasPendingSettingsWrite(fence.settingsRevision))) {
        refreshCompleted(owner, "owner");
      }
    }
    function onStorage(event: StorageEvent): void {
      if (event.key !== ownerKey && event.key !== `${ownerKey}:ack` && event.key !== `${ownerKey}:settings`) return;
      setReconcileVersion((version) => version + 1);
      retryPending();
    }
    window.addEventListener("online", retryPending);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", retryPending);
    retryPending();
    return () => {
      window.removeEventListener("online", retryPending);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", retryPending);
    };
  }, [generation, installationId, ownerKey, refreshCompleted, userId, verifiedAndReady]);

  useEffect(() => {
    if (ownerKey === null || userId === null || installationId === null || !verifiedAndReady) return;
    const fence = followUp.current;
    if (fence?.key === ownerKey) {
      followUp.current = null;
      if (isCurrentReadFence(fence)) refreshCompleted({ userId, installationId }, "owner");
    }
  }, [installationId, ownerKey, reconcileVersion, refreshCompleted, userId, verifiedAndReady]);

  const setCompleted = useCallback(async (completed: boolean): Promise<void> => {
    const state = current.current;
    const session = state.session;
    const owner = state.owner;
    if (session === null || owner === null || owner.userId !== userId || !state.verifiedAndReady || isSaving.current
      || generation !== readEntitlementIdentityGeneration()
      || typeof session.preferences.firstCardAdditionOnboardingCompleted !== "boolean") {
      throw new Error(state.unavailableMessage);
    }

    const requestedAt = new Date().toISOString();
    const binding = bindSessionIdentitySignal(state.signal);
    const write = beginAccountPreferenceWrite(owner.userId, "firstCardAdditionOnboardingCompleted");
    const key = reconciliationKey(owner);
    const settingsKey = `${key}:settings`;
    const revision = createBrowserUuidV4();
    const startedRevision = `pending:${revision}`;
    const isCurrent = (): boolean => mounted.current && !binding.signal.aborted && isCurrentAccountPreferenceWrite(write)
      && current.current.owner !== null && reconciliationKey(current.current.owner) === key && current.current.verifiedAndReady;
    const isGuest = session.browserGuestCapabilities?.isGuest === true;
    const guestGeneration = isGuest ? readBrowserGuestVerificationGeneration(owner.userId) : null;
    isSaving.current = true;
    let response: AccountPreferences | null = null;
    let attempted = false;
    const save = async (): Promise<void> => {
      if (!isCurrent()) return;
      if (isGuest) {
        if (guestGeneration === null) throw new Error(state.unavailableMessage);
        requireBrowserGuestVerificationGeneration(owner.userId, guestGeneration);
        requireBrowserGuestWritesReady(owner.userId);
      }
      const cloud = await loadCloudSettings();
      if (cloud?.linkedUserId !== owner.userId || cloud.installationId !== owner.installationId) throw new Error(state.unavailableMessage);
      if (!isCurrent()) return;
      writeReconciliationValue(settingsKey, startedRevision, owner.userId);
      setReconcileVersion((version) => version + 1);
      attempted = true;
      const result = await updateAccountPreferences(
        { firstCardAdditionOnboardingCompleted: completed }, { userId: owner.userId, signal: binding.signal },
      );
      if (!isCurrent()) return;
      if (result.preferences.firstCardAdditionOnboardingCompleted === false && !completed
        && result.preferences.firstCardAdditionOnboardingResetAt === undefined) {
        await rememberCardAdditionReset(owner, requestedAt);
      }
      response = result.preferences;
    };
    try {
      if (isGuest) await runWithBrowserGuestWorkLock(binding.signal, save);
      else await save();
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      isSaving.current = false;
      const stillOwnsRevision = readReconciliationValue(settingsKey) === startedRevision;
      if (stillOwnsRevision && response !== null && isCurrent()) {
        const settledRevision = `settled:${revision}`;
        writeReconciliationValue(settingsKey, settledRevision, owner.userId);
        const lastMarker = sameReadOwner(observed.current, key, generation) ? observed.current.marker : null;
        observed.current = { key, generation, marker: lastMarker, settingsRevision: settledRevision };
        state.applyPreferences(owner.userId, readCardAdditionPreferences(response), () =>
          current.current.owner !== null && reconciliationKey(current.current.owner) === key
            && readEntitlementIdentityGeneration() === generation
            && readReconciliationValue(settingsKey) === settledRevision);
      } else if (stillOwnsRevision) {
        writeReconciliationValue(settingsKey, `ambiguous:${revision}`, owner.userId);
      }
      if (isCurrent()) {
        setPending(null);
        setReconcileVersion((version) => version + 1);
      }
      finishAccountPreferenceWrite(write);
      binding.dispose();
      if (attempted) refreshCompleted(owner, "owner");
    }
  }, [generation, refreshCompleted, userId]);

  const localPending = pending?.key === ownerKey && pending?.generation === generation
    && pending.cutoff === remoteResetAt && pending.localReadVersion === localReadVersion
    && pending.settingsRevision === settingsRevision ? pending.exists : null;
  let completed = remoteCompleted ?? null;
  if (!verifiedAndReady && cachedLegacyOwner) {
    completed = true;
  } else if (settingsUnconfirmed) {
    completed = null;
  } else if (remoteCompleted === false) {
    completed = localPending === true ? true : awaitingReconciliation ? null : localPending;
  } else if (awaitingReconciliation) {
    completed = null;
  }
  return { completed, setCompleted, reconcileRemoteAddition, onSyncSettled, beginPreferenceRead };
}
