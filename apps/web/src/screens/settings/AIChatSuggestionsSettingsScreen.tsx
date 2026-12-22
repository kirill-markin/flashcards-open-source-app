import type { ReactElement } from "react";
import { useAppData } from "../../appData";
import { useI18n } from "../../i18n";
import { useCanCustomizeStyle, useEffectiveAIChatSuggestionsEnabled } from "../../premium/styleSettings";
import { SettingsGroup, SettingsShell } from "./SettingsShared";
import { StylePreviewPanel, StyleToggleCard, useStylePreviewEditor } from "./StylePreviewControls";
import { useAccountTogglePreference } from "./useAccountTogglePreference";

export function AIChatSuggestionsSettingsScreen(): ReactElement {
  const { isSessionVerified } = useAppData();
  const { t } = useI18n();
  const { isKnownFree, change } = useStylePreviewEditor();
  const canCustomize = useCanCustomizeStyle();
  const isEnabled = useEffectiveAIChatSuggestionsEnabled();
  const { errorMessage, isDisabled, save } = useAccountTogglePreference("aiChatSuggestionsEnabled");

  function chooseEnabled(nextEnabled: boolean): void {
    if (canCustomize) {
      save(nextEnabled);
      return;
    }
    void change("ai_chat_suggestions", nextEnabled);
  }

  return (
    <SettingsShell
      title={t("aiChatSuggestionsSettings.title")}
      subtitle={t("aiChatSuggestionsSettings.subtitle")}
      activeTab="general"
    >
      <SettingsGroup testId="ai-chat-suggestions-settings-card">
        <StyleToggleCard
          title={t("aiChatSuggestionsSettings.toggleTitle")}
          description={t("aiChatSuggestionsSettings.toggleDescription")}
          testId="ai-chat-suggestions"
          enabled={isEnabled}
          disabled={isDisabled}
          isKnownFree={isKnownFree}
          onChange={chooseEnabled}
        />
        {errorMessage !== "" ? <p className="error-banner" role="alert">{errorMessage}</p> : null}
        {isSessionVerified === false ? <p className="subtitle">{t("loading.restoringSession")}</p> : null}
      </SettingsGroup>
      <StylePreviewPanel setting="ai_chat_suggestions" />
    </SettingsShell>
  );
}
