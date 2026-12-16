// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import * as maintenanceLock from "../../../../appData/sync/engine/workspaceMaintenanceLock";
import { requireCard } from "../../../../appData/sync/local/syncLocalMutations";
import { putCard } from "../../../../localDb/cards/cards";
import { clearWebSyncCache } from "../../../../localDb/core/cache";
import * as practiceCandidates from "../../../../localDb/reviews/practiceCandidates";
import * as reviewQueueEditor from "../../../../localDb/reviews/reviewQueueEditor";
import { putCloudSettings } from "../../../../localDb/sync/cloudSettings";
import { loadCardMaintenancePreview } from "../../../../api/endpoints/cardMaintenance";
import {
  clickElementAsync,
  createCard,
  createDeferredPromise,
  loadReviewQueueSnapshotMock,
  loadReviewTimelinePageMock,
  setInputValue,
  setTextFieldValueAsync,
  setupReviewScreenTest,
} from "../../testSupport/ReviewScreenTestSupport";

vi.mock("../../../../api/endpoints/cardMaintenance", () => ({
  loadCardMaintenancePreview: vi.fn(),
}));

const workspaceId = "workspace-1";
const loadQueueEditorCard = reviewQueueEditor.loadReviewQueueEditorCard;

afterEach(() => {
  vi.restoreAllMocks();
});
const { getContainer, getState, renderReviewScreen, rerenderReviewScreen, revealAnswer } = setupReviewScreenTest();

function button(selector: string): HTMLButtonElement {
  const element = getContainer().querySelector(selector);
  if (!(element instanceof HTMLButtonElement)) throw new Error(`Missing Review button: ${selector}`);
  return element;
}

function queueRow(cardId: string): HTMLButtonElement {
  return button(`[data-testid='review-queue-card'][data-card-id='${cardId}']`);
}

async function selectPracticeMode(): Promise<void> {
  const radio = getContainer().querySelector("[data-testid='review-mode-practice']");
  if (!(radio instanceof HTMLInputElement) || radio.type !== "radio") throw new Error("Missing Practice mode radio");
  await clickElementAsync(radio);
}

async function waitForScreen(assertion: () => void): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {});
    assertion();
  });
}

