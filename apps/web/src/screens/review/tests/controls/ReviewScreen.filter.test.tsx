// @vitest-environment jsdom
import { useCallback, useEffect, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  buildSelectedReviewFilterStorageKey,
  loadSelectedReviewFilterForWorkspace,
  storeSelectedReviewFilterForWorkspace,
} from "../../../../appData/context/reviewFilterPersistence";
import type { ReviewFilter, ReviewQueueSnapshot } from "../../../../types";
import {
  clickElementAsync,
  createCard,
  createDeferredPromise,
  createDecks,
  createStorageMock,
  loadReviewQueueSnapshotMock,
  reviewStylesContain,
  setTextFieldValueAsync,
  setupReviewScreenTest,
  useAppDataMock,
} from "../../testSupport/ReviewScreenTestSupport";
import {
  composingKeydownElementAsync,
  flushReviewScreenPromises,
  getActiveReviewFilterOption,
  keydownElementAsync,
  pointerDownAndClickElementAsync,
  pointerDownElementAsync,
} from "./ReviewScreenControlTestSupport";

const {
  dispatchDocumentKeydown,
  getContainer,
  getState,
  openReviewFilterMenu,
  renderReviewScreen,
  renderReviewScreenStrictMode,
  rerenderReviewScreen,
} = setupReviewScreenTest();

function queryReviewFilterMenu(): HTMLDivElement | null {
  const menu = document.querySelector(".review-filter-menu");
  if (menu === null) {
    return null;
  }

  if (!(menu instanceof HTMLDivElement)) {
    throw new Error("Review filter menu was not rendered as a div");
  }

  return menu;
}

function getReviewFilterMenu(): HTMLDivElement {
  const menu = queryReviewFilterMenu();
  if (menu === null) {
    throw new Error("Review filter menu was not found");
  }

  return menu;
}

