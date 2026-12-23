import type { ReactElement } from "react";
import { useI18n } from "../i18n";
import type { StylePreview } from "./stylePreview";

export function PreviewSelection({ changes }: Pick<StylePreview, "changes">): ReactElement {
  const { t } = useI18n();
  return (
    <ul className="style-preview-selection">
      {changes.theme !== undefined ? <li>{t("themeSettings.title")} · {t(`themeSettings.${changes.theme}`)}</li> : null}
      {changes.accent_color !== undefined ? <li>{t("accentColorSettings.title")} · <bdi dir="ltr">{changes.accent_color}</bdi></li> : null}
      {changes.accent_text_color !== undefined ? (
        <li>{t("accentTextColorSettings.title")} · {t(`accentTextColorSettings.${changes.accent_text_color}`)}</li>
      ) : null}
      {changes.review_animations !== undefined ? (
        <li>{t("reviewAnimationsSettings.title")} · {t(changes.review_animations ? "common.on" : "common.off")}</li>
      ) : null}
      {changes.ai_chat_suggestions !== undefined ? (
        <li>{t("aiChatSuggestionsSettings.title")} · {t(changes.ai_chat_suggestions ? "common.on" : "common.off")}</li>
      ) : null}
    </ul>
  );
}
