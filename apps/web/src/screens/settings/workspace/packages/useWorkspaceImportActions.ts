import { ApiError, bindSessionIdentitySignal, confirmWorkspacePackageImport } from "../../../../api";
import { useAppData } from "../../../../appData";
import { useAppErrorDialog } from "../../../../appError/AppErrorContext";
import { useI18n } from "../../../../i18n";
import {
  assertWorkspacePackageImportCurrent,
  captureWorkspacePackageImport,
  retireWorkspacePackageConfirmation,
  prepareWorkspacePackageConfirmation,
  type WorkspaceImportOptions,
  type WorkspaceImportTagSource,
  type WorkspacePackageImportDraft,
} from "../../../../localDb/sync/workspacePackageConfirmation";
import { captureAppOperationError } from "../../../../observability/appOperationObservation";
import type {
  WorkspacePackageImportConfirmResponse,
  WorkspacePackageImportConfirmSummary,
} from "../../../../types";

export type { WorkspaceImportOptions };

export function useWorkspaceImportActions() {
  const appData = useAppData();
  const appErrorDialog = useAppErrorDialog();
  const { activeWorkspace, cloudSettings, refreshLocalData, session } = appData;
  const { indexedDbOpenRecoveryState } = appErrorDialog;
  const { messages, t, formatCount } = useI18n();
  const workspaceId = activeWorkspace?.workspaceId ?? null;
  const installationId = cloudSettings?.cloudState === "linked" && cloudSettings.installationId.trim() !== ""
    ? cloudSettings.installationId
    : null;
  const technicalErrorMessage = t("appError.technicalError.message");

  function captureWorkspaceImport(
    workspaceId: string,
    installationId: string,
    file: File,
    previous: WorkspacePackageImportDraft | null,
  ): Promise<WorkspacePackageImportDraft> {
    const userId = session?.userId;
    if (userId === undefined) throw new Error(t("workspaceImport.workspaceUnavailable"));
    return captureWorkspacePackageImport({ userId, installationId }, workspaceId, file, previous);
  }

  async function confirmWorkspaceImport(
    draft: WorkspacePackageImportDraft,
    importOptions: WorkspaceImportOptions,
    tagSource: WorkspaceImportTagSource,
  ): Promise<WorkspacePackageImportConfirmResponse> {
    const { owner, workspaceId } = draft;
    const { userId } = owner;
    const binding = bindSessionIdentitySignal(indexedDbOpenRecoveryState.signal);
    try {
      await refreshLocalData();
      const request = await prepareWorkspacePackageConfirmation(draft, importOptions, tagSource, binding.signal);
      binding.signal.throwIfAborted();
      const originalFile = new File([request.bytes], request.fileName, { type: "application/zip" });
      let result: WorkspacePackageImportConfirmResponse;
      try {
        result = await confirmWorkspacePackageImport(workspaceId, originalFile, request.options, {
          userId,
          signal: binding.signal,
          beforeSend: () => assertWorkspacePackageImportCurrent(draft),
        });
      } catch (error) {
        if (!binding.signal.aborted && error instanceof ApiError && ([400, 413, 415, 422].includes(error.statusCode)
          || error.code === "WORKSPACE_PACKAGE_IMPORT_OPERATION_CONFLICT")) {
          await retireWorkspacePackageConfirmation(draft, request, "rejected");
        }
        throw error;
      }
      if (result.summary.cardCount > 0) appData.reconcileCardAdditionOnboarding(owner);
      await retireWorkspacePackageConfirmation(draft, request, "confirmed").catch((error: unknown) => {
        if (!binding.signal.aborted) {
          console.error("Could not clear the confirmed workspace import", { userId, workspaceId, error });
        }
      });
      return result;
    } finally {
      binding.dispose();
    }
  }

  function getImportSuccessMessage(summary: WorkspacePackageImportConfirmSummary): string {
    const importedCardCount = formatCount(summary.cardCount, messages.common.countLabels.card);
    return summary.importTag === null
      ? t("workspaceImport.packageImportSuccess", { count: importedCardCount })
      : t("workspaceImport.packageImportSuccessWithTag", {
        count: importedCardCount,
        tag: summary.importTag,
      });
  }

  function getImportErrorMessage(error: unknown, showCapturedTechnicalError: (error: unknown) => void): string {
    const wasCaptured = captureAppOperationError(error, {
      feature: "settings",
      operation: "workspace_import",
      userId: session?.userId ?? null,
      workspaceId,
      installationId: cloudSettings?.installationId ?? null,
      entityId: workspaceId,
    });
    if (wasCaptured) {
      showCapturedTechnicalError(error);
      return technicalErrorMessage;
    }
    return error instanceof Error ? error.message : String(error);
  }

  return {
    appData,
    appErrorDialog,
    workspaceId,
    installationId,
    technicalErrorMessage,
    captureWorkspaceImport,
    confirmWorkspaceImport,
    getImportSuccessMessage,
    getImportErrorMessage,
  };
}
