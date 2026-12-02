import type { ReactElement } from "react";
import { Link } from "react-router";
import { track } from "../../../analytics";
import { useI18n } from "../../../i18n";
import { getPublicSiteCatalogUrl } from "../../../publicSiteUrl";
import { cardsRoute, chatRoute } from "../../../routes";
import { useWorkspacePath } from "../../../useWorkspacePath";

export type ReviewEmptyPaneProps = Readonly<{
  allCardsDueCount: number;
  filterTitle: string | null;
  hasCards: boolean;
  nextDueAtMillis: number | null;
  onSwitchToAllCards: () => void;
}>;

export function ReviewEmptyPane(props: ReviewEmptyPaneProps): ReactElement {
  const { allCardsDueCount, filterTitle, hasCards, nextDueAtMillis, onSwitchToAllCards } = props;
  const { formatDateTime, formatNumber, locale, t } = useI18n();
  const workspacePath = useWorkspacePath();
  const title = !hasCards
    ? t("reviewScreen.empty.noCardsTitle")
    : filterTitle === null
      ? t("reviewScreen.empty.nothingDueTitle")
      : t("reviewScreen.empty.nothingDueInFilterTitle", { filter: filterTitle });

  return (
    <div className="review-empty" data-testid="review-empty-pane">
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
        <Link className="ghost-btn" data-testid="review-empty-create-with-ai" to={workspacePath(chatRoute)}>
          {t("reviewScreen.actions.createWithAi")}
        </Link>
        <a
          className="ghost-btn"
          data-testid="review-empty-browse-public-decks"
          href={getPublicSiteCatalogUrl(locale)}
          target="_blank"
          rel="noopener"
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
    </div>
  );
}
