// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, StrictMode, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createJsonResponse, createSessionResponse } from "../../../api/ApiTestSupport";
import { loadFeedbackState } from "../../../api/endpoints/feedback";
import { resetApiClientStateForTests, resumeVerifiedBrowserSession } from "../../../api/transport/transport";
import { parseSessionInfoResponse } from "../../../apiContracts/account";
import { AppErrorDialogProvider, useAppErrorDialog } from "../../../appError/AppErrorContext";
import { FeedbackDialog } from "../../../feedback/FeedbackDialog";
import { I18nProvider } from "../../../i18n";
import { deleteAllFeedbackPromptStates, loadFeedbackPromptState } from "../../../localDb/feedback/feedback";
import type { FeedbackPromptEventRequest, FeedbackState } from "../../../types";
import { usePostReviewPrompts } from "../usePostReviewPrompts";

vi.mock("../prompts/reviewPromptCounters", () => ({
  loadReviewPromptCounters: async () => ({ totalReviews: 7, reviewsToday: 5, reviewDays: 3 }),
}));

vi.mock("../../../localDb/mobileAppPromotion/mobileAppPromotion", () => ({
  loadMobileAppPromotionState: async () => ({ lastPromptShownAt: null, knownHasMobileReviewEvent: true }),
}));

const feedbackState: FeedbackState = {
  automaticPromptCooldownDays: 30,
  lastAutomaticPromptShownAt: null,
  lastFeedbackSubmittedAt: null,
  nextAutomaticPromptAt: null,
};
const userId = "review-test-account";
const accountId = "review-test-canonical-account";
const request = vi.fn<(event: FeedbackPromptEventRequest) => Promise<FeedbackState>>();
const fetchFeedback = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
let root: Root | null;
let container: HTMLDivElement;
let tabVisibility: DocumentVisibilityState;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

type ReviewFeedbackHarnessProps = Readonly<{ workspaceId: string; currentAccountId: string }>;

function ReviewFeedbackHarness({ workspaceId, currentAccountId }: ReviewFeedbackHarnessProps): ReactElement {
  const { indexedDbOpenRecoveryState, showTechnicalErrorPreview } = useAppErrorDialog();
  const prompts = usePostReviewPrompts({
    accountId: currentAccountId,
    indexedDbOpenRecoveryState,
    installationId: null,
    isEditorPresented: false,
    isGuest: false,
    isReviewFilterMenuOpen: false,
    isReviewMoreActionsMenuOpen: false,
    isSessionVerified: true,
    isTagFilterDialogOpen: false,
    isTextSelectionDialogOpen: false,
    linkedUserId: userId,
    locale: "en",
    onFeedbackSubmitted: () => undefined,
    reviewWorkspaceIds: [workspaceId],
    userId,
    workspaceId,
  });
  return (
    <>
      <button data-testid="saved-review" onClick={() => {
        prompts.beginSavedReviewPromptOpportunity();
        void prompts.maybeOpenPostReviewPrompt([]);
      }}>Save review</button>
      <button data-testid="technical-error" onClick={showTechnicalErrorPreview}>Technical error</button>
      <button data-testid="storage-failure" onClick={() => indexedDbOpenRecoveryState.markFailed(storageFailure)}>
        Storage failure
      </button>
      <FeedbackDialog {...prompts.feedbackDialogProps} />
    </>
  );
}

const storageFailure = Object.assign(new Error("IndexedDB could not open"), {
  indexedDbOperation: "open",
  indexedDbErrorName: "UnknownError",
});

async function render(workspaceId: string, currentAccountId: string): Promise<void> {
  await act(async () => root?.render(
    <StrictMode>
      <I18nProvider>
        <AppErrorDialogProvider>
          <ReviewFeedbackHarness workspaceId={workspaceId} currentAccountId={currentAccountId} />
        </AppErrorDialogProvider>
      </I18nProvider>
    </StrictMode>,
  ));
}

async function submitReview(): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>("[data-testid='saved-review']");
  expect(button).not.toBeNull();
  await act(async () => button?.click());
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
}

function eventTypes(): ReadonlyArray<FeedbackPromptEventRequest["eventType"]> {
  return request.mock.calls.map(([event]) => event.eventType);
}

async function unmount(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
}

async function verifyAccount(canonicalAccountId: string): Promise<void> {
  const session = parseSessionInfoResponse(await createSessionResponse({ userId }).json(), "feedback session test");
  resumeVerifiedBrowserSession({ ...session, canonicalAccountId });
}

beforeEach(async () => {
  await deleteAllFeedbackPromptStates();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  tabVisibility = "visible";
  frames = new Map();
  nextFrame = 0;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => tabVisibility);
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrame += 1;
    frames.set(nextFrame, callback);
    return nextFrame;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => {
    frames.delete(frame);
  });
  resetApiClientStateForTests();
  await verifyAccount(accountId);
  request.mockReset().mockImplementation(async (event) => (
    event.eventType === "automatic_prompt_claimed"
      ? { ...feedbackState, automaticPromptClaimGranted: true }
      : feedbackState
  ));
  fetchFeedback.mockReset().mockImplementation(async (url, init) => {
    expect(new URL(url).pathname).toBe("/v1/feedback/prompt-events");
    expect(typeof init.body).toBe("string");
    const state = await request(JSON.parse(String(init.body)));
    return createJsonResponse({ feedbackState: state });
  });
  vi.stubGlobal("fetch", fetchFeedback);
});