describe("ReviewScreen filter controls", () => {
  it("opens the selected tag review from a card chip", async () => {
    const state = getState();
    const card = createCard({
      cardId: "card-with-tags",
      frontText: "Question",
      backText: "Answer",
      tags: ["history", "germany"],
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];

    await renderReviewScreen();

    const tagButton = getContainer().querySelector(".review-pane-head-meta [aria-label='Open review: germany']");
    if (!(tagButton instanceof HTMLButtonElement)) {
      throw new Error("Review tag button was not found");
    }

    await keydownElementAsync(tagButton, " ");
    expect(getContainer().querySelector("[data-testid='review-reveal-answer']")).not.toBeNull();

    await clickElementAsync(tagButton);

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    const confirmButton = document.querySelector("[data-testid='review-tag-filter-confirm']");
    if (!(confirmButton instanceof HTMLButtonElement)) {
      throw new Error("Review tag filter confirm button was not found");
    }

    await clickElementAsync(confirmButton);

    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["germany"] });
  });

  it("keeps the active filter badge and returns focus through Queue and study options", async () => {
    const state = getState();
    const card = createCard({
      cardId: "card-progress-badge",
      frontText: "Question",
      backText: "Answer",
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];
    state.reviewProgressBadge = {
      streakDays: 12,
      hasReviewedToday: true,
      streakFreeze: {
        availableCredits: 1,
        capacity: 2,
        balanceUnits: 10,
        unitsPerCredit: 10,
        earnedUnitsPerStreakDay: 1,
        nextCreditProgressUnits: 0,
        nextCreditRequiredUnits: 10,
      },
      isInteractive: true,
    };

    await renderReviewScreen();

    const progressBadge = getContainer().querySelector("[data-testid='review-progress-badge']");
    if (!(progressBadge instanceof HTMLAnchorElement)) {
      throw new Error("Review progress badge was not found");
    }
    const leaderboardShortcut = getContainer().querySelector("[data-testid='review-leaderboard-shortcut']");
    if (!(leaderboardShortcut instanceof HTMLAnchorElement)) {
      throw new Error("Review leaderboard shortcut was not found");
    }
    const headerActions = getContainer().querySelector(".review-screen-head-actions");
    if (!(headerActions instanceof HTMLDivElement)) {
      throw new Error("Review screen header actions were not found");
    }
    const scopeTrigger = getContainer().querySelector("[data-testid='review-filter-trigger']");
    if (!(scopeTrigger instanceof HTMLButtonElement)) {
      throw new Error("Review scope trigger was not found");
    }

    expect(progressBadge.className).toContain("review-progress-badge");
    expect(progressBadge.className).toContain("review-progress-badge-active");
    expect(progressBadge.className).not.toContain("review-progress-badge-approximate");
    expect(progressBadge.textContent).not.toContain("🔥");
    expect(progressBadge.textContent).toContain("12");
    expect(progressBadge.textContent).not.toContain("1/2");
    expect(progressBadge.querySelector(".review-progress-freeze-indicator")).toBeNull();
    expect(progressBadge.getAttribute("aria-label")).toBe("Review streak 12 days. Reviewed today.");
    expect(progressBadge.getAttribute("title")).toBe("Review streak 12 days. Reviewed today.");
    const queueBadge = getContainer().querySelector("[data-testid='review-queue-badge']");
    if (!(queueBadge instanceof HTMLButtonElement)) {
      throw new Error("Review queue badge was not found");
    }
    expect(queueBadge.querySelector(".review-progress-badge-value")).toBeNull();
    expect(queueBadge.getAttribute("aria-label")).toContain("1 card");
    expect(queueBadge.getAttribute("aria-controls")).toBeNull();
    expect(queueBadge.getAttribute("aria-expanded")).toBe("false");
    expect(queueBadge.getAttribute("href")).toBeNull();
    expect(queueBadge.disabled).toBe(false);
    expect(leaderboardShortcut.className).toContain("review-leaderboard-shortcut");
    expect(leaderboardShortcut.className).not.toContain("review-leaderboard-shortcut-ranked");
    expect(leaderboardShortcut.querySelector(".review-progress-badge-value")).toBeNull();
    expect(leaderboardShortcut.getAttribute("aria-label")).toBe("Open leaderboard");
    expect(leaderboardShortcut.getAttribute("href")).toBe("/w/workspace-1/progress#leaderboard");
    expect(reviewStylesContain(
      ".review-leaderboard-shortcut .review-progress-badge-icon",
      "color: var(--trophy)",
    )).toBe(true);
    const reviewLayout = getContainer().querySelector(".review-layout");
    if (!(reviewLayout instanceof HTMLElement)) {
      throw new Error("Review layout was not found");
    }
    expect(reviewLayout.className).not.toContain("review-layout-queue-open");
    expect(getContainer().querySelector("#review-queue-panel")).toBeNull();
    expect(getContainer().querySelectorAll("[data-testid='review-queue-card']")).toHaveLength(0);
    expect(getContainer().querySelector("[data-testid='review-screen-toolbar']")).toBeNull();
    expect(headerActions.contains(scopeTrigger)).toBe(true);
    expect(headerActions.querySelector(".review-filter-label")).toBeNull();
    expect(scopeTrigger.getAttribute("aria-label")).toBe("Open review filter");
    const scopeBadge = scopeTrigger.querySelector(".review-due-badge");
    expect(scopeBadge?.getAttribute("aria-label")).toBe("1 due");
    expect(scopeTrigger.getAttribute("aria-describedby")?.split(" ")).toContain(scopeBadge?.id);
    expect(headerActions.contains(queueBadge)).toBe(true);
    expect(headerActions.contains(leaderboardShortcut)).toBe(true);
    expect(headerActions.contains(progressBadge)).toBe(true);
    expect(scopeTrigger.compareDocumentPosition(progressBadge) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    const progressBadgeIcon = progressBadge.querySelector("svg.review-progress-badge-icon");
    if (!(progressBadgeIcon instanceof SVGSVGElement)) {
      throw new Error("Review progress badge icon was not found");
    }

    expect(progressBadgeIcon.getAttribute("aria-hidden")).toBe("true");

    const moreTrigger = getContainer().querySelector("[data-testid='review-more-actions-trigger']");
    if (!(moreTrigger instanceof HTMLButtonElement)) {
      throw new Error("Review More actions trigger was not found");
    }

    await clickElementAsync(scopeTrigger);
    expect(scopeTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement?.id).toBe("review-filter-listbox");

    moreTrigger.focus();
    await clickElementAsync(moreTrigger);
    expect(scopeTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(moreTrigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(document.activeElement).toBe(getContainer().querySelector("[data-testid='review-more-actions-close']"));
    await pointerDownElementAsync(document.body);
    await dispatchDocumentKeydown("Escape");
    await dispatchDocumentKeydown("Enter");
    expect(getContainer().querySelector("[data-testid='review-reveal-answer']")).not.toBeNull();
    const moreQueue = document.querySelector("[data-testid='review-more-actions-queue']");
    if (!(moreQueue instanceof HTMLButtonElement)) {
      throw new Error("Review More actions queue was not found");
    }

    await clickElementAsync(moreQueue);
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(reviewLayout.className).not.toContain("review-layout-queue-open");
    const queuePanelAfterOpen = getContainer().querySelector("#review-queue-panel");
    if (!(queuePanelAfterOpen instanceof HTMLElement)) {
      throw new Error("Review queue panel was not found after opening");
    }
    const queueCloseButton = getContainer().querySelector("[data-testid='review-queue-close']");
    if (!(queueCloseButton instanceof HTMLButtonElement)) {
      throw new Error("Review queue close button was not found");
    }
    expect(queuePanelAfterOpen.className).toContain("review-queue-panel-open");
    expect(queueCloseButton.getAttribute("aria-label")).toBe("Close queue");
    expect(document.activeElement).toBe(queueCloseButton);
    await dispatchDocumentKeydown(" ");
    await dispatchDocumentKeydown("3");
    expect(state.appData.submitReviewItem).not.toHaveBeenCalled();
    expect(getContainer().querySelectorAll("[data-testid='review-queue-card']")).toHaveLength(1);
    expect(window.location.hash).toBe("");

    await clickElementAsync(queueCloseButton);
    expect(document.activeElement).toBe(getContainer().querySelector("[data-testid='review-more-actions-queue']"));
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("true");
    const closeOptions = getContainer().querySelector("[data-testid='review-more-actions-close']");
    if (!(closeOptions instanceof HTMLButtonElement)) {
      throw new Error("Study options close button was not found");
    }
    await clickElementAsync(closeOptions);
    expect(document.activeElement).toBe(moreTrigger);
    expect(moreTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(scopeTrigger.querySelector(".review-due-badge")?.getAttribute("aria-label")).toBe("1 due");
    expect(getContainer().querySelector("[data-testid='review-reveal-answer']")).not.toBeNull();
    expect(queueBadge.getAttribute("aria-controls")).toBeNull();
    expect(queueBadge.getAttribute("aria-expanded")).toBe("false");
    expect(reviewLayout.className).not.toContain("review-layout-queue-open");
    expect(getContainer().querySelector("#review-queue-panel")).toBeNull();
    expect(getContainer().querySelectorAll("[data-testid='review-queue-card']")).toHaveLength(0);
    expect(window.location.hash).toBe("");

    await clickElementAsync(queueBadge);
    expect(queueBadge.getAttribute("aria-expanded")).toBe("true");
    expect(getContainer().querySelector("#review-queue-panel")).not.toBeNull();
    expect(window.location.hash).toBe("");

    await clickElementAsync(queueBadge);
    expect(queueBadge.getAttribute("aria-expanded")).toBe("false");
    expect(getContainer().querySelector("#review-queue-panel")).toBeNull();
    expect(getContainer().querySelectorAll("[data-testid='review-queue-card']")).toHaveLength(0);
    expect(window.location.hash).toBe("");
  });

  it("keeps the streak shortcut available without reporting a zero until progress loads", async () => {
    const state = getState();
    const empty = state.reviewProgressBadge;
    state.reviewProgressBadge = { ...empty, unavailable: true };
    await renderReviewScreen();
    const badge = getContainer().querySelector("[data-testid='review-progress-badge']");
    expect(badge?.getAttribute("aria-label")).toBe("Streak");
    expect(badge?.querySelector(".review-progress-badge-value")).toBeNull();
    state.reviewProgressBadge = empty;
    await rerenderReviewScreen();
    expect(badge?.querySelector(".review-progress-badge-value")?.textContent).toBe("0");
    expect(badge?.getAttribute("aria-label")).toContain("0 days");
  });

  it("renders the review leaderboard rank when the cached leaderboard snapshot has a placement", async () => {
    const state = getState();
    const card = createCard({
      cardId: "card-leaderboard-badge",
      frontText: "Question",
      backText: "Answer",
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];
    state.reviewLeaderboardBadge = {
      rank: 3,
      windowKey: "last_24_hours",
      isInteractive: true,
    };

    await renderReviewScreen();

    const leaderboardShortcut = getContainer().querySelector("[data-testid='review-leaderboard-shortcut']");
    if (!(leaderboardShortcut instanceof HTMLAnchorElement)) {
      throw new Error("Review leaderboard shortcut was not found");
    }
    const leaderboardShortcutValue = leaderboardShortcut.querySelector(".review-progress-badge-value");
    if (!(leaderboardShortcutValue instanceof HTMLSpanElement)) {
      throw new Error("Review leaderboard shortcut value was not found");
    }

    expect(leaderboardShortcut.className).toContain("review-leaderboard-shortcut-ranked");
    expect(leaderboardShortcutValue.textContent).toBe("3");
    expect(leaderboardShortcut.getAttribute("aria-label")).toContain("#3");
  });

  it("keeps an open empty queue closable from the header shortcut", async () => {
    const state = getState();
    const card = createCard({
      cardId: "card-empty-open-queue",
      frontText: "Question",
      backText: "Answer",
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];

    await renderReviewScreen();

    const queueBadge = getContainer().querySelector("[data-testid='review-queue-badge']");
    if (!(queueBadge instanceof HTMLButtonElement)) {
      throw new Error("Review queue badge was not found");
    }

    await clickElementAsync(queueBadge);
    expect(queueBadge.disabled).toBe(false);
    expect(queueBadge.getAttribute("aria-expanded")).toBe("true");
    expect(getContainer().querySelector("#review-queue-panel")).not.toBeNull();

    state.reviewQueue = [];
    state.reviewTimeline = [];
    state.appData.selectedReviewFilter = {
      kind: "tags",
      tags: [],
    };
    state.appData.localReadVersion = 1;

    await rerenderReviewScreen();
    await flushReviewScreenPromises();
    await vi.waitFor(() => {
      const refreshedQueueBadge = getContainer().querySelector("[data-testid='review-queue-badge']");
      if (!(refreshedQueueBadge instanceof HTMLButtonElement)) {
        throw new Error("Review queue badge was not found while waiting for empty queue");
      }

      expect(refreshedQueueBadge.getAttribute("aria-label")).toContain("0 cards");
    });

    const emptyQueueBadge = getContainer().querySelector("[data-testid='review-queue-badge']");
    if (!(emptyQueueBadge instanceof HTMLButtonElement)) {
      throw new Error("Review queue badge was not found after queue emptied");
    }

    expect(emptyQueueBadge.disabled).toBe(false);
    expect(emptyQueueBadge.getAttribute("aria-controls")).toBe("review-queue-panel");
    expect(emptyQueueBadge.getAttribute("aria-expanded")).toBe("true");
    expect(getContainer().querySelector("#review-queue-panel")).not.toBeNull();

    await clickElementAsync(emptyQueueBadge);

    const closedEmptyQueueBadge = getContainer().querySelector("[data-testid='review-queue-badge']");
    if (!(closedEmptyQueueBadge instanceof HTMLButtonElement)) {
      throw new Error("Review queue badge was not found after closing empty queue");
    }

    expect(closedEmptyQueueBadge.disabled).toBe(true);
    expect(closedEmptyQueueBadge.getAttribute("aria-controls")).toBeNull();
    expect(closedEmptyQueueBadge.getAttribute("aria-expanded")).toBeNull();
    expect(getContainer().querySelector("#review-queue-panel")).toBeNull();
    expect(getContainer().querySelector("[data-testid='review-empty-all-cards']")).toBeNull();
  });

  it("stages accessible multi-select changes and applies the final filter once on dismissal", async () => {
    const state = getState();
    state.decks = createDecks(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta"]);
    state.cards = [
      createCard({ cardId: "tag-1", tags: ["grammar"] }),
      createCard({ cardId: "tag-2", tags: ["verbs"] }),
      createCard({ cardId: "tag-3", tags: ["medium"] }),
    ];
    state.reviewQueue = [state.cards[0] as (typeof state.cards)[number]];
    state.reviewTimeline = state.cards;

    await renderReviewScreen();
    await openReviewFilterMenu();

    const filterMenu = getReviewFilterMenu();
    const searchInput = filterMenu.querySelector(".review-filter-search-input");
    if (!(searchInput instanceof HTMLInputElement)) {
      throw new Error("Review filter search input was not found");
    }

    expect(searchInput.getAttribute("role")).toBe("combobox");
    expect(searchInput.getAttribute("aria-haspopup")).toBe("listbox");
    expect(searchInput.getAttribute("aria-expanded")).toBe("true");

    const listbox = filterMenu.querySelector("[role='listbox']");
    if (!(listbox instanceof HTMLElement)) {
      throw new Error("Review filter listbox was not found");
    }

    expect(listbox.classList.contains("review-filter-listbox")).toBe(true);
    expect(listbox.getAttribute("aria-multiselectable")).toBe("true");
    expect(searchInput.getAttribute("aria-controls")).toBe(listbox.id);
    expect(listbox.querySelector("[data-review-filter-key='allCards']")?.getAttribute("aria-selected")).toBe("true");
    expect(listbox.querySelector("[data-review-filter-key='tag:grammar']")?.getAttribute("aria-selected")).toBe("false");
    expect(listbox.querySelector("[data-review-filter-key='tag:verbs']")?.getAttribute("aria-selected")).toBe("false");
    expect(listbox.querySelector("[data-review-filter-key='tag:medium']")?.getAttribute("aria-selected")).toBe("false");

    const selectedAllCardsOption = listbox.querySelector("[data-review-filter-key='allCards']");
    if (!(selectedAllCardsOption instanceof HTMLElement)) {
      throw new Error("Selected All Cards review filter option was not found");
    }

    await clickElementAsync(selectedAllCardsOption);

    expect(queryReviewFilterMenu()).toBeNull();
    expect(document.activeElement).toBe(getContainer().querySelector(".review-filter-trigger"));
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(getContainer().querySelector("[data-testid='review-pane']")?.getAttribute("data-review-pane-state")).toBe("card");
    expect(getContainer().querySelector("[data-testid='review-pane']")?.getAttribute("data-review-current-card-id")).toBe("tag-1");

    await openReviewFilterMenu();
    const grammarOptionFromAllCards = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    if (!(grammarOptionFromAllCards instanceof HTMLElement)) {
      throw new Error("Grammar review filter option was not found after reopening from All Cards");
    }

    await clickElementAsync(grammarOptionFromAllCards);

    expect(grammarOptionFromAllCards.getAttribute("aria-selected")).toBe("true");
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(queryReviewFilterMenu()).not.toBeNull();

    await pointerDownElementAsync(document.body);
    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["grammar"] });

    state.appData.selectedReviewFilter = { kind: "tags", tags: ["grammar"] };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const verbsOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']");
    if (!(verbsOption instanceof HTMLElement)) {
      throw new Error("Verbs review filter option was not found");
    }
    await clickElementAsync(verbsOption);
    expect(verbsOption.getAttribute("aria-selected")).toBe("true");
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    await dispatchDocumentKeydown("Escape");
    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["grammar", "verbs"] });

    state.appData.selectedReviewFilter = { kind: "tags", tags: ["grammar", "verbs"] };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const allCardsOption = getReviewFilterMenu().querySelector("[data-review-filter-key='allCards']");
    const trigger = getContainer().querySelector(".review-filter-trigger");
    if (!(allCardsOption instanceof HTMLElement) || !(trigger instanceof HTMLButtonElement)) {
      throw new Error("All Cards option or review filter trigger was not found");
    }
    await clickElementAsync(allCardsOption);
    expect(queryReviewFilterMenu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "allCards" });

    state.appData.selectedReviewFilter = { kind: "tags", tags: ["grammar"] };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const lastSelectedTagOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    if (!(lastSelectedTagOption instanceof HTMLElement)) {
      throw new Error("Last selected tag review filter option was not found");
    }
    await clickElementAsync(lastSelectedTagOption);
    expect(lastSelectedTagOption.getAttribute("aria-selected")).toBe("false");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='allCards']")?.getAttribute("aria-selected")).toBe("true");
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    await pointerDownElementAsync(document.body);
    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "allCards" });

    state.appData.selectedReviewFilter = { kind: "allCards" };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const editDecksLink = getReviewFilterMenu().querySelector(".review-filter-menu-entry-action");
    if (!(editDecksLink instanceof HTMLAnchorElement)) {
      throw new Error("Edit decks link was not found");
    }
    await clickElementAsync(editDecksLink);
    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();

    state.appData.selectedReviewFilter = { kind: "allCards" };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const searchableFilterMenu = getReviewFilterMenu();
    const searchableListbox = searchableFilterMenu.querySelector("[role='listbox']");
    const searchableInput = searchableFilterMenu.querySelector(".review-filter-search-input");
    if (!(searchableListbox instanceof HTMLElement) || !(searchableInput instanceof HTMLInputElement)) {
      throw new Error("Searchable review filter controls were not found after reopening");
    }
    searchableListbox.scrollTop = 24;

    expect(reviewStylesContain(
      ".review-filter-menu",
      "display: flex",
      "flex-direction: column",
      "overflow: hidden",
      ".review-filter-listbox",
      "flex: 1 1 auto",
      "overflow-y: auto",
    )).toBe(true);

    const searchableEditDecksLink = searchableFilterMenu.querySelector(".review-filter-menu-entry-action");
    if (!(searchableEditDecksLink instanceof HTMLAnchorElement)) {
      throw new Error("Review filter Edit decks link was not found after reopening");
    }
    expect(searchableEditDecksLink.getAttribute("role")).not.toBe("option");
    expect(searchableEditDecksLink.getAttribute("data-review-filter-key")).toBeNull();
    expect(searchableListbox.contains(searchableEditDecksLink)).toBe(false);

    await setTextFieldValueAsync(searchableInput, "med");

    expect([...searchableListbox.querySelectorAll("[role='option']")].map((option) => (
      option.getAttribute("data-review-filter-key")
    ))).toEqual(["tag:medium"]);
    expect(searchableListbox.querySelector(".review-filter-menu-divider")).toBeNull();

    await setTextFieldValueAsync(searchableInput, "ta");

    expect(getReviewFilterMenu().textContent).toContain("Beta");
    expect(getReviewFilterMenu().textContent).toContain("Delta");
    expect(getReviewFilterMenu().textContent).not.toContain("Alpha");
    expect([...searchableListbox.querySelectorAll("[role='option']")].map((option) => (
      option.getAttribute("data-review-filter-key")
    ))).toEqual(["deck:deck-2", "deck:deck-4", "deck:deck-7", "deck:deck-6"]);

    await vi.waitFor(() => {
      expect(getActiveReviewFilterOption(searchableInput).getAttribute("data-review-filter-key")).toBe("deck:deck-2");
    });
    expect(getActiveReviewFilterOption(searchableInput).classList.contains("review-filter-menu-entry-keyboard-active")).toBe(true);

    await composingKeydownElementAsync(searchableInput, "ArrowDown");
    await composingKeydownElementAsync(searchableInput, "Enter");

    expect(getActiveReviewFilterOption(searchableInput).getAttribute("data-review-filter-key")).toBe("deck:deck-2");
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(queryReviewFilterMenu()).not.toBeNull();

    await keydownElementAsync(searchableInput, "ArrowDown");
    expect(getActiveReviewFilterOption(searchableInput).getAttribute("data-review-filter-key")).toBe("deck:deck-4");

    await keydownElementAsync(searchableInput, "ArrowLeft");
    await keydownElementAsync(searchableInput, "ArrowRight");
    await keydownElementAsync(searchableInput, " ");

    expect(getActiveReviewFilterOption(searchableInput).getAttribute("data-review-filter-key")).toBe("deck:deck-4");
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(queryReviewFilterMenu()).not.toBeNull();

    await keydownElementAsync(searchableInput, "ArrowUp");
    expect(getActiveReviewFilterOption(searchableInput).getAttribute("data-review-filter-key")).toBe("deck:deck-2");

    await keydownElementAsync(searchableInput, "ArrowDown");

    const triggerAfterSearchKeyboardSelect = getContainer().querySelector(".review-filter-trigger");
    if (!(triggerAfterSearchKeyboardSelect instanceof HTMLButtonElement)) {
      throw new Error("Review filter trigger was not found before search keyboard selection");
    }
    await pointerDownElementAsync(triggerAfterSearchKeyboardSelect);
    expect(queryReviewFilterMenu()).not.toBeNull();
    await pointerDownElementAsync(getReviewFilterMenu());
    expect(queryReviewFilterMenu()).not.toBeNull();
    expect(document.activeElement).toBe(searchableInput);
    expect(searchableListbox.scrollTop).toBe(24);

    await keydownElementAsync(searchableInput, "Enter");

    expect(queryReviewFilterMenu()).toBeNull();
    expect(document.activeElement).toBe(triggerAfterSearchKeyboardSelect);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "deck", deckId: "deck-4" });
  });

  it("discards a draft after a keyboard workspace switch and applies a reopened draft once", async () => {
    const state = getState();
    state.decks = createDecks(["Grammar"]);
    state.cards = [
      createCard({ cardId: "workspace-switch-grammar", tags: ["grammar"] }),
      createCard({ cardId: "workspace-switch-verbs", tags: ["verbs"] }),
    ];
    state.reviewQueue = state.cards;
    state.reviewTimeline = state.cards;

    await renderReviewScreen();
    await openReviewFilterMenu();

    const grammarOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    if (!(grammarOption instanceof HTMLElement)) {
      throw new Error("Grammar review filter option was not found before the workspace switch");
    }

    await clickElementAsync(grammarOption);
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();

    document.addEventListener("keydown", (event) => {
      if (event.key !== "2") {
        return;
      }

      state.appData.activeWorkspace = {
        workspaceId: "workspace-2",
        name: "Secondary",
        createdAt: "2026-03-11T00:00:00.000Z",
        isSelected: true,
      };
      state.appData.selectedReviewFilter = { kind: "tags", tags: ["verbs"] };
    }, { once: true });

    await dispatchDocumentKeydown("2");
    await rerenderReviewScreen();

    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();

    await openReviewFilterMenu();
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']")?.getAttribute("aria-selected")).toBe("true");
    const deckOption = getReviewFilterMenu().querySelector("[data-review-filter-key='deck:deck-1']");
    const trigger = getContainer().querySelector("[data-testid='review-filter-trigger']");
    if (!(deckOption instanceof HTMLElement) || !(trigger instanceof HTMLButtonElement)) {
      throw new Error("Reopened review filter controls were not found after the workspace switch");
    }

    await clickElementAsync(deckOption);
    await clickElementAsync(trigger);
    await dispatchDocumentKeydown("Escape");
    await pointerDownElementAsync(document.body);

    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "deck", deckId: "deck-1" });
  });

  it("discards a draft when the committed filter changes in the same workspace", async () => {
    const state = getState();
    state.decks = createDecks(["Grammar"]);
    state.cards = [
      createCard({ cardId: "external-filter-grammar", tags: ["grammar"] }),
      createCard({ cardId: "external-filter-verbs", tags: ["verbs"] }),
    ];
    state.reviewQueue = state.cards;
    state.reviewTimeline = state.cards;

    await renderReviewScreen();
    await openReviewFilterMenu();

    const grammarOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    if (!(grammarOption instanceof HTMLElement)) {
      throw new Error("Grammar review filter option was not found before the committed filter changed");
    }

    await clickElementAsync(grammarOption);
    state.appData.selectedReviewFilter = { kind: "deck", deckId: "deck-1" };
    await rerenderReviewScreen();

    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();

    await openReviewFilterMenu();
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='deck:deck-1']")?.getAttribute("aria-selected")).toBe("true");
    await dispatchDocumentKeydown("Escape");

    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
  });

  it("selects items by keyboard when the review filter menu has no search field", async () => {
    const state = getState();
    state.decks = createDecks(["Alpha", "Beta"]);
    const card = createCard({
      cardId: "card-no-search-filter",
      frontText: "Front",
      backText: "Back",
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];

    await renderReviewScreen();
    await openReviewFilterMenu();

    const filterMenu = getReviewFilterMenu();
    expect(filterMenu.querySelector(".review-filter-search-input")).toBeNull();

    const listbox = filterMenu.querySelector("[role='listbox']");
    if (!(listbox instanceof HTMLElement)) {
      throw new Error("Review filter listbox was not found");
    }
    const editDecksLink = filterMenu.querySelector(".review-filter-menu-entry-action");
    if (!(editDecksLink instanceof HTMLAnchorElement)) {
      throw new Error("Review filter edit decks link was not found");
    }

    expect(listbox.getAttribute("tabindex")).toBe("0");
    expect(listbox.compareDocumentPosition(editDecksLink) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(listbox);
    });
    await vi.waitFor(() => {
      expect(getActiveReviewFilterOption(listbox).getAttribute("data-review-filter-key")).toBe("allCards");
    });

    await keydownElementAsync(listbox, "ArrowDown");
    expect(getActiveReviewFilterOption(listbox).getAttribute("data-review-filter-key")).toBe("deck:deck-1");

    await keydownElementAsync(listbox, "ArrowDown");
    expect(getActiveReviewFilterOption(listbox).getAttribute("data-review-filter-key")).toBe("deck:deck-2");

    await keydownElementAsync(listbox, " ");

    expect(queryReviewFilterMenu()).toBeNull();
    expect(document.activeElement).toBe(getContainer().querySelector(".review-filter-trigger"));
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "deck", deckId: "deck-2" });
  });

  it("applies a pointer deck choice and returns to All cards when the selected deck is chosen by keyboard", async () => {
    const state = getState();
    state.decks = createDecks(["Pointer deck"]);
    const card = createCard({
      cardId: "card-pointer-keyboard-filter",
      frontText: "Front",
      backText: "Back",
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];

    await renderReviewScreen();
    await openReviewFilterMenu();

    const listbox = getReviewFilterMenu().querySelector("[role='listbox']");
    const deckOption = getReviewFilterMenu().querySelector("[data-review-filter-key='deck:deck-1']");
    if (!(listbox instanceof HTMLElement) || !(deckOption instanceof HTMLElement)) {
      throw new Error("Pointer-keyboard review filter controls were not found");
    }

    await clickElementAsync(deckOption);

    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "deck", deckId: "deck-1" });

    const emptyDeckFilter = { kind: "deck", deckId: "deck-1" } as const;
    state.appData.selectedReviewFilter = emptyDeckFilter;
    loadReviewQueueSnapshotMock.mockResolvedValueOnce({
      resolvedReviewFilter: emptyDeckFilter,
      cards: [],
      nextCursor: null,
      nextDueAtMillis: Date.now() + 120_000,
      nextDeferralExpiryAtMillis: null,
      reviewCounts: { dueCount: 0, totalCount: 1 },
    });
    await rerenderReviewScreen();
    expect(getContainer().querySelector("[data-testid='review-empty-pane'] h2")?.textContent).toBe("Nothing due in Pointer deck");
    expect(getContainer().querySelector("[data-testid='review-empty-next-due']")).not.toBeNull();
    expect(getContainer().querySelector("[data-testid='review-empty-all-cards']")?.textContent).toBe("Review all cards · 1 due");

    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const reopenedListbox = getReviewFilterMenu().querySelector("[role='listbox']");
    if (!(reopenedListbox instanceof HTMLElement)) {
      throw new Error("Review filter listbox was not found after reopening on the selected deck");
    }
    await vi.waitFor(() => {
      expect(getActiveReviewFilterOption(reopenedListbox).getAttribute("data-review-filter-key")).toBe("deck:deck-1");
    });

    await keydownElementAsync(reopenedListbox, " ");

    expect(queryReviewFilterMenu()).toBeNull();
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "allCards" });
  });

  it("applies a searchable pointer deck choice without focusing the option and returns focus to the trigger", async () => {
    const state = getState();
    state.decks = createDecks(["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta"]);
    const card = createCard({
      cardId: "card-search-pointer-keyboard-filter",
      frontText: "Front",
      backText: "Back",
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];

    await renderReviewScreen();
    await openReviewFilterMenu();

    const searchInput = getReviewFilterMenu().querySelector(".review-filter-search-input");
    const deckOption = getReviewFilterMenu().querySelector("[data-review-filter-key='deck:deck-4']");
    if (!(searchInput instanceof HTMLInputElement) || !(deckOption instanceof HTMLElement)) {
      throw new Error("Searchable pointer-keyboard review filter controls were not found");
    }
    expect(document.activeElement).toBe(searchInput);

    const wasPointerDownPrevented = await pointerDownAndClickElementAsync(deckOption);

    expect(wasPointerDownPrevented).toBe(true);
    expect(queryReviewFilterMenu()).toBeNull();
    expect(document.activeElement).toBe(getContainer().querySelector(".review-filter-trigger"));
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "deck", deckId: "deck-4" });
  });

  it("shows the resolved tag name after StrictMode replays the initial load effect", async () => {
    const state = getState();
    const card = createCard({
      cardId: "strict-mode-resolved-filter-card",
      frontText: "Front",
      backText: "Back",
      tags: ["grammar"],
    });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];
    state.appData.selectedReviewFilter = {
      kind: "tags",
      tags: ["grammar", "missing"],
    };
    loadReviewQueueSnapshotMock.mockResolvedValue({
      resolvedReviewFilter: {
        kind: "tags",
        tags: ["grammar"],
      },
      cards: [card],
      nextCursor: null,
      nextDueAtMillis: null,
      nextDeferralExpiryAtMillis: null,
      reviewCounts: {
        dueCount: 1,
        totalCount: 1,
      },
    });

    await renderReviewScreenStrictMode();

    await vi.waitFor(() => {
      const trigger = getContainer().querySelector("[data-testid='review-filter-trigger']");
      if (!(trigger instanceof HTMLButtonElement)) {
        throw new Error("Review filter trigger was not found after StrictMode loading");
      }

      expect(trigger.textContent).toContain("grammar");
      expect(trigger.textContent).not.toContain("2 tags");
    });
  });

  it("carries a restored exact-all snapshot through the stateful persisted All Cards promotion", async () => {
    const state = getState();
    const workspaceId = "workspace-1";
    state.cards = [
      createCard({ cardId: "grammar-card", tags: ["grammar"] }),
      createCard({ cardId: "verbs-card", tags: ["verbs"] }),
    ];
    state.reviewQueue = state.cards;
    state.reviewTimeline = state.cards;
    state.appData.selectedReviewFilter = {
      kind: "tags",
      tags: ["grammar", "verbs"],
    };
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: createStorageMock(),
    });
    storeSelectedReviewFilterForWorkspace(workspaceId, state.appData.selectedReviewFilter);
    const promotedSelections = vi.fn<(reviewFilter: ReviewFilter) => void>();
    useAppDataMock.mockImplementation(() => {
      const [selectedReviewFilter, setSelectedReviewFilter] = useState<ReviewFilter>(
        () => loadSelectedReviewFilterForWorkspace(workspaceId),
      );
      useEffect(() => {
        storeSelectedReviewFilterForWorkspace(workspaceId, selectedReviewFilter);
      }, [selectedReviewFilter]);
      const selectReviewFilter = useCallback((reviewFilter: ReviewFilter): void => {
        promotedSelections(reviewFilter);
        setSelectedReviewFilter(reviewFilter);
      }, []);

      return {
        ...state.appData,
        selectedReviewFilter,
        selectReviewFilter,
      };
    });
    const unexpectedSecondLoad = createDeferredPromise<ReviewQueueSnapshot>();
    loadReviewQueueSnapshotMock.mockResolvedValueOnce({
      resolvedReviewFilter: { kind: "allCards" },
      cards: state.reviewQueue,
      nextCursor: null,
      nextDueAtMillis: null,
      nextDeferralExpiryAtMillis: null,
      reviewCounts: {
        dueCount: state.reviewQueue.length,
        totalCount: state.reviewQueue.length,
      },
    });
    loadReviewQueueSnapshotMock.mockImplementation(() => unexpectedSecondLoad.promise);

    await renderReviewScreen();

    await vi.waitFor(() => {
      expect(promotedSelections).toHaveBeenCalledTimes(1);
      expect(promotedSelections).toHaveBeenCalledWith({ kind: "allCards" });
      expect(loadSelectedReviewFilterForWorkspace(workspaceId)).toEqual({ kind: "allCards" });
    });

    await openReviewFilterMenu();

    const allCardsOption = getReviewFilterMenu().querySelector("[data-review-filter-key='allCards']");
    const grammarOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    const verbsOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']");
    const trigger = getContainer().querySelector("[data-testid='review-filter-trigger']");
    const reviewPane = getContainer().querySelector("[data-testid='review-pane']");
    if (
      !(allCardsOption instanceof HTMLElement)
      || !(grammarOption instanceof HTMLElement)
      || !(verbsOption instanceof HTMLElement)
      || !(trigger instanceof HTMLButtonElement)
      || !(reviewPane instanceof HTMLElement)
    ) {
      throw new Error("Promoted All Cards filter controls were not found");
    }

    expect(trigger.textContent).toContain("All cards");
    expect(allCardsOption.getAttribute("aria-selected")).toBe("true");
    expect(grammarOption.getAttribute("aria-selected")).toBe("false");
    expect(verbsOption.getAttribute("aria-selected")).toBe("false");
    expect(reviewPane.dataset.reviewPaneState).toBe("card");
    expect(loadReviewQueueSnapshotMock).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(buildSelectedReviewFilterStorageKey(workspaceId))).toBe(
      JSON.stringify({ kind: "allCards" }),
    );
  });

  it.each([
    ["explicit empty", { kind: "tags", tags: [] }, { kind: "tags", tags: [] }],
    ["missing tag", { kind: "tags", tags: ["grammar", "missing"] }, { kind: "tags", tags: ["grammar"] }],
    ["subset", { kind: "tags", tags: ["grammar"] }, { kind: "tags", tags: ["grammar"] }],
  ] as const)("does not promote a %s tag selection", async (_scenario, selectedReviewFilter, resolvedReviewFilter) => {
    const state = getState();
    const card = createCard({ cardId: "grammar-card", tags: ["grammar"] });
    state.cards = [card];
    state.reviewQueue = [card];
    state.reviewTimeline = [card];
    state.appData.selectedReviewFilter = selectedReviewFilter;
    loadReviewQueueSnapshotMock.mockResolvedValue({
      resolvedReviewFilter,
      cards: resolvedReviewFilter.tags.length === 0 ? [] : [card],
      nextCursor: null,
      nextDueAtMillis: null,
      nextDeferralExpiryAtMillis: null,
      reviewCounts: {
        dueCount: resolvedReviewFilter.tags.length === 0 ? 0 : 1,
        totalCount: resolvedReviewFilter.tags.length === 0 ? 0 : 1,
      },
    });

    await renderReviewScreen();

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
  });

  it("replaces a deck with the tapped tag and toggles tags within a tag selection", async () => {
    const state = getState();
    state.decks = [
      ...createDecks(["Grammar and verbs"]),
    ].map((deck) => ({
      ...deck,
      filterDefinition: {
        version: 2,
        tags: ["grammar", "verbs"],
      },
    }));
    state.cards = [
      createCard({ cardId: "grammar-card", tags: ["grammar"] }),
      createCard({ cardId: "verbs-card", tags: ["verbs"] }),
    ];
    state.reviewQueue = state.cards;
    state.reviewTimeline = state.cards;
    state.appData.selectedReviewFilter = {
      kind: "deck",
      deckId: "deck-1",
    };

    await renderReviewScreen();
    await openReviewFilterMenu();

    const grammarOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    if (!(grammarOption instanceof HTMLElement)) {
      throw new Error("Grammar review filter option was not found");
    }
    expect(grammarOption.getAttribute("aria-selected")).toBe("false");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']")?.getAttribute("aria-selected")).toBe("false");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='deck:deck-1']")?.getAttribute("aria-selected")).toBe("true");

    await clickElementAsync(grammarOption);

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(grammarOption.getAttribute("aria-selected")).toBe("true");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']")?.getAttribute("aria-selected")).toBe("false");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='deck:deck-1']")?.getAttribute("aria-selected")).toBe("false");
    expect(queryReviewFilterMenu()).not.toBeNull();
    await pointerDownElementAsync(document.body);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["grammar"] });

    state.appData.selectedReviewFilter = {
      kind: "tags",
      tags: ["grammar"],
    };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const verbsOption = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']");
    if (!(verbsOption instanceof HTMLElement)) {
      throw new Error("Verbs review filter option was not found");
    }

    await clickElementAsync(verbsOption);

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(verbsOption.getAttribute("aria-selected")).toBe("true");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']")?.getAttribute("aria-selected")).toBe("true");
    expect(getReviewFilterMenu().querySelector("[data-review-filter-key='allCards']")?.getAttribute("aria-selected")).toBe("false");
    expect(queryReviewFilterMenu()).not.toBeNull();
    await dispatchDocumentKeydown("Escape");
    expect(state.appData.selectReviewFilter).toHaveBeenCalledTimes(1);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["grammar", "verbs"] });
  });

  it("retains missing custom tags while toggling and starts a new selection from a deck", async () => {
    const state = getState();
    state.decks = createDecks(["Configured deck", "All tags deck"]).map((deck) => ({
      ...deck,
      filterDefinition: {
        version: 2,
        tags: deck.deckId === "deck-1" ? ["grammar", "missing"] : [],
      },
    }));
    state.cards = [
      createCard({ cardId: "visible-grammar-card", tags: ["grammar"] }),
      createCard({ cardId: "visible-verbs-card", tags: ["verbs"] }),
    ];
    state.reviewQueue = state.cards;
    state.reviewTimeline = state.cards;
    state.appData.selectedReviewFilter = {
      kind: "deck",
      deckId: "deck-1",
    };

    await renderReviewScreen();
    await openReviewFilterMenu();

    const verbsFromConfiguredDeck = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']");
    if (!(verbsFromConfiguredDeck instanceof HTMLElement)) {
      throw new Error("Verbs option was not found for the configured deck");
    }
    expect(verbsFromConfiguredDeck.getAttribute("aria-selected")).toBe("false");

    await clickElementAsync(verbsFromConfiguredDeck);

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    await pointerDownElementAsync(document.body);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["verbs"] });

    state.appData.selectedReviewFilter = {
      kind: "tags",
      tags: ["grammar", "missing"],
    };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const verbsFromCustomSelection = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']");
    if (!(verbsFromCustomSelection instanceof HTMLElement)) {
      throw new Error("Verbs option was not found for the custom selection");
    }

    await clickElementAsync(verbsFromCustomSelection);

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    await pointerDownElementAsync(document.body);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({
      kind: "tags",
      tags: ["grammar", "missing", "verbs"],
    });

    state.appData.selectedReviewFilter = {
      kind: "deck",
      deckId: "deck-2",
    };
    await rerenderReviewScreen();
    state.appData.selectReviewFilter.mockClear();
    await openReviewFilterMenu();
    const grammarFromAllTagsDeck = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:grammar']");
    const verbsFromAllTagsDeck = getReviewFilterMenu().querySelector("[data-review-filter-key='tag:verbs']");
    if (!(grammarFromAllTagsDeck instanceof HTMLElement) || !(verbsFromAllTagsDeck instanceof HTMLElement)) {
      throw new Error("Visible tag options were not found for the all-tags deck");
    }
    expect(grammarFromAllTagsDeck.getAttribute("aria-selected")).toBe("false");
    expect(verbsFromAllTagsDeck.getAttribute("aria-selected")).toBe("false");

    await clickElementAsync(grammarFromAllTagsDeck);

    expect(state.appData.selectReviewFilter).not.toHaveBeenCalled();
    expect(queryReviewFilterMenu()).not.toBeNull();
    const reviewFilterTrigger = getContainer().querySelector(".review-filter-trigger");
    if (!(reviewFilterTrigger instanceof HTMLButtonElement)) {
      throw new Error("Review filter trigger was not found");
    }
    await clickElementAsync(reviewFilterTrigger);
    expect(state.appData.selectReviewFilter).toHaveBeenCalledWith({ kind: "tags", tags: ["grammar"] });
  });

  it("keeps review filter option ids unique for similar tag text", async () => {
    const state = getState();
    state.cards = [
      createCard({ cardId: "tag-slash", tags: ["a/b"] }),
      createCard({ cardId: "tag-escaped", tags: ["a-2f-b"] }),
    ];
    state.reviewQueue = [state.cards[0] as (typeof state.cards)[number]];
    state.reviewTimeline = state.cards;

    await renderReviewScreen();
    await openReviewFilterMenu();

    const filterMenu = getReviewFilterMenu();
    const slashTagOption = filterMenu.querySelector("[data-review-filter-key='tag:a/b']");
    const escapedTagOption = filterMenu.querySelector("[data-review-filter-key='tag:a-2f-b']");
    if (!(slashTagOption instanceof HTMLElement) || !(escapedTagOption instanceof HTMLElement)) {
      throw new Error("Review filter collision test options were not found");
    }

    expect(slashTagOption.id).not.toBe("");
    expect(escapedTagOption.id).not.toBe("");
    expect(slashTagOption.id).not.toBe(escapedTagOption.id);
    expect(document.getElementById(slashTagOption.id)).toBe(slashTagOption);
    expect(document.getElementById(escapedTagOption.id)).toBe(escapedTagOption);
  });

  it("shows one unique-card count for case-insensitive tag variants", async () => {
    const state = getState();
    state.cards = [
      createCard({ cardId: "case-variant-card", tags: ["Grammar", "grammar"] }),
      createCard({ cardId: "lowercase-card", tags: ["grammar"] }),
    ];
    state.reviewQueue = state.cards;
    state.reviewTimeline = state.cards;

    await renderReviewScreen();
    await openReviewFilterMenu();

    const tagOptions = getReviewFilterMenu().querySelectorAll("[data-review-filter-key='tag:grammar']");
    expect(tagOptions).toHaveLength(1);
    expect(tagOptions[0]?.textContent).toContain("Grammar (2)");
  });
});
