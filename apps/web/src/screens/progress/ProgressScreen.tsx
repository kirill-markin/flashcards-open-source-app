import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useLocation } from "react-router";
import { useAppData } from "../../appData";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import {
  buildReviewProgressBadgeStateFromSummarySnapshot,
  formatReviewProgressFreezeValue,
  formatReviewProgressBadgeValue,
} from "../../appData/progress/badge/reviewProgressBadge";
import { useDeferredProgressRefreshWhileShown } from "../../appData/progress/invalidation/deferredProgressRefresh";
import { useProgressInvalidationState } from "../../appData/progress/invalidation/progressInvalidation";
import { canLoadProgressServerBase, useProgressSource } from "../../appData/progress/progressSource";
import { usePracticeProgress } from "../../appData/progress/source/pipelines/summarySource";
import { resolveLocaleWeekContext, useI18n } from "../../i18n";
import { calculateReviewPace } from "../../progress/reviewPace";
import { progressLeaderboardHash, progressStreakHash } from "../../routes";
import type {
  DailyReviewPoint,
  ProgressLeaderboardProfile,
  ProgressLeaderboardWindowKey,
  ProgressReviewScheduleBucketKey,
} from "../../types";
import { FriendInviteCreateDialog } from "../friends/FriendInviteCreateDialog";
import { ProgressLeaderboardProfileDialog } from "./leaderboard/ProgressLeaderboardProfileDialog";
import type { ProgressLeaderboardProfileDialogSeed } from "./leaderboard/ProgressLeaderboardPresentation";
import { ProgressLeaderboardSection } from "./leaderboard/ProgressLeaderboardSection";
import { ProgressStreakLeaderboardSection } from "./leaderboard/ProgressStreakLeaderboardSection";
import { ProgressRecordsSection } from "./records/ProgressRecordsSection";
import { ProgressPracticeSection } from "./records/ProgressPracticeSection";
import { packProgressSections } from "./progressSectionPacking";
import {
  buildProgressRecordsView,
  calculateLast7DaysStudySeconds,
  estimateDueMinutes,
  formatReviewPaceSuffix,
  roundStudyMinutes,
} from "./records/progressInsightsModel";
import { ProgressReviewScheduleSection } from "./reviewSchedule/ProgressReviewScheduleSection";
import {
  buildReviewScheduleBucketViews,
  buildReviewScheduleDonutSegments,
} from "./reviewSchedule/progressReviewScheduleModel";
import {
  ProgressReviewsChartSection,
  type ProgressReviewsChartNavigationState,
  type ProgressReviewsPaceView,
} from "./reviewsChart/ProgressReviewsChartSection";
import {
  buildChartRatingLegendItems,
  buildChartGuideLabels,
  buildChartPages,
  formatChartDayLabel,
  formatChartRangeLabel,
  resolveChartNavigationArrow,
  type ProgressReviewsChartRatingKey,
  type ProgressReviewsChartSelection,
} from "./reviewsChart/progressReviewsChartModel";
import { ProgressStreakSection, type ProgressStreakSummaryView } from "./streak/ProgressStreakSection";
import { buildStreakWeeks, type StreakDay } from "./streak/progressStreakModel";

function sortDailyReviews(dailyReviews: ReadonlyArray<DailyReviewPoint>): ReadonlyArray<DailyReviewPoint> {
  return [...dailyReviews].sort((leftDay, rightDay) => leftDay.date.localeCompare(rightDay.date));
}

