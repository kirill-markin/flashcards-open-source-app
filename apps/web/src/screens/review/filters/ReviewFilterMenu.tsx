import { useId, type ReactElement } from "react";
import { Link } from "react-router";
import { useRecentTagBadges } from "../../../appData/context/recentTagBadges";
import { AnchoredFloatingOverlay } from "../../../floating";
import { useI18n } from "../../../i18n";
import type { ReviewFilter } from "../../../types";
import { reviewFilterShortcutKey } from "../input/reviewShortcutKeys";
import { ReviewDueBadge } from "../ReviewDueBadge";
import type { ReviewFilterChoiceMenuItem, ReviewFilterMenuItem } from "./useReviewFilterMenu";

const REVIEW_FILTER_MENU_OFFSET_PX = 10;
const REVIEW_FILTER_MENU_VIEWPORT_PADDING_PX = 16;
const REVIEW_FILTER_MENU_MAX_WIDTH_PX = 320;
const REVIEW_FILTER_MENU_MAX_HEIGHT_PX = 420;
const REVIEW_FILTER_MENU_MINIMUM_WIDTH = { kind: "reference" } as const;

type ReviewFilterMenuProps = Readonly<{
  activeReviewFilterOptionId: string | null;
  activeReviewFilterOptionKey: string | null;
  getReviewFilterOptionId: (optionKey: string) => string;
  handleCloseMenu: () => void;
  handleReviewFilterComboboxKeyDown: React.KeyboardEventHandler<HTMLInputElement>;
  handleReviewFilterListboxKeyDown: React.KeyboardEventHandler<HTMLDivElement>;
  handleReviewFilterMenuToggle: () => void;
  handleReviewFilterSelect: (optionKey: string, reviewFilter: ReviewFilter) => void;
  hasVisibleReviewFilterChoices: boolean;
  isReviewFilterMenuOpen: boolean;
  reviewDeckSearchInputRef: React.RefObject<HTMLInputElement | null>;
  reviewDeckSearchText: string;
  reviewFilterListboxId: string;
  reviewFilterListboxRef: React.RefObject<HTMLDivElement | null>;
  reviewFilterMenuRef: React.RefObject<HTMLDivElement | null>;
  reviewFilterMenuItems: ReadonlyArray<ReviewFilterMenuItem>;
  reviewFilterTriggerRef: React.RefObject<HTMLButtonElement | null>;
  selectedReviewFilterDueCount: number;
  selectedReviewFilterTitle: string;
  setReviewDeckSearchText: (value: string) => void;
  shouldShowReviewDeckSearch: boolean;
  visibleReviewDeckFilterMenuItems: ReadonlyArray<ReviewFilterChoiceMenuItem>;
  visibleReviewTagFilterMenuItems: ReadonlyArray<ReviewFilterChoiceMenuItem>;
}>;

