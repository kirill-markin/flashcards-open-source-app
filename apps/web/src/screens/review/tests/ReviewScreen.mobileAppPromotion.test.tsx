// @vitest-environment jsdom
import { act, Suspense, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readCurrentAnalyticsSurface, trackScreenViewed } from "../../../analytics";
import { createSessionResponse } from "../../../api/ApiTestSupport";
import { resetApiClientStateForTests, resumeVerifiedBrowserSession } from "../../../api/transport/transport";
import { parseSessionInfoResponse } from "../../../apiContracts/account";
import { useAppErrorDialog } from "../../../appError/AppErrorContext";
import type { MobileAppPromotionState } from "../../../localDb/mobileAppPromotion/mobileAppPromotion";
import type { Card, DailyReviewPoint, FeedbackState, MobileAppPromoClaim, ReviewEvent, ReviewPlatformSummary } from "../../../types";
import {
  clickElementAsync,
  createCard,
  createDeferredPromise,
  setupReviewScreenTest,
} from "../testSupport/ReviewScreenTestSupport";
import {
  flushReviewScreenPromises,
} from "./controls/ReviewScreenControlTestSupport";

const apiMocks = vi.hoisted(() => ({
  claimMobileAppPromoMock: vi.fn(),
  loadReviewPlatformSummaryMock: vi.fn(),
  recordFeedbackPromptEventMock: vi.fn(),
  releaseMobileAppPromoClaimMock: vi.fn(),
  submitFeedbackMock: vi.fn(),
}));

const mobileAppPromotionMocks = vi.hoisted(() => ({
  loadMobileAppPromotionStateMock: vi.fn(),
  storeKnownMobileReviewEventMock: vi.fn(),
  storeMobileAppPromotionPromptShownMock: vi.fn(),
}));

const observabilityMocks = vi.hoisted(() => ({
  captureAppOperationErrorMock: vi.fn(),
}));

const progressMocks = vi.hoisted(() => ({
  countLocalReviewEventsReviewedBetweenMock: vi.fn(),
  loadLocalProgressDailyReviewsMock: vi.fn(),
  loadLocalProgressSummaryMock: vi.fn(),
  loadLocalRecentReviewDaysMock: vi.fn(),
}));

vi.mock("../../../api/endpoints/reviewPlatformSummary", () => ({
  claimMobileAppPromo: apiMocks.claimMobileAppPromoMock,
  loadReviewPlatformSummary: apiMocks.loadReviewPlatformSummaryMock,
  releaseMobileAppPromoClaim: apiMocks.releaseMobileAppPromoClaimMock,
}));

vi.mock("../../../api/endpoints/feedback", () => ({
  recordFeedbackPromptEvent: apiMocks.recordFeedbackPromptEventMock,
  submitFeedback: apiMocks.submitFeedbackMock,
}));

vi.mock("../../../localDb/mobileAppPromotion/mobileAppPromotion", () => ({
  deleteAllMobileAppPromotionStates: async () => {
    mobileAppPromotionStateForTest = createEmptyMobileAppPromotionState();
  },
  loadMobileAppPromotionState: mobileAppPromotionMocks.loadMobileAppPromotionStateMock,
  storeKnownMobileReviewEvent: mobileAppPromotionMocks.storeKnownMobileReviewEventMock,
  storeMobileAppPromotionPromptShown: mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock,
}));

vi.mock("../../../localDb/progress/progress", () => ({
  countLocalReviewEventsReviewedBetween: progressMocks.countLocalReviewEventsReviewedBetweenMock,
  loadLocalProgressDailyReviews: progressMocks.loadLocalProgressDailyReviewsMock,
  loadLocalProgressSummary: progressMocks.loadLocalProgressSummaryMock,
  loadLocalRecentReviewDays: progressMocks.loadLocalRecentReviewDaysMock,
}));

vi.mock("../../../observability/appOperationObservation", () => ({
  captureAppOperationError: observabilityMocks.captureAppOperationErrorMock,
}));

const {
  dispatchDocumentKeydown,
  getContainer,
  getState,
  openReviewFilterMenu,
  renderReviewScreen,
  renderReviewScreenStrictMode,
  rerenderReviewScreen,
  revealAnswer,
} = setupReviewScreenTest();

