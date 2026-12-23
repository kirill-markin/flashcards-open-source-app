import { clearTimeout as clearNodeTimeout, setTimeout as setNodeTimeout } from "node:timers";
import { act, createElement, useEffect, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJsonResponse, createNewChatSessionResponse, createSessionResponse } from "../../../api/ApiTestSupport";
import { bootstrapPullSyncState } from "../../../api/endpoints/sync";
import { listWorkspaces } from "../../../api/endpoints/workspaces";
import {
  bindSessionIdentitySignal,
  BrowserGuestSessionInvalidatedError,
  getCachedSessionCsrfToken,
  getSession,
  isBrowserGuestSessionVerified,
  pauseBrowserGuestSession,
  resetApiClientStateForTests,
  setNavigationHandlerForTests,
} from "../../../api/transport/transport";
import { createDeferredResponsePromise, createTransportBackedChatSession, createWorkspacesResponse } from "../../../api/transport/transportTestSupport";
import { parseSessionInfoResponse } from "../../../apiContracts/account";
import type { BrowserGuestProbe } from "../../../apiContracts/guestAuth";
import { AppErrorDialogProvider } from "../../../appError/AppErrorContext";
import { webAppVersion } from "../../../clientIdentity";
import { I18nProvider } from "../../../i18n";
import { clearCloudSettings, loadCloudSettings, putCloudSettings } from "../../../localDb/sync/cloudSettings";
import { GuestConversionGate } from "../../../screens/settings/account/guest/GuestConversionGate";
import type { CloudSettings } from "../../../types";
import { AppDataProvider, useAppData } from "../../context/provider";
import type { AppDataContextValue } from "../../context/types";
import { resumeRetryDelayMs } from "../lifecycle/workspaceLifecycleHelpers";
import { GuestConversionRequiredError, loadBrowserProductSession } from "./browserGuestSession";
import { browserGuestStorageKey, readBrowserGuestState, writeBrowserGuestState } from "./browserGuestStorage";

const retiredOwner: CloudSettings = {
  installationId: "installation-1",
  cloudState: "linked",
  linkedUserId: "user-1",
  linkedWorkspaceId: "workspace-1",
  linkedEmail: "user@example.com",
  onboardingCompleted: true,
  updatedAt: "2026-04-10T00:00:00.000Z",
};

const absentProbe = {
  guestSession: { status: "absent", csrfToken: null, cookieRoundTripVerified: false },
  registeredSession: { present: false, csrfToken: null },
};
const registeredProbe = {
  ...absentProbe,
  registeredSession: { present: true, csrfToken: "csrf-token-1" },
};

