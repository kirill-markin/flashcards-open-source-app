import { useEffect, useInsertionEffect, useRef, useState } from "react";
import { BrowserGuestSessionInvalidatedError } from "../../../api/transport/transport";
import { WorkspaceMaintenancePendingError } from "../../../appData/sync/engine/workspaceMaintenanceLock";
import type { AppDataContextValue } from "../../../appData/context/types";
import { subscribeToWorkspaceLocalDataChangesFromOtherTabs } from "../../../appData/sync/engine/otherTabWorkspaceChanges";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../../appError/AppErrorContext";
import { useI18n } from "../../../i18n";
import { closeDatabaseAfter } from "../../../localDb/core/database";
import { IndexedDbStorageFullError } from "../../../localDb/core/indexedDbStorageFull";
import { ReviewCardUnavailableError, reviewModeScope } from "../../../localDb/reviews/reviewModes";
import type { StudyCommit, StudyTap, StudyUndo } from "../../../localDb/reviews/studyActions";
import { emptyStudyState, requestStudyCancellation, requestStudyState, topStudyAction, type StudyOwner } from "../../../localDb/reviews/studyState";
import { runSyncCacheWrite, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { deletePracticeRollbacks, requestPracticeRollbacks, type PracticeRollbacks } from "../../../localDb/sync/practiceRollback";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import { studyStackLimit, type StudyStackEntry } from "../../../types/studyActions";
import { reviewRatingTitle } from "../components/reviewRatingOptions";
import type { PracticeAction, PracticeHistory } from "./practiceSession";

export function studyActionError(
  error: unknown,
  action: PracticeAction | "undo",
  t: ReturnType<typeof useI18n>["t"],
): string | null {
  const title = typeof action === "number" ? reviewRatingTitle(action, t) : t(`reviewScreen.actions.${action}`);
  const message = (reason: string): string => `${title} · ${reason}`;
  if (error instanceof IndexedDbStorageFullError) return message(t("reviewScreen.errors.storageFull"));
  if (error instanceof WorkspaceMaintenancePendingError) return message(error.message);
  if (error instanceof BrowserGuestSessionInvalidatedError) return message(t("app.sessionRestoringActionLocked"));
  if (error instanceof ReviewCardUnavailableError) {
    return message(t(action === "undo" && error.message.startsWith("Study scope unavailable")
      ? "cardMaintenance.targetMissing" : "reviewScreen.errors.studyChanged"));
  }
  if (error instanceof Error && /^(Undo target changed:|Review (hold|Later) changed for card |Study schedule changed for card )/.test(error.message)) {
    return action === "undo" ? t("reviewScreen.errors.undoConflict") : message(t("reviewScreen.errors.studyChanged"));
  }
  return null;
}

type Target = Readonly<{
  owner: string;
  entry: StudyStackEntry | null;
}>;

type PracticeDelivery = {
  readonly runId: string;
  submissions: number;
  readonly reconcile: (history: PracticeHistory) => void;
  rollbacks?: PracticeRollbacks;
};

async function readHistory(owner: StudyOwner, undoIds: ReadonlyArray<string>, readyRun: () => PracticeDelivery | undefined) {
  let practiceRollbacks: PracticeRollbacks | undefined;
  const scope = reviewModeScope(owner.workspaceId, owner);
  let state = emptyStudyState(scope);
  const rolledBackUndoIds = new Set<string>();
  // Local Undo atomically adds a cancellation. Only rollback removes it, even after stack eviction.
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["studyState", "studyCancellations"], owner, (transaction, next) => {
    next(requestStudyState(transaction, scope), (stored) => {
      if (!stored) return;
      state = stored;
      const run = readyRun();
      if (!run) return;
      const { runId } = run;
      const generation = state.practiceRollbackRuns?.get(runId);
      if (generation === undefined) return;
      if (run.rollbacks?.generation === generation) {
        practiceRollbacks = run.rollbacks;
        return;
      }
      next(requestPracticeRollbacks(transaction, scope, runId), (rows) => {
        practiceRollbacks = { runId, generation, cards: new Map(rows.map((row) => [row.cardId, row])) };
      });
    });
    for (const id of undoIds) {
      next(requestStudyCancellation(transaction, scope, id), (row) => {
        if (row === undefined) rolledBackUndoIds.add(id);
      });
    }
  }));
  const { stack, confirmedPracticeTimers } = state;
  return { entry: topStudyAction(state, Date.now()), practice: { stack, rolledBackUndoIds, practiceRollbacks, confirmedPracticeTimers } };
}

