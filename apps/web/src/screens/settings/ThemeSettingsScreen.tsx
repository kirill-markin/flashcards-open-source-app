import { useEffect, useRef, useState, type ReactElement } from "react";
import { isAuthRedirectError, updateAccountPreferences } from "../../api";
import { beginAccountPreferenceWrite, finishAccountPreferenceWrite, isCurrentAccountPreferenceWrite } from "../../appData/session/accentColorWrite";
import { useAppData } from "../../appData";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { useAccountTheme } from "../../premium/theme";
import { appThemeSelections, readThemePreferences, themeSelectionPreferences, themeSelectionUpdate } from "../../premium/themeSelection";
import { defaultAppTheme, type AppThemeSelection } from "../../types/account";
import { SettingsGroup, SettingsShell } from "./SettingsShared";
import { AccentTextColorPreview, StyleIndicator, StylePreviewPanel, useStylePreviewEditor } from "./StylePreviewControls";

export function ThemeSettingsScreen(): ReactElement {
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
  const { isKnownFree, change } = useStylePreviewEditor();
  const { effectiveSelection, canCustomize } = useAccountTheme();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const isChoiceDisabled = isSubmitting || isSessionVerified === false || session === null;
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

  async function persistTheme(nextSelection: AppThemeSelection): Promise<void> {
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
    const previousPreferences = readThemePreferences(currentSession.preferences);
    const write = beginAccountPreferenceWrite(targetUserId, "theme");

    setIsSubmitting(true);
    setErrorMessage("");
    setAccountPreferences(targetUserId, themeSelectionPreferences(nextSelection));

    try {
      const response = await updateAccountPreferences(themeSelectionUpdate(nextSelection));
      indexedDbOpenRecoveryState.throwIfFailed();
      if (!isCurrentAccountPreferenceWrite(write)) {
        return;
      }
      setAccountPreferences(targetUserId, readThemePreferences(response.preferences));
      await refreshPreferencesAfterPatch();
      indexedDbOpenRecoveryState.throwIfFailed();
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (!isCurrentAccountPreferenceWrite(write)) {
        return;
      }
      setAccountPreferences(targetUserId, previousPreferences);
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

  function chooseTheme(nextSelection: AppThemeSelection): void {
    if (canCustomize) {
      void persistTheme(nextSelection);
      return;
    }
    void change("theme", nextSelection);
  }

  return (
    <SettingsShell title={t("themeSettings.title")} subtitle={t("themeSettings.subtitle")} activeTab="general">
      <SettingsGroup>
        <fieldset className="accent-presets" disabled={isChoiceDisabled}>
          <legend>{t("themeSettings.title")}</legend>
          {appThemeSelections.map((selection) => (
            <label className="content-card accent-option" key={selection}>
              <input
                type="radio"
                name="app-theme"
                checked={effectiveSelection === selection}
                onChange={() => chooseTheme(selection)}
                data-testid={`theme-option-${selection}`}
              />
              <span>
                {t(`themeSettings.${selection}`)}
                {isKnownFree && selection !== defaultAppTheme ? <StyleIndicator changed={effectiveSelection === selection} /> : null}
              </span>
            </label>
          ))}
        </fieldset>
        <AccentTextColorPreview setting="theme" />
        {errorMessage !== "" ? <p className="error-banner" role="alert">{errorMessage}</p> : null}
        {isSessionVerified === false ? <p className="subtitle">{t("loading.restoringSession")}</p> : null}
      </SettingsGroup>
      <StylePreviewPanel setting="theme" />
    </SettingsShell>
  );
}
