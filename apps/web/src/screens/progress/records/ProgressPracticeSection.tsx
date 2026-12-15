import { useEffect, useState, type ReactElement } from "react";
import { markIndexedDbOpenRecoveryFailureAndCheckActive, useAppErrorDialog } from "../../../appError/AppErrorContext";
import { loadLocalPracticeCardPage, practiceDetailPageSize } from "../../../localDb/progress/progress";
import { SyncCacheOwnerChangedError } from "../../../localDb/sync/cloudSettings";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import { useI18n } from "../../../i18n";
import type { LocalPracticeProgress, ProgressPracticeCard, ProgressSeriesSnapshot, ProgressSummarySnapshot } from "../../../types";
import { formatChartRangeLabel } from "../reviewsChart/progressReviewsChartModel";
import { ProgressRecordList } from "./ProgressRecordsSection";

function PracticeCards(props: Readonly<{ progress: LocalPracticeProgress; section: string }>): ReactElement {
  const { progress, section } = props;
  const { t, formatNumber } = useI18n();
  const { indexedDbOpenRecoveryState, requireSyncCacheOwnerReload, showTechnicalError } = useAppErrorDialog();
  const [page, setPage] = useState(0);
  const [cards, setCards] = useState<ReadonlyArray<ProgressPracticeCard> | "error" | null>(null);
  const pageCount = Math.ceil(progress.cards.length / practiceDetailPageSize);
  const pageIndex = Math.min(page, Math.max(0, pageCount - 1));

  useEffect(() => {
    let active = true;
    setCards(null);
    void loadLocalPracticeCardPage(progress, pageIndex * practiceDetailPageSize).then((rows) => {
      if (active) setCards(rows);
    }).catch((error: unknown) => {
      if (!active || markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) return;
      const context = {
        feature: "progress", operation: "progress_summary_local_load", workspaceId: null, entityId: null,
        userId: progress.owner.userId, installationId: progress.owner.installationId,
      } as const;
      setCards("error");
      if (error instanceof SyncCacheOwnerChangedError) {
        requireSyncCacheOwnerReload(error, () => captureAppOperationError(error, context));
      } else {
        showTechnicalError(error, context);
      }
    });
    return () => { active = false; };
  }, [indexedDbOpenRecoveryState, pageIndex, progress, requireSyncCacheOwnerReload, showTechnicalError]);

  return (
    <>
      {cards === null ? <p className="subtitle" role="status">{t("common.loading")}</p>
        : cards === "error" ? <p className="error-banner">{t("appError.technicalError.message")}</p>
          : <ProgressRecordList
            ariaLabel={t("progressScreen.practice.byCard")}
            records={cards.map((card) => ({
              key: `${section}-${card.workspaceId}-${card.cardId}`,
              label: <bdi style={{ overflowWrap: "anywhere" }}>{card.frontText || card.cardId}</bdi>,
              valueLabel: formatNumber(card.answerCount),
              detailLabel: null,
            }))}
          />}
      {pageCount > 1 && (
        <nav className="workspace-text-import-pagination" aria-label={t("progressScreen.practice.byCard")}>
          <button type="button" className="ghost-btn" data-testid={`${section}-previous`}
            disabled={pageIndex === 0} onClick={() => setPage(pageIndex - 1)}>
            {t("workspaceImport.previousPage")}
          </button>
          <span>{t("workspaceImport.pageStatus", { current: pageIndex + 1, total: pageCount })}</span>
          <button type="button" className="ghost-btn" data-testid={`${section}-next`}
            disabled={pageIndex >= pageCount - 1} onClick={() => setPage(pageIndex + 1)}>
            {t("workspaceImport.nextPage")}
          </button>
        </nav>
      )}
    </>
  );
}

function PracticePeriod(props: Readonly<{
  title: string;
  snapshot: ProgressSeriesSnapshot | ProgressSummarySnapshot;
}>): ReactElement | null {
  const { t, formatNumber } = useI18n();
  const { practice, localPractice, practiceDetailsReady } = props.snapshot;
  const [open, setOpen] = useState(false);
  if (!practice) return null;
  const key = "from" in props.snapshot ? "practice-period" : "practice-all";

  return (
    <>
      <h3 className="progress-records-subtitle">{props.title}</h3>
      <ProgressRecordList ariaLabel={props.title} records={[
        {
          key: `${key}-answers`, label: t("progressScreen.practice.answers"),
          valueLabel: formatNumber(practice.answerCount), detailLabel: null,
        },
        {
          key: `${key}-cards`, label: t("progressScreen.practice.distinctCards"),
          valueLabel: formatNumber(practice.distinctCardCount), detailLabel: null,
        },
      ]} />
      {practice.answerCount > 0 && (
        <details onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary data-testid={`${key}-by-card`}>{t("progressScreen.practice.byCard")}</summary>
          {open && (practiceDetailsReady && localPractice
            ? <PracticeCards progress={localPractice} section={key} />
            : <p className="subtitle" role="status">{t("common.loading")}</p>)}
        </details>
      )}
    </>
  );
}

export function ProgressPracticeSection(props: Readonly<{
  summary: ProgressSummarySnapshot | null;
  series: ProgressSeriesSnapshot;
}>): ReactElement | null {
  const { summary, series } = props;
  const { t, locale } = useI18n();
  if (!summary?.practice && !series.practice) return null;
  return (
    <section className="content-card progress-section" data-testid="progress-practice-card">
      <div className="progress-section-head">
        <h2 className="progress-section-title">{t("reviewScreen.mode.practice")}</h2>
      </div>
      {summary && <PracticePeriod title={t("progressScreen.leaderboard.periods.allTime")} snapshot={summary} />}
      <PracticePeriod title={formatChartRangeLabel(series.from, series.to, locale)} snapshot={series} />
    </section>
  );
}
