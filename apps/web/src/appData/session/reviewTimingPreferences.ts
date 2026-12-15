import { ApiContractError, ApiError, ApiNetworkError, bindSessionIdentitySignal, updateAccountPreferences } from "../../api";
import { isRecoverableSessionCsrfPayload } from "../../api/transport/response";
import { getCachedSessionAuthKind } from "../../api/transport/transport";
import { parseReviewTimingUpdate } from "../../apiContracts/account";
import { createBrowserUuidV4 } from "../../browserUuid";
import {
  loadCloudSettings,
  SyncCacheOwnerChangedError,
  type ReviewTimingState,
  type SyncCacheOwner,
  updateReviewTiming,
} from "../../localDb/sync/cloudSettings";
import { readEntitlementIdentityGeneration } from "../../premium/entitlementStore";
import {
  defaultReviewTimingPreferences,
  reviewTimingFields,
  reviewTimingRead,
  type PendingReviewTiming,
  type ReviewTimingField,
  type ReviewTimingPreferences,
  type SessionInfo,
} from "../../types/account";
import type { AppDataContextValue } from "../context/types";
import {
  beginAccountPreferenceWrite,
  finishAccountPreferenceWrite,
  isCurrentAccountPreferenceWrite,
  preferenceRequestTime,
} from "./accentColorWrite";
import { readBrowserGuestVerificationGeneration, requireBrowserGuestVerificationGeneration } from "./guest/browserGuestSession";
import { requireBrowserGuestWritesReady, runWithBrowserGuestLock, runWithBrowserGuestWorkLock } from "./guest/browserGuestStorage";

type TimingSession = Pick<AppDataContextValue,
  "session" | "cloudSettings" | "sessionLoadState" | "isSessionVerified" | "setAccountPreferences"
>;

export function selectReviewTimingPreferences(session: SessionInfo | null): ReviewTimingPreferences {
  if (session === null) return defaultReviewTimingPreferences;
  const pending = session.preferences.pendingReviewTiming;
  return {
    ...defaultReviewTimingPreferences,
    ...parseReviewTimingUpdate(session.preferences, "session", "preferences"),
    ...(pending?.userId === session.userId ? pending.values : {}),
  };
}

export function reconcileReviewTiming(session: SessionInfo, state: ReviewTimingState): SessionInfo {
  const { pendingReviewTiming: pending, confirmedReviewTiming: confirmed } = state;
  const current = session.preferences.pendingReviewTiming;
  const versions = { ...session.preferences.reviewTimingVersions };
  const changed = reviewTimingFields.filter((field) => {
    const version = confirmed?.versions[field];
    const previous = versions[field] ?? 0;
    return version !== undefined && confirmed?.values[field] !== undefined
      && (version > previous || (version === previous && confirmed.values[field] !== session.preferences[field]));
  });
  const samePending = current?.installationId === pending?.installationId && current?.userId === pending?.userId
    && reviewTimingFields.every((field) => current?.revisions[field] === pending?.revisions[field]);
  if (changed.length === 0 && samePending) return session;
  for (const field of changed) versions[field] = confirmed?.versions[field];
  return { ...session, preferences: {
    ...session.preferences,
    ...Object.fromEntries(changed.map((field) => [field, confirmed?.values[field]])),
    reviewTimingVersions: versions,
    pendingReviewTiming: samePending ? current : pending,
  } };
}

// A tab waiting on the delivery lock can see the cleared queue before the rejection arrives.
const localEdits = new Map<ReviewTimingField, Readonly<{
  owner: SyncCacheOwner; generation: number; revision: string;
}>>();

export type ReviewTimingRejection = Pick<PendingReviewTiming, "installationId" | "revisions">;

function readTimingRejection(notice: unknown): ReviewTimingRejection | null {
  if (typeof notice !== "object" || notice === null || !("installationId" in notice)
    || typeof notice.installationId !== "string" || !("revisions" in notice)
    || typeof notice.revisions !== "object" || notice.revisions === null) return null;
  const stored = notice.revisions as Partial<Record<ReviewTimingField, unknown>>;
  const revisions: Partial<Record<ReviewTimingField, string>> = {};
  for (const field of reviewTimingFields) {
    const revision = stored[field];
    if (typeof revision === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(revision)) {
      revisions[field] = revision;
    }
  }
  return Object.keys(revisions).length === 0 ? null : { installationId: notice.installationId, revisions };
}

function channelName(userId: string): string {
  return `flashcards-review-timing:${userId}`;
}

function announceReviewTimingChange(userId: string, rejection: ReviewTimingRejection | null): void {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(channelName(userId));
  channel.postMessage(readTimingRejection(rejection));
  channel.close();
}

export function subscribeToReviewTimingChanges(
  userId: string, reconcile: (rejection: ReviewTimingRejection | null) => void,
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(channelName(userId));
  channel.onmessage = ({ data }: MessageEvent<unknown>) => reconcile(readTimingRejection(data));
  return () => channel.close();
}

