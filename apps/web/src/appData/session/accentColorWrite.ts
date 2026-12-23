import { readEntitlementIdentityGeneration, subscribeToEntitlement } from "../../premium/entitlementStore";
import { reviewTimingFields, reviewTimingRead, type AccountPreferences, type SessionInfo } from "../../types/account";

type AccountPreferenceWrite = Readonly<{
  userId: string;
  generation: number;
  field: keyof AccountPreferences;
}>;
let pendingWrites: ReadonlyArray<AccountPreferenceWrite> = [];
let latestWrites: Partial<Record<keyof AccountPreferences, AccountPreferenceWrite>> = {};
type AccountPreferenceRead = Readonly<{
  generation: number;
  startedAt: number;
  latest: typeof latestWrites;
  pending: typeof pendingWrites;
}>;
const writeListeners = new Set<() => void>();

export function subscribeToAccountPreferenceWrites(listener: () => void): () => void {
  writeListeners.add(listener);
  return (): void => { writeListeners.delete(listener); };
}

function notifyWriteListeners(): void {
  writeListeners.forEach((listener) => listener());
}

// Shared confirmations and overlapping GETs can originate in different tabs.
export function preferenceRequestTime(): number {
  return performance.timeOrigin + performance.now();
}

export function beginAccountPreferenceRead(): AccountPreferenceRead {
  return { generation: readEntitlementIdentityGeneration(), startedAt: preferenceRequestTime(), latest: latestWrites, pending: pendingWrites };
}

export function readCardAdditionPreferences(preferences: AccountPreferences): Pick<
  AccountPreferences, "firstCardAdditionOnboardingCompleted" | "firstCardAdditionOnboardingResetAt"
> {
  return {
    firstCardAdditionOnboardingCompleted: preferences.firstCardAdditionOnboardingCompleted,
    ...(preferences.firstCardAdditionOnboardingResetAt === undefined ? {}
      : { firstCardAdditionOnboardingResetAt: preferences.firstCardAdditionOnboardingResetAt }),
  };
}

export function hasPendingAccountPreferenceWrite(userId: string | null, field: keyof AccountPreferences): boolean {
  return pendingWrites.some((write) => write.userId === userId
    && write.field === field
    && write.generation === readEntitlementIdentityGeneration());
}

export function beginAccountPreferenceWrite(userId: string, field: keyof AccountPreferences): AccountPreferenceWrite {
  const write: AccountPreferenceWrite = { userId, field, generation: readEntitlementIdentityGeneration() };
  pendingWrites = [...pendingWrites, write];
  latestWrites = { ...latestWrites, [field]: write };
  notifyWriteListeners();
  return write;
}

export function isCurrentAccountPreferenceWrite(write: AccountPreferenceWrite): boolean {
  return write.generation === readEntitlementIdentityGeneration() && latestWrites[write.field] === write;
}

export function finishAccountPreferenceWrite(write: AccountPreferenceWrite): void {
  pendingWrites = pendingWrites.filter((pending) => pending !== write);
  notifyWriteListeners();
}

/** A GET overlapping a preference PATCH cannot replace that write's optimistic or completed value. */
export function mergeRefreshedSessionPreferences(
  previous: SessionInfo,
  refreshed: SessionInfo,
  read: AccountPreferenceRead,
): SessionInfo {
  if (previous.userId !== refreshed.userId) return refreshed;
  const lastRead = previous.preferences[reviewTimingRead];
  if (lastRead?.generation === read.generation && lastRead.startedAt > read.startedAt) {
    return { ...refreshed, preferences: previous.preferences };
  }
  const overlaps = (field: keyof AccountPreferences): boolean => {
    const key = field === "followSystemAppearance" ? "theme" : field;
    const write = latestWrites[key];
    return write !== undefined && write.userId === previous.userId && write.generation === read.generation
      && (read.latest[key] !== write || read.pending.includes(write));
  };
  const keys = Object.keys(refreshed.preferences) as Array<keyof AccountPreferences>;
  const protectedValues = Object.fromEntries(keys.filter(overlaps).map((field) => [field, previous.preferences[field]]));
  const versions = { ...previous.preferences.reviewTimingVersions };
  for (const field of reviewTimingFields) {
    if ((versions[field] ?? 0) > read.startedAt) protectedValues[field] = previous.preferences[field];
    else if (!overlaps(field)) versions[field] = read.startedAt;
  }
  return { ...refreshed, preferences: {
    ...refreshed.preferences,
    ...protectedValues,
    [reviewTimingRead]: { generation: read.generation, startedAt: read.startedAt },
    reviewTimingVersions: versions,
    pendingReviewTiming: previous.preferences.pendingReviewTiming,
    firstCardAdditionOnboardingCompleted: previous.preferences.firstCardAdditionOnboardingCompleted,
    firstCardAdditionOnboardingResetAt: previous.preferences.firstCardAdditionOnboardingResetAt,
  } };
}

