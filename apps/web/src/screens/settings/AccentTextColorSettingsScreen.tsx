import type { ReactElement } from "react";
import { useAppData } from "../../appData";
import { useI18n } from "../../i18n";
import { useAccountAccentColor } from "../../premium/accentColor";
import { accentTextColors, defaultAccentTextColor, type AccentTextColor } from "../../types/account";
import { SettingsGroup, SettingsShell } from "./SettingsShared";
import { AccentTextColorPreview, StyleIndicator, StylePreviewPanel, useStylePreviewEditor } from "./StylePreviewControls";
import { useAccountStylePreference } from "./useAccountStylePreference";

export function AccentTextColorSettingsScreen(): ReactElement {
  const { isSessionVerified } = useAppData();
  const { t } = useI18n();
  const { isKnownFree, change } = useStylePreviewEditor();
  const { effectiveTextColor, canCustomize } = useAccountAccentColor();
  const { errorMessage, isDisabled, save } = useAccountStylePreference("accentTextColor");

  function chooseTextColor(selection: AccentTextColor): void {
    if (canCustomize) {
      save(selection);
      return;
    }
    void change("accent_text_color", selection);
  }

  return (
    <SettingsShell title={t("accentTextColorSettings.title")} subtitle={null} activeTab="general">
      <SettingsGroup>
        <fieldset className="accent-presets" disabled={isDisabled}>
          <legend>{t("accentTextColorSettings.title")}</legend>
          {accentTextColors.map((selection) => (
            <label className="content-card accent-option" key={selection}>
              <input
                type="radio"
                name="accent-text-color"
                checked={effectiveTextColor === selection}
                onChange={() => chooseTextColor(selection)}
                data-testid={`accent-text-color-option-${selection}`}
              />
              <span>
                {t(`accentTextColorSettings.${selection}`)}
                {isKnownFree && selection !== defaultAccentTextColor ? <StyleIndicator changed={effectiveTextColor === selection} /> : null}
              </span>
            </label>
          ))}
        </fieldset>
        <AccentTextColorPreview setting="accent_text_color" />
        {errorMessage !== "" ? <p className="error-banner" role="alert">{errorMessage}</p> : null}
        {!isSessionVerified ? <p className="subtitle">{t("loading.restoringSession")}</p> : null}
      </SettingsGroup>
      <StylePreviewPanel setting="accent_text_color" />
    </SettingsShell>
  );
}
