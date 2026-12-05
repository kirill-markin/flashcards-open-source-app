// @vitest-environment jsdom
import "fake-indexeddb/auto";
import {
  TestHarness,
  buildSessionResponse,
  buildSessionResponseForUser,
  buildWorkspacesResponse,
  cleanupWorkspaceSessionTestEnvironment,
  createDeferredVoidPromise,
  createDiscardAllSyncWorkMock,
  flushEffects,
  getObservabilityMocks,
  replacementWorkspace,
  resetWorkspaceSessionTestEnvironment,
  seedBrowserStorage,
  seedIndexedDbState,
  seededSession,
  seededWorkspace,
  waitForBrowserSignInMethodConsumption,
  type HarnessSnapshot,
} from "./useWorkspaceSessionTestSupport";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isBrowserReauthRequired,
  markBrowserReauthRequired,
} from "../../accountDeletion";
import { createSessionResponse } from "../../api/ApiTestSupport";
import { INSTALLATION_ID_STORAGE_KEY } from "../../clientIdentity";
import { clearCloudSettings, loadCloudSettings } from "../../localDb/sync/cloudSettings";
import type { WorkspaceSummary } from "../../types";
import { attachSyncFailureObservation } from "../sync/observation/syncErrorObservation";
import { WARM_START_SNAPSHOT_STORAGE_KEY } from "./activation/warmStart";
import { resumeRetryDelayMs } from "./lifecycle/workspaceLifecycleHelpers";

const observabilityMocks = getObservabilityMocks();

