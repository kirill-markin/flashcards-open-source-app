import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { bindIndexedDbOpenRecoverySignal } from "../api/transport/transport";
import { type TranslationKey, type TranslationValues, useI18n } from "../i18n";
import {
  isIndexedDbOpenRecoveryError,
  type IndexedDbOpenRecoveryError,
} from "../localDb/core/indexedDbOpenRecovery";
import type { SyncCacheOwnerChangedError } from "../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../observability/appOperationObservation";
import {
  captureWebException,
  type WebAppOperation,
  type WebObservationFeature,
} from "../observability/webObservability";
import { AppErrorDialog } from "./AppErrorDialog";
import {
  buildAppErrorPresentation,
  buildReloadRecoveryPresentation,
  type AppErrorAction,
  type AppErrorPresentation,
  type AppErrorPresentationMessages,
  type ReloadRecoveryCardDraft,
} from "./appErrorPresentation";

type AppErrorTranslate = (key: TranslationKey, values?: TranslationValues) => string;

export type AppTechnicalErrorContext = Readonly<{
  feature: WebObservationFeature;
  operation: WebAppOperation;
  userId: string | null;
  workspaceId: string | null;
  installationId: string | null;
  entityId: string | null;
}>;

export type IndexedDbOpenRecoveryState = Readonly<{
  hasFailed: () => boolean;
  isFailed: boolean;
  markFailed: (error: unknown) => IndexedDbOpenRecoveryMarkResult;
  signal: AbortSignal;
  throwIfFailed: () => void;
}>;

export type IndexedDbOpenRecoveryMarkResult = "not_recovery" | "first_failure" | "first_failure_repeat" | "later_failure";

export function isIndexedDbOpenRecoveryFailureMark(result: IndexedDbOpenRecoveryMarkResult): boolean {
  return result !== "not_recovery";
}

export function markIndexedDbOpenRecoveryFailureAndCheckActive(
  state: IndexedDbOpenRecoveryState,
  error: unknown,
): boolean {
  const markResult = state.markFailed(error);
  const hasFailed = state.hasFailed();
  return isIndexedDbOpenRecoveryFailureMark(markResult) || hasFailed;
}

type ReloadCardDraftReader = () => ReloadRecoveryCardDraft | null;

type AppErrorDialogContextValue = Readonly<{
  showTechnicalError: (error: unknown, context: AppTechnicalErrorContext) => boolean;
  showCapturedTechnicalError: (error: unknown) => void;
  showTechnicalErrorPreview: () => void;
  dismiss: () => void;
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  registerReloadCardDraftReader: (readDraft: ReloadCardDraftReader) => () => void;
  requireSyncCacheOwnerReload: (error: SyncCacheOwnerChangedError, captureFailure: () => void) => void;
}>;

type AppErrorDialogProviderProps = Readonly<{
  children: ReactNode;
}>;

const AppErrorDialogContext = createContext<AppErrorDialogContextValue | null>(null);
const AppErrorDialogOpenContext = createContext<boolean>(false);

export function buildPresentationMessages(t: AppErrorTranslate): AppErrorPresentationMessages {
  return {
    technicalError: {
      title: t("appError.technicalError.title"),
      message: t("appError.technicalError.message"),
      close: t("appError.technicalError.close"),
    },
    indexedDbReloadRecovery: {
      title: t("appError.indexedDbReloadRecovery.title"),
      message: t("appError.indexedDbReloadRecovery.message"),
      guidance: t("appError.indexedDbReloadRecovery.guidance"),
      reload: t("appError.indexedDbReloadRecovery.reload"),
    },
    labels: {
      name: t("appError.technicalError.labels.name"),
      message: t("appError.technicalError.labels.message"),
      endpoint: t("appError.technicalError.labels.endpoint"),
      requestId: t("appError.technicalError.labels.requestId"),
      statusCode: t("appError.technicalError.labels.statusCode"),
      code: t("appError.technicalError.labels.code"),
      bodyKind: t("appError.technicalError.labels.bodyKind"),
      attemptCount: t("appError.technicalError.labels.attemptCount"),
      originalErrorName: t("appError.technicalError.labels.originalErrorName"),
      unavailable: t("common.unavailable"),
    },
  };
}

function buildPreviewError(): Error {
  const previewError = new Error("Preview technical failure for dialog testing.");
  previewError.name = "AppErrorPreview";

  return previewError;
}

