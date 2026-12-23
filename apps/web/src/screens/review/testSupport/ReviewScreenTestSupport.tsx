import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { act, StrictMode, useEffect, type ReactElement } from "react";
import ReactDOM from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, vi, type Mock } from "vitest";
import { I18nProvider } from "../../../i18n";
import { AppErrorDialogProvider } from "../../../appError/AppErrorContext";
import { createDefaultStreakFreeze } from "../../../progress/streakFreeze";
import type { AppDataContextValue } from "../../../appData";
import { reviewScreenOwnerKey, type ReviewDeferrals } from "../../../localDb/reviews/reviewSchedule";
import { isPreservablePresentedCard } from "../data/reviewScreenDataState";
import { clearLoadingSnapshotFallbackStorage } from "../../shared/loadingSnapshots";
import type {
  Card,
  Deck,
  DecksListSnapshot,
  ReviewLeaderboardBadgeState,
  ReviewProgressBadgeState,
  ReviewQueueSnapshot,
  ReviewTimelinePage,
  WorkspaceTagsSummary,
} from "../../../types";

const {
  buildFeedbackPromptIdentityKeyMock,
  feedbackPromptStateForTest,
  hasHydratedHotStateMock,
  loadDecksListSnapshotMock,
  loadFeedbackPromptStateMock,
  loadReviewCardForRollbackMock,
  loadReviewQueueChunkMock,
  loadReviewQueueSnapshotMock,
  loadReviewScreenSnapshotMock,
  loadReviewTimelinePageMock,
  loadWorkspaceTagsSummaryMock,
  reviewReactionLottieLoadAnimationMock,
  storeAutomaticFeedbackPromptShownAtMock,
  storeFeedbackSubmittedAtMock,
  storeFetchedFeedbackStateMock,
  useAppDataMock,
  useReviewLeaderboardBadgeMock,
  useReviewProgressBadgeMock,
} = vi.hoisted(() => ({
  buildFeedbackPromptIdentityKeyMock: vi.fn(),
  feedbackPromptStateForTest: {
    lastAutomaticFeedbackPromptShownAt: null,
    lastFeedbackSubmittedAt: null,
    nextAutomaticFeedbackPromptAt: null,
    lastFeedbackStateFetchedAt: null,
  },
  hasHydratedHotStateMock: vi.fn(),
  loadDecksListSnapshotMock: vi.fn(),
  loadFeedbackPromptStateMock: vi.fn(),
  loadReviewCardForRollbackMock: vi.fn<typeof import("../../../localDb/reviews/reviewSchedule").loadReviewCardForRollback>(),
  loadReviewQueueChunkMock: vi.fn(),
  loadReviewQueueSnapshotMock: vi.fn(),
  loadReviewScreenSnapshotMock: vi.fn(),
  loadReviewTimelinePageMock: vi.fn(),
  loadWorkspaceTagsSummaryMock: vi.fn(),
  reviewReactionLottieLoadAnimationMock: vi.fn(),
  storeAutomaticFeedbackPromptShownAtMock: vi.fn(),
  storeFeedbackSubmittedAtMock: vi.fn(),
  storeFetchedFeedbackStateMock: vi.fn(),
  useAppDataMock: vi.fn(),
  useReviewLeaderboardBadgeMock: vi.fn(),
  useReviewProgressBadgeMock: vi.fn(),
}));

vi.mock("../../../appData", () => ({
  useAppData: useAppDataMock,
  useReviewLeaderboardBadge: useReviewLeaderboardBadgeMock,
  useReviewProgressBadge: useReviewProgressBadgeMock,
}));

vi.mock("../../../localDb/cards/decks", () => ({
  loadDecksListSnapshot: loadDecksListSnapshotMock,
}));

vi.mock(import("../../../localDb/reviews/reviewSchedule"), async (importOriginal) => ({
  ...await importOriginal(),
  loadReviewCardForRollback: loadReviewCardForRollbackMock,
}));

