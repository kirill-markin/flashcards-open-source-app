import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement, type RefObject } from "react";
import { isAuthRedirectError, updateAccountPreferences } from "../../api";
import { hasPendingAccountPreferenceWrite, queueAccentColorWrite, subscribeToAccountPreferenceWrites } from "../../appData/session/accentColorWrite";
import { useAppData } from "../../appData";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import { captureAppOperationError } from "../../observability/appOperationObservation";
import { accentPresets, displayedAccentColor, useAccountAccentColor } from "../../premium/accentColor";
import { useAccountTheme } from "../../premium/theme";
import { defaultAccentColor } from "../../types/account";
import { SettingsGroup, SettingsShell } from "./SettingsShared";
import { AccentTextColorPreview, PreviewTimerLabel, StyleIndicator, StylePreviewPanel, useStylePreviewEditor } from "./StylePreviewControls";

export function AccentColorSettingsScreen(): ReactElement {
  const userId = useAppData().session?.userId ?? null;
  return <AccentColorEditor key={userId} />;
}

function AccentPreviewShortcut({ active, keepButtonRef }: Readonly<{
  active: boolean;
  keepButtonRef: RefObject<HTMLButtonElement | null>;
}>): ReactElement {
  const { t } = useI18n();
  const timerId = useId();
  const timerRef = useRef<HTMLSpanElement>(null);
  const shortcutRef = useRef<HTMLButtonElement>(null);
  const subtitleRef = useRef<HTMLParagraphElement>(null);
  const [keepVisible, setKeepVisible] = useState(false);
  const [timerAtFocus, setTimerAtFocus] = useState<string | null>(null);
  const focused = timerAtFocus !== null;

  useLayoutEffect(() => {
    if (!active && document.activeElement === shortcutRef.current) {
      subtitleRef.current?.focus({ preventScroll: true });
    }
  }, [active]);

  useEffect(() => {
    const button = keepButtonRef.current;
    if (!active || button === null) return;
    const observer = new IntersectionObserver(([entry]) => {
      setKeepVisible(entry.intersectionRatio === 1);
    }, { threshold: 1 });
    observer.observe(button);
    return () => observer.disconnect();
  }, [active, keepButtonRef]);

  function showActions(): void {
    const button = keepButtonRef.current;
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "center" });
  }

  return (
    <div className="accent-preview-summary" data-preview={active && (!keepVisible || focused)}>
      <p ref={subtitleRef} className="subtitle" tabIndex={-1}>{t("accentColorSettings.subtitle")}</p>
      <button ref={shortcutRef} type="button" className="ghost-btn" data-testid="accent-preview-shortcut"
        disabled={!active && !focused} aria-label={t("stylePreview.keep")} aria-describedby={timerId}
        onFocus={() => setTimerAtFocus(timerRef.current?.textContent ?? null)}
        onBlur={() => setTimerAtFocus(null)} onClick={showActions}>
        <span ref={timerRef} id={focused ? undefined : timerId} aria-hidden="true"><PreviewTimerLabel /></span>
        {focused ? <span id={timerId} hidden>{timerAtFocus}</span> : null}
        <span>{t("stylePreview.keep")} <span aria-hidden="true">↓</span></span>
      </button>
    </div>
  );
}

