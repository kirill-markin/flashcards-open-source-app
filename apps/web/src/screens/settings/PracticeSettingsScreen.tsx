import type { ReactElement } from "react";
import { useI18n } from "../../i18n";
import { ReviewDurationInput, type TimingEditor } from "./ReviewDurationInput";
import { SettingsGroup, SettingsShell } from "./SettingsShared";

const practiceDelays = [
  ["practice_again", "reviewScreen.ratings.again"],
  ["practice_hard", "reviewScreen.ratings.hard"],
  ["practice_good", "reviewScreen.ratings.good"],
  ["practice_easy", "reviewScreen.ratings.easy"],
  ["practice_later", "reviewScreen.actions.later"],
] as const;

export function PracticeSettingsScreen({ editor }: Readonly<{ editor: TimingEditor }>): ReactElement {
  const { t } = useI18n();

  return (
    <SettingsShell
      title={t("reviewScreen.mode.practice")}
      subtitle={t("reviewTimingSettings.practiceSubtitle")}
      activeTab="general"
      panelClassName="settings-timing-panel"
      backLink={editor.backLink}
    >
      <SettingsGroup key={editor.key}>
        {practiceDelays.map(([field, label]) => (
          <ReviewDurationInput
            key={field}
            editor={editor}
            control={{ screen: "settings_practice", field }}
            label={t(label)}
          />
        ))}
        {editor.disabled ? <p className="subtitle">{t("app.sessionRestoringActionLocked")}</p> : null}
      </SettingsGroup>
    </SettingsShell>
  );
}