export function useStudyHistory(data: AppDataContextValue) {
  const { indexedDbOpenRecoveryState: recovery, requireSyncCacheOwnerReload } = useAppErrorDialog();
  const { t } = useI18n();
  const workspaceId = data.activeWorkspace?.workspaceId;
  const userId = data.session?.userId;
  const installationId = data.cloudSettings?.installationId;
  const guest = data.session?.browserGuestCapabilities?.isGuest === true;
  const owner = workspaceId && userId && installationId && data.cloudSettings?.linkedUserId === userId
    && data.sessionLoadState === "ready" && (!guest || data.isSessionVerified)
    ? JSON.stringify([userId, workspaceId, installationId, guest]) : null;
  const active = useRef<string | null>(null);
  const refreshQueue = useRef({ version: 0, requested: false, reading: false });
  const practiceRun = useRef<PracticeDelivery | undefined>(undefined);
  const practiceUndos = useRef(new Set<string>());
  const writes = useRef(new Set<StudyTap | StudyUndo>());
  const [target, setTarget] = useState<Target | null>(null);
  const [pending, setPending] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const entry = target?.owner === owner ? target.entry : null;

  useInsertionEffect(() => {
    active.current = owner;
    refreshQueue.current = { version: 0, requested: false, reading: false };
    practiceUndos.current.clear();
    writes.current.clear();
    return () => { active.current = null; };
  }, [owner]);

  function report(error: unknown, id: string | null): void {
    if (active.current !== owner || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error)) return;
    const capture = () => captureAppOperationError(error, {
      feature: "review", operation: "review_submit", userId: userId ?? null, workspaceId: workspaceId ?? null,
      installationId: installationId ?? null, entityId: id,
    });
    if (error instanceof SyncCacheOwnerChangedError) {
      requireSyncCacheOwnerReload(error, capture);
      return;
    }
    capture();
    const technical = t("appError.technicalError.message");
    data.setErrorMessage(id === null ? technical : studyActionError(error, "undo", t)
      ?? `${t("reviewScreen.actions.undo")} · ${technical}`);
  }

  async function releasePracticeRollbacks(runId: string, delivered?: number): Promise<void> {
    if (!workspaceId || !userId || !installationId || !owner || recovery.hasFailed()) return;
    const scope = reviewModeScope(workspaceId, { userId });
    let newer = false;
    try {
      await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["studyState"], { userId, installationId }, (transaction, next) => {
        next(requestStudyState(transaction, scope), (state) => {
          const latest = state?.practiceRollbackRuns?.get(runId);
          if (!state || latest === undefined) return;
          if (delivered !== undefined && latest > delivered) {
            newer = true;
            return;
          }
          const practiceRollbackRuns = new Map(state.practiceRollbackRuns);
          practiceRollbackRuns.delete(runId);
          deletePracticeRollbacks(transaction, scope, runId);
          transaction.objectStore("studyState").put({ ...state, practiceRollbackRuns });
        });
      }));
      if (newer && practiceRun.current?.runId === runId) refresh();
    } catch (error) {
      report(error, null);
    }
  }

  function busy(): boolean {
    return writes.current.size > 0 || (practiceRun.current?.submissions ?? 0) > 0;
  }

  function refresh(): void {
    if (!owner || active.current !== owner) return;
    refreshQueue.current.version += 1;
    refreshQueue.current.requested = true;
    void flush();
  }

  async function flush(): Promise<void> {
    const queue = refreshQueue.current;
    if (!owner || !workspaceId || !userId || !installationId || active.current !== owner || recovery.hasFailed()
      || !queue.requested || queue.reading || busy()) return;
    queue.requested = false;
    queue.reading = true;
    const run = practiceRun.current;
    const current = (): boolean => active.current === owner && queue === refreshQueue.current
      && !queue.requested && run === practiceRun.current && !busy();
    try {
      const history = await readHistory({ workspaceId, userId, installationId }, [...practiceUndos.current],
        () => current() ? run : undefined);
      const delivered = history.practice.practiceRollbacks;
      // A prepared tap can start after getAll. Reuse those rows while refreshing the bounded stack.
      if (!current()) {
        if (run && delivered) run.rollbacks = delivered;
        queue.requested = true;
        return;
      }
      if (run) run.rollbacks = undefined;
      setTarget({ owner, entry: history.entry });
      run?.reconcile(history.practice);
      if (delivered) await releasePracticeRollbacks(delivered.runId, delivered.generation);
    } catch (error) {
      if (queue !== refreshQueue.current || queue.requested) return;
      setTarget(null);
      report(error, null);
    } finally {
      queue.reading = false;
      if (queue === refreshQueue.current && queue.requested) void flush();
    }
  }

  function updatePending(): void {
    setPending(busy());
    if (refreshQueue.current.requested) void flush();
  }

  useEffect(() => {
    setPending(busy());
    if (!owner || !userId || !workspaceId) {
      setTarget(null);
      return;
    }
    refresh();
    const resume = (event: PageTransitionEvent): void => { if (event.persisted) refresh(); };
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", refresh);
    const unsubscribe = subscribeToWorkspaceLocalDataChangesFromOtherTabs(userId, workspaceId, refresh);
    return () => {
      unsubscribe();
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("focus", refresh);
    };
  }, [owner, data.localReadVersion, data.syncAppliedRemoteChangesVersion, data.isSyncing]);

  useEffect(() => {
    if (!entry) return;
    const remaining = Date.parse(entry.occurredAt) + 86_400_000 - Date.now();
    const timeout = window.setTimeout(refresh, remaining > 0 ? remaining : 60_000);
    return () => window.clearTimeout(timeout);
  }, [entry]);

  async function save(tap: StudyTap | StudyUndo): Promise<StudyCommit> {
    const queue = refreshQueue.current;
    const started = queue.version;
    if (queue.reading) queue.requested = true;
    writes.current.add(tap);
    setPending(true);
    try {
      const result = await data.submitStudyItem(tap);
      if (owner && active.current === owner && queue === refreshQueue.current) {
        if (tap.kind === "undo" && "sessionId" in result.entry.payload) {
          const ids = practiceUndos.current;
          ids.delete(tap.targetActionId);
          ids.add(tap.targetActionId);
          if (ids.size > studyStackLimit) ids.delete(ids.values().next().value!);
        }
        if (queue.version === started) {
          setTarget({ owner, entry: result.top });
        } else {
          // A tab or sync may have advanced the stack while onboarding persisted after this commit.
          setTarget(null);
        }
      }
      return result;
    } catch (error) {
      if (queue === refreshQueue.current) refresh();
      throw error;
    } finally {
      writes.current.delete(tap);
      updatePending();
    }
  }

  async function undo(practiceTimer: StudyUndo["practiceTimer"]): Promise<StudyCommit | null> {
    if (!entry || !owner || active.current !== owner || recovery.hasFailed() || busy()) return null;
    setUndoing(true);
    try {
      const result = await save({ kind: "undo", targetActionId: entry.actionId, tappedAtMillis: Date.now(), practiceTimer });
      return active.current === owner ? result : null;
    } catch (error) {
      report(error, entry.actionId);
      return null;
    } finally {
      setUndoing(false);
    }
  }

  return { entry, practiceRun, updatePending, releasePracticeRollbacks, pending, undoing, undo, save };
}
