import type { ReactElement } from "react";
import { useI18n } from "../../i18n";
import { ReviewDurationInput, type TimingEditor } from "./ReviewDurationInput";
import { SettingsGroup, SettingsShell } from "./SettingsShared";

export function LaterSettingsScreen({ editor }: Readonly<{ editor: TimingEditor }>): ReactElement {
  const { t } = useI18n();
  const saving = editor.isSaving("reviewLaterEnabled");
  const enabled = editor.preferences.reviewLaterEnabled;
  const toggleTitle = t("reviewTimingSettings.laterToggleTitle");

  return (
    <SettingsShell
      title={t("reviewScreen.actions.later")}
      subtitle={t("reviewTimingSettings.laterSubtitle")}
      activeTab="general"
      panelClassName="settings-timing-panel"
      backLink={editor.backLink}
    >
      <SettingsGroup key={editor.key}>
        <article className="content-card settings-toggle-card">
          <strong className="panel-subtitle">{toggleTitle}</strong>
          <button
            type="button"
            className="settings-toggle-control"
            role="switch"
            aria-label={toggleTitle}
            aria-checked={enabled}
            aria-busy={saving}
            disabled={editor.disabled || saving}
            data-state={enabled ? "on" : "off"}
            data-testid="review-later-toggle"
            onClick={() => { void editor.save({ screen: "settings_later", enabled: !enabled }); }}
          >
            <span className="settings-toggle-track" aria-hidden="true">
              <span className="settings-toggle-thumb" />
            </span>
            <span className="settings-toggle-value">{enabled ? t("common.on") : t("common.off")}</span>
          </button>
        </article>
        {enabled ? (
          <>
            <ReviewDurationInput
              editor={editor}
              control={{ screen: "settings_later", field: "review_later" }}
              label={t("reviewScreen.mode.review")}
            />
            <ReviewDurationInput
              editor={editor}
              control={{ screen: "settings_later", field: "practice_later" }}
              label={t("reviewScreen.mode.practice")}
            />
          </>
        ) : null}
        {editor.disabled ? <p className="subtitle">{t("app.sessionRestoringActionLocked")}</p> : null}
      </SettingsGroup>
    </SettingsShell>
  );
}
