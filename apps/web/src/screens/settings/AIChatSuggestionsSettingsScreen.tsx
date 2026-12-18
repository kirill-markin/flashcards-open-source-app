import type { ReactElement } from "react";
import { useAppData } from "../../appData";
import { useAIChatPreferences } from "../../chat/preferences/AIChatPreferencesContext";
import { useI18n } from "../../i18n";
import { useCanCustomizeStyle } from "../../premium/styleSettings";
import { SettingsGroup, SettingsShell } from "./SettingsShared";
import { StylePreviewPanel, StyleToggleCard, useStylePreviewEditor } from "./StylePreviewControls";

export function AIChatSuggestionsSettingsScreen(): ReactElement {
  const { isSessionVerified } = useAppData();
  const { aiChatComposerSuggestionsEnabled, setAIChatComposerSuggestionsEnabled } = useAIChatPreferences();
  const { t } = useI18n();
  const { isKnownFree, change } = useStylePreviewEditor();
  const canCustomize = useCanCustomizeStyle();

  function chooseEnabled(nextEnabled: boolean): void {
    if (canCustomize) {
      setAIChatComposerSuggestionsEnabled(nextEnabled);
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
          enabled={aiChatComposerSuggestionsEnabled}
          disabled={isKnownFree && !isSessionVerified}
          isKnownFree={isKnownFree}
          onChange={chooseEnabled}
        />
      </SettingsGroup>
      <StylePreviewPanel setting="ai_chat_suggestions" />
    </SettingsShell>
  );
}