vi.mock("../../../localDb/reviews/reviews", () => ({
  loadLocalReviewSequence: async () => 0,
  loadReviewQueueChunk: async (...args: Parameters<typeof import("../../../localDb/reviews/reviews").loadReviewQueueChunk>) => ({
    ownerKey: null, ...await loadReviewQueueChunkMock(...args),
  }),
  loadReviewTimelinePage: loadReviewTimelinePageMock,
  loadReviewScreenSnapshot: loadReviewScreenSnapshotMock,
}));

vi.mock("../../../localDb/cards/workspace", () => ({
  hasHydratedHotState: hasHydratedHotStateMock,
  loadWorkspaceTagsSummary: loadWorkspaceTagsSummaryMock,
}));

vi.mock("../../../localDb/feedback/feedback", () => ({
  buildFeedbackPromptIdentityKey: buildFeedbackPromptIdentityKeyMock,
  deleteAllFeedbackPromptStates: async () => {},
  loadFeedbackPromptState: loadFeedbackPromptStateMock,
  storeAutomaticFeedbackPromptShownAt: storeAutomaticFeedbackPromptShownAtMock,
  storeFeedbackSubmittedAt: storeFeedbackSubmittedAtMock,
  storeFetchedFeedbackState: storeFetchedFeedbackStateMock,
}));

vi.mock("lottie-web/build/player/lottie_light", () => ({
  default: {
    loadAnimation: reviewReactionLottieLoadAnimationMock,
  },
}));

import { ReviewScreen } from "../ReviewScreen";
import {
  useReviewScreenData,
  type UseReviewScreenDataResult,
} from "../data/useReviewScreenData";
import { resetReviewReactionLottieStateForTests } from "../reactions/lottie/reviewReactionLottie";

type Mutable<Type> = {
  -readonly [Key in keyof Type]: Type[Key];
};

export { reviewReactionLottieLoadAnimationMock };

type ReviewScreenAppData = Omit<Mutable<AppDataContextValue>, "submitStudyItem"> & {
  submitStudyItem: (tap: Parameters<AppDataContextValue["submitStudyItem"]>[0]) => Promise<{ card: Card; top: null }>;
  submitReviewItem: Mock<(cardId: string, rating: 0 | 1 | 2 | 3) => Promise<Card>>;
};

export type ReviewScreenTestState = {
  appData: ReviewScreenAppData;
  cards: Array<Card>;
  decks: Array<Deck>;
  reviewLeaderboardBadge: ReviewLeaderboardBadgeState;
  reviewProgressBadge: ReviewProgressBadgeState;
  eligiblePinnedCards?: ReadonlyArray<Card>;
  reviewQueue: Array<Card>;
  reviewTimeline: Array<Card>;
};

type ReviewScreenTestHarness = Readonly<{
  dispatchDocumentKeydown: (key: string) => Promise<void>;
  getContainer: () => HTMLDivElement;
  getState: () => ReviewScreenTestState;
  openReviewQueue: () => Promise<void>;
  openReviewFilterMenu: () => Promise<void>;
  renderReviewScreen: (wrap?: (reviewScreen: ReactElement) => ReactElement) => Promise<void>;
  renderReviewScreenStrictMode: () => Promise<void>;
  rerenderReviewScreen: () => Promise<void>;
  revealAnswer: () => Promise<void>;
}>;

export type DeferredPromise<Value> = Readonly<{
  promise: Promise<Value>;
  reject: (error: Error) => void;
  resolve: (value: Value) => void;
}>;

export type ReviewQueueChunkResult = Readonly<{
  cards: ReadonlyArray<Card>;
  nextCursor: string | null;
}>;

export function createStorageMock(): Storage {
  const state = new Map<string, string>();
  return {
    get length(): number {
      return state.size;
    },
    clear(): void {
      state.clear();
    },
    getItem(key: string): string | null {
      return state.get(key) ?? null;
    },
    key(index: number): string | null {
      return [...state.keys()][index] ?? null;
    },
    removeItem(key: string): void {
      state.delete(key);
    },
    setItem(key: string, value: string): void {
      state.set(key, value);
    },
  };
}

