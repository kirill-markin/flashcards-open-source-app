import { useLayoutEffect, useRef, type ComponentProps, type ReactElement } from "react";
import { Link } from "react-router";
import { trackNavigationClick } from "../../../analytics";
import { formatReviewProgressBadgeValue } from "../../../appData/progress/badge/reviewProgressBadge";
import { useI18n } from "../../../i18n";
import { progressLeaderboardRoute, progressStreakRoute } from "../../../routes";
import { useWorkspacePath } from "../../../useWorkspacePath";
import type { ReviewProgressBadgeState } from "../../../types";
import { ReviewStylePreviewButton } from "../../settings/StylePreviewControls";
import { ProgressLeaderboardShortcutIcon, ReviewProgressBadgeIcon, ReviewQueueShortcutIcon } from "../../shared/ReviewProgressBadgeIcon";
import type { ReviewMode } from "../data/useReviewModeActions";
import { ReviewFilterMenu } from "../filters/ReviewFilterMenu";

type ReviewLeaderboardBadgeState = Readonly<{
  isInteractive: boolean;
  rank: number | null;
}>;

export type ReviewScreenHeaderProps = Readonly<{
  filterMenuProps: ComponentProps<typeof ReviewFilterMenu>;
  hasLoadedReviewData: boolean;
  isReviewMoreActionsMenuOpen: boolean;
  isReviewQueuePanelOpen: boolean;
  mode: ReviewMode;
  onRetry: () => void;
  onOpenMoreActions: () => void;
  onReviewQueueShortcutClick: () => void;
  reviewQueueTotalCount: number | null;
  reviewLoadErrorMessage: string;
  reviewLeaderboardBadge: ReviewLeaderboardBadgeState;
  reviewProgressBadge: ReviewProgressBadgeState;
  reviewSpeechMessage: string;
}>;

