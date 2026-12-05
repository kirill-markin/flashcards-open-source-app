import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { defaultWorkspaceSchedulerConfig } from "../../../../backend/src/scheduling/workspaceConfig";
import type { IndexedDbOpenRecoveryState } from "../../appError/AppErrorContext";
import { replaceCards } from "../../localDb/cards/cards";
import { putWorkspaceSettings } from "../../localDb/cards/workspace";
import { clearWebSyncCache } from "../../localDb/core/cache";
import { makeCard, workspaceId } from "../../localDb/core/testSupport";
import * as reviews from "../../localDb/reviews/reviews";
import { putCloudSettings } from "../../localDb/sync/cloudSettings";
import type { AppDataContextValue, LocalReview } from "../context/types";
import { submitReviewLocally } from "../sync/local/syncLocalMutations";
import { useReviewDueBadgeCount } from "./reviewDueBadge";

const useAppData = vi.hoisted(() => vi.fn<() => Pick<
  AppDataContextValue, "activeWorkspace" | "lastLocalReview" | "localReadVersion"
>>());

vi.mock("../context/provider", () => ({ useAppData }));
vi.mock("../../appError/AppErrorContext", () => ({
  useAppErrorDialog: () => ({ indexedDbOpenRecoveryState }),
}));

const indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState = {
  hasFailed: () => false,
  isFailed: false,
  markFailed: () => "not_recovery",
  signal: new AbortController().signal,
  throwIfFailed: () => {},
};

function Badge() {
  return <output>{useReviewDueBadgeCount()}</output>;
}

it.each(["before", "after", "gap"] as const)("reconciles workspace badge reads at the rating boundary (%s)", async (readOrder) => {
  await clearWebSyncCache();
  const createdAt = "2026-03-10T09:00:00.000Z";
  const installationId = "installation";
  await replaceCards(workspaceId, ["rated-card", "other-card"].map((cardId) => makeCard({
    cardId, frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt,
  })));
  await putWorkspaceSettings(workspaceId, {
    ...defaultWorkspaceSchedulerConfig,
    updatedAt: createdAt,
    clientUpdatedAt: createdAt,
    lastModifiedByReplicaId: installationId,
    lastOperationId: "scheduler-settings",
  });
  await putCloudSettings({
    installationId, cloudState: "linked", linkedUserId: "user", linkedWorkspaceId: workspaceId,
    linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
  });

  async function commitReview(cardId: string): Promise<LocalReview> {
    const { card, localReviewSequence } = await submitReviewLocally({
      workspaceId, cardId, rating: 2, reviewedAtClient: new Date().toISOString(), reviewedTimeZone: "UTC",
    }, indexedDbOpenRecoveryState);
    return { workspaceId, reviewedCard: card, localReviewSequence };
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  async function renderBadge(localReadVersion: number, lastLocalReview: LocalReview | null): Promise<void> {
    useAppData.mockReturnValue({
      activeWorkspace: { workspaceId, name: "Workspace", createdAt, isSelected: true },
      lastLocalReview,
      localReadVersion,
    });
    await act(async () => root.render(<Badge />));
  }

  const readSummary = reviews.loadReviewDueBadgeSummary;
  const loadSummary = vi.spyOn(reviews, "loadReviewDueBadgeSummary");
  const refreshRead = Promise.withResolvers<reviews.ReviewDueBadgeSummary>();
  const deliverRefresh = Promise.withResolvers<void>();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  try {
    await renderBadge(0, null);
    await act(async () => { await loadSummary.mock.results[0].value; });
    expect(container.textContent).toBe("2");

    if (readOrder === "gap") {
      await commitReview("rated-card");
      const localReview = await commitReview("other-card");
      await renderBadge(0, localReview);
      expect(container.textContent).toBe("0");
      await renderBadge(1, localReview);
      await act(async () => {
        expect(await loadSummary.mock.results[1].value).toMatchObject({
          dueCount: 0,
          localReviewSequence: localReview.localReviewSequence,
        });
      });
      expect(container.textContent).toBe("0");
      return;
    }

    loadSummary.mockImplementationOnce(async (id, nowTimestamp) => {
      const summary = await readSummary(id, nowTimestamp);
      refreshRead.resolve(summary);
      await deliverRefresh.promise;
      return summary;
    });

    const reviewBeforeRead = readOrder === "after" ? await commitReview("rated-card") : null;
    await renderBadge(1, null);
    const snapshot = await refreshRead.promise;
    expect(snapshot).toMatchObject(readOrder === "before"
      ? { dueCount: 2, localReviewSequence: 0 }
      : { dueCount: 1, localReviewSequence: reviewBeforeRead?.localReviewSequence });

    const localReview = reviewBeforeRead ?? await commitReview("rated-card");
    if (readOrder === "before") {
      await renderBadge(1, localReview);
      expect(container.textContent).toBe("1");
    }

    await act(async () => {
      deliverRefresh.resolve();
      await loadSummary.mock.results[1].value;
    });
    expect(container.textContent).toBe("1");

    if (readOrder === "after") {
      await renderBadge(1, localReview);
      expect(container.textContent).toBe("1");
    }
    expect(loadSummary).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    deliverRefresh.resolve();
    loadSummary.mockRestore();
    vi.unstubAllGlobals();
  }
});