type ReviewScreenDataHarnessProps = Readonly<{
  onResult: (result: UseReviewScreenDataResult) => void;
  state: ReviewScreenTestState;
}>;

export function createDeferredPromise<Value>(): DeferredPromise<Value> {
  let rejectPromise: ((error: Error) => void) | null = null;
  let resolvePromise: ((value: Value) => void) | null = null;
  const promise = new Promise<Value>((resolve, reject) => {
    rejectPromise = reject;
    resolvePromise = resolve;
  });

  if (rejectPromise === null || resolvePromise === null) {
    throw new Error("Deferred promise callbacks were not initialized");
  }

  return {
    promise,
    reject: rejectPromise,
    resolve: resolvePromise,
  };
}

function ReviewScreenDataHarnessContent(props: ReviewScreenDataHarnessProps): ReactElement {
  const {
    onResult,
    state,
  } = props;
  const result = useReviewScreenData({
    activeWorkspaceId: state.appData.activeWorkspace?.workspaceId ?? null,
    appErrorMessage: state.appData.errorMessage,
    cloudSettings: state.appData.cloudSettings,
    isSyncing: state.appData.isSyncing,
    localReadVersion: state.appData.localReadVersion,
    selectReviewFilter: state.appData.selectReviewFilter,
    selectedReviewFilter: state.appData.selectedReviewFilter,
    setErrorMessage: state.appData.setErrorMessage,
    submitReviewItem: (card, rating) => state.appData.submitReviewItem(card.cardId, rating),
    syncAppliedRemoteChangesVersion: state.appData.syncAppliedRemoteChangesVersion,
    userId: state.appData.session?.userId ?? null,
  });

  useEffect(() => {
    onResult(result);
  }, [onResult, result]);

  return <div data-testid="review-screen-data-harness" />;
}

export function ReviewScreenDataHarness(props: ReviewScreenDataHarnessProps): ReactElement {
  return (
    <AppErrorDialogProvider>
      <ReviewScreenDataHarnessContent {...props} />
    </AppErrorDialogProvider>
  );
}

function createWorkspaceSettings(): NonNullable<AppDataContextValue["workspaceSettings"]> {
  return {
    algorithm: "fsrs-6",
    desiredRetention: 0.9,
    learningStepsMinutes: [1, 10],
    relearningStepsMinutes: [10],
    maximumIntervalDays: 36500,
    enableFuzz: true,
    clientUpdatedAt: "2026-03-10T09:00:00.000Z",
    lastModifiedByReplicaId: "device-1",
    lastOperationId: "settings-operation-1",
    updatedAt: "2026-03-10T09:00:00.000Z",
  };
}

function throwNotUsed(functionName: string): never {
  throw new Error(`${functionName} was not expected in this test`);
}