type AccentColorWriter = Readonly<{
  save: (color: string, signal: AbortSignal) => Promise<string>;
  apply: (color: string) => void;
  onError: (error: unknown) => void;
}>;

type PendingAccentColor = {
  write: AccountPreferenceWrite;
  confirmedColor: string;
  queuedColor: string | null;
  readyAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  isSaving: boolean;
  controller: AbortController;
  unsubscribe: () => void;
  writer: AccentColorWriter;
};

// Keep one in-flight PATCH and one latest value across editor navigation.
let pendingAccentColor: PendingAccentColor | null = null;

function finishAccentColor(pending: PendingAccentColor): void {
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
  }
  pending.unsubscribe();
  if (pendingAccentColor === pending) {
    pendingAccentColor = null;
    finishAccountPreferenceWrite(pending.write);
  }
}

function scheduleAccentColor(pending: PendingAccentColor): void {
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
  }
  pending.timer = setTimeout(() => {
    pending.timer = null;
    void savePendingAccentColor(pending);
  }, Math.max(0, pending.readyAt - Date.now()));
}

async function savePendingAccentColor(pending: PendingAccentColor): Promise<void> {
  if (pending.isSaving) {
    return;
  }
  if (!isCurrentAccountPreferenceWrite(pending.write)) {
    finishAccentColor(pending);
    return;
  }
  const color = pending.queuedColor;
  if (color === null) {
    finishAccentColor(pending);
    return;
  }
  pending.queuedColor = null;
  pending.isSaving = true;
  try {
    const savedColor = await pending.writer.save(color, pending.controller.signal);
    if (isCurrentAccountPreferenceWrite(pending.write)) {
      pending.confirmedColor = savedColor;
      if (pending.queuedColor === null) {
        pending.writer.apply(savedColor);
      }
    }
  } catch (error) {
    if (isCurrentAccountPreferenceWrite(pending.write)) {
      if (pending.queuedColor === null) {
        pending.writer.apply(pending.confirmedColor);
      }
      pending.writer.onError(error);
    }
  } finally {
    pending.isSaving = false;
    if (isCurrentAccountPreferenceWrite(pending.write) && pending.queuedColor !== null) {
      scheduleAccentColor(pending);
    } else {
      finishAccentColor(pending);
    }
  }
}

export function queueAccentColorWrite(
  userId: string,
  color: string,
  previousColor: string,
  writer: AccentColorWriter,
): void {
  if (pendingAccentColor !== null && !isCurrentAccountPreferenceWrite(pendingAccentColor.write)) {
    pendingAccentColor.controller.abort();
    finishAccentColor(pendingAccentColor);
  }
  let pending = pendingAccentColor;
  if (pending === null) {
    const controller = new AbortController();
    const write = beginAccountPreferenceWrite(userId, "accentColor");
    pending = {
      write, confirmedColor: previousColor, queuedColor: null, readyAt: 0,
      timer: null, isSaving: false, controller, writer,
      unsubscribe: subscribeToEntitlement(() => {
        if (!isCurrentAccountPreferenceWrite(write)) {
          controller.abort();
          if (pendingAccentColor?.write === write) {
            finishAccentColor(pendingAccentColor);
          }
        }
      }),
    };
    pendingAccentColor = pending;
  }
  pending.writer = writer;
  pending.queuedColor = color;
  pending.readyAt = Date.now() + 250;
  writer.apply(color);
  scheduleAccentColor(pending);
}
