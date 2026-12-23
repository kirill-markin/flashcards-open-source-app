import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { isAuthRedirectError, updateAccountPreferences } from "../../api";
import {
  beginAccountPreferenceWrite, finishAccountPreferenceWrite, hasPendingAccountPreferenceWrite,
  isCurrentAccountPreferenceWrite, subscribeToAccountPreferenceWrites,
} from "../../appData/session/accentColorWrite";
import { useAppData } from "../../appData";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import type { AccountPreferences } from "../../types/account";

type AccountStylePreference = "reviewReactionAnimationsEnabled" | "aiChatSuggestionsEnabled" | "accentTextColor";

export function useAccountStylePreference<Field extends AccountStylePreference>(field: Field): Readonly<{
  errorMessage: string;
  isDisabled: boolean;
  save: (nextValue: AccountPreferences[Field]) => void;
}> {
  const {
    activeWorkspace,
    cloudSettings,
    isSessionVerified,
    refreshAccountPreferences,
    session,
    setAccountPreferences,
  } = useAppData();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const { t } = useI18n();
  const [errorMessage, setErrorMessage] = useState<string>("");
  const isSubmitting = useSyncExternalStore(
    subscribeToAccountPreferenceWrites,
    () => hasPendingAccountPreferenceWrite(session?.userId ?? null, field),
  );
  const mountedRef = useRef(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const technicalErrorMessage = t("appError.technicalError.message");

  useLayoutEffect(() => {
    mountedRef.current = true;
    return (): void => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (session === null || isSessionVerified === false) {
      return;
    }

    setErrorMessage("");
    let isCancelled = false;

    async function refreshPreferencesOnOpen(): Promise<void> {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      try {
        await refreshAccountPreferences();
        indexedDbOpenRecoveryState.throwIfFailed();
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return;
        }
        if (isCancelled || isAuthRedirectError(error)) {
          return;
        }

        const wasCaptured = capturePreferenceOperationError(error, "account_preferences_refresh");
        if (wasCaptured) {
          showCapturedTechnicalError(error);
          setErrorMessage(technicalErrorMessage);
        } else {
          setErrorMessage(error instanceof Error ? error.message : String(error));
        }
      }
    }

    void refreshPreferencesOnOpen();

    return () => {
      isCancelled = true;
    };
  }, [indexedDbOpenRecoveryState, isSessionVerified, refreshAccountPreferences, session?.userId]);

  function capturePreferenceOperationError(error: unknown, operation: "account_preferences_refresh" | "account_preferences_update"): boolean {
    return captureAppOperationError(error, {
      feature: "settings",
      operation,
      userId: session?.userId ?? null,
      workspaceId: activeWorkspace?.workspaceId ?? null,
      installationId: cloudSettings?.installationId ?? null,
      entityId: null,
    });
  }

  async function refreshPreferencesAfterPatch(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    try {
      await refreshAccountPreferences();
      indexedDbOpenRecoveryState.throwIfFailed();
      setErrorMessage("");
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (isAuthRedirectError(error)) {
        return;
      }

      const wasCaptured = capturePreferenceOperationError(error, "account_preferences_refresh");
      if (wasCaptured) {
        showCapturedTechnicalError(error);
        setErrorMessage(technicalErrorMessage);
      } else {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    }
  }

  async function persist(nextValue: AccountPreferences[Field]): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const currentSession = sessionRef.current;
    if (currentSession === null) {
      setErrorMessage(t("app.sessionUnavailable"));
      return;
    }

    if (isSessionVerified === false) {
      setErrorMessage(t("app.sessionRestoringActionLocked"));
      return;
    }

    const targetUserId = currentSession.userId;
    const previousValue = currentSession.preferences[field];
    const write = beginAccountPreferenceWrite(targetUserId, field);

    setErrorMessage("");
    setAccountPreferences(targetUserId, { [field]: nextValue });

    try {
      const response = await updateAccountPreferences(
        { [field]: nextValue }, { userId: targetUserId, signal: new AbortController().signal },
      );
      indexedDbOpenRecoveryState.throwIfFailed();
      if (!isCurrentAccountPreferenceWrite(write)) {
        return;
      }
      if (field === "accentTextColor" && response.preferences[field] !== nextValue) {
        throw new Error(`The server did not confirm the requested accent text color: ${nextValue}.`);
      }
      setAccountPreferences(targetUserId, { [field]: response.preferences[field] });
      await refreshPreferencesAfterPatch();
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (!isCurrentAccountPreferenceWrite(write)) {
        return;
      }
      setAccountPreferences(targetUserId, { [field]: previousValue });
      if (isAuthRedirectError(error)) {
        return;
      }

      const wasCaptured = capturePreferenceOperationError(error, "account_preferences_update");
      if (wasCaptured || (field === "accentTextColor" && !mountedRef.current)) {
        showCapturedTechnicalError(error);
      }
      if (field === "accentTextColor") {
        if (mountedRef.current) setErrorMessage(t("accentTextColorSettings.error"));
      } else {
        setErrorMessage(wasCaptured ? technicalErrorMessage : error instanceof Error ? error.message : String(error));
      }
    } finally {
      finishAccountPreferenceWrite(write);
    }
  }

  return {
    errorMessage,
    isDisabled: isSubmitting || isSessionVerified === false || session === null,
    save: (nextValue) => { void persist(nextValue); },
  };
}