function AccentColorEditor(): ReactElement {
  const { session, activeWorkspace, cloudSettings, isSessionVerified, setAccountPreferences, refreshAccountPreferences } = useAppData();
  const { indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const { t } = useI18n();
  const { isKnownFree, active, change } = useStylePreviewEditor();
  const keepButtonRef = useRef<HTMLButtonElement>(null);
  const { effectiveColor, canCustomize } = useAccountAccentColor();
  const { effectiveTheme } = useAccountTheme();
  const [customColor, setCustomColor] = useState(effectiveColor);
  const [errorMessage, setErrorMessage] = useState("");
  const mountedRef = useRef(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const isSaving = useSyncExternalStore(
    subscribeToAccountPreferenceWrites,
    () => hasPendingAccountPreferenceWrite(session?.userId ?? null, "accentColor"),
  );
  const isDisabled = !isSessionVerified || session === null;
  const isCustomSelected = !accentPresets.some((preset) => preset.color === effectiveColor);
  const isValidCustomColor = customColor.length === 7 && /^#[0-9a-fA-F]{6}$/.test(customColor);

  useEffect(() => {
    mountedRef.current = true;
    return (): void => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setCustomColor((draft) => /^#[0-9a-fA-F]{6}$/.test(draft) ? effectiveColor : draft);
  }, [effectiveColor]);

  function showPreferenceError(error: unknown, operation: "account_preferences_refresh" | "account_preferences_update"): void {
    if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)
      || isAuthRedirectError(error)) {
      return;
    }
    const wasCaptured = captureAppOperationError(error, {
      feature: "settings",
      operation,
      userId: session?.userId ?? null,
      workspaceId: activeWorkspace?.workspaceId ?? null,
      installationId: cloudSettings?.installationId ?? null,
      entityId: null,
    });
    if (wasCaptured || operation === "account_preferences_update") {
      showCapturedTechnicalError(error);
    }
    if (mountedRef.current) {
      setErrorMessage(wasCaptured ? t("appError.technicalError.message")
        : error instanceof Error ? error.message : String(error));
    }
  }

  useEffect(() => {
    if (session === null || !isSessionVerified || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    let cancelled = false;
    void refreshAccountPreferences().catch((error: unknown) => {
      if (!cancelled) {
        showPreferenceError(error, "account_preferences_refresh");
      }
    });
    return (): void => { cancelled = true; };
  }, [indexedDbOpenRecoveryState, isSessionVerified, refreshAccountPreferences, session?.userId]);

  function persistColor(color: string): void {
    const currentSession = sessionRef.current;
    if (!mountedRef.current || currentSession === null
      || !isSessionVerified || indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }
    setCustomColor(color);
    setErrorMessage("");
    const userId = currentSession.userId;
    queueAccentColorWrite(userId, color, currentSession.preferences.accentColor, {
      apply: (nextColor): void => setAccountPreferences(userId, { accentColor: nextColor }),
      save: async (nextColor, signal): Promise<string> => {
        indexedDbOpenRecoveryState.throwIfFailed();
        const response = await updateAccountPreferences({ accentColor: nextColor }, { userId, signal });
        indexedDbOpenRecoveryState.throwIfFailed();
        return response.preferences.accentColor;
      },
      onError: (error): void => showPreferenceError(error, "account_preferences_update"),
    });
  }

  function chooseColor(color: string): void {
    if (isDisabled) {
      return;
    }
    if (canCustomize) {
      persistColor(color);
      return;
    }
    setCustomColor(color);
    void change("accent_color", color);
  }

  return (
    <SettingsShell
      title={t("accentColorSettings.title")}
      subtitle={t("accentColorSettings.subtitle")}
      activeTab="general"
      panelClassName={isKnownFree ? "accent-preview-settings" : undefined}
      headerAction={isKnownFree ? (
        <AccentPreviewShortcut active={active?.changes.accent_color !== undefined} keepButtonRef={keepButtonRef} />
      ) : undefined}
    >
      <SettingsGroup>
        <fieldset className="accent-presets" disabled={isDisabled}>
          <legend>{t("accentColorSettings.title")}</legend>
          {accentPresets.map((preset) => (
            <label className="content-card accent-option" key={preset.name}>
              <input
                type="radio"
                name="accent-color"
                checked={effectiveColor === preset.color}
                onChange={() => chooseColor(preset.color)}
                data-testid={`accent-preset-${preset.name}`}
              />
              <span className="accent-swatch" style={{ backgroundColor: displayedAccentColor(preset.color, effectiveTheme) }} aria-hidden="true" />
              <span>
                {t(`accentColorSettings.${preset.name}`)}
                {isKnownFree && preset.color !== defaultAccentColor ? <StyleIndicator changed={effectiveColor === preset.color} /> : null}
              </span>
              <span className="badge">{preset.color}</span>
            </label>
          ))}
        </fieldset>
      </SettingsGroup>
      <SettingsGroup title={t("accentColorSettings.custom")}>
        <div className="content-card accent-custom" data-selected={isCustomSelected}>
          {isCustomSelected ? (
            <span className="badge accent-custom-selected" data-testid="accent-custom-selected">
              <span aria-hidden="true">✓</span>
              {t("common.active")}
            </span>
          ) : null}
          <label className="accent-custom-picker">
            <span>
              {t("accentColorSettings.custom")}
              {isKnownFree ? <StyleIndicator changed={isCustomSelected} /> : null}
            </span>
            <input
              type="color"
              value={isValidCustomColor ? customColor : effectiveColor}
              disabled={isDisabled}
              onChange={(event) => {
                const color = event.target.value.toUpperCase();
                chooseColor(color);
              }}
              data-testid="accent-custom-picker"
            />
          </label>
          <label className="accent-custom-hex">
            {t("accentColorSettings.hex")}
            <input
              type="text"
              className="settings-input"
              dir="ltr"
              value={customColor}
              onChange={(event) => {
                const draft = event.target.value;
                setCustomColor(draft);
                if (/^#[0-9a-fA-F]{6}$/.test(draft)) {
                  chooseColor(draft.toUpperCase());
                }
              }}
              pattern="#[0-9a-fA-F]{6}"
              maxLength={7}
              required
              spellCheck={false}
              disabled={isDisabled}
              aria-describedby="accent-hex-help"
              data-testid="accent-custom-hex"
            />
          </label>
          <p id="accent-hex-help" className="subtitle">{t("accentColorSettings.hexHelp")}</p>
        </div>
        <p className="subtitle" data-testid="accent-current-color">{t("accentColorSettings.current", { color: effectiveColor })}</p>
        <AccentTextColorPreview setting="accent_color" />
        {isSaving ? <p className="subtitle" role="status">{t("accentColorSettings.saving")}</p> : null}
        {errorMessage !== "" ? <p className="error-banner" role="alert">{errorMessage}</p> : null}
        {!isSessionVerified ? <p className="subtitle">{t("loading.restoringSession")}</p> : null}
      </SettingsGroup>
      <StylePreviewPanel setting="accent_color" keepButtonRef={keepButtonRef} />
    </SettingsShell>
  );
}