let mobileAppPromotionStateForTest: MobileAppPromotionState;
const accountId = "canonical-account-1";
const promoGrant: MobileAppPromoClaim = {
  hasMobileReviewEvent: false,
  hasAgentReviewEvent: false,
  claimId: "e44c9e76-3587-4a14-94bc-3bf65d03f343",
};

async function useSignedInSession(): Promise<void> {
  const session = parseSessionInfoResponse(await createSessionResponse(null).json(), "GET /me");
  getState().appData.session = { ...session, canonicalAccountId: accountId };
}

function createEmptyMobileAppPromotionState(): MobileAppPromotionState {
  return {
    lastPromptShownAt: null,
    knownHasMobileReviewEvent: false,
  };
}

function createDailyReviewPoint(localDate: string, reviewCount: number): DailyReviewPoint {
  return {
    date: localDate,
    reviewCount,
    againCount: 0,
    hardCount: 0,
    goodCount: reviewCount,
    easyCount: 0,
  };
}

// Builds `ReviewEvent`s at a March 2026 wall-clock time in the test process's (browser) time zone.
function createLocalReviewEvents(dayOfMonth: number, hour: number, reviewCount: number): Array<ReviewEvent> {
  return Array.from({ length: reviewCount }, (_value, index): ReviewEvent => {
    const reviewedAt = new Date(2026, 2, dayOfMonth, hour, index).toISOString();
    return {
      reviewEventId: `review-event-${dayOfMonth}-${hour}-${index}`,
      workspaceId: "workspace-1",
      cardId: `mobile-promo-card-${index + 1}`,
      replicaId: "replica-1",
      clientEventId: `client-event-${dayOfMonth}-${hour}-${index}`,
      rating: 2,
      reviewedAtClient: reviewedAt,
      reviewedAtServer: reviewedAt,
    };
  });
}

// Serves the counter reads from `reviewEvents` the way the local store would.
function configureReviewEvents(reviewEvents: ReadonlyArray<ReviewEvent>): void {
  progressMocks.loadLocalProgressDailyReviewsMock.mockResolvedValue([
    createDailyReviewPoint("2026-03-10", reviewEvents.length),
  ]);
  progressMocks.countLocalReviewEventsReviewedBetweenMock.mockImplementation(
    async (
      _workspaceIds: ReadonlyArray<string>,
      fromReviewedAtClient: string,
      toReviewedAtClientExclusive: string,
    ): Promise<number> => reviewEvents.filter((reviewEvent) => (
      reviewEvent.reviewedAtClient >= fromReviewedAtClient
      && reviewEvent.reviewedAtClient < toReviewedAtClientExclusive
    )).length,
  );
  progressMocks.loadLocalRecentReviewDaysMock.mockImplementation(
    async (
      _workspaceIds: ReadonlyArray<string>,
      mapReviewEventToDay: (reviewEvent: ReviewEvent) => string,
    ): Promise<ReadonlySet<string>> => new Set(reviewEvents.map(mapReviewEventToDay)),
  );
}

function configureTodayReviewCount(dayOfMonth: number, reviewCount: number): void {
  configureReviewEvents(createLocalReviewEvents(dayOfMonth, 10, reviewCount));
}

function configureFeedbackEligibleReviewActivity(reviewCount: number): void {
  configureReviewEvents([
    ...createLocalReviewEvents(8, 10, 1),
    ...createLocalReviewEvents(9, 10, 1),
    ...createLocalReviewEvents(10, 10, reviewCount),
  ]);
}

function configureMobileAppPromotionState(state: MobileAppPromotionState): void {
  mobileAppPromotionStateForTest = state;
  mobileAppPromotionMocks.loadMobileAppPromotionStateMock.mockImplementation(
    async (): Promise<MobileAppPromotionState> => mobileAppPromotionStateForTest,
  );
  mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock.mockImplementation(
    async (input: Readonly<{
      identityKey: string;
      shownAt: string;
    }>): Promise<MobileAppPromotionState> => {
      mobileAppPromotionStateForTest = {
        ...mobileAppPromotionStateForTest,
        lastPromptShownAt: input.shownAt,
      };
      return mobileAppPromotionStateForTest;
    },
  );
  mobileAppPromotionMocks.storeKnownMobileReviewEventMock.mockImplementation(
    async (): Promise<MobileAppPromotionState> => {
      mobileAppPromotionStateForTest = {
        ...mobileAppPromotionStateForTest,
        knownHasMobileReviewEvent: true,
      };
      return mobileAppPromotionStateForTest;
    },
  );
}

