import { useEffect, useId, useRef, type ReactElement, type Ref } from "react";
import { track } from "../../analytics";
import { useAppData } from "../../appData";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import { useI18n } from "../../i18n";
import { useAccountAccentColor } from "../../premium/accentColor";
import { PreviewSelection } from "../../premium/PreviewSelection";
import { usePremiumPresenter, type PremiumRequest } from "../../premium/PremiumProvider";
import { changedStyleSettings, type StylePreview, type StyleSetting } from "../../premium/stylePreview";
import { useStylePreview, useStylePreviewSecondsRemaining } from "../../premium/styleSettings";
import { defaultAccentTextColor } from "../../types/account";

export function useStylePreviewEditor(): ReturnType<typeof useStylePreview> {
  const preview = useStylePreview();
  const { activeWorkspace, cloudSettings, session, setErrorMessage } = useAppData();
  const { showTechnicalError, indexedDbOpenRecoveryState } = useAppErrorDialog();

  function reportError(error: unknown): void {
    const captured = showTechnicalError(error, {
      feature: "settings", operation: "account_preferences_update",
      userId: session?.userId ?? null, workspaceId: activeWorkspace?.workspaceId ?? null,
      installationId: cloudSettings?.installationId ?? null, entityId: "style_preview",
    });
    if (!captured && !indexedDbOpenRecoveryState.hasFailed()) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  return {
    ...preview,
    change: (...change) => preview.change(...change).catch(reportError),
    reset: () => preview.reset().catch(reportError),
  };
}

export function useSettingsOffer(): (request: PremiumRequest) => void {
  const presentPremium = usePremiumPresenter();
  const { setErrorMessage } = useAppData();
  const { t } = useI18n();
  return (request): void => {
    if (presentPremium === null || presentPremium(request) === "unavailable") {
      setErrorMessage(t("stripe.subscription.accountChanged"));
    }
  };
}

function keepStyles(entryPoint: StyleSetting): PremiumRequest {
  return {
    reason: "feature", entryPoint, requiredRank: 20, continuation: null,
    // The checkout owns the frozen selection and saves it once after confirmation.
    onResult: () => {},
  };
}

export function PremiumCrown({ size }: Readonly<{ size: 16 | 20 }>): ReactElement {
  const { t } = useI18n();
  return (
    <svg className="premium-crown" viewBox="0 0 24 24" width={size} height={size}
      role="img" aria-label={t("stylePreview.availableInPremium")} focusable="false" fill="currentColor">
      <path d="M1 5.5 7.5 11 12 2l4.5 9L23 5.5 20.5 21h-17Z" />
    </svg>
  );
}

export function StyleIndicator({ changed }: Readonly<{ changed: boolean }>): ReactElement {
  const { t } = useI18n();
  if (!changed) return <PremiumCrown size={16} />;
  return (
    <span className="guest-attention style-preview-badge" role="img" aria-label={t("stylePreview.changedSetting")}>
      <span aria-hidden="true">1</span>
    </span>
  );
}

export function AccentTextColorPreview({ setting }: Readonly<{
  setting: "accent_text_color" | "accent_color" | "theme";
}>): ReactElement | null {
  const { t } = useI18n();
  const { effectiveTextColor, lowContrast } = useAccountAccentColor();
  if (setting !== "accent_text_color" && effectiveTextColor === defaultAccentTextColor) return null;

  return (
    <>
      <span className="accent-text-sample" data-testid="accent-text-color-preview">{t("reviewScreen.actions.revealAnswer")}</span>
      {lowContrast ? <p className="warning-banner" role="status">{t("accentTextColorSettings.warning")}</p> : null}
    </>
  );
}

export function StyleToggleCard(props: Readonly<{
  title: string;
  description: string;
  testId: string;
  enabled: boolean;
  disabled: boolean;
  isKnownFree: boolean;
  onChange: (enabled: boolean) => void;
}>): ReactElement {
  const { t } = useI18n();
  const titleId = useId();
  const descriptionId = useId();
  return (
    <button className="content-card settings-toggle-card style-toggle" type="button" role="switch"
      aria-checked={props.enabled} aria-labelledby={titleId} aria-describedby={descriptionId}
      disabled={props.disabled} onClick={() => props.onChange(!props.enabled)} data-testid={`${props.testId}-toggle`}>
      <span className="settings-nav-card-copy">
        <strong className="panel-subtitle" id={titleId}>
          {props.title}{props.isKnownFree ? <StyleIndicator changed={!props.enabled} /> : null}
        </strong>
        <span className="subtitle" id={descriptionId}>{props.description}</span>
      </span>
      <span className="settings-toggle-control" data-state={props.enabled ? "on" : "off"} aria-hidden="true">
        <span className="settings-toggle-track"><span className="settings-toggle-thumb" /></span>
        <span className="settings-toggle-value">{props.enabled ? t("common.on") : t("common.off")}</span>
      </span>
    </button>
  );
}

function usePreviewTime(): string {
  return useFormattedPreviewTime(useStylePreviewSecondsRemaining());
}

export function useFormattedPreviewTime(remaining: number): string {
  const { formatNumber } = useI18n();
  return `${formatNumber(Math.floor(remaining / 60))}:${formatNumber(remaining % 60, { minimumIntegerDigits: 2 })}`;
}

export function PreviewTimerLabel(): ReactElement {
  const { t } = useI18n();
  const time = usePreviewTime();
  return <>{t("stylePreview.timer", { time })}</>;
}

export function StylePreviewPanel({ setting, keepButtonRef }: Readonly<{
  setting: StyleSetting | null;
  keepButtonRef?: Ref<HTMLButtonElement>;
}>): ReactElement | null {
  const { active, expired, reset } = useStylePreviewEditor();
  const { isSessionVerified } = useAppData();
  const openOffer = useSettingsOffer();
  const lastSetting = useRef<StyleSetting | null>(null);
  useEffect(() => {
    if (setting !== null && setting !== lastSetting.current) {
      track({ name: "style_settings_opened", screen: "settings", entryPoint: setting });
    }
    lastSetting.current = setting;
  }, [setting]);

  const preview = active ?? expired;
  if (preview === null || (setting !== null && preview.changes[setting] === undefined)) return null;
  const entryPoint = setting ?? changedStyleSettings(preview)[0];
  return (
    <StylePreviewView changes={preview.changes} timer={active === null ? null : <PreviewTimerLabel />}
      keepButtonRef={keepButtonRef} disabled={!isSessionVerified} onKeep={() => openOffer(keepStyles(entryPoint))}
      onReset={() => void reset()} />
  );
}

export function StylePreviewView({ changes, timer, keepButtonRef, disabled, onKeep, onReset }: Readonly<{
  changes: StylePreview["changes"];
  timer: ReactElement | null;
  keepButtonRef?: Ref<HTMLButtonElement>;
  disabled: boolean;
  onKeep: () => void;
  onReset: () => void;
}>): ReactElement {
  const { t } = useI18n();
  return (
    <section className="content-card style-preview-panel" data-testid="style-preview-panel">
      {timer === null ? <strong>{t("stylePreview.ended")}</strong> : (
        <>
          <strong role="timer" aria-live="off" data-testid="style-preview-timer">{timer}</strong>
          <p className="subtitle">{t("stylePreview.resetHint")}</p>
        </>
      )}
      <PreviewSelection changes={changes} />
      <div className="style-preview-actions">
        <button ref={keepButtonRef} type="button" className="primary-btn" data-testid="style-preview-keep" aria-haspopup="dialog"
          disabled={disabled} onClick={onKeep}>
          {t(timer === null ? "stylePreview.keepLast" : "stylePreview.keep")}
        </button>
        {timer === null ? null : (
          <button type="button" className="ghost-btn" data-testid="style-preview-reset"
            disabled={disabled} onClick={onReset}>{t("stylePreview.reset")}</button>
        )}
      </div>
    </section>
  );
}

export function ReviewStylePreviewButton(): ReactElement | null {
  const { active } = useStylePreview();
  const { isSessionVerified } = useAppData();
  const { t } = useI18n();
  const openOffer = useSettingsOffer();
  const time = usePreviewTime();
  if (active === null) return null;
  return (
    <button type="button" className="badge review-progress-badge review-style-preview" data-testid="review-style-preview"
      aria-label={t("stylePreview.keep")} title={t("stylePreview.reviewTimer", { time })} aria-live="off" aria-haspopup="dialog"
      disabled={!isSessionVerified} onClick={() => openOffer(keepStyles(changedStyleSettings(active)[0]))}>
      <bdi dir="ltr" aria-hidden="true">{time}</bdi>
    </button>
  );
}
