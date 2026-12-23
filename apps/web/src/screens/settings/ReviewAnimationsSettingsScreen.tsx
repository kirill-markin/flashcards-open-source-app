import type { ReactElement } from "react";
import { useAppData } from "../../appData";
import { useI18n } from "../../i18n";
import { useCanCustomizeStyle, useEffectiveReviewReactionAnimationsEnabled } from "../../premium/styleSettings";
import { SettingsGroup, SettingsShell } from "./SettingsShared";
import { StylePreviewPanel, StyleToggleCard, useStylePreviewEditor } from "./StylePreviewControls";
import { useAccountTogglePreference } from "./useAccountTogglePreference";

export function ReviewAnimationsSettingsScreen(): ReactElement {
  const { isSessionVerified } = useAppData();
  const { t } = useI18n();
  const { isKnownFree, change } = useStylePreviewEditor();
  const canCustomize = useCanCustomizeStyle();
  const isEnabled = useEffectiveReviewReactionAnimationsEnabled();
  const { errorMessage, isDisabled, save } = useAccountTogglePreference("reviewReactionAnimationsEnabled");

  function chooseEnabled(nextEnabled: boolean): void {
    if (canCustomize) {
      save(nextEnabled);
      return;
    }
    void change("review_animations", nextEnabled);
  }

  return (
    <SettingsShell
      title={t("reviewAnimationsSettings.title")}
      subtitle={t("reviewAnimationsSettings.subtitle")}
      activeTab="general"
    >
      <SettingsGroup testId="review-animations-settings-card">
        <StyleToggleCard
          title={t("reviewAnimationsSettings.toggleTitle")}
          description={t("reviewAnimationsSettings.toggleDescription")}
          testId="review-animations"
          enabled={isEnabled}
          disabled={isDisabled}
          isKnownFree={isKnownFree}
          onChange={chooseEnabled}
        />
        {errorMessage !== "" ? <p className="error-banner" role="alert">{errorMessage}</p> : null}
        {isSessionVerified === false ? <p className="subtitle">{t("loading.restoringSession")}</p> : null}
      </SettingsGroup>
      <StylePreviewPanel setting="review_animations" />
    </SettingsShell>
  );
}