it("keeps the guest workspace request alive through focus during recovery and still pauses for sign-in", async () => {
  const setRealTimeout = setNodeTimeout;
  const clearRealTimeout = clearNodeTimeout;
  async function waitForFixture<Result>(pending: Promise<Result>, message: string): Promise<Result> {
    let timeoutId: ReturnType<typeof setRealTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setRealTimeout(() => reject(new Error(message)), 1500);
      });
      return await Promise.race([pending, timeout]);
    } finally {
      clearRealTimeout(timeoutId);
    }
  }

  const sessionResponse = createSessionResponse({
    profile: { email: null },
    preferences: { firstCardAdditionOnboardingCompleted: true, firstCardAdditionOnboardingResetAt: null },
  });
  const guestSession = {
    ...parseSessionInfoResponse(await sessionResponse.json(), "guest test session"),
    authTransport: "guest",
    browserGuestCapabilities: { isGuest: true, platformFundedAi: true, ownKeyAi: true, requiresAccountLinking: true },
  };
  const owner = { userId: "user-1", workspaceId: "workspace-1", initialSeedAllowed: false, pending: null };
  writeBrowserGuestState({ status: "owned", owner });
  let probe: BrowserGuestProbe = {
    ...absentProbe,
    guestSession: {
      status: "active", sessionId: "guest-session-1", userId: owner.userId, workspaceId: owner.workspaceId,
      purpose: "browser_product", platform: "web", csrfToken: guestSession.csrfToken, cookieRoundTripVerified: true,
    },
  };
  let workspaceRequest: PromiseWithResolvers<Response> | null = null;
  let workspaceRequestStarted: PromiseWithResolvers<AbortSignal | null | undefined> | null = null;
  const pull = vi.fn(() => createJsonResponse({ changes: [], nextHotChangeId: 1, hasMore: false }));
  const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    switch (path) {
      case "/v1/guest-auth/browser/session":
        return createJsonResponse(probe);
      case "/v1/me":
        return createJsonResponse(guestSession);
      case "/v1/workspaces":
        workspaceRequestStarted?.resolve(init?.signal);
        return workspaceRequest?.promise ?? createWorkspacesResponse();
      case "/v1/workspaces/workspace-1/sync/bootstrap":
        return createJsonResponse({
          mode: "pull", entries: [], bootstrapHotChangeId: 1, remoteIsEmpty: false, nextCursor: null, hasMore: false,
        });
      case "/v1/workspaces/workspace-1/sync/pull":
        return pull();
      case "/v1/workspaces/workspace-1/sync/review-history/pull":
        return createJsonResponse({ reviewEvents: [], nextReviewSequenceId: 0, hasMore: false });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const locks = vi.spyOn(window.navigator.locks, "request");
  const observeSession = vi.fn<(app: AppDataContextValue) => void>();
  const currentApp = (): AppDataContextValue => {
    const app = observeSession.mock.lastCall?.[0];
    if (app === undefined) throw new Error("The workspace lifecycle did not mount");
    return app;
  };
  function ObserveApp(): null {
    const app = useAppData();
    useEffect(() => observeSession(app), [app]);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  let restoreRetryTimer: (() => void) | undefined;
  try {
    await act(async () => root.render(createElement(I18nProvider, {
      children: createElement(AppErrorDialogProvider, {
        children: createElement(AppDataProvider, { children: createElement(ObserveApp) }),
      }),
    })));
    await vi.waitFor(() => {
      expect(currentApp().sessionErrorMessage).toBe("");
      expect(currentApp().isSessionVerified).toBe(true);
      expect(pull).toHaveBeenCalledTimes(1);
      expect(currentApp().isSyncing).toBe(false);
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const retryTimer = vi.spyOn(window, "setTimeout");
    restoreRetryTimer = () => { retryTimer.mockRestore(); };
    pull.mockReturnValueOnce(Response.json({ error: "Sync failed" }, { status: 400 }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => {
      expect(pull).toHaveBeenCalledTimes(2);
      expect(retryTimer).toHaveBeenCalledWith(expect.any(Function), resumeRetryDelayMs);
    });

    await clearCloudSettings();
    const recoveringWorkspaces = Promise.withResolvers<Response>();
    const recoveringRequestStarted = Promise.withResolvers<AbortSignal | null | undefined>();
    workspaceRequest = recoveringWorkspaces;
    workspaceRequestStarted = recoveringRequestStarted;
    await act(async () => {
      const initialization = currentApp().initialize();
      try {
        const signal = await waitForFixture(recoveringRequestStarted.promise, "Workspace request did not start");
        expect((await loadCloudSettings())?.linkedWorkspaceId).toBeNull();
        const locksBeforeFocus = locks.mock.calls.length;
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(resumeRetryDelayMs);
        await Promise.all(locks.mock.results.slice(locksBeforeFocus).map(({ value }) => value));
        expect(signal?.aborted).toBe(false);
      } finally {
        recoveringWorkspaces.resolve(createWorkspacesResponse());
        workspaceRequest = null;
        workspaceRequestStarted = null;
        await waitForFixture(initialization, "Guest initialization did not settle");
      }
    });
    await vi.waitFor(() => {
      expect(currentApp().sessionLoadState).toBe("ready");
      expect(currentApp().isSessionVerified).toBe(true);
      expect(pull).toHaveBeenCalledTimes(3);
      expect(currentApp().isSyncing).toBe(false);
    });
    expect(currentApp().sessionTechnicalError).toBeNull();
    expect(readBrowserGuestState()).toEqual({ status: "owned", owner });
    await expect(loadCloudSettings()).resolves.toMatchObject({
      cloudState: "guest", linkedUserId: owner.userId, linkedWorkspaceId: owner.workspaceId,
    });

    retryTimer.mockClear();
    pull.mockReturnValueOnce(Response.json({ error: "Sync failed" }, { status: 400 }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => {
      expect(pull).toHaveBeenCalledTimes(4);
      expect(retryTimer).toHaveBeenCalledWith(expect.any(Function), resumeRetryDelayMs);
    });
    await act(async () => currentApp().initialize());
    await vi.waitFor(() => {
      expect(pull).toHaveBeenCalledTimes(5);
      expect(currentApp().isSyncing).toBe(false);
    });
    await act(async () => window.dispatchEvent(new Event("focus")));
    await vi.waitFor(() => {
      expect(pull).toHaveBeenCalledTimes(6);
      expect(currentApp().isSyncing).toBe(false);
    });
    await act(async () => vi.advanceTimersByTimeAsync(resumeRetryDelayMs));
    restoreRetryTimer();
    restoreRetryTimer = undefined;
    vi.useRealTimers();

    const outgoingWorkspaces = Promise.withResolvers<Response>();
    const outgoingRequestStarted = Promise.withResolvers<AbortSignal | null | undefined>();
    workspaceRequest = outgoingWorkspaces;
    workspaceRequestStarted = outgoingRequestStarted;
    const outgoing = listWorkspaces();
    const rejected = expect(outgoing).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
    try {
      const signal = await waitForFixture(outgoingRequestStarted.promise, "Outgoing workspace request did not start");
      expect(signal?.aborted).toBe(false);
      probe = { ...probe, registeredSession: registeredProbe.registeredSession };
      await act(async () => window.dispatchEvent(new Event("focus")));
      await vi.waitFor(() => expect(currentApp().sessionLoadState).toBe("guest_conversion"));
      expect(signal?.aborted).toBe(true);
      expect(isBrowserGuestSessionVerified(owner.userId, owner.workspaceId)).toBe(false);
      await act(async () => currentApp().initialize());
    } finally {
      outgoingWorkspaces.resolve(createWorkspacesResponse());
      await rejected;
    }
    expect(pull).toHaveBeenCalledTimes(6);
  } finally {
    restoreRetryTimer?.();
    vi.useRealTimers();
    locks.mockRestore();
    await act(async () => root.unmount());
    window.localStorage.clear();
  }
});

beforeEach(() => {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request<Result>(_name: string, _options: LockOptions, action: () => Promise<Result>): Promise<Result> {
        return action();
      },
    },
  });
});

afterEach(async () => {
  document.cookie = "logged_in=; Max-Age=0; Path=/";
  window.localStorage.removeItem(browserGuestStorageKey);
  resetApiClientStateForTests();
  vi.unstubAllGlobals();
  await clearCloudSettings();
});

describe("registered bootstrap in a paused browser tab", () => {
  it.each(["initial probe", "refreshed probe"])("resumes after verification on the %s", async (probeStage) => {
    const fetchMock = vi.fn<typeof fetch>();
    const expectedRequests: Array<ReadonlyArray<string>> = [];
    if (probeStage === "refreshed probe") {
      await putCloudSettings(retiredOwner);
      document.cookie = "logged_in=1; Path=/";
      fetchMock
        .mockResolvedValueOnce(createJsonResponse(absentProbe))
        .mockResolvedValueOnce(new Response(null, { status: 200 }));
      expectedRequests.push(
        ["http://localhost:8080/v1/guest-auth/browser/session", "GET", "include"],
        ["http://localhost:8081/api/refresh-session", "POST", "include"],
      );
    }

    fetchMock
      .mockResolvedValueOnce(createJsonResponse(registeredProbe))
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(createNewChatSessionResponse("chat-1"));
    vi.stubGlobal("fetch", fetchMock);
    pauseBrowserGuestSession();

    await expect(getSession()).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
    await expect(createTransportBackedChatSession("chat-1")).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
    expect(fetchMock).not.toHaveBeenCalled();

    await expect(loadBrowserProductSession()).resolves.toMatchObject({ userId: "user-1", authTransport: "session" });
    await expect(createTransportBackedChatSession("chat-1")).resolves.toMatchObject({ sessionId: "chat-1" });

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method, init?.credentials])).toEqual([
      ...expectedRequests,
      ["http://localhost:8080/v1/guest-auth/browser/session", "GET", "include"],
      ["http://localhost:8080/v1/me", "GET", "include"],
      ["http://localhost:8080/v1/chat/new", "POST", "include"],
    ]);
    expect(new Headers(fetchMock.mock.lastCall?.[1]?.headers).get("X-CSRF-Token")).toBe("csrf-token-1");
  });

  it("opens cached read-only recovery for an IndexedDB guest owner after credential refresh", async () => {
    const guestSettings: CloudSettings = {
      ...retiredOwner,
      cloudState: "guest",
      linkedUserId: "guest-1",
      linkedWorkspaceId: "guest-workspace",
      linkedEmail: null,
    };
    await putCloudSettings(guestSettings);
    expect(readBrowserGuestState()).toBeNull();
    document.cookie = "logged_in=1; Path=/";
    const firstProbe = createDeferredResponsePromise();
    const fetchMock = vi.fn<typeof fetch>()
      .mockReturnValueOnce(firstProbe.promise)
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(createJsonResponse(registeredProbe));
    vi.stubGlobal("fetch", fetchMock);

    const observeSession = vi.fn<(app: AppDataContextValue) => void>();
    function RecoveryGate(): ReactElement {
      const app = useAppData();
      useEffect(() => observeSession(app), [app]);
      return createElement(GuestConversionGate, { returnUrl: window.location.href, children: null });
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(async () => {
        root.render(createElement(I18nProvider, {
          children: createElement(AppErrorDialogProvider, {
            children: createElement(AppDataProvider, { children: createElement(RecoveryGate) }),
          }),
        }));
      });
      const app = observeSession.mock.lastCall?.[0];
      if (app === undefined) throw new Error("The workspace lifecycle did not mount");
      await act(async () => {
        const initializing = app.initialize();
        firstProbe.resolve(createJsonResponse(absentProbe));
        await initializing;
      });
      expect(observeSession.mock.calls.map(([snapshot]) => snapshot.sessionLoadState)).not.toContain("guest_conversion");
      expect(container.querySelector("[data-testid='guest-cache-recovery']")).not.toBeNull();
      const error = observeSession.mock.lastCall?.[0].sessionTechnicalError;
      expect(error).toMatchObject({
        message: "Browser credential is missing while local ownership exists. Local data has been preserved; restore the original session.",
      });
      expect(error).not.toBeInstanceOf(GuestConversionRequiredError);
      expect(readBrowserGuestState()).toBeNull();
      await act(async () => {
        await expect(loadCloudSettings()).resolves.toEqual(guestSettings);
        await expect(getSession()).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
        await expect(createTransportBackedChatSession("chat-1")).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
      });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "http://localhost:8080/v1/guest-auth/browser/session",
        "http://localhost:8081/api/refresh-session",
        "http://localhost:8080/v1/guest-auth/browser/session",
      ]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  function saveCompletedConversion(): void {
    writeBrowserGuestState({
      status: "owned",
      owner: {
        userId: "guest-1",
        workspaceId: "guest-workspace",
        initialSeedAllowed: false,
        pending: {
          phase: "completed",
          sourceUserId: "guest-1",
          sourceWorkspaceId: "guest-workspace",
          guestWorkspaceSyncedAndOutboxDrained: true,
          destinationUserId: "user-1",
          selection: { type: "existing", workspaceId: "workspace-1" },
          selectionRequired: false,
          result: { workspace: {
            workspaceId: "workspace-1",
            name: "Default",
            createdAt: "2026-04-10T00:00:00.000Z",
            isSelected: true,
            isVisible: true,
          } },
        },
      },
    });
  }

  it.each(["same account", "changed canonical account", "failed verification", "stale workspace"])(
    "rechecks the completed conversion during destination bootstrap with %s", async (scenario) => {
      saveCompletedConversion();
      await putCloudSettings(retiredOwner);
      const account = { userId: "canonical", canonicalAccountId: "canonical", linkedAccountIds: ["user-1", "canonical"] };
      const refreshed = scenario === "changed canonical account"
        ? { userId: "other", canonicalAccountId: "other", linkedAccountIds: ["user-1", "other"] } : account;
      const probe = createJsonResponse({
        ...registeredProbe,
        guestSession: {
          status: "pending_upgrade", sessionId: "source", userId: "guest-1", workspaceId: null,
          purpose: null, platform: null, replayOnly: true, cookieRoundTripVerified: true, csrfToken: "guest",
        },
      });
      const bootstrap = createDeferredResponsePromise();
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(probe.clone())
        .mockResolvedValueOnce(createSessionResponse(account))
        .mockReturnValueOnce(bootstrap.promise)
        .mockResolvedValueOnce(probe)
        .mockResolvedValueOnce(scenario === "failed verification" ? createSessionResponse({ authTransport: "bearer" })
          : createSessionResponse({ ...refreshed, csrfToken: "renewed" }));
      vi.stubGlobal("fetch", fetchMock);
      const session = await loadBrowserProductSession();
      expect(session.userId).toBe("user-1");
      const identity = bindSessionIdentitySignal(new AbortController().signal);
      const download = bootstrapPullSyncState("workspace-1", retiredOwner.installationId, "web", webAppVersion,
        null, 100, false, identity.signal, session.userId).finally(identity.dispose);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      const signal = fetchMock.mock.calls[2][1]?.signal;
      expect(signal?.aborted).toBe(false);

      if (scenario === "stale workspace") await putCloudSettings({ ...retiredOwner, linkedWorkspaceId: "workspace-2" });
      if (scenario === "failed verification") {
        await expect(loadBrowserProductSession()).rejects.toThrow("The browser session did not verify as a signed-in account.");
        expect(getCachedSessionCsrfToken()).toBeNull();
      } else {
        await expect(loadBrowserProductSession()).resolves.toMatchObject({ userId: "user-1", csrfToken: "renewed" });
      }
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        "/v1/guest-auth/browser/session", "/v1/me", "/v1/workspaces/workspace-1/sync/bootstrap",
        "/v1/guest-auth/browser/session", "/v1/me",
      ]);
      bootstrap.resolve(createJsonResponse({
        mode: "pull", entries: [], bootstrapHotChangeId: 1, remoteIsEmpty: false, nextCursor: null, hasMore: false,
      }));
      if (scenario === "same account") {
        await expect(download).resolves.toMatchObject({ bootstrapHotChangeId: 1 });
        expect(signal?.aborted).toBe(false);
      } else {
        await expect(download).rejects.toMatchObject({
          name: scenario === "changed canonical account" ? "AbortError" : "BrowserGuestSessionInvalidatedError",
        });
        expect(signal?.aborted).toBe(true);
      }
    },
  );

  it.each([
    {
      overrides: { userId: "other-user", authTransport: "session" } as const,
      error: "The signed-in account differs from the completed conversion destination.",
    },
    {
      overrides: { userId: "user-1", authTransport: "bearer" } as const,
      error: "The browser session did not verify as a signed-in account.",
    },
  ])("keeps a completed conversion paused when verification refuses $overrides.authTransport for $overrides.userId", async ({ overrides, error }) => {
    saveCompletedConversion();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(createJsonResponse(registeredProbe))
      .mockResolvedValueOnce(createSessionResponse(overrides));
    vi.stubGlobal("fetch", fetchMock);
    const navigate = vi.fn();
    setNavigationHandlerForTests(navigate);

    await expect(loadBrowserProductSession()).rejects.toThrow(error);
    expect(getCachedSessionCsrfToken()).toBeNull();
    await expect(getSession()).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
    await expect(createTransportBackedChatSession("chat-1")).rejects.toBeInstanceOf(BrowserGuestSessionInvalidatedError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(navigate).not.toHaveBeenCalled();
  });
});
