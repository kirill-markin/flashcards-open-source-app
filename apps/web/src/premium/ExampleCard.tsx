import { useState, type CSSProperties, type ReactElement } from "react";
import { useAppData } from "../appData";
import { useI18n } from "../i18n";
import { defaultAccentColor, defaultAccentTextColor, defaultAppTheme } from "../types/account";
import { accentPresets, displayedAccentColor, resolveAccentColors } from "./accentColor";
import type { StylePreview } from "./stylePreview";
import { useAccountTheme, useResolvedTheme } from "./theme";
import { readThemeSelection } from "./themeSelection";

export function ExampleCard({ changes, isTestPreview }: Readonly<{ changes: StylePreview["changes"] | null; isTestPreview?: boolean }>): ReactElement {
  const { t } = useI18n();
  const { session } = useAppData();
  const saved = changes === null || isTestPreview ? undefined : session?.preferences;
  const { effectiveTheme } = useAccountTheme();
  const theme = useResolvedTheme(changes === null ? effectiveTheme : changes.theme ?? (saved ? readThemeSelection(saved) : defaultAppTheme));
  const [sampleAccent, setSampleAccent] = useState<typeof accentPresets[number]["name"]>("purple");
  const [revealed, setRevealed] = useState(false);
  const sample = accentPresets.find(({ name }) => name === sampleAccent);
  if (sample === undefined) throw new Error(`Missing accent preset: ${sampleAccent}`);
  const accent = changes === null ? sample.color : changes.accent_color ?? saved?.accentColor ?? defaultAccentColor;
  const textColor = changes?.accent_text_color ?? saved?.accentTextColor ?? defaultAccentTextColor;
  const { displayedColor, foreground, lowContrast } = resolveAccentColors(accent, textColor, theme);
  const showRating = changes?.review_animations === false;
  const showComposer = changes?.ai_chat_suggestions === false;
  const style = {
    "--example-accent": displayedColor,
    "--example-text": foreground.color,
  } as CSSProperties;
  return <>
    <div className="premium-example" data-example-theme={theme} style={style} data-testid="premium-example">
      <div className="premium-example-label">
        <span>{t(`themeSettings.${theme}`)}</span>
        <span>{changes === null ? t(`accentColorSettings.${sampleAccent}`) : <bdi dir="ltr">{accent}</bdi>}</span>
      </div>
      <strong aria-live="polite">{t(revealed ? "paywall.exampleBack" : "paywall.exampleFront")}</strong>
      <button type="button" className="premium-example-flip" data-testid="premium-example-flip"
        onClick={() => setRevealed(!revealed)}>
        {t(revealed ? "reviewScreen.actions.backAriaLabel" : "reviewScreen.actions.revealAnswer")}
      </button>
      {lowContrast ? <div className="warning-banner" role="status">{t("accentTextColorSettings.warning")}</div> : null}
      {showRating ? <div className="premium-example-ratings" data-testid="premium-example-rating">
        <span>{t("reviewScreen.ratings.again")}</span><span>{t("reviewScreen.ratings.hard")}</span>
        <span className="premium-example-rated">✓ {t("reviewScreen.ratings.good")}</span><span>{t("reviewScreen.ratings.easy")}</span>
      </div> : null}
      {showComposer ? <div className="premium-example-composer" data-testid="premium-example-composer">
        <span>{t("chatPanel.composerPlaceholder")}</span>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M12 19V5m-6 6 6-6 6 6" />
        </svg>
      </div> : null}
    </div>
    {changes === null ? <div className="premium-swatches" role="group" aria-label={t("accentColorSettings.title")}>
      {accentPresets.map(({ color, name }) => (
        <button key={name} type="button" aria-pressed={accent === color} aria-label={t(`accentColorSettings.${name}`)}
          data-testid={`premium-swatch-${name}`} onClick={() => setSampleAccent(name)}>
          <span style={{ backgroundColor: displayedAccentColor(color, theme) }} />
        </button>
      ))}
      <small>{t("paywall.noStyleChanges")}</small>
    </div> : null}
  </>;
}