export function ReviewScreenHeader(props: ReviewScreenHeaderProps): ReactElement {
  const {
    filterMenuProps,
    hasLoadedReviewData,
    isReviewMoreActionsMenuOpen,
    isReviewQueuePanelOpen,
    mode,
    onRetry,
    onOpenMoreActions,
    onReviewQueueShortcutClick,
    reviewQueueTotalCount,
    reviewLoadErrorMessage,
    reviewLeaderboardBadge,
    reviewProgressBadge,
    reviewSpeechMessage,
  } = props;
  const { messages, t, formatCount, formatNumber, formatPluralMessage } = useI18n();
  const workspacePath = useWorkspacePath();
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !isReviewMoreActionsMenuOpen && document.activeElement === document.body) {
      moreTrigger.current?.focus();
    }
    wasOpen.current = isReviewMoreActionsMenuOpen;
  }, [isReviewMoreActionsMenuOpen]);
  const reviewQueueAriaLabel = reviewQueueTotalCount === null
    ? t("reviewScreen.queue.title")
    : `${t("reviewScreen.queue.title")}: ${formatCount(reviewQueueTotalCount, messages.common.countLabels.card)}`;
  const reviewProgressBadgeTodayStatus = reviewProgressBadge.hasReviewedToday
    ? t("reviewScreen.progressBadge.reviewedToday")
    : t("reviewScreen.progressBadge.notReviewedToday");
  const reviewProgressBadgeAriaLabel = reviewProgressBadge.unavailable
    ? t("progressScreen.streakTitle")
    : t("reviewScreen.progressBadge.reviewAriaLabel", {
      streak: formatPluralMessage(reviewProgressBadge.streakDays, messages.reviewScreen.progressBadge.streakDayCount),
      todayStatus: reviewProgressBadgeTodayStatus,
    });
  const leaderboardShortcutRankLabel = reviewLeaderboardBadge.rank === null
    ? null
    : t("progressScreen.leaderboard.rankLabel", { rank: formatNumber(reviewLeaderboardBadge.rank) });
  const leaderboardShortcutAriaLabel = leaderboardShortcutRankLabel === null
    ? t("reviewScreen.leaderboardShortcut.ariaLabel")
    : `${t("reviewScreen.leaderboardShortcut.ariaLabel")}. ${leaderboardShortcutRankLabel}`;
  const isReviewQueueShortcutDisabled = reviewQueueTotalCount === 0 && isReviewQueuePanelOpen === false;

  return (
    <div className="review-screen-header">
      <div className="screen-head review-screen-head">
        <div className="review-mode-heading">
          <h1 className="title" data-testid="review-current-mode">{t(`reviewScreen.mode.${mode}`)}</h1>
          <ReviewStylePreviewButton />
        </div>
        <div className="screen-actions review-screen-head-actions">
          <ReviewFilterMenu {...filterMenuProps} />
          <div className="review-filter-summary-wrap">
            <div className="review-progress-shortcuts">
              <button
                className="badge review-progress-badge review-screen-head-badge review-queue-shortcut"
                type="button"
                aria-controls={isReviewQueuePanelOpen ? "review-queue-panel" : undefined}
                aria-expanded={isReviewQueueShortcutDisabled ? undefined : isReviewQueuePanelOpen}
                aria-label={reviewQueueAriaLabel}
                title={reviewQueueAriaLabel}
                data-testid="review-queue-badge"
                disabled={isReviewQueueShortcutDisabled}
                onClick={onReviewQueueShortcutClick}
              >
                <ReviewQueueShortcutIcon />
              </button>
              <Link
                className={`badge review-progress-badge review-screen-head-badge review-leaderboard-shortcut${reviewLeaderboardBadge.rank === null ? "" : " review-leaderboard-shortcut-ranked"}`}
                to={workspacePath(progressLeaderboardRoute)}
                aria-label={leaderboardShortcutAriaLabel}
                title={leaderboardShortcutAriaLabel}
                data-testid="review-leaderboard-shortcut"
                onClick={(event) => trackNavigationClick(event, "progress", "leaderboard_badge")}
                aria-disabled={reviewLeaderboardBadge.isInteractive ? undefined : "true"}
              >
                <ProgressLeaderboardShortcutIcon />
                {reviewLeaderboardBadge.rank === null ? null : (
                  <span className="review-progress-badge-value">{formatNumber(reviewLeaderboardBadge.rank)}</span>
                )}
              </Link>
              <Link
                className={`badge review-progress-badge review-screen-head-badge${reviewProgressBadge.hasReviewedToday ? " review-progress-badge-active" : ""}`}
                to={workspacePath(progressStreakRoute)}
                aria-label={reviewProgressBadgeAriaLabel}
                title={reviewProgressBadgeAriaLabel}
                data-testid="review-progress-badge"
                onClick={(event) => trackNavigationClick(event, "progress", "streak_badge")}
                aria-disabled={reviewProgressBadge.isInteractive ? undefined : "true"}
              >
                <ReviewProgressBadgeIcon />
                {reviewProgressBadge.unavailable ? null : (
                  <span className="review-progress-badge-value">{formatReviewProgressBadgeValue(reviewProgressBadge.streakDays)}</span>
                )}
              </Link>
              <button
                ref={moreTrigger}
                className="badge review-progress-badge review-screen-head-badge review-more-actions-trigger"
                type="button"
                aria-controls={isReviewMoreActionsMenuOpen ? "review-study-options" : undefined}
                aria-expanded={isReviewMoreActionsMenuOpen}
                aria-haspopup="dialog"
                aria-label={t("reviewScreen.moreActions.ariaLabel")}
                title={t("reviewScreen.moreActions.ariaLabel")}
                data-testid="review-more-actions-trigger"
                onClick={onOpenMoreActions}
              >
                <svg className="review-progress-badge-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <circle cx="5" cy="12" r="2" fill="currentColor" />
                  <circle cx="12" cy="12" r="2" fill="currentColor" />
                  <circle cx="19" cy="12" r="2" fill="currentColor" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
      {reviewLoadErrorMessage !== "" ? <p className="error-banner">{reviewLoadErrorMessage}</p> : null}
      {reviewSpeechMessage !== "" ? <p className="review-transient-message" role="status">{reviewSpeechMessage}</p> : null}
      {reviewLoadErrorMessage !== "" && hasLoadedReviewData === false ? (
        <button className="primary-btn review-loading-retry-btn" type="button" onClick={onRetry}>
          {t("reviewScreen.actions.retry")}
        </button>
      ) : null}
    </div>
  );
}