function createAppData(state: ReviewScreenTestState): ReviewScreenAppData {
  const appData: ReviewScreenAppData = {
    sessionLoadState: "ready",
    sessionVerificationState: "verified",
    isSessionVerified: true,
    sessionErrorMessage: "",
    sessionTechnicalError: null,
    session: null,
    activeWorkspace: {
      workspaceId: "workspace-1",
      name: "Primary",
      createdAt: "2026-03-10T00:00:00.000Z",
      isSelected: true,
    },
    availableWorkspaces: [],
    isChoosingWorkspace: false,
    workspaceSettings: createWorkspaceSettings(),
    cloudSettings: null,
    localReadVersion: 0,
    syncAppliedRemoteChangesVersion: 0,
    localCardCount: 0,
    isSyncing: false,
    selectedReviewFilter: { kind: "allCards" },
    errorMessage: "",
    technicalError: null,
    setErrorMessage: vi.fn(),
    setAccountPreferences: vi.fn(),
    firstReviewOnboardingCompleted: true,
    setFirstReviewOnboardingCompleted: vi.fn(async (): Promise<void> => undefined),
    firstCardAdditionOnboardingCompleted: true,
    reconcileCardAdditionOnboarding: vi.fn(),
    setFirstCardAdditionOnboardingCompleted: vi.fn(async (): Promise<void> => undefined),
    refreshAccountPreferences: vi.fn(async () => ({
      accentColor: "#FF6719",
      accentTextColor: "automatic",
      theme: "dark",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: true,
      aiChatSuggestionsEnabled: true,
      firstReviewOnboardingCompleted: true,
    })),
    runSync: vi.fn(async (): Promise<void> => undefined),
    requireActiveWorkspaceSync: vi.fn(async (): Promise<void> => undefined),
    runMediaUploadTransfers: vi.fn(),
    refreshConnectedAccount: vi.fn(async (): Promise<void> => undefined),
    initialize: vi.fn(async (): Promise<void> => undefined),
    chooseWorkspace: vi.fn(async (_workspaceId: string): Promise<void> => undefined),
    createWorkspace: vi.fn(async (_name: string): Promise<null> => null),
    renameWorkspace: vi.fn(async (_workspaceId: string, _name: string): Promise<void> => undefined),
    deleteWorkspace: vi.fn(async (_workspaceId: string, _confirmationText: string): Promise<void> => undefined),
    refreshLocalData: vi.fn(async (): Promise<void> => undefined),
    getCardById: vi.fn(async (_cardId: string): Promise<Card> => throwNotUsed("getCardById")),
    getDeckById: vi.fn(async (_deckId: string): Promise<Deck> => throwNotUsed("getDeckById")),
    createCardItem: vi.fn(async (_input): Promise<Card> => throwNotUsed("createCardItem")),
    createDeckItem: vi.fn(async (_input): Promise<Deck> => throwNotUsed("createDeckItem")),
    updateCardItem: vi.fn(async (_cardId: string, _input): Promise<Card> => throwNotUsed("updateCardItem")),
    updateDeckItem: vi.fn(async (_deckId: string, _input): Promise<Deck> => throwNotUsed("updateDeckItem")),
    deleteCardItem: vi.fn(async (_cardId: string): Promise<Card> => throwNotUsed("deleteCardItem")),
    deleteDeckItem: vi.fn(async (_deckId: string): Promise<Deck> => throwNotUsed("deleteDeckItem")),
    selectReviewFilter: vi.fn(),
    openReview: vi.fn(),
    submitStudyItem: async (tap) => {
      if (tap.kind !== "review_rating") return throwNotUsed("submitStudyItem");
      return { card: await appData.submitReviewItem(tap.card.cardId, tap.rating), top: null };
    },
    submitReviewItem: vi.fn(async (_cardId: string, _rating: 0 | 1 | 2 | 3): Promise<Card> => throwNotUsed("submitReviewItem")),
  };

  Object.defineProperty(appData, "localCardCount", {
    configurable: true,
    enumerable: true,
    get: (): number => state.cards.length,
  });

  return appData;
}

function createDefaultReviewScreenTestState(): ReviewScreenTestState {
  const state = {
    appData: null as unknown as ReviewScreenAppData,
    cards: [],
    decks: [],
    reviewLeaderboardBadge: {
      rank: null,
      windowKey: null,
      isInteractive: true,
    },
    reviewProgressBadge: {
      streakDays: 0,
      hasReviewedToday: false,
      streakFreeze: createDefaultStreakFreeze(),
      isInteractive: true,
    },
    reviewQueue: [],
    reviewTimeline: [],
  };

  state.appData = createAppData(state);
  return state;
}