export function ProgressScreen(): ReactElement {
  const data = useAppData();
  const {
    activeWorkspace,
    availableWorkspaces,
    cloudSettings,
    sessionVerificationState,
  } = data;
  useDeferredProgressRefreshWhileShown();
  const {
    progressLocalVersion,
    progressScheduleLocalVersion,
    progressServerInvalidationVersion,
  } = useProgressInvalidationState();
  const { requireSyncCacheOwnerReload, indexedDbOpenRecoveryState, showCapturedTechnicalError } = useAppErrorDialog();
  const location = useLocation();
  const { progressSourceState: base, manualRefreshVersion, reportOwner, refreshProgress } = useProgressSource({
    personalReports: { session: data.session, requireSyncCacheOwnerReload },
    activeWorkspace,
    availableWorkspaces,
    cloudSettings,
    sessionVerificationState,
    progressLocalVersion,
    progressScheduleLocalVersion,
    progressServerInvalidationVersion,
    leaderboardAutoRefreshEnabled: true,
    canExposeTechnicalErrors: true,
    indexedDbOpenRecoveryState,
    sections: {
      includeSummary: true,
      includeSeries: true,
      includeReviewSchedule: true,
      includeLeaderboard: true,
    },
  });
  const progressSourceState = usePracticeProgress(base, data, reportOwner, progressLocalVersion, manualRefreshVersion, indexedDbOpenRecoveryState, true);
  const { locale, matchedBrowserLanguageTag, direction, messages, t, formatDate, formatNumber, formatCount, formatPluralMessage } = useI18n();
  const [selectedPageStartLocalDate, setSelectedPageStartLocalDate] = useState<string | null>(null);
  const [reviewsChartSelection, setReviewsChartSelection] = useState<ProgressReviewsChartSelection>({ kind: "none" });
  const [selectedReviewScheduleBucket, setSelectedReviewScheduleBucket] = useState<ProgressReviewScheduleBucketKey | null>(null);
  const [selectedLeaderboardWindowKey, setSelectedLeaderboardWindowKey] = useState<ProgressLeaderboardWindowKey | null>(null);
  const [isStreakInfoVisible, setIsStreakInfoVisible] = useState<boolean>(false);
  const [isLeaderboardInfoVisible, setIsLeaderboardInfoVisible] = useState<boolean>(false);
  const [isStreakLeaderboardInfoVisible, setIsStreakLeaderboardInfoVisible] = useState<boolean>(false);
  const [isInviteDialogOpen, setIsInviteDialogOpen] = useState<boolean>(false);
  const [selectedLeaderboardProfile, setSelectedLeaderboardProfile] = useState<ProgressLeaderboardProfileDialogSeed | null>(null);
  const [leaderboardProfileCache, setLeaderboardProfileCache] = useState<ReadonlyMap<string, ProgressLeaderboardProfile>>(() => new Map());
  const streakSectionRef = useRef<HTMLElement | null>(null);
  const leaderboardSectionRef = useRef<HTMLElement | null>(null);
  const shownTechnicalErrorRef = useRef<Error | null>(null);
  const progressSummary = progressSourceState.summary.renderedSnapshot;
  const progress = progressSourceState.series.renderedSnapshot;
  const reviewSchedule = progressSourceState.reviewSchedule.renderedSnapshot;
  const isLoading = progressSourceState.summary.isLoading
    || progressSourceState.series.isLoading
    || progressSourceState.reviewSchedule.isLoading;
  const progressErrorState = progressSourceState.summary.errorMessage !== ""
    ? progressSourceState.summary
    : progressSourceState.series.errorMessage !== ""
      ? progressSourceState.series
      : progressSourceState.reviewSchedule;
  const progressErrorMessage = progressErrorState.errorMessage;
  const visibleProgressErrorMessage = progressErrorMessage === ""
    ? ""
    : progressErrorState.technicalError === null
      ? progressErrorMessage
      : t("appError.technicalError.message");
  const technicalError = progressSourceState.summary.technicalError
    ?? progressSourceState.series.technicalError
    ?? progressSourceState.reviewSchedule.technicalError
    ?? progressSourceState.leaderboard.technicalError
    ?? progressSourceState.leaderboard.localViewerCountsTechnicalError
    ?? progressSourceState.streakLeaderboard.technicalError;
  const reviewProgressBadge = buildReviewProgressBadgeStateFromSummarySnapshot(progressSummary);
  useEffect(() => {
    if (technicalError === null) {
      shownTechnicalErrorRef.current = null;
      return;
    }

    if (shownTechnicalErrorRef.current === technicalError) {
      return;
    }

    shownTechnicalErrorRef.current = technicalError;
    showCapturedTechnicalError(technicalError);
  }, [showCapturedTechnicalError, technicalError]);

  useEffect(() => {
    setSelectedPageStartLocalDate(null);
    setReviewsChartSelection({ kind: "none" });
  }, [base.series.renderedSnapshot]);

  useEffect(() => {
    setSelectedReviewScheduleBucket(null);
  }, [progressSourceState.reviewSchedule.renderedSnapshot]);

  useEffect(() => {
    if (location.hash === `#${progressLeaderboardHash}`) {
      setSelectedLeaderboardWindowKey(null);
    }
  }, [location.hash, location.key]);

  useEffect(() => {
    setSelectedLeaderboardProfile(null);
    setLeaderboardProfileCache(new Map());
  }, [activeWorkspace?.workspaceId, cloudSettings?.linkedUserId, reportOwner?.key]);

  useEffect(() => {
    if (progress === null) {
      return;
    }

    const targetSection = location.hash === `#${progressStreakHash}`
      ? streakSectionRef.current
      : location.hash === `#${progressLeaderboardHash}`
        ? leaderboardSectionRef.current
        : null;
    if (targetSection === null) {
      return;
    }

    const animationFrameId = window.requestAnimationFrame(() => {
      targetSection.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    return () => {
      window.cancelAnimationFrame(animationFrameId);
    };
  }, [location.hash, progress]);

  const dailyReviews = progress === null ? [] : sortDailyReviews(progress.dailyReviews);
  const today = progress === null ? "" : progress.to;
  const weekContext = resolveLocaleWeekContext(matchedBrowserLanguageTag ?? locale, locale);
  const streakWeeks = progress === null ? [] : buildStreakWeeks(dailyReviews, progress.streakDays, today, formatDate, weekContext);
  const formatStreakReviewCount = (reviewCount: number): string => formatCount(reviewCount, messages.progressScreen.streakDayReviewCount);
  const formatProgressStreakDayAriaLabel = (day: StreakDay): string => {
    if (day.isFuture) {
      return t("progressScreen.streakDayAria.future", {
        date: day.title,
      });
    }

    const reviewCount = formatStreakReviewCount(day.reviewCount);

    switch (day.state) {
      case "reviewed":
        return t("progressScreen.streakDayAria.reviewed", {
          date: day.title,
          reviewCount: day.reviewCount === 0 && progress?.localPractice?.activeDates.includes(day.date)
            ? t("reviewScreen.mode.practice") : reviewCount,
        });
      case "frozen":
        return t("progressScreen.streakDayAria.frozen", {
          date: day.title,
          reviewCount,
        });
      case "pending":
        return t("progressScreen.streakDayAria.pending", {
          date: day.title,
          reviewCount,
        });
      case "missed":
        return t("progressScreen.streakDayAria.missed", {
          date: day.title,
          reviewCount,
        });
    }
  };
  const selectedReviewsChartRatingKey = reviewsChartSelection.kind === "rating"
    ? reviewsChartSelection.ratingKey
    : null;
  const progressInsights = progressSummary?.insights ?? null;
  const reviewPace = progress === null ? null : calculateReviewPace(dailyReviews, today);
  const studyMinutes = roundStudyMinutes(calculateLast7DaysStudySeconds(progressInsights) ?? 0);
  const reviewsPace: ProgressReviewsPaceView | null = reviewPace === null
    ? null
    : {
      paceLabel: t("progressScreen.reviewsPace.lastSevenDays", {
        count: formatNumber(reviewPace.last7DaysAveragePerDay, { maximumFractionDigits: 1 }),
      }) + formatReviewPaceSuffix(reviewPace, formatNumber, t("progressScreen.reviewsPace.vsUsual")),
      studyTimeLabel: studyMinutes === 0
        ? null
        : t("progressScreen.reviewsPace.studyTime", { count: formatNumber(studyMinutes) }),
    };
  const chartPages = progress === null
    ? []
    : buildChartPages(
      dailyReviews,
      today,
      formatDate,
      weekContext,
      selectedReviewsChartRatingKey,
      reviewPace?.baseline?.usualReviewsPerDay ?? null,
    );
  const selectedPageIndex = chartPages.findIndex((page) => page.startLocalDate === selectedPageStartLocalDate);
  const visiblePage = chartPages.length === 0
    ? null
    : selectedPageStartLocalDate === null || selectedPageIndex === -1
      ? chartPages[chartPages.length - 1]
      : chartPages[selectedPageIndex];
  const visiblePageHasSelectedDay = reviewsChartSelection.kind === "day"
    && visiblePage !== null
    && visiblePage.days.some((day) => day.date === reviewsChartSelection.date);
  const visibleReviewsChartSelection: ProgressReviewsChartSelection = reviewsChartSelection.kind === "day" && visiblePageHasSelectedDay === false
    ? { kind: "none" }
    : reviewsChartSelection;
  const resolvedSelectedPageIndex = visiblePage === null
    ? 0
    : chartPages.findIndex((page) => page.startLocalDate === visiblePage.startLocalDate);
  const chartGuideLabels = buildChartGuideLabels(visiblePage?.upperBound ?? 1, formatNumber);
  const pageRangeLabel = visiblePage === null
    ? ""
    : visibleReviewsChartSelection.kind === "day"
      ? formatChartDayLabel(visibleReviewsChartSelection.date, locale)
    : formatChartRangeLabel(visiblePage.startDate, visiblePage.endDate, locale);
  const chartRatingLegendItems = buildChartRatingLegendItems(
    visiblePage,
    visibleReviewsChartSelection,
    t,
    formatNumber,
  );
  const reviewProgressBadgeTodayStatus = reviewProgressBadge.hasReviewedToday
    ? t("reviewScreen.progressBadge.reviewedToday")
    : t("reviewScreen.progressBadge.notReviewedToday");
  const reviewProgressFreezeStatus = t("reviewScreen.progressBadge.freezeBank", {
    available: formatNumber(reviewProgressBadge.streakFreeze.availableCredits),
    capacity: formatNumber(reviewProgressBadge.streakFreeze.capacity),
  });
  const reviewProgressBadgeAriaLabel = t("reviewScreen.progressBadge.ariaLabel", {
    streak: formatPluralMessage(reviewProgressBadge.streakDays, messages.reviewScreen.progressBadge.streakDayCount),
    todayStatus: reviewProgressBadgeTodayStatus,
    freezeBank: reviewProgressFreezeStatus,
  });
  const progressStreakInfoText = progressSummary === null
    ? null
    : t("progressScreen.streakInfo", {
      available: formatNumber(progressSummary.summary.streakFreeze.availableCredits),
      capacity: formatNumber(progressSummary.summary.streakFreeze.capacity),
      progress: formatNumber(progressSummary.summary.streakFreeze.nextCreditProgressUnits),
      required: formatNumber(progressSummary.summary.streakFreeze.nextCreditRequiredUnits),
    });
  const progressStreakSummary: ProgressStreakSummaryView | null = progressSummary === null
    ? null
    : {
      hasReviewedToday: reviewProgressBadge.hasReviewedToday,
      ariaLabel: reviewProgressBadgeAriaLabel,
      formattedStreakValue: formatReviewProgressBadgeValue(reviewProgressBadge.streakDays),
      formattedFreezeValue: formatReviewProgressFreezeValue(reviewProgressBadge.streakFreeze, formatNumber),
    };
  const previousWeekArrow = resolveChartNavigationArrow(direction, "previous");
  const nextWeekArrow = resolveChartNavigationArrow(direction, "next");
  const chartNavigation: ProgressReviewsChartNavigationState | null = chartPages.length <= 1
    ? null
    : {
      previousPageStartLocalDate: chartPages[resolvedSelectedPageIndex - 1]?.startLocalDate ?? null,
      nextPageStartLocalDate: chartPages[resolvedSelectedPageIndex + 1]?.startLocalDate ?? null,
      previousWeekLabel: t("progressScreen.previousWeek"),
      nextWeekLabel: t("progressScreen.nextWeek"),
      previousWeekArrow,
      nextWeekArrow,
    };
  // The bucket views and donut segments are derived from the snapshot on every render.
  // The work is cheap (8 buckets, short string concats and arc math); a useMemo here
  // would be a no-op because t/formatNumber from useI18n are rebuilt per render.
  const reviewScheduleBucketViews = reviewSchedule === null
    ? []
    : buildReviewScheduleBucketViews(reviewSchedule, t, formatNumber);
  const reviewScheduleDonutSegments = buildReviewScheduleDonutSegments(reviewScheduleBucketViews);
  const reviewScheduleDueTodayCount = reviewSchedule?.buckets.find((bucket) => bucket.key === "today")?.count ?? 0;
  const reviewScheduleDueTodayMinutes = estimateDueMinutes(reviewScheduleDueTodayCount, progressInsights);
  const reviewScheduleDueTodayLabel = reviewScheduleDueTodayMinutes === null
    ? t("progressScreen.reviewSchedule.dueToday", { count: formatNumber(reviewScheduleDueTodayCount) })
    : t("progressScreen.reviewSchedule.dueTodayWithMinutes", {
      count: formatNumber(reviewScheduleDueTodayCount),
      minutes: formatNumber(reviewScheduleDueTodayMinutes),
    });
  const progressRecords = progressInsights === null || progressSummary === null
    ? null
    : buildProgressRecordsView(
      progressInsights,
      progressSummary.summary,
      reviewPace,
      dailyReviews.find((day) => day.date === today)?.reviewCount ?? 0,
      today,
      {
        bestDay: t("progressScreen.records.bestDay"),
        bestWeek: t("progressScreen.records.bestWeek"),
        longestStreak: t("progressScreen.records.longestStreak"),
        totalReviews: t("progressScreen.records.totalReviews"),
        cardsMet: t("progressScreen.records.cardsMet"),
        relearned: t("progressScreen.records.relearned"),
      },
      {
        formatNumber,
        formatStreakDays: (days) => formatPluralMessage(days, messages.reviewScreen.progressBadge.streakDayCount),
        formatDay: (date) => formatChartDayLabel(date, locale),
        formatRange: (startDate, endDate) => formatChartRangeLabel(startDate, endDate, locale),
      },
    );
  const canRenderLeaderboardServerBase = canLoadProgressServerBase(sessionVerificationState, cloudSettings);
  const handleSelectChartPageStartLocalDate = (pageStartLocalDate: string | null): void => {
    setSelectedPageStartLocalDate(pageStartLocalDate);
    setReviewsChartSelection({ kind: "none" });
  };
  const handleSelectReviewsChartDay = (date: string): void => {
    setReviewsChartSelection((previousSelection) => (
      previousSelection.kind === "day" && previousSelection.date === date
        ? { kind: "none" }
        : { kind: "day", date }
    ));
  };
  const handleSelectReviewsChartRating = (ratingKey: ProgressReviewsChartRatingKey): void => {
    setReviewsChartSelection((previousSelection) => (
      previousSelection.kind === "rating" && previousSelection.ratingKey === ratingKey
        ? { kind: "none" }
        : { kind: "rating", ratingKey }
    ));
  };
  const handleClearReviewsChartSelection = (): void => {
    setReviewsChartSelection({ kind: "none" });
  };
  const handleSelectReviewScheduleBucket = (bucketKey: ProgressReviewScheduleBucketKey): void => {
    setSelectedReviewScheduleBucket((previous) => (previous === bucketKey ? null : bucketKey));
  };
  const handleClearReviewScheduleSelection = (): void => {
    setSelectedReviewScheduleBucket(null);
  };
  const handleOpenLeaderboardProfile = useCallback((profile: ProgressLeaderboardProfileDialogSeed): void => {
    setSelectedLeaderboardProfile(profile);
  }, []);
  const handleLeaderboardProfileLoaded = useCallback((publicProfileId: string, profile: ProgressLeaderboardProfile): void => {
    setLeaderboardProfileCache((previousCache) => {
      const nextCache = new Map(previousCache);
      nextCache.set(publicProfileId, profile);
      return nextCache;
    });
  }, []);
  const viewerStreak = progressSummary?.summary.currentStreakDays ?? null;
  const selectedLeaderboardCachedProfile = useMemo(() => {
    if (selectedLeaderboardProfile === null) return null;
    const profile = leaderboardProfileCache.get(selectedLeaderboardProfile.publicProfileId) ?? null;
    if (!selectedLeaderboardProfile.isViewer || profile?.status !== "ready"
      || viewerStreak === null || viewerStreak === profile.metrics.currentStreakDays) return profile;
    return { ...profile, metrics: { ...profile.metrics, currentStreakDays: viewerStreak } };
  }, [leaderboardProfileCache, selectedLeaderboardProfile, viewerStreak]);

  return (
    <main className="container">
      <section className="panel screen-panel progress-panel">
        <div className="screen-head">
          <div>
            <h1 className="title">{t("progressScreen.title")}</h1>
          </div>

          <button className="ghost-btn" type="button" onClick={() => void refreshProgress()}>
            {t("common.refresh")}
          </button>
        </div>

        <div className="screen-body">
          {isLoading && progress === null ? <p className="subtitle">{t("loading.progress")}</p> : null}

          {visibleProgressErrorMessage !== "" ? (
            <>
              <p className="error-banner">{visibleProgressErrorMessage}</p>
            </>
          ) : null}

          {progress !== null ? (
            <div className="progress-layout" ref={packProgressSections}>
              <ProgressStreakSection
                title={t("progressScreen.streakTitle")}
                sectionId={progressStreakHash}
                sectionRef={streakSectionRef}
                summary={progressStreakSummary}
                infoText={progressStreakInfoText}
                infoToggleLabel={t("progressScreen.streakInfoToggleLabel")}
                isInfoVisible={isStreakInfoVisible}
                onToggleInfo={() => setIsStreakInfoVisible((previous) => previous === false)}
                streakWeeks={streakWeeks}
                formatDayAriaLabel={formatProgressStreakDayAriaLabel}
              />

              <ProgressLeaderboardSection
                sectionId={progressLeaderboardHash}
                sectionRef={leaderboardSectionRef}
                sourceState={progressSourceState.leaderboard}
                canRenderServerBase={canRenderLeaderboardServerBase}
                selectedWindowKey={selectedLeaderboardWindowKey}
                onSelectWindowKey={setSelectedLeaderboardWindowKey}
                isInfoVisible={isLeaderboardInfoVisible}
                onToggleInfo={() => setIsLeaderboardInfoVisible((previous) => previous === false)}
                onOpenProfile={handleOpenLeaderboardProfile}
                onOpenInviteDialog={() => setIsInviteDialogOpen(true)}
              />

              <ProgressStreakLeaderboardSection
                sourceState={progressSourceState.streakLeaderboard}
                canRenderServerBase={canRenderLeaderboardServerBase}
                isInfoVisible={isStreakLeaderboardInfoVisible}
                onToggleInfo={() => setIsStreakLeaderboardInfoVisible((previous) => previous === false)}
                onOpenProfile={handleOpenLeaderboardProfile}
              />

              <ProgressReviewsChartSection
                title={t("progressScreen.reviewsTitle")}
                pace={reviewsPace}
                pageRangeLabel={pageRangeLabel}
                visiblePage={visiblePage}
                chartGuideLabels={chartGuideLabels}
                legendLabel={t("progressScreen.reviewsBreakdown.legendLabel")}
                ratingLegendItems={chartRatingLegendItems}
                selection={visibleReviewsChartSelection}
                navigation={chartNavigation}
                onSelectPageStartLocalDate={handleSelectChartPageStartLocalDate}
                onSelectDay={handleSelectReviewsChartDay}
                onSelectRating={handleSelectReviewsChartRating}
                onClearSelection={handleClearReviewsChartSelection}
              />

              <ProgressPracticeSection summary={progressSummary} series={progress} />

              {reviewSchedule !== null ? (
                <ProgressReviewScheduleSection
                  title={t("progressScreen.reviewSchedule.title")}
                  totalCardsLabel={t("progressScreen.reviewSchedule.totalCards", {
                    count: formatNumber(reviewSchedule.totalCards),
                  })}
                  dueTodayLabel={reviewScheduleDueTodayLabel}
                  legendLabel={t("progressScreen.reviewSchedule.legendLabel")}
                  selectedBucket={selectedReviewScheduleBucket}
                  bucketViews={reviewScheduleBucketViews}
                  donutSegments={reviewScheduleDonutSegments}
                  onSelectBucket={handleSelectReviewScheduleBucket}
                  onClearSelection={handleClearReviewScheduleSelection}
                />
              ) : null}

              {progressRecords === null ? null : (
                <ProgressRecordsSection
                  title={t("progressScreen.records.title")}
                  records={progressRecords.records}
                  recentTitle={t("progressScreen.records.lastSevenDays")}
                  recentRecords={progressRecords.recentRecords}
                />
              )}
            </div>
          ) : null}
        </div>
        {/*
          Rendered here rather than inside the leaderboard section, which lives in the
          `progress !== null` subtree above. The dialog reports `friend_invite` as the screen on
          mount and hands the stamp back only from its close button, so it must not be able to
          disappear any other way: a rendered series snapshot that blinks to null — a session
          re-verification, a scope-key change, a workspace teardown — would otherwise unmount it
          with the surface still stamped `friend_invite` for every later event.
        */}
        {isInviteDialogOpen ? (
          <FriendInviteCreateDialog
            canCreateInvite={canRenderLeaderboardServerBase}
            authRedirectUrl={window.location.href}
            presentedOverSurface="progress"
            onClose={() => setIsInviteDialogOpen(false)}
          />
        ) : null}

        {selectedLeaderboardProfile === null ? null : (
          <ProgressLeaderboardProfileDialog
            initialProfile={selectedLeaderboardProfile}
            cachedProfile={selectedLeaderboardCachedProfile}
            onProfileLoaded={handleLeaderboardProfileLoaded}
            onClose={() => setSelectedLeaderboardProfile(null)}
          />
        )}
      </section>
    </main>
  );
}