export function consumeReviewTimingRejection(
  state: SyncCacheOwner & ReviewTimingState, notice: ReviewTimingRejection,
): boolean {
  if (notice.installationId !== state.installationId) return false;
  let rejected = false;
  for (const [field, edit] of localEdits) {
    if (edit.owner.userId !== state.userId || edit.owner.installationId !== state.installationId
      || edit.generation !== readEntitlementIdentityGeneration() || notice.revisions[field] !== edit.revision) continue;
    localEdits.delete(field);
    if (state.pendingReviewTiming?.revisions[field] === undefined) rejected = true;
  }
  return rejected;
}

function requireOwner(userId: string, cloud: TimingSession["cloudSettings"]): SyncCacheOwner {
  if (cloud?.linkedUserId !== userId) {
    throw new SyncCacheOwnerChangedError("Review preferences require the current local account. Reload the page.");
  }
  return { userId, installationId: cloud.installationId };
}

export function canEditReviewTimingPreferences(data: TimingSession, generation: number): boolean {
  const { session, cloudSettings } = data;
  return session !== null && data.sessionLoadState === "ready" && data.isSessionVerified
    && session.preferences[reviewTimingRead]?.generation === generation
    && cloudSettings?.linkedUserId === session.userId
    && (cloudSettings.cloudState === "guest") === (session.browserGuestCapabilities?.isGuest === true);
}

export async function saveReviewTimingPreferences(
  data: TimingSession,
  update: Partial<ReviewTimingPreferences>,
  readCurrent?: () => TimingSession | null,
): Promise<boolean> {
  const { session } = data;
  const generation = readEntitlementIdentityGeneration();
  if (session === null || !canEditReviewTimingPreferences(data, generation)) {
    throw new SyncCacheOwnerChangedError("Review preferences require the current verified account.");
  }
  const patch = parseReviewTimingUpdate(update, "review timing edit", "preferences");
  const fields = reviewTimingFields.filter((field) => patch[field] !== undefined);
  if (fields.length === 0 || fields.length !== Object.keys(update).length) {
    throw new Error("A review timing edit must contain only review timing fields.");
  }
  const { userId } = session;
  const owner = requireOwner(userId, data.cloudSettings);
  const guest = session.browserGuestCapabilities?.isGuest === true;
  const guestGeneration = guest ? readBrowserGuestVerificationGeneration(userId) : null;
  const requireCurrent = (): SessionInfo => {
    const applied = readCurrent === undefined ? data : readCurrent();
    if (generation !== readEntitlementIdentityGeneration() || applied?.session?.userId !== userId
      || applied.cloudSettings?.installationId !== owner.installationId || !canEditReviewTimingPreferences(applied, generation)) {
      throw new SyncCacheOwnerChangedError("The account changed during the review timing edit.");
    }
    if (guest) {
      requireBrowserGuestVerificationGeneration(userId, guestGeneration);
      requireBrowserGuestWritesReady(userId);
    }
    return applied.session;
  };
  const persist = async (): Promise<boolean> => {
    const revision = createBrowserUuidV4();
    const state = await updateReviewTiming(owner, (current) => {
      const currentSession = requireCurrent();
      const previous = current.pendingReviewTiming;
      // A second save can use the same render even after the first edit was acknowledged.
      const latest = selectReviewTimingPreferences(reconcileReviewTiming(currentSession, current));
      const changed = fields.filter((field) => patch[field] !== latest[field]);
      if (changed.length === 0) return current;
      return { ...current, pendingReviewTiming: {
        ...owner,
        values: { ...previous?.values, ...Object.fromEntries(changed.map((field) => [field, patch[field]])) },
        revisions: { ...previous?.revisions, ...Object.fromEntries(changed.map((field) => [field, revision])) },
      } };
    });
    requireCurrent();
    const pending = state.pendingReviewTiming;
    if (pending === undefined) return false;
    const staged = fields.filter((field) => pending.revisions[field] === revision);
    for (const field of staged) localEdits.set(field, { owner, generation, revision });
    data.setAccountPreferences(userId, { pendingReviewTiming: pending });
    if (staged.length > 0) announceReviewTimingChange(userId, null);
    return staged.length > 0;
  };
  return guest ? runWithBrowserGuestLock("shared", persist) : persist();
}

function removeDeliveredFields(
  current: PendingReviewTiming | undefined,
  delivered: ReadonlyArray<ReviewTimingField>,
): PendingReviewTiming | undefined {
  if (current === undefined) return undefined;
  const values = { ...current.values };
  const revisions = { ...current.revisions };
  for (const field of delivered) {
    delete values[field];
    delete revisions[field];
  }
  return Object.keys(values).length === 0 ? undefined : { ...current, values, revisions };
}

const preferencesEndpoint = "PATCH /me/preferences";