function createAllCardsStats(state: ReviewScreenTestState): DecksListSnapshot["allCardsStats"] {
  return {
    totalCards: state.cards.length,
    dueCards: state.reviewQueue.length,
    newCards: state.cards.filter((card) => card.reps === 0 && card.lapses === 0).length,
    reviewedCards: state.cards.filter((card) => card.reps > 0 || card.lapses > 0).length,
  };
}

function createReviewQueueSnapshot(state: ReviewScreenTestState): ReviewQueueSnapshot {
  return {
    resolvedReviewFilter: state.appData.selectedReviewFilter,
    cards: state.reviewQueue,
    nextCursor: null,
    nextDueAtMillis: null,
    nextDeferralExpiryAtMillis: null,
    reviewCounts: {
      dueCount: state.reviewQueue.length,
      totalCount: state.reviewQueue.length,
    },
  };
}

function createReviewTimelinePage(state: ReviewScreenTestState): ReviewTimelinePage {
  return {
    cards: state.reviewTimeline,
    nextCursor: null,
  };
}

function reviewOwnerKey(state: ReviewScreenTestState): ReviewDeferrals["ownerKey"] {
  const { activeWorkspace, cloudSettings, session } = state.appData;
  return reviewScreenOwnerKey(activeWorkspace?.workspaceId ?? null, cloudSettings, session?.userId ?? null) ?? null;
}

function createDecksSnapshot(state: ReviewScreenTestState): DecksListSnapshot {
  return {
    ownerKey: reviewOwnerKey(state),
    nextDueAtMillis: null,
    deckSummaries: state.decks.map((deck) => ({
      deckId: deck.deckId,
      name: deck.name,
      filterDefinition: deck.filterDefinition,
      createdAt: deck.createdAt,
      totalCards: 0,
      dueCards: 0,
      newCards: 0,
      reviewedCards: 0,
    })),
    allCardsStats: createAllCardsStats(state),
  };
}

function createTagsSummary(state: ReviewScreenTestState): WorkspaceTagsSummary {
  const tagStatsByKey = new Map<string, Readonly<{ tag: string; cardIds: Set<string> }>>();
  for (const card of state.cards) {
    for (const tag of card.tags) {
      const tagKey = tag.trim().toLowerCase();
      const currentTagStats = tagStatsByKey.get(tagKey);
      if (currentTagStats === undefined) {
        tagStatsByKey.set(tagKey, {
          tag: tag.trim(),
          cardIds: new Set([card.cardId]),
        });
      } else {
        currentTagStats.cardIds.add(card.cardId);
      }
    }
  }

  return {
    tags: [...tagStatsByKey.values()].map((tagStats) => ({
      tag: tagStats.tag,
      cardsCount: tagStats.cardIds.size,
    })),
    totalCards: state.cards.length,
  };
}

export function createCard(overrides?: Partial<Card>): Card {
  const createdAt = "2026-03-10T09:00:00.000Z";
  return {
    cardId: "card-1",
    frontText: "Front",
    backText: "Back",
    cardType: "basic",
    status: "active",
    metadata: {
      version: 1,
      source: {
        label: null,
        author: null,
        comment: null,
        createdAt,
        importedAt: null,
        importId: null,
      },
    },
    tags: [],
    dueAt: null,
    createdAt,
    reps: 0,
    lapses: 0,
    fsrsCardState: "new",
    fsrsStepIndex: null,
    fsrsStability: null,
    fsrsDifficulty: null,
    fsrsLastReviewedAt: null,
    fsrsScheduledDays: null,
    clientUpdatedAt: createdAt,
    lastModifiedByReplicaId: "device-1",
    lastOperationId: "operation-1",
    updatedAt: createdAt,
    deletedAt: null,
    ...overrides,
  };
}