describe("useWorkspaceSession reauth resume", () => {
  let container: HTMLDivElement | null = null;
  let root: ReactDOM.Root | null = null;
  let latestState: HarnessSnapshot | null = null;

  beforeEach(async () => {
    latestState = null;
    await resetWorkspaceSessionTestEnvironment((_url: string): void => {});
    container = document.createElement("div");
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
    }
    globalThis.IS_REACT_ACT_ENVIRONMENT = undefined;

    container?.remove();
    root = null;
    container = null;
    latestState = null;
    await cleanupWorkspaceSessionTestEnvironment();
  });

  it("clears a reauth marker after resume confirms the same user", async () => {
    seedBrowserStorage();
    await seedIndexedDbState();

    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-resume"));
    vi.stubGlobal("fetch", fetchMock);

    const runSyncSilentlyMock = vi.fn(async (): Promise<void> => {});
    const runSyncForWorkspaceMock = vi.fn(async (_workspace: WorkspaceSummary): Promise<void> => {});

    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot: HarnessSnapshot): void => {
            latestState = snapshot;
          }}
          refreshWorkspaceViewMock={vi.fn(async (): Promise<void> => {})}
          runSyncMock={vi.fn(async (): Promise<void> => {})}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={runSyncForWorkspaceMock}
          discardWorkspaceSyncMock={vi.fn((_workspaceId: string): void => {})}
          discardAllSyncWorkMock={createDiscardAllSyncWorkMock()}
          resetUserScopedUiStateMock={vi.fn((): void => {})}
          onActionsChange={null}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(latestState?.sessionVerificationState).toBe("verified");
      expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
    });
    await flushEffects();
    await waitForBrowserSignInMethodConsumption(1);

    markBrowserReauthRequired();
    expect(isBrowserReauthRequired()).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(runSyncSilentlyMock).toHaveBeenCalledTimes(1);
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(latestState?.session?.userId).toBe("user-1");
    expect(latestState?.session?.csrfToken).toBe("csrf-resume");
    expect(isBrowserReauthRequired()).toBe(false);
  });

  it("keeps the first-card preference behind the peer reset fence during focus revalidation", async () => {
    seedBrowserStorage();
    await seedIndexedDbState();
    const old = Promise.withResolvers<Response>();
    const reread = Promise.withResolvers<Response>();
    const cutoff = "2026-03-10T09:00:00.001001Z";
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(createSessionResponse({ preferences: {
        firstCardAdditionOnboardingCompleted: false, firstCardAdditionOnboardingResetAt: null,
      } }))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(reread.promise);
    vi.stubGlobal("fetch", fetchMock);
    const runSyncSilentlyMock = vi.fn(async (): Promise<void> => {});
    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot): void => { latestState = snapshot; }}
          refreshWorkspaceViewMock={vi.fn(async () => {})}
          runSyncMock={vi.fn(async () => {})}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={vi.fn(async () => {})}
          discardWorkspaceSyncMock={vi.fn(() => {})}
          discardAllSyncWorkMock={createDiscardAllSyncWorkMock()}
          resetUserScopedUiStateMock={vi.fn(() => {})}
          onActionsChange={null}
        />,
      );
    });
    await waitForBrowserSignInMethodConsumption(1);
    expect(latestState?.session?.preferences.firstCardAdditionOnboardingCompleted).toBe(false);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    const installationId = latestState?.cloudSettings?.installationId;
    if (installationId === undefined) throw new Error("Missing verified installation");
    const settingsKey = `flashcards-first-card-addition-reconcile:${JSON.stringify(["user-1", installationId])}:settings`;
    await act(async () => {
      window.localStorage.setItem(settingsKey, "peer-reset");
      old.resolve(createSessionResponse({ csrfToken: "csrf-still-refreshed", preferences: {
        firstCardAdditionOnboardingCompleted: true, firstCardAdditionOnboardingResetAt: null,
      } }));
    });
    await vi.waitFor(() => {
      expect(runSyncSilentlyMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
    expect(latestState?.session?.csrfToken).toBe("csrf-still-refreshed");
    expect(latestState?.session?.preferences.firstCardAdditionOnboardingCompleted).toBe(false);
    await act(async () => reread.resolve(createSessionResponse({ csrfToken: "csrf-read-only", preferences: {
      firstCardAdditionOnboardingCompleted: false, firstCardAdditionOnboardingResetAt: cutoff,
    } })));
    await vi.waitFor(() => expect(latestState?.session?.preferences.firstCardAdditionOnboardingResetAt).toBe(cutoff));
    expect(latestState?.session?.csrfToken).toBe("csrf-still-refreshed");
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each(["installation-1", "installation-2"])("restores guide authority after repairing the cache under %s", async (installationId) => {
    seedBrowserStorage();
    await seedIndexedDbState();
    const sameInstallation = installationId === "installation-1";
    const cutoff = "2026-03-10T09:00:00.001001Z";
    const freshRead = Promise.withResolvers<Response>();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(createSessionResponse({ preferences: {
        firstCardAdditionOnboardingCompleted: true, firstCardAdditionOnboardingResetAt: null,
      } }))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(createSessionResponse({ preferences: {
        firstCardAdditionOnboardingCompleted: false, firstCardAdditionOnboardingResetAt: cutoff,
      } }));
    if (!sameInstallation) fetchMock.mockReturnValueOnce(freshRead.promise);
    vi.stubGlobal("fetch", fetchMock);
    const runSyncSilentlyMock = vi.fn(async () => {});

    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot: HarnessSnapshot): void => { latestState = snapshot; }}
          refreshWorkspaceViewMock={vi.fn(async () => {})}
          runSyncMock={vi.fn(async () => {})}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={vi.fn(async () => {})}
          discardWorkspaceSyncMock={vi.fn(() => {})}
          discardAllSyncWorkMock={createDiscardAllSyncWorkMock()}
          resetUserScopedUiStateMock={vi.fn(() => {})}
          onActionsChange={null}
        />,
      );
    });
    await waitForBrowserSignInMethodConsumption(1);
    expect(latestState?.session?.preferences.firstCardAdditionOnboardingCompleted).toBe(true);

    window.localStorage.setItem(INSTALLATION_ID_STORAGE_KEY, installationId);
    await clearCloudSettings();
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => {
      expect(runSyncSilentlyMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(sameInstallation ? 4 : 5);
    });
    expect((await loadCloudSettings())?.installationId).toBe(installationId);
    if (!sameInstallation) {
      expect(latestState?.session?.preferences.firstCardAdditionOnboardingCompleted).toBe(true);
      await act(async () => freshRead.resolve(createSessionResponse({ preferences: {
        firstCardAdditionOnboardingCompleted: false, firstCardAdditionOnboardingResetAt: cutoff,
      } })));
    }
    expect(latestState?.session?.preferences.firstCardAdditionOnboardingCompleted).toBe(false);
    expect(latestState?.session?.preferences.firstCardAdditionOnboardingResetAt).toBe(cutoff);
    expect(fetchMock).toHaveBeenCalledTimes(sameInstallation ? 4 : 5);
  });

  it.each([
    { presentedByCaller: false, message: "retries a focus sync with no presenter and surfaces the final error" },
    { presentedByCaller: true, message: "stops focus resume after the first sync failure owned by the card" },
  ])("$message", async ({ presentedByCaller }) => {
    seedBrowserStorage();
    await seedIndexedDbState();

    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-resume-1"))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-resume-2"));
    vi.stubGlobal("fetch", fetchMock);

    const resumeSyncError = attachSyncFailureObservation(new Error("Resume sync failed"), true, presentedByCaller);
    const runSyncSilentlyMock = vi.fn(async (): Promise<void> => {
      throw resumeSyncError;
    });
    const runSyncForWorkspaceMock = vi.fn(async (_workspace: WorkspaceSummary): Promise<void> => {});

    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot: HarnessSnapshot): void => {
            latestState = snapshot;
          }}
          refreshWorkspaceViewMock={vi.fn(async (): Promise<void> => {})}
          runSyncMock={vi.fn(async (): Promise<void> => {})}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={runSyncForWorkspaceMock}
          discardWorkspaceSyncMock={vi.fn((_workspaceId: string): void => {})}
          discardAllSyncWorkMock={createDiscardAllSyncWorkMock()}
          resetUserScopedUiStateMock={vi.fn((): void => {})}
          onActionsChange={null}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(latestState?.sessionVerificationState).toBe("verified");
      expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
    });
    await flushEffects();
    await waitForBrowserSignInMethodConsumption(1);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => {
      expect(runSyncSilentlyMock).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(resumeRetryDelayMs);
    });
    vi.useRealTimers();

    const expectedAttempts = presentedByCaller ? 1 : 2;
    await vi.waitFor(() => {
      expect(runSyncSilentlyMock).toHaveBeenCalledTimes(expectedAttempts);
    });
    await flushEffects();

    expect(fetchMock).toHaveBeenCalledTimes(3 + expectedAttempts);
    expect(latestState?.errorMessage).toBe(presentedByCaller ? "" : "Resume sync failed");
    expect(latestState?.technicalError).toBe(presentedByCaller ? null : resumeSyncError);
  });

  it("clears local data when resume confirms a different user", async () => {
    seedBrowserStorage();
    await seedIndexedDbState();
    const deleteDatabaseSpy = vi.spyOn(indexedDB, "deleteDatabase");
    const outgoingBootstrapSync = createDeferredVoidPromise();
    const syncDiscardDeferred = createDeferredVoidPromise();
    const discardAllSyncWorkMock = vi.fn(async (
      runWhileDiscarding: () => Promise<void>,
    ): Promise<void> => {
      outgoingBootstrapSync.resolve();
      await syncDiscardDeferred.promise;
      await runWhileDiscarding();
    });
    const resetUserScopedUiStateMock = vi.fn((): void => {});

    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(buildWorkspacesResponse([replacementWorkspace]))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"));
    vi.stubGlobal("fetch", fetchMock);

    const runSyncSilentlyMock = vi.fn(async (): Promise<void> => {});
    const refreshWorkspaceViewMock = vi.fn(async (_workspaceId: string): Promise<void> => {});
    const runSyncForWorkspaceMock = vi.fn<(workspace: WorkspaceSummary) => Promise<void>>()
      .mockReturnValueOnce(outgoingBootstrapSync.promise)
      .mockResolvedValue(undefined);

    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot: HarnessSnapshot): void => {
            latestState = snapshot;
          }}
          refreshWorkspaceViewMock={refreshWorkspaceViewMock}
          runSyncMock={vi.fn(async (): Promise<void> => {})}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={runSyncForWorkspaceMock}
          discardWorkspaceSyncMock={vi.fn((_workspaceId: string): void => {})}
          discardAllSyncWorkMock={discardAllSyncWorkMock}
          resetUserScopedUiStateMock={resetUserScopedUiStateMock}
          onActionsChange={null}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(latestState?.session?.userId).toBe("user-1");
      expect(latestState?.sessionVerificationState).toBe("verified");
      expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
    });
    await flushEffects();
    await waitForBrowserSignInMethodConsumption(1);

    const { teardownWait, refreshCallsBeforeCleanup } = await act(async () => {
      window.dispatchEvent(new Event("focus"));
      const teardownWait = vi.waitFor(() => {
        expect(discardAllSyncWorkMock).toHaveBeenCalledTimes(1);
      });
      // Let the outgoing sync settle before React cleans up its bootstrap effect.
      await Promise.allSettled([teardownWait]);
      return { teardownWait, refreshCallsBeforeCleanup: [...refreshWorkspaceViewMock.mock.calls] };
    });

    await teardownWait;
    expect(refreshCallsBeforeCleanup).toEqual([[seededWorkspace.workspaceId]]);
    await vi.waitFor(() => {
      expect(latestState?.session).toBeNull();
      expect(latestState?.activeWorkspace).toBeNull();
      expect(latestState?.availableWorkspaces).toEqual([]);
      expect(latestState?.sessionLoadState).toBe("loading");
      expect(latestState?.sessionVerificationState).toBe("unverified");
    });
    expect(deleteDatabaseSpy).not.toHaveBeenCalled();

    syncDiscardDeferred.resolve();
    await act(async () => {
      await syncDiscardDeferred.promise;
    });

    await vi.waitFor(() => {
      expect(latestState?.session?.userId).toBe("user-2");
      expect(latestState?.activeWorkspace?.workspaceId).toBe("workspace-2");
      expect(latestState?.sessionVerificationState).toBe("verified");
    });

    await waitForBrowserSignInMethodConsumption(2);

    expect(deleteDatabaseSpy).toHaveBeenCalledTimes(1);
    expect(discardAllSyncWorkMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteDatabaseSpy.mock.invocationCallOrder[0] ?? 0,
    );
    expect(resetUserScopedUiStateMock).toHaveBeenCalledTimes(1);
    expect(observabilityMocks.setWebObservabilityUserMock).toHaveBeenCalledWith({ id: "user-2" });
    expect(runSyncSilentlyMock).not.toHaveBeenCalled();
    expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(2);
    expect(runSyncForWorkspaceMock).toHaveBeenLastCalledWith({
      ...replacementWorkspace,
      isVisible: true,
    });
    expect(window.localStorage.getItem(WARM_START_SNAPSHOT_STORAGE_KEY)).toBeNull();
    await expect(loadCloudSettings()).resolves.toEqual(expect.objectContaining({
      linkedUserId: "user-2",
      linkedWorkspaceId: "workspace-2",
    }));
  });

  it("revalidates an account change before each visible interval sync", async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    seedBrowserStorage();
    await seedIndexedDbState();
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval"],
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: (): DocumentVisibilityState => "visible",
    });
    const deleteDatabaseSpy = vi.spyOn(indexedDB, "deleteDatabase");
    const syncDiscardDeferred = createDeferredVoidPromise();
    const replacementWorkspaceSyncStarted = createDeferredVoidPromise();
    const discardAllSyncWorkMock = vi.fn(async (
      runWhileDiscarding: () => Promise<void>,
    ): Promise<void> => {
      await syncDiscardDeferred.promise;
      await runWhileDiscarding();
    });

    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(buildWorkspacesResponse([replacementWorkspace]))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2-next"));
    vi.stubGlobal("fetch", fetchMock);

    const runSyncMock = vi.fn(async (): Promise<void> => {});
    const runSyncSilentlyMock = vi.fn(async (): Promise<void> => {});
    const runSyncForWorkspaceMock = vi.fn(async (workspace: WorkspaceSummary): Promise<void> => {
      if (workspace.workspaceId === replacementWorkspace.workspaceId) {
        replacementWorkspaceSyncStarted.resolve();
      }
    });

    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot: HarnessSnapshot): void => {
            latestState = snapshot;
          }}
          refreshWorkspaceViewMock={vi.fn(async (): Promise<void> => {})}
          runSyncMock={runSyncMock}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={runSyncForWorkspaceMock}
          discardWorkspaceSyncMock={vi.fn((_workspaceId: string): void => {})}
          discardAllSyncWorkMock={discardAllSyncWorkMock}
          resetUserScopedUiStateMock={vi.fn((): void => {})}
          onActionsChange={null}
        />,
      );
    });

    for (let attempt = 0; attempt < 10 && runSyncForWorkspaceMock.mock.calls.length === 0; attempt += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });
    }
    expect(latestState?.session?.userId).toBe("user-1");
    expect(latestState?.sessionVerificationState).toBe("verified");
    expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
    await waitForBrowserSignInMethodConsumption(1);
    runSyncForWorkspaceMock.mockClear();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    await vi.waitFor(() => {
      expect(discardAllSyncWorkMock).toHaveBeenCalledTimes(1);
    });
    expect(runSyncMock).not.toHaveBeenCalled();
    expect(runSyncSilentlyMock).not.toHaveBeenCalled();
    expect(runSyncForWorkspaceMock).not.toHaveBeenCalled();
    expect(deleteDatabaseSpy).not.toHaveBeenCalled();

    await act(async () => {
      syncDiscardDeferred.resolve();
      await Promise.resolve();
    });
    await replacementWorkspaceSyncStarted.promise;

    await waitForBrowserSignInMethodConsumption(2);

    expect(latestState?.session?.userId).toBe("user-2");
    expect(latestState?.activeWorkspace?.workspaceId).toBe("workspace-2");
    expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);

    expect(discardAllSyncWorkMock.mock.invocationCallOrder[0]).toBeLessThan(
      deleteDatabaseSpy.mock.invocationCallOrder[0] ?? 0,
    );
    expect(runSyncForWorkspaceMock).toHaveBeenCalledWith({
      ...replacementWorkspace,
      isVisible: true,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    await vi.waitFor(() => {
      expect(runSyncSilentlyMock).toHaveBeenCalledTimes(1);
    });

    expect(runSyncSilentlyMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(latestState?.session?.userId).toBe("user-2");
    expect(latestState?.session?.csrfToken).toBe("csrf-user-2-next");
  });

  it("shows an error when resume account switch bootstrap fails", async () => {
    seedBrowserStorage();
    await seedIndexedDbState();
    const discardAllSyncWorkMock = createDiscardAllSyncWorkMock();
    const resetUserScopedUiStateMock = vi.fn((): void => {});

    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildWorkspacesResponse([seededWorkspace]))
      .mockResolvedValueOnce(buildSessionResponse("workspace-1", "csrf-refresh"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(buildSessionResponseForUser("user-2", "workspace-2", "csrf-user-2"))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "Switch bootstrap failed",
      }), {
        status: 500,
        headers: {
          "Content-Type": "application/json",
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const runSyncSilentlyMock = vi.fn(async (): Promise<void> => {});
    const runSyncForWorkspaceMock = vi.fn(async (_workspace: WorkspaceSummary): Promise<void> => {});

    await act(async () => {
      root?.render(
        <TestHarness
          initialSessionLoadState="ready"
          initialSessionVerificationState="unverified"
          initialSession={seededSession}
          initialActiveWorkspace={seededWorkspace}
          initialAvailableWorkspaces={[seededWorkspace]}
          onStateChange={(snapshot: HarnessSnapshot): void => {
            latestState = snapshot;
          }}
          refreshWorkspaceViewMock={vi.fn(async (): Promise<void> => {})}
          runSyncMock={vi.fn(async (): Promise<void> => {})}
          runSyncSilentlyMock={runSyncSilentlyMock}
          runSyncForWorkspaceMock={runSyncForWorkspaceMock}
          discardWorkspaceSyncMock={vi.fn((_workspaceId: string): void => {})}
          discardAllSyncWorkMock={discardAllSyncWorkMock}
          resetUserScopedUiStateMock={resetUserScopedUiStateMock}
          onActionsChange={null}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(latestState?.session?.userId).toBe("user-1");
      expect(latestState?.sessionVerificationState).toBe("verified");
      expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
    });
    await flushEffects();
    await waitForBrowserSignInMethodConsumption(1);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await vi.waitFor(() => {
      expect(latestState?.sessionLoadState).toBe("error");
      expect(latestState?.sessionErrorMessage).toBe("Switch bootstrap failed");
    });

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(discardAllSyncWorkMock).toHaveBeenCalledTimes(1);
    expect(resetUserScopedUiStateMock).toHaveBeenCalledTimes(1);
    expect(observabilityMocks.setWebObservabilityUserMock).toHaveBeenCalledWith({ id: "user-2" });
    expect(runSyncSilentlyMock).not.toHaveBeenCalled();
    expect(runSyncForWorkspaceMock).toHaveBeenCalledTimes(1);
  });
 });