function createReviewCards(count: number): Array<Card> {
  return Array.from({ length: count }, (_value, index) => createCard({
    cardId: `mobile-promo-card-${index + 1}`,
    frontText: `Mobile promo question ${index + 1}`,
    backText: `Mobile promo answer ${index + 1}`,
  }));
}

function prepareReviewQueue(cardCount: number): void {
  const state = getState();
  const cards = createReviewCards(cardCount);
  state.cards = cards;
  state.reviewQueue = cards;
  state.reviewTimeline = cards;
  state.appData.submitReviewItem.mockImplementation(async (cardId: string): Promise<Card> => {
    const submittedCard = cards.find((card) => card.cardId === cardId);
    if (submittedCard === undefined) {
      throw new Error(`Unexpected submitted review card id: ${cardId}`);
    }

    return submittedCard;
  });
}

async function flushReviewPromptPromises(): Promise<void> {
  await flushReviewScreenPromises();
  await flushReviewScreenPromises();
  await flushReviewScreenPromises();
}

async function submitGoodReview(): Promise<void> {
  await revealAnswer();
  const goodButton = getContainer().querySelector("[data-testid='review-rate-good']");
  if (!(goodButton instanceof HTMLButtonElement)) {
    throw new Error("Good rating button was not found");
  }

  await clickElementAsync(goodButton);
}

function queryMobileAppPromotionDialog(): HTMLElement | null {
  const dialog = getContainer().querySelector("[data-testid='mobile-app-promo-dialog']");
  if (dialog === null) {
    return null;
  }

  if (!(dialog instanceof HTMLElement)) {
    throw new Error("Mobile app promotion dialog was not an HTMLElement");
  }

  return dialog;
}

function queryFeedbackDialog(): HTMLElement | null {
  const dialog = getContainer().querySelector("[data-testid='feedback-dialog']");
  if (dialog === null) {
    return null;
  }

  if (!(dialog instanceof HTMLElement)) {
    throw new Error("Feedback dialog was not an HTMLElement");
  }

  return dialog;
}

function createFeedbackState(): FeedbackState {
  return {
    automaticPromptCooldownDays: 30,
    lastAutomaticPromptShownAt: null,
    lastFeedbackSubmittedAt: null,
    nextAutomaticPromptAt: null,
  };
}

beforeEach(async ({ task }) => {
  const { buildFeedbackPromptIdentityKey } = await import("../../../localDb/feedback/feedback");
  vi.mocked(buildFeedbackPromptIdentityKey).mockReturnValue(task.name);
  apiMocks.claimMobileAppPromoMock.mockReset().mockResolvedValue(promoGrant);
  apiMocks.releaseMobileAppPromoClaimMock.mockReset().mockResolvedValue(undefined);
  apiMocks.loadReviewPlatformSummaryMock.mockReset();
  apiMocks.recordFeedbackPromptEventMock.mockReset();
  apiMocks.submitFeedbackMock.mockReset();
  mobileAppPromotionMocks.loadMobileAppPromotionStateMock.mockReset();
  mobileAppPromotionMocks.storeKnownMobileReviewEventMock.mockReset();
  mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock.mockReset();
  observabilityMocks.captureAppOperationErrorMock.mockReset();
  progressMocks.countLocalReviewEventsReviewedBetweenMock.mockReset();
  progressMocks.loadLocalProgressDailyReviewsMock.mockReset();
  progressMocks.loadLocalProgressSummaryMock.mockReset();
  progressMocks.loadLocalRecentReviewDaysMock.mockReset();

  configureTodayReviewCount(10, 3);
  configureMobileAppPromotionState(createEmptyMobileAppPromotionState());
  apiMocks.loadReviewPlatformSummaryMock.mockResolvedValue({
    hasMobileReviewEvent: false,
    hasAgentReviewEvent: false,
  });
  apiMocks.recordFeedbackPromptEventMock.mockResolvedValue(createFeedbackState());
  apiMocks.submitFeedbackMock.mockResolvedValue(createFeedbackState());
  const session = parseSessionInfoResponse(await createSessionResponse({ userId: "guest-1" }).json(), "GET /me");
  getState().appData.session = {
    ...session,
    authTransport: "guest",
    browserGuestCapabilities: { isGuest: true, platformFundedAi: true, ownKeyAi: true, requiresAccountLinking: true },
  };
});