it.each(["standalone", "study options"])("returns to the same paged row in the %s queue after cancel and save", async (entry) => {
  vi.useRealTimers();
  await clearWebSyncCache();
  const state = getState();
  const current = createCard({ cardId: "current" });
  const paged = createCard({ cardId: "off-page", frontText: "Before editing", tags: ["grammar"] });
  await putCard(workspaceId, paged);
  state.cards = [current, paged];
  state.reviewQueue = [current];
  state.reviewTimeline = [current];
  const snapshot = await loadReviewQueueSnapshotMock();
  loadReviewQueueSnapshotMock.mockResolvedValue({
    ...snapshot,
    reviewCounts: { ...snapshot.reviewCounts, totalCount: 2 },
  });
  let staleCursorsRemaining = 0;
  loadReviewTimelinePageMock.mockImplementation(async (_workspaceId, _filter, _limit, cursor) => {
    if (cursor === null) {
      return { cards: [current], nextCursor: staleCursorsRemaining > 0 ? "expired-page" : "second-page" };
    }
    if (cursor === "expired-page") {
      staleCursorsRemaining -= 1;
      return null;
    }
    return { cards: [await requireCard(workspaceId, paged.cardId)], nextCursor: null };
  });
  state.appData.updateCardItem.mockImplementation(async (cardId, input) => {
    const saved = { ...await requireCard(workspaceId, cardId), ...input, lastOperationId: "edit" };
    await putCard(workspaceId, saved);
    state.appData.localReadVersion += 1;
    return saved;
  });

  await renderReviewScreen();
  await revealAnswer();
  if (entry === "study options") {
    await clickElementAsync(button("[data-testid='review-more-actions-trigger']"));
    await clickElementAsync(button("[data-testid='review-more-actions-queue']"));
  } else {
    await clickElementAsync(button("[data-testid='review-queue-badge']"));
  }
  await clickElementAsync(button("[data-testid='review-queue-load-more']"));
  await waitForScreen(() => expect(queueRow(paged.cardId)).toBeDefined());

  const row = queueRow(paged.cardId);
  const queue = row.closest("#review-queue-panel");
  const descriptions = row.getAttribute("aria-describedby")?.split(" ").map((id) => document.getElementById(id));
  expect(descriptions).toHaveLength(2);
  expect(descriptions?.[0]?.textContent).toContain("grammar");
  expect(descriptions?.[1]?.textContent).toBeTruthy();
  await clickElementAsync(row);
  await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).not.toBeNull());
  expect(getContainer().querySelectorAll("[role='dialog']")).toHaveLength(1);
  expect(document.activeElement).toBe(getContainer().querySelector(".review-editor-modal"));
  expect(queue?.closest("[inert]")).not.toBeNull();

  await clickElementAsync(button("[data-testid='review-editor-cancel']"));
  expect(document.activeElement).toBe(row);
  expect(row.closest("#review-queue-panel")).toBe(queue);
  expect(state.appData.updateCardItem).not.toHaveBeenCalled();

  const stored = { ...paged, frontText: "Newer local question", lastOperationId: "newer" };
  await putCard(workspaceId, stored);
  const read = createDeferredPromise<void>();
  vi.spyOn(reviewQueueEditor, "loadReviewQueueEditorCard").mockImplementationOnce(async (...args) => {
    await read.promise;
    return loadQueueEditorCard(...args);
  });
  await clickElementAsync(row);
  expect(getContainer().querySelector(".review-editor-modal")).toBeNull();
  expect(row.getAttribute("aria-busy")).toBe("true");
  await act(async () => read.resolve());
  await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).not.toBeNull());
  const front = getContainer().querySelector("[data-testid='card-form-front-text']");
  if (!(front instanceof HTMLTextAreaElement)) throw new Error("Missing card editor front field");
  expect(front.value).toBe(stored.frontText);

  const incomingBack = "Back text synced during editing";
  await putCard(workspaceId, { ...stored, backText: incomingBack, lastOperationId: "synced" });
  await setTextFieldValueAsync(front, "Edited on page two");
  // The refreshed timeline's continuation can expire before its second page is read.
  staleCursorsRemaining = entry === "study options" ? 2 : 1;
  await clickElementAsync(button("[data-testid='review-editor-save']"));
  await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).toBeNull());
  await rerenderReviewScreen();
  if (entry === "study options") {
    await waitForScreen(() => expect(button("[data-testid='review-queue-retry']")).toBeDefined());
    expect(queueRow(paged.cardId)).toBe(row);
    expect(document.activeElement).toBe(row);
    expect(staleCursorsRemaining).toBe(0);
    await clickElementAsync(button("[data-testid='review-queue-retry']"));
  }
  await waitForScreen(() => expect(queueRow(paged.cardId).textContent).toContain("Edited on page two"));
  expect(staleCursorsRemaining).toBe(0);
  expect(state.appData.updateCardItem).toHaveBeenCalledWith(paged.cardId, { frontText: "Edited on page two" });
  expect((await requireCard(workspaceId, paged.cardId)).backText).toBe(incomingBack);
  expect(queueRow(paged.cardId).closest("#review-queue-panel")).toBe(queue);
  expect(document.activeElement).toBe(queueRow(paged.cardId));
  expect(getContainer().querySelector("[data-testid='review-rate-good']")).not.toBeNull();
  expect(getContainer().querySelector("[data-testid='review-pane']")?.getAttribute("data-review-current-card-id")).toBe(current.cardId);
});

