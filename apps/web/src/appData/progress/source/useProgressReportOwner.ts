import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../../api/transport/errors";
import { getCachedSessionAccountId } from "../../../api/transport/transport";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
  type useAppErrorDialog,
} from "../../../appError/AppErrorContext";
import { loadProgressOwner } from "../../../localDb/progress/progress";
import { bindReviewModeSyncAccount, loadCloudSettings, SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import type { ProgressScopeKey } from "../../../types";
import type { AppDataContextValue } from "../../context/types";
import { verifiedSyncAccount } from "../../session/cloud/workspaceSessionCloud";
import { runWithWorkspaceSyncLock } from "../../sync/engine/workspaceMaintenanceLock";
import { captureProgressLocalLoadError } from "./pipelines/progressSourcePipelineHelpers";

export type ProgressReportOwner = Readonly<{
  key: string;
  userId: string;
  installationId: string;
  canonicalAccountId: string;
  signal: AbortSignal;
  requireCurrent: () => Promise<void>;
  handleOwnerChange: (error: unknown) => boolean;
}>;

export type PersonalProgressInput = Readonly<{
  session: AppDataContextValue["session"];
  requireSyncCacheOwnerReload: ReturnType<typeof useAppErrorDialog>["requireSyncCacheOwnerReload"];
}>;

export function progressOwnerKey(userId: string, installationId: string, canonicalAccountId: string | undefined): string {
  return JSON.stringify([userId, installationId, canonicalAccountId]);
}

export function useProgressReportOwner(
  data: Pick<AppDataContextValue, "cloudSettings" | "sessionVerificationState" | "activeWorkspace" | "availableWorkspaces">,
  personal: PersonalProgressInput | undefined,
  recovery: IndexedDbOpenRecoveryState,
  scopeKey: ProgressScopeKey | null,
): ProgressReportOwner | null | undefined {
  const { cloudSettings, sessionVerificationState, activeWorkspace } = data;
  const { session, requireSyncCacheOwnerReload } = personal ?? {};
  const [accepted, setAccepted] = useState<(ProgressReportOwner & { bindingKey: string }) | null>(null);
  const userId = cloudSettings?.linkedUserId;
  const installationId = cloudSettings?.installationId;
  const verified = sessionVerificationState === "verified";
  const canonicalAccountId = verified ? session?.canonicalAccountId ?? session?.userId : undefined;
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const hasInactiveWorkspace = data.availableWorkspaces.some((workspace) => workspace.workspaceId !== workspaceId);
  const key = userId && installationId && session?.userId === userId
    ? progressOwnerKey(userId, installationId, canonicalAccountId) : null;
  const bindingKey = JSON.stringify([
    key, scopeKey, workspaceId, session?.userId, verified,
    session?.browserGuestCapabilities?.isGuest === true, [...(session?.linkedAccountIds ?? [])].sort(),
  ]);
  const current = accepted?.bindingKey === bindingKey ? accepted : null;
  const activeBinding = useRef<string | null>(null);

  useEffect(() => {
    if (!userId || !installationId || !session || !requireSyncCacheOwnerReload
      || scopeKey === null || recovery.hasFailed()) return;
    let active = true;
    activeBinding.current = bindingKey;
    const owner = { userId, installationId };
    const requireCurrentAccount = (): void => {
      recovery.throwIfFailed();
      if (verified && getCachedSessionAccountId() !== canonicalAccountId) {
        throw new SyncCacheOwnerChangedError("The progress account changed. Reload the page.");
      }
    };
    const requireCurrent = async (): Promise<void> => {
      recovery.throwIfFailed();
      await loadCloudSettings({ ...owner, syncAccount: verified ? verifiedSyncAccount(session) : undefined });
      requireCurrentAccount();
    };
    const handleOwnerChange = (error: unknown): boolean => {
      const changed = (error instanceof ApiError && error.code === "SESSION_ACCOUNT_CHANGED")
        || (verified && getCachedSessionAccountId() !== canonicalAccountId);
      const failure = changed
        ? new SyncCacheOwnerChangedError("The progress account changed. Reload the page.", { cause: error }) : error;
      if (!(failure instanceof SyncCacheOwnerChangedError)) return false;
      if (activeBinding.current === bindingKey && !recovery.hasFailed()) {
        setAccepted(null);
        requireSyncCacheOwnerReload(failure, () => captureProgressLocalLoadError(failure, {
          operation: "progress_summary_local_load", workspaceId, installationId: owner.installationId,
        }));
      }
      return true;
    };
    if (key === null) {
      if (verified) handleOwnerChange(new SyncCacheOwnerChangedError("The signed-in account does not own this local progress. Reload the page."));
      return;
    }
    const verifyOwner = async (): Promise<string> => {
      // Foreground verification can publish an account union before the active sync binds it.
      if (verified && hasInactiveWorkspace && workspaceId !== null && canonicalAccountId !== userId) {
        const scope = { ...owner, workspaceId };
        await runWithWorkspaceSyncLock(scope, () => bindReviewModeSyncAccount(scope, verifiedSyncAccount(session), () => {
          if (!active) throw new DOMException("Progress owner verification stopped.", "AbortError");
          requireCurrentAccount();
        }));
      }
      await requireCurrent();
      return canonicalAccountId ?? (await loadProgressOwner(owner)).canonicalAccountId;
    };
    void verifyOwner().then((accountId) => {
      if (!active) return;
      setAccepted((previous) => {
        if (previous?.bindingKey === bindingKey && previous.signal === recovery.signal) return previous;
        return {
          ...owner, key, bindingKey, canonicalAccountId: accountId,
          signal: recovery.signal, requireCurrent, handleOwnerChange,
        };
      });
    }).catch((error: unknown) => {
      if (!active || markIndexedDbOpenRecoveryFailureAndCheckActive(recovery, error) || handleOwnerChange(error)) return;
      handleOwnerChange(new SyncCacheOwnerChangedError("Cannot verify local progress ownership. Reload the page.", { cause: error }));
    });
    return () => {
      active = false;
      activeBinding.current = null;
    };
  }, [bindingKey, canonicalAccountId, hasInactiveWorkspace, installationId, key, recovery, requireSyncCacheOwnerReload,
    scopeKey, session, userId, verified, workspaceId]);

  return personal === undefined ? undefined : current;
}