export function createDeck(overrides?: Partial<Deck>): Deck {
  return {
    deckId: "deck-1",
    workspaceId: "workspace-1",
    name: "Grammar",
    filterDefinition: {
      version: 2,
      tags: ["grammar"],
    },
    createdAt: "2026-03-10T09:00:00.000Z",
    clientUpdatedAt: "2026-03-10T09:00:00.000Z",
    lastModifiedByReplicaId: "device-1",
    lastOperationId: "deck-operation-1",
    updatedAt: "2026-03-10T09:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

export function createDecks(names: ReadonlyArray<string>): Array<Deck> {
  return names.map((name, index) => createDeck({
    deckId: `deck-${index + 1}`,
    name,
    updatedAt: `2026-03-10T${String(index).padStart(2, "0")}:00:00.000Z`,
  }));
}

export function clickElement(element: Element): void {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

export async function clickElementAsync(element: Element): Promise<void> {
  await act(async () => {
    clickElement(element);
  });
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export function setTextFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  if (field instanceof HTMLInputElement) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    descriptor?.set?.call(field, value);
  } else {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    descriptor?.set?.call(field, value);
  }

  field.dispatchEvent(new Event("input", { bubbles: true }));
}

export async function setTextFieldValueAsync(field: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  await act(async () => {
    setTextFieldValue(field, value);
  });
}

export function dispatchKeydown(element: Document | HTMLElement, key: string): void {
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

function clearWindowLocalStorage(): void {
  clearLoadingSnapshotFallbackStorage();
  const storage = window.localStorage;
  if (typeof storage.clear === "function") {
    storage.clear();
    return;
  }

  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index);
    if (key !== null) {
      storage.removeItem(key);
    }
  }
}

function makeReviewReactionLottieAnimationItemForTest(): object {
  return {
    addEventListener: vi.fn(() => vi.fn()),
    destroy: vi.fn(),
    goToAndStop: vi.fn(),
    isLoaded: true,
    play: vi.fn(),
    setSpeed: vi.fn(),
    totalFrames: 100,
  };
}

function makeReviewReactionLottieResponse(): Response {
  return new Response(JSON.stringify({
    layers: [],
    v: "test",
  }), {
    headers: {
      "Content-Type": "application/json",
    },
    status: 200,
  });
}

function reviewReactionLottieFetchUrl(input: RequestInfo | URL): string {
  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.url;
  }

  return input.toString();
}