describe("ReviewScreen mobile app promotion", () => {
  it("does not show before three local reviews today, where today starts at 04:00", async () => {
    configureReviewEvents([
      ...createLocalReviewEvents(10, 3, 1),
      ...createLocalReviewEvents(10, 10, 2),
    ]);
    prepareReviewQueue(1);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).not.toHaveBeenCalled();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
  });

  it("shows after three local reviews when the backend has no mobile review event", async () => {
    const shownState = {
      ...createEmptyMobileAppPromotionState(),
      lastPromptShownAt: "2026-03-10T12:00:00.000Z",
    };
    const shownDeferred = createDeferredPromise<MobileAppPromotionState>();
    mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock.mockImplementation(
      async (): Promise<MobileAppPromotionState> => shownDeferred.promise,
    );
    prepareReviewQueue(2);

    await renderReviewScreen();
    await submitGoodReview();

    await vi.waitFor(() => {
      expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);
    });
    expect(queryMobileAppPromotionDialog()).not.toBeNull();

    await act(async () => {
      shownDeferred.resolve(shownState);
      await Promise.resolve();
    });
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(apiMocks.claimMobileAppPromoMock).not.toHaveBeenCalled();

    await dispatchDocumentKeydown(" ");

    expect(getContainer().textContent).not.toContain("Mobile promo answer 2");
  });

  it("defers overlapping mobile promotion checks until the next saved review", async () => {
    const summaryDeferred = createDeferredPromise<ReviewPlatformSummary>();
    apiMocks.loadReviewPlatformSummaryMock.mockImplementation(
      async (): Promise<ReviewPlatformSummary> => summaryDeferred.promise,
    );
    prepareReviewQueue(3);

    await renderReviewScreen();
    await submitGoodReview();

    await vi.waitFor(() => {
      expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    });

    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();

    await act(async () => {
      summaryDeferred.resolve({
        hasMobileReviewEvent: false,
        hasAgentReviewEvent: false,
      });
      await Promise.resolve();
    });
    await flushReviewPromptPromises();

    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(queryFeedbackDialog()).toBeNull();
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();

    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(2);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);
    expect(queryMobileAppPromotionDialog()).not.toBeNull();
  });

  it("does not open automatic feedback when an overlapping mobile promotion check becomes stale", async () => {
    const summaryDeferred = createDeferredPromise<ReviewPlatformSummary>();
    apiMocks.loadReviewPlatformSummaryMock.mockImplementation(
      async (): Promise<ReviewPlatformSummary> => summaryDeferred.promise,
    );
    configureFeedbackEligibleReviewActivity(15);
    prepareReviewQueue(3);

    await renderReviewScreen();
    await submitGoodReview();

    await vi.waitFor(() => {
      expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    });

    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryFeedbackDialog()).toBeNull();
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();

    await act(async () => {
      summaryDeferred.resolve({
        hasMobileReviewEvent: false,
        hasAgentReviewEvent: false,
      });
      await Promise.resolve();
    });
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(queryFeedbackDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();

    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(queryFeedbackDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(2);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();
  });

  it("waits for the next saved review after a workspace change cancels a pending mobile promotion check", async () => {
    const firstSummaryDeferred = createDeferredPromise<ReviewPlatformSummary>();
    const secondSummaryDeferred = createDeferredPromise<ReviewPlatformSummary>();
    apiMocks.loadReviewPlatformSummaryMock
      .mockImplementationOnce(async (): Promise<ReviewPlatformSummary> => firstSummaryDeferred.promise)
      .mockImplementationOnce(async (): Promise<ReviewPlatformSummary> => secondSummaryDeferred.promise);
    configureFeedbackEligibleReviewActivity(15);
    prepareReviewQueue(3);

    await renderReviewScreen();
    await submitGoodReview();

    await vi.waitFor(() => {
      expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    });

    getState().appData.activeWorkspace = {
      workspaceId: "workspace-2",
      name: "Secondary",
      createdAt: "2026-03-10T00:00:00.000Z",
      isSelected: true,
    };
    await rerenderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(queryFeedbackDialog()).toBeNull();
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();

    await act(async () => {
      firstSummaryDeferred.resolve({
        hasMobileReviewEvent: false,
        hasAgentReviewEvent: false,
      });
      await Promise.resolve();
    });
    await flushReviewPromptPromises();

    expect(queryFeedbackDialog()).toBeNull();
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();

    await submitGoodReview();

    await vi.waitFor(() => {
      expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(2);
    });
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(queryFeedbackDialog()).toBeNull();
    expect(queryMobileAppPromotionDialog()).toBeNull();

    await act(async () => {
      secondSummaryDeferred.resolve({
        hasMobileReviewEvent: false,
        hasAgentReviewEvent: false,
      });
      await Promise.resolve();
    });
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(queryFeedbackDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(2);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();
  });

  it("does not open a prompt when the review prompt activity load becomes stale", async () => {
    const activityDeferred = createDeferredPromise<ReadonlyArray<DailyReviewPoint>>();
    configureFeedbackEligibleReviewActivity(15);
    progressMocks.loadLocalProgressDailyReviewsMock
      .mockImplementationOnce(async (): Promise<ReadonlyArray<DailyReviewPoint>> => activityDeferred.promise)
      .mockResolvedValue([createDailyReviewPoint("2026-03-10", 15)]);
    prepareReviewQueue(1);

    await renderReviewScreen();
    await submitGoodReview();

    await vi.waitFor(() => {
      expect(progressMocks.loadLocalProgressDailyReviewsMock).toHaveBeenCalledTimes(1);
    });

    getState().appData.activeWorkspace = {
      workspaceId: "workspace-2",
      name: "Secondary",
      createdAt: "2026-03-10T00:00:00.000Z",
      isSelected: true,
    };
    await rerenderReviewScreen();

    await act(async () => {
      activityDeferred.resolve([createDailyReviewPoint("2026-03-09", 1), createDailyReviewPoint("2026-03-10", 15)]);
      await Promise.resolve();
    });
    await flushReviewPromptPromises();

    expect(queryFeedbackDialog()).toBeNull();
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).not.toHaveBeenCalled();
    expect(apiMocks.recordFeedbackPromptEventMock).not.toHaveBeenCalled();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
  });

  it("does not open over a blocker that appears during the pre-presentation state read", async () => {
    const stateRead = createDeferredPromise<MobileAppPromotionState>();
    mobileAppPromotionMocks.loadMobileAppPromotionStateMock
      .mockResolvedValueOnce(createEmptyMobileAppPromotionState())
      .mockReturnValueOnce(stateRead.promise);
    prepareReviewQueue(2);

    await renderReviewScreen();
    await submitGoodReview();
    await vi.waitFor(() => expect(mobileAppPromotionMocks.loadMobileAppPromotionStateMock).toHaveBeenCalledTimes(2));

    await openReviewFilterMenu();
    await act(async () => stateRead.resolve(createEmptyMobileAppPromotionState()));
    await flushReviewPromptPromises();

    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(queryMobileAppPromotionDialog()).toBeNull();
  });

  it("releases a grant returned after the workspace changes", async () => {
    await useSignedInSession();
    const claimDeferred = createDeferredPromise<MobileAppPromoClaim>();
    apiMocks.claimMobileAppPromoMock.mockReturnValueOnce(claimDeferred.promise);
    prepareReviewQueue(2);

    await renderReviewScreen();
    await submitGoodReview();
    await vi.waitFor(() => expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledWith(accountId));

    getState().appData.activeWorkspace = {
      workspaceId: "workspace-2",
      name: "Secondary",
      createdAt: "2026-03-10T00:00:00.000Z",
      isSelected: true,
    };
    await rerenderReviewScreen();

    await act(async () => claimDeferred.resolve(promoGrant));
    await flushReviewPromptPromises();

    expect(mobileAppPromotionMocks.loadMobileAppPromotionStateMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.releaseMobileAppPromoClaimMock).toHaveBeenCalledExactlyOnceWith(accountId, promoGrant.claimId);
  });

  it("releases a grant returned after Review's layout effects disconnect", async () => {
    await useSignedInSession();
    const claimDeferred = createDeferredPromise<MobileAppPromoClaim>();
    apiMocks.claimMobileAppPromoMock.mockReturnValueOnce(claimDeferred.promise);
    prepareReviewQueue(1);

    const suspension = createDeferredPromise<void>();
    let isReviewSuspended = false;
    function SuspendReview(): null {
      if (isReviewSuspended) {
        throw suspension.promise;
      }
      return null;
    }
    function wrapReviewScreen(reviewScreen: ReactElement): ReactElement {
      return (
        <Suspense fallback={<div data-testid="review-suspended" />}>
          {reviewScreen}
          <SuspendReview />
        </Suspense>
      );
    }

    await renderReviewScreen(wrapReviewScreen);
    trackScreenViewed("review");
    await submitGoodReview();
    await vi.waitFor(() => expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledWith(accountId));

    isReviewSuspended = true;
    await renderReviewScreen(wrapReviewScreen);
    expect(getContainer().querySelector("[data-testid='review-suspended']")).not.toBeNull();

    await act(async () => claimDeferred.resolve(promoGrant));
    await flushReviewPromptPromises();

    expect(apiMocks.releaseMobileAppPromoClaimMock).toHaveBeenCalledExactlyOnceWith(accountId, promoGrant.claimId);
    expect(mobileAppPromotionMocks.loadMobileAppPromotionStateMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(readCurrentAnalyticsSurface()).toBe("review");
  });

  it("opens a signed-in promo after a grant without waiting for another local read", async () => {
    await useSignedInSession();
    apiMocks.claimMobileAppPromoMock.mockResolvedValueOnce({ ...promoGrant, claimId: null });
    prepareReviewQueue(2);

    await renderReviewScreenStrictMode();
    trackScreenViewed("review");
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledWith(accountId);
    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();

    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(readCurrentAnalyticsSurface()).toBe("mobile_app_prompt");
    expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledTimes(2);
    expect(mobileAppPromotionMocks.loadMobileAppPromotionStateMock).toHaveBeenCalledTimes(2);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);
    expect(apiMocks.loadReviewPlatformSummaryMock).not.toHaveBeenCalled();
    expect(apiMocks.releaseMobileAppPromoClaimMock).not.toHaveBeenCalled();
  });

  it("releases a claim returned while the tab is hidden without recording a showing", async () => {
    await useSignedInSession();
    const claimDeferred = createDeferredPromise<MobileAppPromoClaim>();
    apiMocks.claimMobileAppPromoMock.mockReturnValueOnce(claimDeferred.promise);
    prepareReviewQueue(1);

    await renderReviewScreen();
    trackScreenViewed("review");
    await submitGoodReview();
    await vi.waitFor(() => expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledWith(accountId));

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      await act(async () => claimDeferred.resolve(promoGrant));
      await flushReviewPromptPromises();

      expect(queryMobileAppPromotionDialog()).toBeNull();
      expect(readCurrentAnalyticsSurface()).toBe("review");
      expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
      expect(apiMocks.releaseMobileAppPromoClaimMock).toHaveBeenCalledExactlyOnceWith(accountId, promoGrant.claimId);
    } finally {
      visibility.mockRestore();
    }
  });

  it("releases the claim when the tab becomes hidden at dialog commit without another local read", async () => {
    await useSignedInSession();
    const unexpectedStateRead = createDeferredPromise<MobileAppPromotionState>();
    mobileAppPromotionMocks.loadMobileAppPromotionStateMock
      .mockResolvedValueOnce(createEmptyMobileAppPromotionState())
      .mockReturnValueOnce(unexpectedStateRead.promise);
    prepareReviewQueue(1);

    await renderReviewScreen();
    trackScreenViewed("review");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (
      queryMobileAppPromotionDialog() === null ? "visible" : "hidden"
    ));
    try {
      await submitGoodReview();
      await flushReviewPromptPromises();

      expect(queryMobileAppPromotionDialog()).toBeNull();
      expect(readCurrentAnalyticsSurface()).toBe("review");
      expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
      expect(mobileAppPromotionStateForTest).toEqual(createEmptyMobileAppPromotionState());
      expect(mobileAppPromotionMocks.loadMobileAppPromotionStateMock).toHaveBeenCalledTimes(1);
      expect(apiMocks.releaseMobileAppPromoClaimMock).toHaveBeenCalledExactlyOnceWith(accountId, promoGrant.claimId);
    } finally {
      visibility.mockRestore();
    }
  });

  it("sends the account-bound release when a grant arrives during IndexedDB recovery", async () => {
    await useSignedInSession();
    const claimDeferred = createDeferredPromise<MobileAppPromoClaim>();
    apiMocks.claimMobileAppPromoMock.mockReturnValueOnce(claimDeferred.promise);
    const session = getState().appData.session;
    if (session === null || promoGrant.claimId === null) {
      throw new Error("Expected a signed-in account and a promo grant");
    }

    const endpoint = await vi.importActual<typeof import("../../../api/endpoints/reviewPlatformSummary")>(
      "../../../api/endpoints/reviewPlatformSummary",
    );
    apiMocks.releaseMobileAppPromoClaimMock.mockImplementation(endpoint.releaseMobileAppPromoClaim);
    const recoveryError = Object.assign(new Error("IndexedDB open failed"), {
      indexedDbOperation: "open",
      indexedDbErrorName: "UnknownError",
    });
    function RecoveryTrigger(): ReactElement {
      const { indexedDbOpenRecoveryState } = useAppErrorDialog();
      return (
        <button
          type="button"
          data-testid="trigger-indexeddb-recovery"
          onClick={() => indexedDbOpenRecoveryState.markFailed(recoveryError)}
        />
      );
    }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const fetchAssets = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => (
      typeof input === "string" && input.startsWith("http://localhost:8080/v1/")
        ? fetchMock(input, init)
        : fetchAssets(input, init)
    ));
    resumeVerifiedBrowserSession(session);
    prepareReviewQueue(1);

    try {
      await renderReviewScreen((reviewScreen) => <>{reviewScreen}<RecoveryTrigger /></>);
      trackScreenViewed("review");
      await submitGoodReview();
      await vi.waitFor(() => expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledExactlyOnceWith(accountId));

      const recoveryTrigger = getContainer().querySelector("[data-testid='trigger-indexeddb-recovery']");
      if (!(recoveryTrigger instanceof HTMLButtonElement)) {
        throw new Error("IndexedDB recovery trigger was not found");
      }
      await clickElementAsync(recoveryTrigger);
      await act(async () => claimDeferred.resolve(promoGrant));
      await flushReviewPromptPromises();

      expect(queryMobileAppPromotionDialog()).toBeNull();
      expect(readCurrentAnalyticsSurface()).toBe("review");
      expect(mobileAppPromotionMocks.loadMobileAppPromotionStateMock).toHaveBeenCalledTimes(1);
      expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      const releaseUrl = new URL(String(url));
      expect(releaseUrl.pathname).toBe(`/v1/me/mobile-app-promo-claim/${promoGrant.claimId}/release`);
      expect(releaseUrl.searchParams.get("expectedAccountId")).toBe(accountId);
      expect(releaseUrl.searchParams.get("expectedAuthKind")).toBe("registered");
      expect(init).toMatchObject({ method: "POST", credentials: "include", keepalive: true });
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe(session.csrfToken);
      expect(init?.signal?.aborted).toBe(false);

      await expect(endpoint.claimMobileAppPromo(accountId)).rejects.toBe(recoveryError);
      await expect(endpoint.releaseMobileAppPromoClaim("different-account", promoGrant.claimId)).rejects.toThrow("account changed");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const releaseResponse = createDeferredPromise<Response>();
      fetchMock.mockReturnValueOnce(releaseResponse.promise);
      const release = endpoint.releaseMobileAppPromoClaim(accountId, promoGrant.claimId);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const releaseSignal = fetchMock.mock.calls[1]?.[1]?.signal;
      expect(releaseSignal?.aborted).toBe(false);

      resumeVerifiedBrowserSession({ ...session, canonicalAccountId: "different-account" });
      expect(releaseSignal?.aborted).toBe(true);
      releaseResponse.resolve(new Response(null, { status: 204 }));
      await expect(release).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      resetApiClientStateForTests();
    }
  });

  it("keeps the grant and tracks dismissal when saving a visible promo fails", async () => {
    await useSignedInSession();
    const storageError = new Error("Could not save the mobile promo cooldown");
    mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock.mockRejectedValueOnce(storageError);
    prepareReviewQueue(1);

    await renderReviewScreen();
    trackScreenViewed("review");
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(readCurrentAnalyticsSurface()).toBe("mobile_app_prompt");
    expect(apiMocks.releaseMobileAppPromoClaimMock).not.toHaveBeenCalled();
    expect(observabilityMocks.captureAppOperationErrorMock).toHaveBeenCalledWith(
      storageError,
      expect.objectContaining({ operation: "mobile_app_promo_state_save" }),
    );

    const closeButton = getContainer().querySelector("[data-testid='mobile-app-promo-close']");
    if (!(closeButton instanceof HTMLButtonElement)) {
      throw new Error("Mobile app promotion close button was not found");
    }
    await clickElementAsync(closeButton);

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(readCurrentAnalyticsSurface()).toBe("review");
    expect(apiMocks.releaseMobileAppPromoClaimMock).not.toHaveBeenCalled();
  });

  it("keeps a guest promo on cooldown across a Review remount when its write fails", async () => {
    const storageError = new Error("Could not save the mobile promo cooldown");
    mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock.mockRejectedValueOnce(storageError);
    prepareReviewQueue(2);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(mobileAppPromotionStateForTest.lastPromptShownAt).toBeNull();
    expect(observabilityMocks.captureAppOperationErrorMock).toHaveBeenCalledWith(
      storageError,
      expect.objectContaining({ operation: "mobile_app_promo_state_save" }),
    );

    await renderReviewScreen(() => <></>);
    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-03-11T12:00:00.000Z"));
    configureTodayReviewCount(11, 3);
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(2);
  });

  it("can show the guest promo again after resetting prompts in Test Settings", async () => {
    prepareReviewQueue(2);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(mobileAppPromotionStateForTest.lastPromptShownAt).not.toBeNull();

    const { TestReviewPromptsGroup } = await import("../../settings/TestReviewPromptsGroup");
    await renderReviewScreen(() => <TestReviewPromptsGroup />);
    const resetButton = getContainer().querySelector("[data-testid='test-settings-review-prompts-reset']");
    if (!(resetButton instanceof HTMLButtonElement)) {
      throw new Error("Reset review prompts button was not found");
    }
    await clickElementAsync(resetButton);
    expect(mobileAppPromotionStateForTest.lastPromptShownAt).toBeNull();

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).toHaveBeenCalledTimes(2);
    expect(apiMocks.claimMobileAppPromoMock).not.toHaveBeenCalled();
    expect(apiMocks.releaseMobileAppPromoClaimMock).not.toHaveBeenCalled();
  });

  it("remembers a signed-in account's external-agent review", async () => {
    await useSignedInSession();
    apiMocks.claimMobileAppPromoMock.mockResolvedValue({
      hasMobileReviewEvent: false,
      hasAgentReviewEvent: true,
      claimId: null,
    });
    prepareReviewQueue(2);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.claimMobileAppPromoMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeKnownMobileReviewEventMock).toHaveBeenCalledTimes(1);
  });

  it("does not show again within a day of the last showing", async () => {
    configureMobileAppPromotionState({
      ...createEmptyMobileAppPromotionState(),
      lastPromptShownAt: "2026-03-10T08:00:00.000Z",
    });
    configureTodayReviewCount(10, 6);
    prepareReviewQueue(1);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(apiMocks.loadReviewPlatformSummaryMock).not.toHaveBeenCalled();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
  });

  it("shows again once a day has passed since the last showing", async () => {
    vi.setSystemTime(new Date("2026-03-11T12:00:00.000Z"));
    configureMobileAppPromotionState({
      ...createEmptyMobileAppPromotionState(),
      lastPromptShownAt: "2026-03-10T08:00:00.000Z",
    });
    configureTodayReviewCount(11, 5);
    prepareReviewQueue(1);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).not.toBeNull();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).toHaveBeenCalledTimes(1);
  });

  it("does not show when the backend already knows about a mobile review event", async () => {
    apiMocks.loadReviewPlatformSummaryMock.mockResolvedValue({
      hasMobileReviewEvent: true,
      hasAgentReviewEvent: false,
    });
    prepareReviewQueue(1);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(mobileAppPromotionMocks.storeKnownMobileReviewEventMock).toHaveBeenCalledTimes(1);
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
  });

  it("does not mark the prompt shown when backend status loading fails", async () => {
    const statusError = new Error("Review platform summary failed");
    apiMocks.loadReviewPlatformSummaryMock.mockRejectedValue(statusError);
    prepareReviewQueue(1);

    await renderReviewScreen();
    await submitGoodReview();
    await flushReviewPromptPromises();

    expect(queryMobileAppPromotionDialog()).toBeNull();
    expect(mobileAppPromotionMocks.storeMobileAppPromotionPromptShownMock).not.toHaveBeenCalled();
    expect(observabilityMocks.captureAppOperationErrorMock).toHaveBeenCalledWith(statusError, {
      feature: "mobile_app_promo",
      operation: "mobile_app_promo_status_load",
      userId: "guest-1",
      workspaceId: "workspace-1",
      installationId: null,
      entityId: null,
    });
  });
});