function ReviewFilterDecksIcon(): ReactElement {
  return (
    <svg className="review-filter-menu-item-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3 7.5L12 3L21 7.5L12 12L3 7.5Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3 12.5L12 17L21 12.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3 17.5L12 22L21 17.5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ReviewFilterCheckIcon(): ReactElement {
  return (
    <svg className="review-filter-menu-item-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M20 6L9 17L4 12"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ReviewFilterScopeIcon(): ReactElement {
  return (
    <svg className="review-filter-trigger-icon" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path d="M3 5H15M5 9H13M7 13H11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function ReviewFilterChevronIcon(): ReactElement {
  return (
    <svg className="review-filter-trigger-chevron" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path
        d="M4.5 6.75L9 11.25L13.5 6.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function reviewFilterChoiceClassName(item: ReviewFilterChoiceMenuItem, activeReviewFilterOptionKey: string | null): string {
  const classNames = ["review-filter-menu-entry"];
  if (item.isSelected) {
    classNames.push("review-filter-menu-entry-active");
  }

  if (activeReviewFilterOptionKey === item.key) {
    classNames.push("review-filter-menu-entry-keyboard-active");
  }

  return classNames.join(" ");
}

function preventReviewFilterOptionPointerFocus(event: React.PointerEvent<HTMLDivElement>): void {
  event.preventDefault();
}

export function ReviewFilterMenu(props: ReviewFilterMenuProps): ReactElement {
  const {
    activeReviewFilterOptionId,
    activeReviewFilterOptionKey,
    getReviewFilterOptionId,
    handleCloseMenu,
    handleReviewFilterComboboxKeyDown,
    handleReviewFilterListboxKeyDown,
    handleReviewFilterMenuToggle,
    handleReviewFilterSelect,
    hasVisibleReviewFilterChoices,
    isReviewFilterMenuOpen,
    reviewDeckSearchInputRef,
    reviewDeckSearchText,
    reviewFilterListboxId,
    reviewFilterListboxRef,
    reviewFilterMenuRef,
    reviewFilterMenuItems,
    reviewFilterTriggerRef,
    selectedReviewFilterDueCount,
    selectedReviewFilterTitle,
    setReviewDeckSearchText,
    shouldShowReviewDeckSearch,
    visibleReviewDeckFilterMenuItems,
    visibleReviewTagFilterMenuItems,
  } = props;
  const { t } = useI18n();
  const recentTagKeys = useRecentTagBadges(isReviewFilterMenuOpen);
  const scopeTitleId = useId();
  const dueBadgeId = useId();

  return (
    <div className="review-filter-menu-wrap">
      <button
        ref={reviewFilterTriggerRef}
        className={`ghost-btn review-filter-trigger review-due-badge-target${isReviewFilterMenuOpen ? " review-filter-trigger-open" : ""}`}
        type="button"
        aria-expanded={isReviewFilterMenuOpen}
        aria-controls={isReviewFilterMenuOpen ? reviewFilterListboxId : undefined}
        aria-haspopup="listbox"
        aria-label={t("reviewFilterMenu.openAriaLabel")}
        aria-describedby={selectedReviewFilterDueCount === 0 ? scopeTitleId : `${scopeTitleId} ${dueBadgeId}`}
        aria-keyshortcuts={reviewFilterShortcutKey}
        title={t("reviewFilterMenu.triggerTooltip", { filter: selectedReviewFilterTitle, key: reviewFilterShortcutKey })}
        onClick={handleReviewFilterMenuToggle}
        data-testid="review-filter-trigger"
      >
        <span id={scopeTitleId} className="review-filter-trigger-value">{selectedReviewFilterTitle}</span>
        <ReviewFilterScopeIcon />
        <ReviewDueBadge dueCount={selectedReviewFilterDueCount} id={dueBadgeId} />
        <ReviewFilterChevronIcon />
      </button>
      <AnchoredFloatingOverlay
        isOpen={isReviewFilterMenuOpen}
        referenceRef={reviewFilterTriggerRef}
        floatingRef={reviewFilterMenuRef}
        placement="bottom-end"
        viewportPaddingPx={REVIEW_FILTER_MENU_VIEWPORT_PADDING_PX}
        offsetPx={REVIEW_FILTER_MENU_OFFSET_PX}
        minimumWidth={REVIEW_FILTER_MENU_MINIMUM_WIDTH}
        maxWidthPx={REVIEW_FILTER_MENU_MAX_WIDTH_PX}
        maxHeightPx={REVIEW_FILTER_MENU_MAX_HEIGHT_PX}
        className="review-filter-menu"
        id={null}
        role={null}
        ariaLabel={null}
        ariaLabelledBy={null}
        ariaDescribedBy={null}
        ariaModal={null}
      >
        {shouldShowReviewDeckSearch ? (
          <label className="review-filter-search-field">
            <span className="review-filter-search-label">{t("reviewFilterMenu.searchLabel")}</span>
            <input
              ref={reviewDeckSearchInputRef}
              type="search"
              role="combobox"
              name="review-filter-search"
              className="review-filter-search-input"
              placeholder={t("reviewFilterMenu.searchPlaceholder")}
              value={reviewDeckSearchText}
              aria-autocomplete="list"
              aria-controls={reviewFilterListboxId}
              aria-expanded={isReviewFilterMenuOpen}
              aria-haspopup="listbox"
              aria-activedescendant={activeReviewFilterOptionId ?? undefined}
              onChange={(event) => setReviewDeckSearchText(event.target.value)}
              onKeyDown={handleReviewFilterComboboxKeyDown}
            />
          </label>
        ) : null}
        {hasVisibleReviewFilterChoices === false ? (
          <div className="review-filter-menu-empty" aria-live="polite">{t("reviewFilterMenu.empty")}</div>
        ) : null}
        <div
          ref={reviewFilterListboxRef}
          id={reviewFilterListboxId}
          className="review-filter-listbox"
          role="listbox"
          aria-multiselectable="true"
          tabIndex={shouldShowReviewDeckSearch ? undefined : 0}
          aria-label={t("reviewFilterMenu.menuAriaLabel")}
          aria-activedescendant={shouldShowReviewDeckSearch ? undefined : activeReviewFilterOptionId ?? undefined}
          onKeyDown={shouldShowReviewDeckSearch ? undefined : handleReviewFilterListboxKeyDown}
        >
          {visibleReviewDeckFilterMenuItems.map((item) => (
            <div
              key={item.key}
              id={getReviewFilterOptionId(item.key)}
              className={reviewFilterChoiceClassName(item, activeReviewFilterOptionKey)}
              role="option"
              aria-selected={item.isSelected}
              aria-label={item.subtitle === null ? undefined : `${item.label}. ${item.subtitle}`}
              data-review-filter-key={item.key}
              onPointerDown={preventReviewFilterOptionPointerFocus}
              onClick={() => handleReviewFilterSelect(item.key, item.reviewFilter)}
            >
              <span className="review-filter-menu-item-slot" aria-hidden="true">
                <span className={`review-filter-menu-item-check${item.isSelected ? " review-filter-menu-item-check-visible" : ""}`}>
                  <ReviewFilterCheckIcon />
                </span>
              </span>
              <span className="review-filter-menu-item-label">
                <span>{item.label}</span>
                {item.subtitle === null ? null : (
                  <>
                    <br />
                    <span className="review-filter-label">{item.subtitle}</span>
                  </>
                )}
              </span>
            </div>
          ))}
          {visibleReviewDeckFilterMenuItems.length > 0 && visibleReviewTagFilterMenuItems.length > 0 ? (
            <div className="review-filter-menu-divider" aria-hidden="true" />
          ) : null}
          {visibleReviewTagFilterMenuItems.map((tagItem) => {
            const optionId = getReviewFilterOptionId(tagItem.key);
            const recentBadgeId = recentTagKeys.has(tagItem.key.slice("tag:".length))
              ? `${reviewFilterListboxId}-recent-tag-badge-${encodeURIComponent(tagItem.key)}`
              : undefined;
            return (
              <div
                key={tagItem.key}
                id={optionId}
                className={reviewFilterChoiceClassName(tagItem, activeReviewFilterOptionKey)}
                role="option"
                aria-selected={tagItem.isSelected}
                aria-label={tagItem.label}
                aria-describedby={recentBadgeId}
                data-review-filter-key={tagItem.key}
                onPointerDown={preventReviewFilterOptionPointerFocus}
                onClick={() => handleReviewFilterSelect(tagItem.key, tagItem.reviewFilter)}
              >
                <span className="review-filter-menu-item-slot" aria-hidden="true">
                  <span className={`review-filter-menu-item-check${tagItem.isSelected ? " review-filter-menu-item-check-visible" : ""}`}>
                    <ReviewFilterCheckIcon />
                  </span>
                </span>
                <span className="review-filter-menu-item-label">{tagItem.label}</span>
                {recentBadgeId === undefined ? null : (
                  <span id={recentBadgeId} className="badge recent-tag-badge">{t("tagsScreen.newBadge")}</span>
                )}
              </div>
            );
          })}
        </div>
        {reviewFilterMenuItems.length > 0 && hasVisibleReviewFilterChoices ? (
          <div className="review-filter-menu-divider" aria-hidden="true" />
        ) : null}
        {reviewFilterMenuItems.map((item) => (
          <Link
            key={item.key}
            className="review-filter-menu-entry review-filter-menu-entry-action"
            to={item.href}
            onClick={handleCloseMenu}
          >
            <span className="review-filter-menu-item-slot" aria-hidden="true">
              <ReviewFilterDecksIcon />
            </span>
            <span className="review-filter-menu-item-label">{item.label}</span>
          </Link>
        ))}
      </AnchoredFloatingOverlay>
    </div>
  );
}
