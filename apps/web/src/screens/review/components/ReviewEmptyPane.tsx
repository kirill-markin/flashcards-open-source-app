import { useRef, useState, type ReactElement, type RefObject } from "react";
import { Link } from "react-router";
import { track } from "../../../analytics";
import { useI18n } from "../../../i18n";
import { getPublicSiteCatalogUrl } from "../../../publicSiteUrl";
import { cardsRoute, chatRoute } from "../../../routes";
import { useWorkspacePath } from "../../../useWorkspacePath";
import { ReviewOnboardingOverlay } from "../onboarding/FirstReviewOnboardingOverlay";

export type ReviewEmptyPaneProps = Readonly<{
  allCardsDueCount: number;
  filterTitle: string | null;
  hasCards: boolean;
  isPractice: boolean;
  nextDueAtMillis: number | null;
  onSwitchToAllCards: () => void;
  showFirstCardAdditionOnboarding: boolean;
}>;

export function ReviewEmptyPane(props: ReviewEmptyPaneProps & Readonly<{
  surfaceRef: RefObject<HTMLElement | null>;
  controlsRef?: RefObject<HTMLDivElement | null>;
}>): ReactElement {
  const {
    allCardsDueCount, filterTitle, hasCards, isPractice, nextDueAtMillis, onSwitchToAllCards,
    showFirstCardAdditionOnboarding, surfaceRef, controlsRef,
  } = props;
  const contentRef = useRef<HTMLDivElement>(null);
  const [aiLink, setAiLink] = useState<HTMLAnchorElement | null>(null);
  const { formatDateTime, formatNumber, locale, t } = useI18n();
  const workspacePath = useWorkspacePath();
  const title = !hasCards ? t("reviewScreen.empty.noCardsTitle")
    : isPractice ? t("reviewScreen.empty.queue")
    : filterTitle === null ? t("reviewScreen.empty.nothingDueTitle")
    : t("reviewScreen.empty.nothingDueInFilterTitle", { filter: filterTitle });

  function handleBrowsePublicDecks(): void {
    track({ name: "catalog_opened", screen: "review", entryPoint: "review" });
  }

  return (
    <div className="review-empty" data-testid="review-empty-pane" ref={contentRef}>
      <h2 className="panel-subtitle">{title}</h2>
      {nextDueAtMillis !== null ? (
        <p className="subtitle" data-testid="review-empty-next-due">
          {t("reviewScreen.empty.nextDue", {
            dateTime: formatDateTime(nextDueAtMillis, { dateStyle: "medium", timeStyle: "short" }),
          })}
        </p>
      ) : null}
      <div className="review-empty-actions">
        {allCardsDueCount > 0 ? (
          <button type="button" className="ghost-btn" data-testid="review-empty-all-cards" onClick={onSwitchToAllCards}>
            {t("reviewScreen.actions.reviewAllCards", { count: formatNumber(allCardsDueCount) })}
          </button>
        ) : null}
        <Link
          className="ghost-btn"
          data-testid="review-empty-create-with-ai"
          to={workspacePath(chatRoute)}
          ref={setAiLink}
          onClick={() => track({ name: "card_create_started", entryPoint: "ai" })}
        >
          {t("reviewScreen.actions.createWithAi")}
        </Link>
        <a
          className="ghost-btn"
          data-testid="review-empty-browse-public-decks"
          href={getPublicSiteCatalogUrl(locale)}
          target="_blank"
          rel="noopener"
          onClick={handleBrowsePublicDecks}
          onAuxClick={(event) => {
            if (event.button === 1) handleBrowsePublicDecks();
          }}
        >
          {t("reviewScreen.actions.browsePublicDecks")}
        </a>
        <Link
          className="ghost-btn"
          data-testid="review-empty-create-manually"
          to={workspacePath(`${cardsRoute}/new`)}
          onClick={() => track({ name: "card_create_started", entryPoint: "review" })}
        >
          {t("reviewScreen.actions.createCard")}
        </Link>
      </div>
      {showFirstCardAdditionOnboarding && aiLink !== null ? (
        <ReviewOnboardingOverlay
          target={aiLink}
          surfaceRef={surfaceRef}
          contentRef={contentRef}
          controlsRef={controlsRef}
          stage="create-with-ai"
        />
      ) : null}
    </div>
  );
}