it("returns to Queue after Save when only a background refresh changes the card", async () => {
  vi.useRealTimers();
  await clearWebSyncCache();
  const state = getState();
  const card = createCard({ cardId: "sync-during-save", frontText: "Initial question", backText: "Initial answer" });
  state.cards = [card];
  state.reviewQueue = [card];
  state.reviewTimeline = [card];
  await putCard(workspaceId, card);

  const read = vi.spyOn(reviewQueueEditor, "loadReviewQueueEditorCard");
  const finishSave = createDeferredPromise<void>();
  state.appData.updateCardItem.mockImplementation(async (cardId, input) => {
    await finishSave.promise;
    const saved = { ...await requireCard(workspaceId, cardId), ...input, lastOperationId: "saved" };
    await putCard(workspaceId, saved);
    return saved;
  });

  await renderReviewScreen();
  await clickElementAsync(button("[data-testid='review-queue-badge']"));
  const row = queueRow(card.cardId);
  await clickElementAsync(row);
  await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).not.toBeNull());
  const front = getContainer().querySelector("[data-testid='card-form-front-text']");
  if (!(front instanceof HTMLTextAreaElement)) throw new Error("Missing card editor front field");
  expect(read).toHaveBeenCalled();
  await setTextFieldValueAsync(front, "Submitted question");
  await clickElementAsync(button("[data-testid='review-editor-save']"));

  expect(state.appData.updateCardItem).toHaveBeenCalled();
  const refreshed = { ...card, backText: "Synced answer", lastOperationId: "synced" };
  read.mockClear();
  await act(async () => {
    await putCard(workspaceId, refreshed);
    state.appData.localReadVersion += 1;
    await rerenderReviewScreen();
  });
  expect(read).toHaveBeenCalledWith(workspaceId, card.cardId, state.appData.cloudSettings);
  await act(async () => {
    expect(await read.mock.results[0]?.value).toEqual(refreshed);
  });

  await act(async () => {
    finishSave.resolve();
    await state.appData.updateCardItem.mock.results[0]?.value;
  });
  expect(getContainer().querySelector(".review-editor-modal")).toBeNull();
  expect(document.activeElement).toBe(row);
  expect(await requireCard(workspaceId, card.cardId)).toMatchObject({
    frontText: "Submitted question",
    backText: "Synced answer",
  });
});

async function linkWorkspace(): Promise<void> {
  const { appData } = getState();
  const userId = "user-1";
  const createdAt = "2026-03-10T09:00:00.000Z";
  const settings = {
    installationId: "installation-1", cloudState: "linked", linkedUserId: userId, linkedWorkspaceId: workspaceId,
    linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
  } as const;
  appData.session = {
    userId, selectedWorkspaceId: workspaceId, authTransport: "session", csrfToken: "test-csrf",
    preferences: await appData.refreshAccountPreferences(),
    profile: { email: "user@example.com", locale: "en", createdAt },
  };
  appData.cloudSettings = settings;
  await putCloudSettings(settings);
}

