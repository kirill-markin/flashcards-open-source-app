import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { Link } from "react-router";
import { track, trackNavigationClick } from "../../../analytics";
import type { AnalyticsReviewMenuAction } from "../../../analytics/events";
import { useI18n } from "../../../i18n";
import { progressLeaderboardRoute, reviewRoute, settingsLaterRoute, settingsPracticeRoute } from "../../../routes";
import { useWorkspacePath } from "../../../useWorkspacePath";
import { ProgressLeaderboardShortcutIcon, ReviewQueueShortcutIcon } from "../../shared/ReviewProgressBadgeIcon";
import type { ReviewMode } from "../data/useReviewModeActions";
import { trapFocusInsideDialog } from "../reviewDialogFocus";
import { ReviewQueuePanel, type ReviewQueuePanelProps } from "./ReviewQueuePanel";
import type { ReviewScreenHeaderProps } from "./ReviewScreenHeader";

export type ReviewMoreActionsMenuProps = Readonly<{
  modeUnavailableMessage: string | null;
  onClose: () => void;
  onSelectMode: (mode: ReviewMode) => void;
  queue: ReviewQueuePanelProps;
  reviewLeaderboardBadge: ReviewScreenHeaderProps["reviewLeaderboardBadge"];
  selectedReviewFilterTitle: string;
}>;

function ReviewMoreActionsChevronIcon(): ReactElement {
  return (
    <svg className="review-more-actions-chevron" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path
        d="M6.75 4.5L11.25 9L6.75 13.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ReviewMoreActionsMenu(props: ReviewMoreActionsMenuProps): ReactElement {
  const { modeUnavailableMessage, onClose, onSelectMode, queue, reviewLeaderboardBadge, selectedReviewFilterTitle } = props;
  const { mode } = queue;
  const { isEditorOpen } = queue;
  const { t, formatNumber } = useI18n();
  const workspacePath = useWorkspacePath();
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const dialog = useRef<HTMLElement>(null);
  const queueTrigger = useRef<HTMLButtonElement>(null);
  const wasQueueOpen = useRef(false);
  const closeLabel = t("reviewScreen.moreActions.close");

  useLayoutEffect(() => {
    if (wasQueueOpen.current && !isQueueOpen) queueTrigger.current?.focus();
    else dialog.current?.querySelector("button")?.focus();
    wasQueueOpen.current = isQueueOpen;
  }, [isQueueOpen]);

  useLayoutEffect(() => {
    if (isEditorOpen) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") event.preventDefault();
      if (event.key === "Tab" && dialog.current !== null) trapFocusInsideDialog(event, dialog.current);
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isEditorOpen]);

  function trackAction(action: AnalyticsReviewMenuAction): void {
    track({ name: "review_menu_action", screen: "review", mode, action });
  }

  function openQueue(): void {
    trackAction("queue");
    track({ name: "review_queue_opened", screen: "review", mode });
    setIsQueueOpen(true);
  }

  function closeQueue(): void {
    track({ name: "review_queue_closed", screen: "review", mode });
    setIsQueueOpen(false);
  }

  return (
    <div className="review-options-overlay" inert={isEditorOpen}>
      <section
        id="review-study-options"
        className="panel review-options-dialog"
        ref={dialog}
        role={isEditorOpen ? undefined : "dialog"}
        aria-modal={isEditorOpen ? undefined : true}
        aria-labelledby={isQueueOpen ? "review-queue-title" : "review-options-title"}
        data-testid="review-more-actions-dialog"
      >
        {isQueueOpen ? <ReviewQueuePanel key={`${mode}-${queue.scope}`} {...queue} surface="studyOptionsQueue" onClose={closeQueue} /> : (
          <>
            <div className="review-options-heading">
              <h2 className="panel-subtitle" id="review-options-title">{t("reviewScreen.moreActions.ariaLabel")}</h2>
              <button
                type="button"
                className="ghost-btn review-options-close"
                aria-label={closeLabel}
                title={closeLabel}
                data-testid="review-more-actions-close"
                onClick={onClose}
              >
                <span aria-hidden="true">&times;</span>
              </button>
            </div>
            <fieldset className="review-mode-group">
              <legend>{t("reviewScreen.mode.label")}</legend>
              <div className="review-mode-options">
                {(["review", "practice"] as const).map((option) => (
                  <label key={option} className="review-mode-option">
                    <input
                      type="radio"
                      name="review-study-mode"
                      value={option}
                      checked={option === mode}
                      aria-describedby={option === mode ? "review-mode-description" : undefined}
                      disabled={modeUnavailableMessage !== null}
                      data-testid={`review-mode-${option}`}
                      onChange={() => onSelectMode(option)}
                    />
                    <span className="review-mode-check" aria-hidden="true">✓</span>
                    <span>{t(`reviewScreen.mode.${option}`)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <p className="subtitle" id="review-mode-description" aria-live="polite">
              {t(`reviewScreen.mode.${mode}Description`)}
            </p>
            {modeUnavailableMessage === null ? null : <p className="subtitle" role="status">{modeUnavailableMessage}</p>}
            <div className="review-options-entries">
              <button
                className="review-filter-menu-entry"
                ref={queueTrigger}
                type="button"
                data-testid="review-more-actions-queue"
                onClick={openQueue}
              >
                <ReviewQueueShortcutIcon />
                <span>{t("reviewScreen.queue.title")} · <bdi>{selectedReviewFilterTitle}</bdi></span>
                <ReviewMoreActionsChevronIcon />
              </button>
              <Link
                className="review-filter-menu-entry review-options-leaderboard"
                to={workspacePath(progressLeaderboardRoute)}
                data-testid="review-more-actions-leaderboard"
                aria-disabled={reviewLeaderboardBadge.isInteractive ? undefined : "true"}
                onClick={(event) => {
                  trackAction("leaderboard");
                  trackNavigationClick(event, "progress", "review_menu");
                }}
              >
                <ProgressLeaderboardShortcutIcon />
                <span>
                  {t("progressScreen.leaderboard.title")}
                  {reviewLeaderboardBadge.rank === null ? null : (
                    <> · <bdi>{t("progressScreen.leaderboard.rankLabel", { rank: formatNumber(reviewLeaderboardBadge.rank) })}</bdi></>
                  )}
                </span>
                <ReviewMoreActionsChevronIcon />
              </Link>
            </div>
            <div className="review-options-entries">
              <h3 className="review-filter-label">{t("settingsHome.groups.advanced")}</h3>
              <Link
                className="review-filter-menu-entry review-more-actions-entry"
                to={workspacePath(settingsLaterRoute)}
                state={{ parentPath: workspacePath(reviewRoute) }}
                data-testid="review-more-actions-settings-later"
                onClick={(event) => {
                  trackAction("settings_later");
                  trackNavigationClick(event, "settings", "review_menu");
                }}
              >
                <span>{t("reviewScreen.actions.later")}</span>
                <ReviewMoreActionsChevronIcon />
              </Link>
              <Link
                className="review-filter-menu-entry review-more-actions-entry"
                to={workspacePath(settingsPracticeRoute)}
                state={{ parentPath: workspacePath(reviewRoute) }}
                data-testid="review-more-actions-settings-practice"
                onClick={(event) => {
                  trackAction("settings_practice");
                  trackNavigationClick(event, "settings", "review_menu");
                }}
              >
                <span>{t("reviewScreen.mode.practice")}</span>
                <ReviewMoreActionsChevronIcon />
              </Link>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