afterEach(async () => {
  await unmount();
  container.remove();
  resetApiClientStateForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("confirms a private feedback claim once after the visible dialog commits", async () => {
  await render("workspace-a", accountId);
  await submitReview();
  await vi.waitFor(() => expect(container.querySelector("[data-testid='feedback-dialog']")).not.toBeNull());
  expect(eventTypes()).toEqual(["automatic_prompt_claimed"]);
  expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).toBeNull();

  await act(async () => {
    for (const callback of frames.values()) callback(performance.now());
    frames.clear();
  });
  await vi.waitFor(async () => {
    expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).not.toBeNull();
  });
  await unmount();

  expect(eventTypes()).toEqual(["automatic_prompt_claimed", "automatic_prompt_shown"]);
  expect(request.mock.calls[1][0].feedbackPromptEventId).toBe(
    request.mock.calls[0][0].feedbackPromptEventId,
  );
});

it.each(["hide", "unmount", "switch workspace"])("releases an unshown claim when the page will %s", async (action) => {
  await render("workspace-a", accountId);
  await submitReview();
  await vi.waitFor(() => expect(container.querySelector("[data-testid='feedback-dialog']")).not.toBeNull());

  if (action === "hide") {
    tabVisibility = "hidden";
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  } else if (action === "unmount") {
    await unmount();
  } else {
    await render("workspace-b", accountId);
  }
  expect(container.querySelector("[data-testid='feedback-dialog']")).toBeNull();
  expect(eventTypes()).toEqual(["automatic_prompt_claimed", "automatic_prompt_claim_cancelled"]);
  expect(request.mock.calls[1][0].feedbackPromptEventId).toBe(
    request.mock.calls[0][0].feedbackPromptEventId,
  );
  expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).toBeNull();
});

it("cancels a pending showing covered by the app-wide technical error", async () => {
  await render("workspace-a", accountId);
  await submitReview();
  await vi.waitFor(() => expect(container.querySelector("[data-testid='feedback-dialog']")).not.toBeNull());

  await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='technical-error']")?.click());
  expect(document.querySelector("[data-testid='app-error-dialog']")).not.toBeNull();
  await act(async () => {
    for (const callback of frames.values()) callback(performance.now());
    frames.clear();
  });

  expect(container.querySelector("[data-testid='feedback-dialog']")).toBeNull();
  expect(eventTypes()).toEqual(["automatic_prompt_claimed", "automatic_prompt_claim_cancelled"]);
  expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).toBeNull();
});

it("cancels a known unused grant over the same session during IndexedDB recovery", async () => {
  await render("workspace-a", accountId);
  await submitReview();
  await vi.waitFor(() => expect(container.querySelector("[data-testid='feedback-dialog']")).not.toBeNull());

  await act(async () => container.querySelector<HTMLButtonElement>("[data-testid='storage-failure']")?.click());

  expect(container.querySelector("[data-testid='feedback-dialog']")).toBeNull();
  expect(eventTypes()).toEqual(["automatic_prompt_claimed", "automatic_prompt_claim_cancelled"]);
  expect(request.mock.calls[1][0].feedbackPromptEventId).toBe(request.mock.calls[0][0].feedbackPromptEventId);
  const [url, init] = fetchFeedback.mock.calls[1];
  expect(new URL(url).searchParams.get("expectedAccountId")).toBe(accountId);
  expect(new URL(url).searchParams.get("expectedAuthKind")).toBe("registered");
  expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("csrf-token-1");
  expect(init.credentials).toBe("include");
  expect(init.signal?.aborted).toBe(false);
  await expect(loadFeedbackState()).rejects.toBe(storageFailure);
  expect(fetchFeedback).toHaveBeenCalledTimes(2);
});

it("closes a pending showing after the canonical account changes", async () => {
  await render("workspace-a", accountId);
  await submitReview();
  await vi.waitFor(() => expect(container.querySelector("[data-testid='feedback-dialog']")).not.toBeNull());

  await verifyAccount("another-account");
  await act(async () => {
    for (const callback of frames.values()) callback(performance.now());
    frames.clear();
  });
  expect(container.querySelector("[data-testid='feedback-dialog']")).toBeNull();
  expect(eventTypes()).toEqual(["automatic_prompt_claimed"]);
  expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).toBeNull();
});

it("discards a denial after the review's canonical account changes", async () => {
  let resolveDenial!: (state: FeedbackState) => void;
  request.mockReturnValueOnce(new Promise<FeedbackState>((resolve) => {
    resolveDenial = resolve;
  }));
  await render("workspace-a", accountId);
  await submitReview();

  await render("workspace-a", "another-account");
  await act(async () => resolveDenial({
    ...feedbackState,
    automaticPromptClaimGranted: false,
    lastAutomaticPromptShownAt: new Date().toISOString(),
  }));

  expect(eventTypes()).toEqual(["automatic_prompt_claimed"]);
  expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).toBeNull();
});

it("releases a claim granted while the tab is hidden without opening the dialog", async () => {
  let resolveGrant!: (state: FeedbackState) => void;
  const grant = new Promise<FeedbackState>((resolve) => {
    resolveGrant = resolve;
  });
  request.mockReturnValueOnce(grant);
  await render("workspace-a", accountId);
  await submitReview();

  tabVisibility = "hidden";
  await act(async () => resolveGrant({ ...feedbackState, automaticPromptClaimGranted: true }));

  expect(container.querySelector("[data-testid='feedback-dialog']")).toBeNull();
  expect(eventTypes()).toEqual(["automatic_prompt_claimed", "automatic_prompt_claim_cancelled"]);
  expect((await loadFeedbackPromptState(`user:${userId}`)).lastAutomaticFeedbackPromptShownAt).toBeNull();
});