it.each(["success", "failure"])("settles the Practice queue after a save refresh ends in %s", async (outcome) => {
  vi.useRealTimers();
  await clearWebSyncCache();
  await linkWorkspace();
  const state = getState();
  const card = createCard({ cardId: "practice-card" });
  state.cards = [card];
  state.reviewQueue = [card];
  state.reviewTimeline = [card];
  await putCard(workspaceId, card);
  state.appData.updateCardItem.mockImplementation(async (cardId, input) => {
    const saved = { ...await requireCard(workspaceId, cardId), ...input, lastOperationId: "practice-save" };
    await putCard(workspaceId, saved);
    state.appData.localReadVersion += 1;
    return saved;
  });

  await renderReviewScreen();
  await clickElementAsync(button("[data-testid='review-more-actions-trigger']"));
  await selectPracticeMode();
  await clickElementAsync(button("[data-testid='review-more-actions-queue']"));
  await waitForScreen(() => expect(queueRow(card.cardId)).toBeDefined());

  const row = queueRow(card.cardId);
  await clickElementAsync(row);
  await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).not.toBeNull());
  const front = getContainer().querySelector("[data-testid='card-form-front-text']");
  if (!(front instanceof HTMLTextAreaElement)) throw new Error("Missing card editor front field");
  await setTextFieldValueAsync(front, "Edited Practice card");

  const read = createDeferredPromise<void>();
  const loadCandidates = practiceCandidates.createPracticeCandidates;
  vi.spyOn(practiceCandidates, "createPracticeCandidates").mockImplementationOnce((...args) => {
    const candidates = loadCandidates(...args);
    return {
      ...candidates,
      loadCards: async (ids) => {
        await read.promise;
        return candidates.loadCards(ids);
      },
    };
  });

  await clickElementAsync(button("[data-testid='review-editor-save']"));
  await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).toBeNull());
  await rerenderReviewScreen();
  await waitForScreen(() => expect(row.closest("[aria-busy='true']")).not.toBeNull());
  expect(queueRow(card.cardId)).toBe(row);
  expect(document.activeElement).toBe(row);

  if (outcome === "failure") {
    await act(async () => read.reject(new Error("Pinned card read failed")));
    await waitForScreen(() => {
      const queue = getContainer().querySelector("#review-queue-panel");
      expect(queue?.querySelector("[role='alert']")).not.toBeNull();
      expect(queue?.querySelector("[role='region']")?.getAttribute("aria-busy")).toBe("false");
      expect(queue?.querySelector("[data-testid='review-queue-card']")).toBeNull();
    });
    return;
  }

  await act(async () => read.resolve());
  await waitForScreen(() => expect(queueRow(card.cardId).textContent).toContain("Edited Practice card"));
  expect(queueRow(card.cardId)).toBe(row);
  expect(document.activeElement).toBe(row);
});

it.each(["review", "practice"])("removes old %s rows and cancels pending opens while the replacement filter loads", async (mode) => {
  vi.useRealTimers();
  await clearWebSyncCache();
  await linkWorkspace();
  const state = getState();
  const oldCard = createCard({ cardId: "old-filter-card", tags: ["old"] });
  const newCard = createCard({ cardId: "new-filter-card", tags: ["new"] });
  await putCard(workspaceId, oldCard);
  await putCard(workspaceId, newCard);
  state.cards = [oldCard, newCard];
  state.reviewQueue = [oldCard];
  state.reviewTimeline = [oldCard];
  state.appData.selectedReviewFilter = { kind: "tags", tags: ["old"] };

  await renderReviewScreen();
  if (mode === "practice") {
    await clickElementAsync(button("[data-testid='review-more-actions-trigger']"));
    await selectPracticeMode();
    await clickElementAsync(button("[data-testid='review-more-actions-close']"));
  }
  await clickElementAsync(button("[data-testid='review-queue-badge']"));
  await waitForScreen(() => expect(queueRow(oldCard.cardId)).toBeDefined());

  const oldRead = createDeferredPromise<typeof oldCard>();
  vi.spyOn(reviewQueueEditor, "loadReviewQueueEditorCard").mockReturnValueOnce(oldRead.promise);
  const oldRow = queueRow(oldCard.cardId);
  await clickElementAsync(oldRow);
  expect(oldRow.getAttribute("aria-busy")).toBe("true");

  const nextSnapshot = createDeferredPromise<Awaited<ReturnType<typeof loadReviewQueueSnapshotMock>>>();
  loadReviewQueueSnapshotMock.mockReturnValueOnce(nextSnapshot.promise);
  state.appData.selectedReviewFilter = { kind: "tags", tags: ["new"] };
  state.reviewQueue = [newCard];
  state.reviewTimeline = [newCard];
  await rerenderReviewScreen();

  expect(loadReviewQueueSnapshotMock).toHaveBeenLastCalledWith(workspaceId, state.appData.selectedReviewFilter, expect.any(Number));
  expect(oldRow.isConnected).toBe(false);
  expect(getContainer().querySelector("[data-testid='review-queue-card']")).toBeNull();
  await act(async () => oldRead.resolve(oldCard));
  expect(getContainer().querySelector(".review-editor-modal")).toBeNull();

  const snapshot = await loadReviewQueueSnapshotMock();
  await act(async () => nextSnapshot.resolve(snapshot));
  await waitForScreen(() => expect(queueRow(newCard.cardId)).toBeDefined());
});

