import { useEffect, useRef, useState } from "react";
import { isAuthRedirectError, updateAccountPreferences } from "../../api";
import { beginAccountPreferenceWrite, finishAccountPreferenceWrite, isCurrentAccountPreferenceWrite } from "../../appData/session/accentColorWrite";
import { useAppData } from "../../appData";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import { captureAppOperationError } from "../../observability/appOperationObservation";

type AccountTogglePreference = "reviewReactionAnimationsEnabled" | "aiChatSuggestionsEnabled";

/** Saves one on/off account preference: applied at once, confirmed by the server, restored on failure. */
export function useAccountTogglePreference(field: AccountTogglePreference): Readonly<{
  errorMessage: string;
  isDisabled: boolean;
  save: (nextEnabled: boolean) => void;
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
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const technicalErrorMessage = t("appError.technicalError.message");

  useEffect(() => {
    if (session === null || isSessionVerified === false) {
      return;
    }

    let isCancelled = false;

    async function refreshPreferencesOnOpen(): Promise<void> {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      try {
        await refreshAccountPreferences();
        indexedDbOpenRecoveryState.throwIfFailed();
        if (isCancelled === false) {
          setErrorMessage("");
        }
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

  async function persist(nextEnabled: boolean): Promise<void> {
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
    const previousEnabled = currentSession.preferences[field];
    const write = beginAccountPreferenceWrite(targetUserId, field);

    setIsSubmitting(true);
    setErrorMessage("");
    setAccountPreferences(targetUserId, { [field]: nextEnabled });

    try {
      const response = await updateAccountPreferences(
        { [field]: nextEnabled }, { userId: targetUserId, signal: new AbortController().signal },
      );
      indexedDbOpenRecoveryState.throwIfFailed();
      if (!isCurrentAccountPreferenceWrite(write)) {
        return;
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
      setAccountPreferences(targetUserId, { [field]: previousEnabled });
      if (isAuthRedirectError(error)) {
        return;
      }

      const wasCaptured = capturePreferenceOperationError(error, "account_preferences_update");
      if (wasCaptured) {
        showCapturedTechnicalError(error);
        setErrorMessage(technicalErrorMessage);
      } else {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      finishAccountPreferenceWrite(write);
      if (indexedDbOpenRecoveryState.hasFailed() === false) {
        setIsSubmitting(false);
      }
    }
  }

  return {
    errorMessage,
    isDisabled: isSubmitting || isSessionVerified === false || session === null,
    save: (nextEnabled) => { void persist(nextEnabled); },
  };
}