function isReviewReactionLottieAssetRequest(input: RequestInfo | URL): boolean {
  const requestUrl = reviewReactionLottieFetchUrl(input);
  return /(?:^|\/)review_(again|hard|good|easy)_[A-Za-z0-9_-]+\.json(?:[?#].*)?$/.test(requestUrl);
}

function fetchReviewReactionLottieAssetForTest(input: RequestInfo | URL): Promise<Response> {
  if (!isReviewReactionLottieAssetRequest(input)) {
    return Promise.reject(
      new Error(`Unexpected fetch in review screen test harness: ${reviewReactionLottieFetchUrl(input)}`),
    );
  }

  return Promise.resolve(makeReviewReactionLottieResponse());
}

function readStylesheetWithImports(stylesheetPath: string): string {
  const stylesheet = readFileSync(stylesheetPath, "utf8");
  const stylesheetDir = dirname(stylesheetPath);
  return stylesheet.replace(/^@import "(.+)";$/gm, (_importStatement: string, importPath: string): string => {
    return readStylesheetWithImports(resolve(stylesheetDir, importPath));
  });
}

const reviewStylesheet = readStylesheetWithImports(resolve(process.cwd(), "src/styles/features/review.css"));

export function reviewStylesContain(...fragments: ReadonlyArray<string>): boolean {
  return fragments.every((fragment) => reviewStylesheet.includes(fragment));
}

export function setupReviewScreenTest(): ReviewScreenTestHarness {
  let container: HTMLDivElement | null = null;
  let root: ReactDOM.Root | null = null;
  let state = createDefaultReviewScreenTestState();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-10T12:00:00.000Z"));
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    clearWindowLocalStorage();
    resetReviewReactionLottieStateForTests();
    reviewReactionLottieLoadAnimationMock.mockReset();
    reviewReactionLottieLoadAnimationMock.mockImplementation(() => makeReviewReactionLottieAnimationItemForTest());
    vi.stubGlobal("fetch", vi.fn(fetchReviewReactionLottieAssetForTest));
    HTMLElement.prototype.scrollIntoView = vi.fn();

    state = createDefaultReviewScreenTestState();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);

    useAppDataMock.mockReset();
    hasHydratedHotStateMock.mockReset();
    loadDecksListSnapshotMock.mockReset();
    buildFeedbackPromptIdentityKeyMock.mockReset();
    loadFeedbackPromptStateMock.mockReset();
    loadReviewCardForRollbackMock.mockReset();
    loadReviewQueueChunkMock.mockReset();
    loadReviewQueueSnapshotMock.mockReset();
    loadReviewScreenSnapshotMock.mockReset();
    loadReviewTimelinePageMock.mockReset();
    loadWorkspaceTagsSummaryMock.mockReset();
    storeAutomaticFeedbackPromptShownAtMock.mockReset();
    storeFeedbackSubmittedAtMock.mockReset();
    storeFetchedFeedbackStateMock.mockReset();
    useReviewLeaderboardBadgeMock.mockReset();
    useReviewProgressBadgeMock.mockReset();

    useAppDataMock.mockImplementation(() => state.appData);
    useReviewLeaderboardBadgeMock.mockImplementation(() => state.reviewLeaderboardBadge);
    useReviewProgressBadgeMock.mockImplementation(() => state.reviewProgressBadge);
    buildFeedbackPromptIdentityKeyMock.mockReturnValue("test-feedback-prompt-identity");
    loadFeedbackPromptStateMock.mockResolvedValue(feedbackPromptStateForTest);
    storeAutomaticFeedbackPromptShownAtMock.mockResolvedValue({
      previousState: feedbackPromptStateForTest,
      shownState: feedbackPromptStateForTest,
    });
    storeFeedbackSubmittedAtMock.mockResolvedValue(feedbackPromptStateForTest);
    storeFetchedFeedbackStateMock.mockResolvedValue(feedbackPromptStateForTest);
    hasHydratedHotStateMock.mockResolvedValue(true);
    loadDecksListSnapshotMock.mockImplementation(async (): Promise<DecksListSnapshot> => createDecksSnapshot(state));
    loadReviewCardForRollbackMock.mockImplementation(async (_workspaceId, cardId) => ({
      ownerKey: reviewOwnerKey(state),
      card: (state.eligiblePinnedCards ?? state.cards).find((card) => card.cardId === cardId) ?? null,
    }));
    loadReviewQueueChunkMock.mockResolvedValue({
      cards: [],
      nextCursor: null,
    });
    loadReviewScreenSnapshotMock.mockImplementation(async (
      workspaceId: string,
      filter: AppDataContextValue["selectedReviewFilter"],
      queueLimit: number,
      timelineLimit: number,
      pinnedCardIds?: ReadonlySet<string>,
    ) => {
      const { deckSummaries, ownerKey } = createDecksSnapshot(state);
      const now = Date.now();
      const pins = state.eligiblePinnedCards;
      const candidates = (pins ?? state.cards).filter((card) => pinnedCardIds?.has(card.cardId));
      const [queue, timeline] = await Promise.all([
        loadReviewQueueSnapshotMock(workspaceId, filter, queueLimit),
        loadReviewTimelinePageMock(workspaceId, filter, timelineLimit, null),
      ]);
      const eligiblePinnedCards = pins === undefined
        ? candidates.filter((card) => isPreservablePresentedCard(card, queue.resolvedReviewFilter, deckSummaries, now))
        : candidates;
      return {
        ownerKey, eligiblePinnedCards, ...queue,
        timelineCards: timeline.cards, timelineNextCursor: timeline.nextCursor, localReviewSequence: 0,
      };
    });
    loadReviewQueueSnapshotMock.mockImplementation(async (): Promise<ReviewQueueSnapshot> => createReviewQueueSnapshot(state));
    loadReviewTimelinePageMock.mockImplementation(async (): Promise<ReviewTimelinePage> => createReviewTimelinePage(state));
    loadWorkspaceTagsSummaryMock.mockImplementation(async (): Promise<WorkspaceTagsSummary> => createTagsSummary(state));
  });

  afterEach(() => {
    const currentRoot = root;
    if (currentRoot !== null) {
      act(() => currentRoot.unmount());
    }
    clearWindowLocalStorage();
    container?.remove();
    container = null;
    root = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function getContainer(): HTMLDivElement {
    if (container === null) {
      throw new Error("ReviewScreen test container is not ready");
    }

    return container;
  }

  async function renderReviewScreen(wrap?: (reviewScreen: ReactElement) => ReactElement): Promise<void> {
    const currentRoot = root;
    if (currentRoot === null) {
      throw new Error("ReviewScreen test root is not ready");
    }

    const reviewScreen = <ReviewScreen workspaceDueCount={createAllCardsStats(state).dueCards} />;
    await act(async () => {
      currentRoot.render(
        <I18nProvider>
          <AppErrorDialogProvider>
            <MemoryRouter>{wrap === undefined ? reviewScreen : wrap(reviewScreen)}</MemoryRouter>
          </AppErrorDialogProvider>
        </I18nProvider>,
      );
    });
  }

  async function renderReviewScreenStrictMode(): Promise<void> {
    const currentRoot = root;
    if (currentRoot === null) {
      throw new Error("ReviewScreen test root is not ready");
    }

    await act(async () => {
      currentRoot.render(
        <StrictMode>
          <I18nProvider>
            <AppErrorDialogProvider>
              <MemoryRouter>
                <ReviewScreen workspaceDueCount={createAllCardsStats(state).dueCards} />
              </MemoryRouter>
            </AppErrorDialogProvider>
          </I18nProvider>
        </StrictMode>,
      );
    });
  }

  async function openReviewFilterMenu(): Promise<void> {
    const trigger = getContainer().querySelector(".review-filter-trigger");
    if (!(trigger instanceof HTMLButtonElement)) {
      throw new Error("Review filter trigger was not found");
    }

    await act(async () => {
      clickElement(trigger);
    });
  }

  async function openReviewQueue(): Promise<void> {
    const queueBadge = getContainer().querySelector("[data-testid='review-queue-badge']");
    if (!(queueBadge instanceof HTMLButtonElement)) {
      throw new Error("Review queue badge was not found");
    }

    if (queueBadge.getAttribute("aria-expanded") === "true") {
      return;
    }

    await act(async () => {
      clickElement(queueBadge);
    });
  }

  async function revealAnswer(): Promise<void> {
    const revealButton = getContainer().querySelector(".review-reveal-btn");
    if (!(revealButton instanceof HTMLButtonElement)) {
      throw new Error("Reveal answer button was not found");
    }

    await act(async () => {
      clickElement(revealButton);
    });
  }

  async function dispatchDocumentKeydown(key: string): Promise<void> {
    await act(async () => {
      dispatchKeydown(document, key);
    });
  }

  return {
    dispatchDocumentKeydown,
    getContainer,
    getState: (): ReviewScreenTestState => state,
    openReviewQueue,
    openReviewFilterMenu,
    renderReviewScreen,
    renderReviewScreenStrictMode,
    rerenderReviewScreen: renderReviewScreen,
    revealAnswer,
  };
}

export {
  loadDecksListSnapshotMock,
  hasHydratedHotStateMock,
  loadReviewCardForRollbackMock,
  loadReviewQueueChunkMock,
  loadReviewQueueSnapshotMock,
  loadReviewTimelinePageMock,
  loadWorkspaceTagsSummaryMock,
  useAppDataMock,
  useReviewLeaderboardBadgeMock,
  useReviewProgressBadgeMock,
};
