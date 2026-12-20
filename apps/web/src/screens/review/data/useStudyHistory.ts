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
  practice?: PracticeHistory;
}>;

async function readHistory(owner: StudyOwner, undoIds: ReadonlyArray<string>) {
  const scope = reviewModeScope(owner.workspaceId, owner);
  let state = emptyStudyState(scope);
  const rolledBackUndoIds = new Set<string>();
  // Local Undo atomically adds a cancellation. Only rollback removes it, even after stack eviction.
  await closeDatabaseAfter((database) => runSyncCacheWrite(database, ["studyState", "studyCancellations"], owner, (transaction, next) => {
    next(requestStudyState(transaction, scope), (stored) => { if (stored) state = stored; });
    for (const id of undoIds) {
      next(requestStudyCancellation(transaction, scope, id), (row) => {
        if (row === undefined) rolledBackUndoIds.add(id);
      });
    }
  }));
  return { entry: topStudyAction(state, Date.now()), practice: { stack: state.stack, rolledBackUndoIds } };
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
  const generation = useRef(0);
  const reading = useRef(false);
  const practiceUndos = useRef(new Set<string>());
  const writes = useRef(new Set<StudyTap | StudyUndo>());
  const [target, setTarget] = useState<Target | null>(null);
  const [pending, setPending] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const entry = target?.owner === owner ? target.entry : null;

  useInsertionEffect(() => {
    active.current = owner;
    practiceUndos.current.clear();
    return () => { active.current = null; generation.current += 1; };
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

  async function refresh(): Promise<void> {
    if (!owner || !workspaceId || !userId || !installationId || active.current !== owner || recovery.hasFailed()) return;
    const request = ++generation.current;
    reading.current = true;
    try {
      const history = await readHistory({ workspaceId, userId, installationId }, [...practiceUndos.current]);
      if (request === generation.current) setTarget({ owner, ...history });
    } catch (error) {
      if (request !== generation.current) return;
      setTarget(null);
      report(error, null);
    } finally {
      if (request === generation.current) reading.current = false;
    }
  }

  useEffect(() => {
    if (!owner || !userId || !workspaceId) {
      setTarget(null);
      return;
    }
    const reload = (): void => { void refresh(); };
    reload();
    window.addEventListener("focus", reload);
    const unsubscribe = subscribeToWorkspaceLocalDataChangesFromOtherTabs(userId, workspaceId, reload);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", reload);
    };
  }, [owner, data.localReadVersion, data.syncAppliedRemoteChangesVersion, data.isSyncing]);

  useEffect(() => {
    if (!entry) return;
    const remaining = Date.parse(entry.occurredAt) + 86_400_000 - Date.now();
    const timeout = window.setTimeout(() => void refresh(), remaining > 0 ? remaining : 60_000);
    return () => window.clearTimeout(timeout);
  }, [entry]);

  async function save(tap: StudyTap | StudyUndo): Promise<StudyCommit> {
    const started = reading.current ? null : generation.current;
    writes.current.add(tap);
    setPending(true);
    try {
      const result = await data.submitStudyItem(tap);
      if (owner && active.current === owner) {
        if (tap.kind === "undo" && "sessionId" in result.entry.payload) {
          const ids = practiceUndos.current;
          ids.delete(tap.targetActionId);
          ids.add(tap.targetActionId);
          if (ids.size > studyStackLimit) ids.delete(ids.values().next().value!);
        }
        if (generation.current === started) {
          setTarget({ owner, entry: result.top });
        } else {
          // A tab or sync may have advanced the stack while onboarding persisted after this commit.
          setTarget(null);
          void refresh();
        }
      }
      return result;
    } catch (error) {
      void refresh();
      throw error;
    } finally {
      writes.current.delete(tap);
      setPending(writes.current.size > 0);
    }
  }

  async function undo(): Promise<StudyCommit | null> {
    if (!entry || !owner || active.current !== owner || recovery.hasFailed() || writes.current.size > 0) return null;
    setUndoing(true);
    try {
      const result = await save({ kind: "undo", targetActionId: entry.actionId, tappedAtMillis: Date.now() });
      return active.current === owner ? result : null;
    } catch (error) {
      report(error, entry.actionId);
      return null;
    } finally {
      setUndoing(false);
    }
  }

  const practice = !pending && target?.owner === owner ? target.practice : undefined;
  return { entry, practice, pending, undoing, undo, save };
}