it.each(["open", "refresh"])("requires reload when a queue editor %s finds a replacement cache without the old card", async (phase) => {
  vi.useRealTimers();
  await clearWebSyncCache();
  await linkWorkspace();
  const state = getState();
  const card = createCard({ cardId: "owned-card" });
  state.cards = [card];
  state.reviewQueue = [card];
  state.reviewTimeline = [card];
  await putCard(workspaceId, card);

  await renderReviewScreen();
  await clickElementAsync(button("[data-testid='review-queue-badge']"));
  const row = queueRow(card.cardId);
  if (phase === "refresh") {
    await clickElementAsync(row);
    await waitForScreen(() => expect(getContainer().querySelector(".review-editor-modal")).not.toBeNull());
  }
  const owner = state.appData.cloudSettings;
  if (owner === null) throw new Error("Missing test cache owner");
  await clearWebSyncCache();
  await putCloudSettings({ ...owner, installationId: "different-installation" });

  if (phase === "open") {
    await clickElementAsync(row);
  } else {
    state.appData.localReadVersion += 1;
    await rerenderReviewScreen();
  }

  await waitForScreen(() => {
    expect(document.querySelector("[data-testid='app-error-dialog-reload']")).not.toBeNull();
    expect(document.querySelector("[data-testid='app-error-dialog-close']")).toBeNull();
    expect(getContainer().querySelector(".review-editor-modal")).toBeNull();
  });
  expect(state.appData.updateCardItem).not.toHaveBeenCalled();
});

it("leaves Tab navigation inside the Reset progress dialog and returns focus to its opener", async () => {
  vi.useRealTimers();
  await clearWebSyncCache();
  await linkWorkspace();
  const state = getState();
  const card = createCard({ cardId: "reset-card" });
  state.cards = [card];
  state.reviewQueue = [card];
  state.reviewTimeline = [card];
  vi.spyOn(maintenanceLock, "supportsWorkspaceMaintenanceLock").mockReturnValue(true);
  vi.mocked(loadCardMaintenancePreview).mockResolvedValue({
    targetName: card.frontText, affectedCardsCount: 1, affectedDecksCount: 0,
    confirmationText: "Reset card", previewFingerprint: "preview", includesAllCards: false,
  });

  await renderReviewScreen();
  await clickElementAsync(button("[data-testid='review-edit-front']"));
  const reset = button("[data-testid='card-maintenance-resetCard']");
  reset.focus();
  await clickElementAsync(reset);
  const inputSelector = "[data-testid='card-maintenance-confirmation-input']";
  await waitForScreen(() => expect(document.querySelector(inputSelector)).not.toBeNull());
  const input = document.querySelector(inputSelector);
  if (!(input instanceof HTMLInputElement)) throw new Error("Missing Reset progress confirmation field");
  await act(async () => setInputValue(input, "Reset card"));
  input.focus();

  const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => { input.dispatchEvent(tab); });
  expect(tab.defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(input);
  const confirm = document.querySelector("[data-testid='card-maintenance-confirm']");
  if (!(confirm instanceof HTMLButtonElement)) throw new Error("Missing Reset progress confirmation button");
  expect(confirm.disabled).toBe(false);
  confirm.focus();
  const wrap = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
  await act(async () => { confirm.dispatchEvent(wrap); });
  expect(wrap.defaultPrevented).toBe(true);
  expect(confirm.closest("[role='dialog']")?.contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(confirm);

  await act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(document.querySelector("[data-testid='card-maintenance-dialog']")).toBeNull();
  expect(document.activeElement).toBe(reset);
});
