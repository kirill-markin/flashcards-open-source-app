import { useLayoutEffect, type ReactElement } from "react";
import { useAppData } from "../../appData";
import { useOfflineMedia } from "../../appData/sync/mediaDownloads/offlineMedia";
import { useI18n } from "../../i18n";
import { formatApproximateBytes } from "./formatApproximateBytes";
import { SettingsShell } from "./SettingsShared";

export function OfflineMediaSettingsScreen(): ReactElement {
  const { activeWorkspace } = useAppData();
  const { status, refresh, downloadAll, retry } = useOfflineMedia();
  const { t, formatNumber } = useI18n();

  useLayoutEffect(refresh, [refresh]);

  const busy = status.checking || status.downloading;
  const failedDownloads = status.failed - status.generationFailed;
  const hasFailure = failedDownloads > 0
    || (status.error !== null && status.error !== "syncing" && status.error !== "offline");
  const downloadable = status.total - status.unreadable - status.pending - status.unregistered - status.generationFailed;
  const progress = `${formatNumber(status.available)} / ${formatNumber(status.total)}`;

  return (
    <SettingsShell title={t("offlineMedia.title")} subtitle={activeWorkspace?.name ?? null} activeTab="general" panelClassName="offline-media-settings">
      <div className="settings-summary-grid" data-testid="offline-media-summary">
        <article className="content-card settings-summary-card">
          <span className="cell-secondary">{t("offlineMedia.available")}</span>
          <strong className="panel-subtitle"><bdi dir="ltr">{progress}</bdi></strong>
        </article>
        <article className="content-card settings-summary-card">
          <span className="cell-secondary">{t("offlineMedia.storage")}</span>
          <strong className="panel-subtitle">{formatApproximateBytes(status.bytes, formatNumber)}</strong>
        </article>
        <article className="content-card settings-summary-card">
          <span className="cell-secondary">{t("offlineMedia.failed")}</span>
          <strong className="panel-subtitle">{formatNumber(failedDownloads)}</strong>
        </article>
      </div>
      <div className="settings-detail-grid" role="status" data-testid="offline-media-status">
        {busy ? (
          <progress
            aria-label={t("offlineMedia.available")}
            max={status.total || 1}
            value={status.checking ? undefined : status.available}
          />
        ) : null}
        {status.ready && status.total > 0 ? <p className="settings-temporary-banner">{t("offlineMedia.ready")}</p> : null}
        {status.error !== null && (status.error !== "corrupt" || status.unreadable === 0) ? (
          <p className={hasFailure ? "error-banner" : "subtitle"}>{t(`offlineMedia.${status.error}`)}</p>
        ) : null}
        {status.unreadable > 0 ? (
          <p className="error-banner">{t("offlineMedia.corrupt")} <bdi>{formatNumber(status.unreadable)}</bdi></p>
        ) : null}
        {status.generationFailed > 0 ? <p className="error-banner">{t("reviewScreen.media.imageFailed")}</p> : null}
        {status.pending > 0 ? <p className="subtitle">{t("reviewScreen.media.imagePending")}</p> : null}
      </div>
      <button
        type="button"
        className="primary-btn"
        data-testid="offline-media-download"
        disabled={busy || status.error === "offline" || (!hasFailure && status.available === downloadable)}
        onClick={hasFailure ? retry : downloadAll}
      >
        {t(hasFailure ? "offlineMedia.retry" : "offlineMedia.download")}
      </button>
    </SettingsShell>
  );
}