function getCurrentRoute(): string | null {
  if (typeof window === "undefined") {
    return null;
  }

  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function captureIndexedDbOpenRecoveryFailure(error: IndexedDbOpenRecoveryError): void {
  captureWebException({
    action: "indexed_db_open_recovery_failed",
    error,
    scope: {
      app: "web",
      feature: "app",
      userId: null,
      workspaceId: null,
      installationId: null,
      route: getCurrentRoute(),
      requestId: null,
      statusCode: null,
      code: null,
    },
    details: {
      recoveryOwner: "app_error_dialog_provider",
    },
  });
}

export function AppErrorDialogProvider(props: AppErrorDialogProviderProps): ReactElement {
  const { children } = props;
  const { t } = useI18n();
  const [presentation, setPresentation] = useState<AppErrorPresentation | null>(null);
  const [isReloadRequired, setIsReloadRequired] = useState<boolean>(false);
  const [reloadRecoveryAbortController] = useState<AbortController>(() => new AbortController());
  const firstReloadErrorRef = useRef<Error | null>(null);
  const reloadCardDraftReaderRef = useRef<ReloadCardDraftReader | null>(null);

  const registerReloadCardDraftReader = useCallback((readDraft: ReloadCardDraftReader): (() => void) => {
    reloadCardDraftReaderRef.current = readDraft;
    return () => {
      if (reloadCardDraftReaderRef.current === readDraft) {
        reloadCardDraftReaderRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => bindIndexedDbOpenRecoverySignal(reloadRecoveryAbortController.signal), [
    reloadRecoveryAbortController,
  ]);

  const hasReloadFailure = useCallback((): boolean => firstReloadErrorRef.current !== null, []);

  const throwIfReloadFailed = useCallback((): void => {
    const firstError = firstReloadErrorRef.current;
    if (firstError !== null) {
      throw firstError;
    }
  }, []);

  const latchReloadRecovery = useCallback((
    error: IndexedDbOpenRecoveryError | SyncCacheOwnerChangedError,
    captureFailure: () => void,
  ): IndexedDbOpenRecoveryMarkResult => {
    const firstError = firstReloadErrorRef.current;
    if (firstError === null) {
      firstReloadErrorRef.current = error;
      const cardDraft = isIndexedDbOpenRecoveryError(error) && error.indexedDbErrorName === "VersionError"
        ? reloadCardDraftReaderRef.current?.() ?? null
        : null;
      captureFailure();
      reloadRecoveryAbortController.abort(error);
      setIsReloadRequired(true);
      setPresentation(buildReloadRecoveryPresentation(error, buildPresentationMessages(t), cardDraft));
      return "first_failure";
    }

    return firstError === error ? "first_failure_repeat" : "later_failure";
  }, [reloadRecoveryAbortController, t]);

  const markIndexedDbOpenRecoveryFailed = useCallback((error: unknown): IndexedDbOpenRecoveryMarkResult => {
    if (isIndexedDbOpenRecoveryError(error) === false) {
      return "not_recovery";
    }

    return latchReloadRecovery(error, () => captureIndexedDbOpenRecoveryFailure(error));
  }, [latchReloadRecovery]);

  const requireSyncCacheOwnerReload = useCallback((error: SyncCacheOwnerChangedError, captureFailure: () => void): void => {
    latchReloadRecovery(error, captureFailure);
  }, [latchReloadRecovery]);

  const dismiss = useCallback((): void => {
    if (firstReloadErrorRef.current !== null) {
      return;
    }

    setPresentation(null);
  }, []);

  const performAction = useCallback((action: AppErrorAction): void => {
    if (action.kind === "dismiss") {
      dismiss();
      return;
    }

    window.location.reload();
  }, [dismiss]);

  const showCapturedTechnicalError = useCallback((error: unknown): void => {
    const markResult = markIndexedDbOpenRecoveryFailed(error);
    if (markResult !== "not_recovery") {
      return;
    }

    if (firstReloadErrorRef.current !== null) {
      return;
    }

    setPresentation(buildAppErrorPresentation(error, buildPresentationMessages(t)));
  }, [markIndexedDbOpenRecoveryFailed, t]);

  const showTechnicalError = useCallback((error: unknown, context: AppTechnicalErrorContext): boolean => {
    const markResult = markIndexedDbOpenRecoveryFailed(error);
    if (markResult !== "not_recovery" || firstReloadErrorRef.current !== null) {
      return false;
    }

    const wasCaptured = captureAppOperationError(error, {
      feature: context.feature,
      operation: context.operation,
      userId: context.userId,
      workspaceId: context.workspaceId,
      installationId: context.installationId,
      entityId: context.entityId,
    });

    if (wasCaptured) {
      showCapturedTechnicalError(error);
    }

    return wasCaptured;
  }, [markIndexedDbOpenRecoveryFailed, showCapturedTechnicalError]);

  const showTechnicalErrorPreview = useCallback((): void => {
    if (firstReloadErrorRef.current !== null) {
      return;
    }

    setPresentation(buildAppErrorPresentation(buildPreviewError(), buildPresentationMessages(t)));
  }, [t]);

  const indexedDbOpenRecoveryState = useMemo((): IndexedDbOpenRecoveryState => ({
    hasFailed: hasReloadFailure,
    isFailed: isReloadRequired,
    markFailed: markIndexedDbOpenRecoveryFailed,
    signal: reloadRecoveryAbortController.signal,
    throwIfFailed: throwIfReloadFailed,
  }), [
    hasReloadFailure,
    isReloadRequired,
    markIndexedDbOpenRecoveryFailed,
    reloadRecoveryAbortController,
    throwIfReloadFailed,
  ]);

  const contextValue = useMemo((): AppErrorDialogContextValue => ({
    showTechnicalError,
    showCapturedTechnicalError,
    showTechnicalErrorPreview,
    dismiss,
    indexedDbOpenRecoveryState,
    registerReloadCardDraftReader,
    requireSyncCacheOwnerReload,
  }), [
    dismiss,
    indexedDbOpenRecoveryState,
    registerReloadCardDraftReader,
    requireSyncCacheOwnerReload,
    showCapturedTechnicalError,
    showTechnicalError,
    showTechnicalErrorPreview,
  ]);

  return (
    <AppErrorDialogContext.Provider value={contextValue}>
      <AppErrorDialogOpenContext.Provider value={presentation !== null}>
        {isReloadRequired ? null : children}
      </AppErrorDialogOpenContext.Provider>
      <AppErrorDialog presentation={presentation} onAction={performAction} onDismiss={dismiss} />
    </AppErrorDialogContext.Provider>
  );
}

export function useIsAppErrorDialogOpen(): boolean {
  return useContext(AppErrorDialogOpenContext);
}

export function useAppErrorDialog(): AppErrorDialogContextValue {
  const contextValue = useContext(AppErrorDialogContext);

  if (contextValue === null) {
    throw new Error("useAppErrorDialog must be used within AppErrorDialogProvider");
  }

  return contextValue;
}