function isPermanentRejection(error: unknown, sent: PendingReviewTiming): boolean {
  if (error instanceof ApiNetworkError) return false;
  if (error instanceof ApiContractError) {
    return error.endpoint === preferencesEndpoint
      && Object.keys(sent.values).some((field) => error.fieldPath === `preferences.${field}`);
  }
  return error instanceof ApiError && error.endpoint === preferencesEndpoint
    && [400, 403, 422].includes(error.statusCode)
    && !isRecoverableSessionCsrfPayload({ code: error.code, error: error.message })
    && error.code !== "ACCOUNT_SCOPE_CHANGED" && error.code !== "AUTH_UNAUTHORIZED"
    && error.code !== "ACCOUNT_PREFERENCES_HUMAN_AUTH_REQUIRED" && error.code !== "GUEST_BROWSER_CHALLENGE_REQUIRED";
}

export async function deliverReviewTimingPreferences(
  owner: SyncCacheOwner,
  guest: boolean,
  signal: AbortSignal,
  publish: (state: ReviewTimingState) => void,
): Promise<void> {
  const { userId, installationId } = owner;
  const guestGeneration = guest ? readBrowserGuestVerificationGeneration(userId) : null;
  const binding = bindSessionIdentitySignal(signal);
  const requireCurrent = (): void => {
    binding.signal.throwIfAborted();
    if (guest) {
      requireBrowserGuestVerificationGeneration(userId, guestGeneration);
      requireBrowserGuestWritesReady(userId);
    }
  };
  const beforeSend = async (): Promise<void> => {
    const settings = await loadCloudSettings();
    const persisted = requireOwner(userId, settings);
    if (persisted.installationId !== installationId || guest !== (settings?.cloudState === "guest")
      || getCachedSessionAuthKind() !== (guest ? "guest" : "registered")) {
      throw new SyncCacheOwnerChangedError("The session or installation changed before sending review preferences.");
    }
    requireCurrent();
  };

  const deliver = async (): Promise<void> => {
    requireCurrent();
    const state = await updateReviewTiming(owner, (current) => current);
    requireCurrent();
    const sent = state.pendingReviewTiming;
    if (sent === undefined) {
      publish(state);
      return;
    }
    const fields = reviewTimingFields.filter((field) => sent.values[field] !== undefined);
    const writes = fields.map((field) => beginAccountPreferenceWrite(userId, field));
    try {
      let confirmed: ReviewTimingState["confirmedReviewTiming"];
      let rejection: unknown = null;
      const startedAt = preferenceRequestTime();
      try {
        const { preferences } = await updateAccountPreferences(sent.values, { userId, signal: binding.signal, beforeSend });
        const mismatch = fields.find((field) => preferences[field] !== sent.values[field]);
        if (mismatch !== undefined) {
          throw new ApiContractError(preferencesEndpoint, `preferences.${mismatch}`, "the submitted value");
        }
        // Only submitted keys take precedence over a GET started while the PATCH was in flight.
        const settledAt = preferenceRequestTime();
        confirmed = {
          values: parseReviewTimingUpdate(preferences, preferencesEndpoint, "preferences"),
          versions: Object.fromEntries(reviewTimingFields.map((field) => [field, fields.includes(field) ? settledAt : startedAt])),
        };
      } catch (error) {
        if (!isPermanentRejection(error, sent)) throw error;
        rejection = error;
      }

      let delivered: ReadonlyArray<ReviewTimingField> = [];
      const remaining = await updateReviewTiming(owner, (current) => {
        requireCurrent();
        delivered = fields.filter((field) => current.pendingReviewTiming?.revisions[field] === sent.revisions[field]);
        return {
          pendingReviewTiming: removeDeliveredFields(current.pendingReviewTiming, delivered),
          confirmedReviewTiming: confirmed ?? current.confirmedReviewTiming,
        };
      });
      requireCurrent();
      if (writes.every(isCurrentAccountPreferenceWrite)) publish(remaining);
      for (const field of delivered) {
        if (localEdits.get(field)?.revision === sent.revisions[field]) localEdits.delete(field);
      }
      if (rejection !== null && delivered.length > 0) {
        const revisions = Object.fromEntries(delivered.map((field) => [field, sent.revisions[field]]));
        announceReviewTimingChange(userId, { installationId, revisions });
        throw rejection;
      }
      announceReviewTimingChange(userId, null);
    } finally {
      writes.forEach(finishAccountPreferenceWrite);
    }
  };
  // Re-read inside the lock so racing reconnects, tabs and edits can only send still-pending revisions.
  const serialize = (): Promise<void> => navigator.locks.request(
    `review-timing:${userId}:${installationId}`, { signal: binding.signal }, deliver,
  );
  try {
    if (guest) await runWithBrowserGuestWorkLock(binding.signal, serialize);
    else await serialize();
  } finally {
    binding.dispose();
  }
}
