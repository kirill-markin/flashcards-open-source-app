// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { uploadPendingAttachments } from "../../chat/attachments/chatAttachmentUploads";
import { writeBrowserGuestState } from "../../appData/session/guest/browserGuestStorage";
import {
  createNewChatSessionResponse,
  createSessionResponse,
} from "../ApiTestSupport";
import { createNewChatSession, getCurrentChatSnapshot, stopChatRun } from "../endpoints/chat";
import { createChatFileUpload } from "../endpoints/chatFileUploads";
import { ApiNetworkError } from "./errors";
import {
  allowAuthRecovery,
  bindSessionIdentitySignal,
  getSession,
  primeSessionCsrfToken,
  readBrowserGuestVerificationGeneration,
  revalidateSession,
  requestJson,
  resumeVerifiedBrowserSession,
  subscribeToBrowserGuestVerification,
} from "./transport";
import {
  createFailingJsonResponse,
  createTransportBackedChatSession,
  waitForFetchCallCount,
} from "./transportTestSupport";

describe("unsafe request session transport", () => {
  it("bootstraps session transport before the first unsafe request", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-1"));
    vi.stubGlobal("fetch", fetchMock);

    await createTransportBackedChatSession("session-1");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8080/v1/chat/new");

    const requestInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(new Headers(requestInit?.headers).get("X-CSRF-Token")).toBe("csrf-token-1");
  });

  it("reloads the session CSRF token and retries once after a stale CSRF rejection", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse({
        csrfToken: "csrf-token-1",
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "Invalid X-CSRF-Token header",
        code: "SESSION_CSRF_TOKEN_INVALID",
      }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
        },
      }))
      .mockResolvedValueOnce(createSessionResponse({
        csrfToken: "csrf-token-2",
      }))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-1"));
    vi.stubGlobal("fetch", fetchMock);

    await createTransportBackedChatSession("session-1");

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8080/v1/chat/new");
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[3]?.[0]).toBe("http://localhost:8080/v1/chat/new");

    const staleRequestInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const retriedRequestInit = fetchMock.mock.calls[3]?.[1] as RequestInit | undefined;
    expect(new Headers(staleRequestInit?.headers).get("X-CSRF-Token")).toBe("csrf-token-1");
    expect(new Headers(retriedRequestInit?.headers).get("X-CSRF-Token")).toBe("csrf-token-2");
  });

  it("keeps using the chat account after CSRF recovery loads a different session", async () => {
    const accountChanged = (): Response => Response.json({
      error: "The signed-in account changed. Reload the page.",
      code: "ACCOUNT_SCOPE_CHANGED",
    }, { status: 409 });
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse({ userId: "user-1" }))
      .mockResolvedValueOnce(Response.json({
        error: "Invalid X-CSRF-Token header",
        code: "SESSION_CSRF_TOKEN_INVALID",
      }, { status: 403 }))
      .mockResolvedValueOnce(createSessionResponse({ userId: "user-2", csrfToken: "csrf-token-2" }))
      .mockImplementationOnce(async () => accountChanged())
      .mockImplementationOnce(async () => accountChanged());
    vi.stubGlobal("fetch", fetchMock);

    const { userId: accountId } = await getSession();
    await expect(createNewChatSession("session-1", "workspace-1", "en", accountId))
      .rejects.toMatchObject({ code: "ACCOUNT_SCOPE_CHANGED" });
    await expect(getCurrentChatSnapshot("workspace-1", new AbortController().signal, accountId))
      .rejects.toMatchObject({ code: "ACCOUNT_SCOPE_CHANGED" });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost:8080/v1/me",
      "http://localhost:8080/v1/chat/new?expectedAccountId=user-1",
      "http://localhost:8080/v1/me",
      "http://localhost:8080/v1/chat/new?expectedAccountId=user-1",
      "http://localhost:8080/v1/chat?workspaceId=workspace-1&expectedAccountId=user-1",
    ]);
  });

  it("does not retry chat upload signing after CSRF recovery loads a different account", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse({ userId: "user-1", canonicalAccountId: "account-1" }))
      .mockResolvedValueOnce(Response.json({
        error: "Invalid X-CSRF-Token header",
        code: "SESSION_CSRF_TOKEN_INVALID",
      }, { status: 403 }))
      .mockResolvedValueOnce(createSessionResponse({ userId: "user-2", canonicalAccountId: "account-2" }));
    vi.stubGlobal("fetch", fetchMock);

    const session = await getSession();
    await expect(createChatFileUpload(
      { fileName: "lesson.txt", mediaType: "text/plain", sizeBytes: 10 },
      { userId: session.userId, accountId: "account-1", auth: { kind: "registered" } },
      new AbortController().signal,
    )).rejects.toMatchObject({ code: "SESSION_ACCOUNT_CHANGED" });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost:8080/v1/me",
      "http://localhost:8080/v1/chat/files/uploads?expectedAccountId=account-1&expectedAuthKind=registered",
      "http://localhost:8080/v1/me",
    ]);
  });

  it("aborts a staged PUT when /me finds a new account without a provider update", async () => {
    const uploadUrl = "https://uploads.example.test/chat-file";
    const oldAccount = { userId: "user-1", canonicalAccountId: "account-1" };
    const newAccount = { userId: "user-2", canonicalAccountId: "account-2" };
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse(oldAccount))
      .mockResolvedValueOnce(Response.json({
        uploadId: "00000000-0000-4000-8000-000000000001",
        upload: {
          method: "PUT", url: uploadUrl, headers: { "content-type": "text/plain" },
          expiresAt: "2026-03-10T00:15:00.000Z",
        },
      }))
      .mockImplementationOnce(async (_url, init) => new Promise((_resolve, reject) => {
        const signal = (init as RequestInit).signal;
        if (signal === null || signal === undefined) throw new Error("PUT has no abort signal");
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }))
      .mockResolvedValueOnce(createSessionResponse({ ...oldAccount, csrfToken: "refreshed-csrf" }))
      .mockResolvedValueOnce(createSessionResponse(newAccount));
    vi.stubGlobal("fetch", fetchMock);

    await getSession();
    const composer = new AbortController();
    const binding = bindSessionIdentitySignal(composer.signal);
    try {
      const staging = uploadPendingAttachments([
        { type: "binary", fileName: "first.txt", mediaType: "text/plain", blob: new Blob(["one"]) },
        { type: "binary", fileName: "second.txt", mediaType: "text/plain", blob: new Blob(["two"]) },
      ], { userId: oldAccount.userId, accountId: oldAccount.canonicalAccountId, auth: { kind: "registered" } },
      composer.signal, binding.signal);
      const cancelled = expect(staging).rejects.toMatchObject({ name: "AbortError" });

      await waitForFetchCallCount(fetchMock, 3);
      const putSignal = (fetchMock.mock.calls[2]?.[1] as RequestInit).signal;
      expect(putSignal?.aborted).toBe(false);
      await expect(revalidateSession()).resolves.toMatchObject({ ...oldAccount, csrfToken: "refreshed-csrf" });
      expect(putSignal?.aborted).toBe(false);
      await expect(revalidateSession()).resolves.toMatchObject(newAccount);
      await cancelled;

      expect(putSignal?.aborted).toBe(true);
      expect(composer.signal.aborted).toBe(false);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "http://localhost:8080/v1/me",
        "http://localhost:8080/v1/chat/files/uploads?expectedAccountId=account-1&expectedAuthKind=registered",
        uploadUrl,
        "http://localhost:8080/v1/me",
        "http://localhost:8080/v1/me",
      ]);
    } finally {
      composer.abort();
      binding.dispose();
    }
  });

  it("refuses to retry a guest settings write when CSRF recovery finds the same account signed in", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(Response.json({
        error: "Invalid X-CSRF-Token header",
        code: "SESSION_CSRF_TOKEN_INVALID",
      }, { status: 403 }))
      .mockResolvedValueOnce(createSessionResponse({ csrfToken: "registered-csrf" }));
    vi.stubGlobal("fetch", fetchMock);

    const registered = await getSession();
    writeBrowserGuestState({
      status: "owned",
      owner: { userId: registered.userId, workspaceId: "workspace-1", initialSeedAllowed: false, pending: null },
    });
    resumeVerifiedBrowserSession({
      ...registered,
      authTransport: "guest",
      csrfToken: "guest-csrf",
      browserGuestCapabilities: {
        isGuest: true,
        platformFundedAi: true,
        ownKeyAi: true,
        requiresAccountLinking: true,
      },
    });
    const generation = readBrowserGuestVerificationGeneration(registered.userId);
    if (generation === null) throw new Error("Test setup could not verify the guest session");

    const onVerificationChange = vi.fn();
    const unsubscribe = subscribeToBrowserGuestVerification(onVerificationChange);
    try {
      await expect(requestJson("/workspaces/workspace-1/chat-instructions", {
        method: "POST",
        body: JSON.stringify({ customInstructions: "Use short sentences." }),
      }, {
        ...allowAuthRecovery,
        expectedUserId: registered.userId,
        expectedAuth: { kind: "guest", generation },
      }, registered.userId)).rejects.toMatchObject({ name: "BrowserGuestSessionInvalidatedError" });
    } finally {
      unsubscribe();
    }

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost:8080/v1/me",
      "http://localhost:8080/v1/workspaces/workspace-1/chat-instructions?expectedAccountId=user-1&expectedAuthKind=guest",
      "http://localhost:8080/v1/me",
    ]);
    expect(readBrowserGuestVerificationGeneration(registered.userId)).toBeNull();
    expect(onVerificationChange).toHaveBeenCalledExactlyOnceWith("identity_changed");
  });

  it("retries a failed stale-CSRF response body read with the shared network budget", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation((): void => {});
    primeSessionCsrfToken("csrf-token-1");
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createFailingJsonResponse(
        new TypeError("Load failed"),
        "csrf-request-1",
        403,
      ))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-1"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createTransportBackedChatSession("session-1")).resolves.toMatchObject({
      sessionId: "session-1",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(consoleWarnSpy).toHaveBeenCalledWith("API transport retry", expect.objectContaining({
      endpoint: "POST /chat/new",
      attemptCount: 1,
      source: "response_body",
      statusCode: 403,
      requestId: "csrf-request-1",
    }));
  });

  it("does not retry a failed stale-CSRF response body read without network retry", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation((): void => {});
    primeSessionCsrfToken("csrf-token-1");
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createFailingJsonResponse(
        new TypeError("Load failed"),
        "csrf-request-no-retry",
        403,
      ));
    vi.stubGlobal("fetch", fetchMock);

    await expect(stopChatRun("session-1", "workspace-1", null)).rejects.toMatchObject({
      statusCode: 403,
      code: "API_NETWORK_ERROR",
      requestId: "csrf-request-no-retry",
      endpoint: "POST /chat/stop",
      attemptCount: 1,
      source: "response_body",
    } satisfies Partial<ApiNetworkError>);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it("uses normal auth recovery when the retry after stale CSRF returns unauthorized", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse({
        csrfToken: "csrf-token-1",
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "Invalid X-CSRF-Token header",
        code: "SESSION_CSRF_TOKEN_INVALID",
      }), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
        },
      }))
      .mockResolvedValueOnce(createSessionResponse({
        csrfToken: "csrf-token-2",
      }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(createSessionResponse({
        csrfToken: "csrf-token-3",
      }))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-1"));
    vi.stubGlobal("fetch", fetchMock);

    await createTransportBackedChatSession("session-1");

    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8080/v1/chat/new");
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[3]?.[0]).toBe("http://localhost:8080/v1/chat/new");
    expect(fetchMock.mock.calls[4]?.[0]).toBe("http://localhost:8081/api/refresh-session");
    expect(fetchMock.mock.calls[5]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[6]?.[0]).toBe("http://localhost:8080/v1/chat/new");

    const firstRequestInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    const csrfRetriedRequestInit = fetchMock.mock.calls[3]?.[1] as RequestInit | undefined;
    const authRetriedRequestInit = fetchMock.mock.calls[6]?.[1] as RequestInit | undefined;
    expect(new Headers(firstRequestInit?.headers).get("X-CSRF-Token")).toBe("csrf-token-1");
    expect(new Headers(csrfRetriedRequestInit?.headers).get("X-CSRF-Token")).toBe("csrf-token-2");
    expect(new Headers(authRetriedRequestInit?.headers).get("X-CSRF-Token")).toBe("csrf-token-3");
  });

  it("deduplicates session transport bootstrap for parallel unsafe requests", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-1"))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-2"));
    vi.stubGlobal("fetch", fetchMock);

    const [firstResponse, secondResponse] = await Promise.all([
      createTransportBackedChatSession("session-1"),
      createTransportBackedChatSession("session-2"),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.filter((call) => call[0] === "http://localhost:8080/v1/me")).toHaveLength(1);
    expect(firstResponse.sessionId).toBe("session-1");
    expect(secondResponse.sessionId).toBe("session-2");
  });

  it("recovers an expired session before the first unsafe request", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(createSessionResponse(null))
      .mockResolvedValueOnce(createNewChatSessionResponse("session-1"));
    vi.stubGlobal("fetch", fetchMock);

    await createTransportBackedChatSession("session-1");

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost:8081/api/refresh-session");
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[3]?.[0]).toBe("http://localhost:8080/v1/me");
    expect(fetchMock.mock.calls[4]?.[0]).toBe("http://localhost:8080/v1/chat/new");
  });

  it("surfaces local CSRF preconditions without mapping them to API unavailable", async () => {
    const fetchMock = vi.fn<(...args: Array<unknown>) => Promise<Response>>()
      .mockResolvedValueOnce(createSessionResponse({
        csrfToken: null,
      }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(createTransportBackedChatSession("session-1")).rejects.toThrow(
      "CSRF token is not loaded for this browser session",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
