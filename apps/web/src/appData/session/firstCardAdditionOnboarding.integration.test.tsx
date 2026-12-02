// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createSessionResponse } from "../../api/ApiTestSupport";
import { getSession, resetApiClientStateForTests, revalidateSession } from "../../api/transport/transport";
import { clearWebSyncCache } from "../../localDb/cache";
import { rememberCardAdditionReset } from "../../localDb/sync/cardAdditionOnboarding";
import { putCloudSettings } from "../../localDb/sync/cloudSettings";
import { createCardLocally } from "../sync/local/syncLocalMutations";
import type { SessionInfo } from "../../types";
import {
  beginAccountPreferenceRead,
  mergeRefreshedSessionPreferences,
} from "./accentColorWrite";
import { useFirstCardAdditionOnboarding } from "./firstCardAdditionOnboarding";

it("keeps a confirmed addition pending across a failed read and remount, scoped to its owner", async () => {
  const view = document.createElement("div");
  let root = createRoot(view);
  const signal = new AbortController().signal;
  const ownerA = { userId: "user-a", installationId: "installation-1" };
  const ownerB = { ...ownerA, userId: "user-b" };
  const pendingA = Promise.withResolvers<Response>();
  const fetchMock = vi.fn<() => Promise<Response>>()
    .mockResolvedValueOnce(createSessionResponse({ userId: ownerA.userId, preferences: {
      firstCardAdditionOnboardingCompleted: false,
    } }))
    .mockReturnValueOnce(pendingA.promise)
    .mockResolvedValueOnce(createSessionResponse({ userId: ownerB.userId, preferences: {
      firstCardAdditionOnboardingCompleted: false,
    } }))
    .mockResolvedValueOnce(createSessionResponse({ userId: ownerA.userId, preferences: {
      firstCardAdditionOnboardingCompleted: true,
    } }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let reconcile: ReturnType<typeof useFirstCardAdditionOnboarding>["reconcileRemoteAddition"] | null = null;
  let onSync: ReturnType<typeof useFirstCardAdditionOnboarding>["onSyncSettled"] | null = null;

  function Probe({ initial }: Readonly<{ initial: SessionInfo }>) {
    const [session, setSession] = useState(initial);
    const guide = useFirstCardAdditionOnboarding({
      session,
      owner: { userId: session.userId, installationId: ownerA.installationId },
      verifiedAndReady: true,
      cachedLegacyOwner: false,
      localReadVersion: 0,
      signal,
      unavailableMessage: "Unavailable",
      applyPreferences: (userId, preferences, canApply) => setSession((current) => current.userId !== userId || canApply?.() === false ? current : {
        ...current, preferences: { ...current.preferences, ...preferences },
      }),
    });
    reconcile = guide.reconcileRemoteAddition;
    onSync = guide.onSyncSettled;
    return <output>{String(guide.completed)}:{String(session.preferences.firstReviewOnboardingCompleted)}</output>;
  }

  async function expectGuide(text: string): Promise<void> {
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(view.textContent).toBe(text);
    });
  }

  try {
    const a = await getSession();
    await act(async () => root.render(<Probe key={a.userId} initial={a} />));
    await expectGuide("false:true");
    await act(async () => reconcile?.(ownerA));
    await expectGuide("null:true");
    pendingA.resolve(new Response(null, { status: 403 }));
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    await expectGuide("null:true");

    const b = await getSession();
    await act(async () => root.render(<Probe key={b.userId} initial={b} />));
    await expectGuide("false:true");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await act(async () => root.unmount());
    root = createRoot(view);
    await act(async () => root.render(<Probe key={a.userId} initial={a} />));
    await expectGuide("null:true");
    await act(async () => onSync?.(ownerA, signal, []));
    await expectGuide("true:true");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  } finally {
    await act(async () => root.unmount());
    window.localStorage.clear();
    await clearWebSyncCache();
    resetApiClientStateForTests();
    log.mockRestore();
    visibility.mockRestore();
    vi.unstubAllGlobals();
  }
});

const owner = { userId: "user-1", installationId: "installation-1" };
const markerKey = `flashcards-first-card-addition-reconcile:${JSON.stringify([owner.userId, owner.installationId])}`;

function accountResponse(completed: boolean, resetAt: string | null | undefined): Response {
  return createSessionResponse({ preferences: {
    firstCardAdditionOnboardingCompleted: completed,
    firstCardAdditionOnboardingResetAt: resetAt,
  } });
}

type GuideTab = Readonly<{
  view: HTMLDivElement;
  guide: () => ReturnType<typeof useFirstCardAdditionOnboarding>;
  refreshSession: () => Promise<void>;
}>;

type ArrangeGuide = Readonly<{
  addTab: (tabSignal?: AbortSignal) => Promise<GuideTab>;
  showTabs: () => void;
  enqueueRead: () => PromiseWithResolvers<Response>;
  signal: AbortSignal;
  requests: () => ReadonlyArray<Readonly<[RequestInfo | URL, RequestInit?]>>;
}>;

async function runGuideScenario(run: (scenario: ArrangeGuide) => Promise<void>): Promise<void> {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(accountResponse(false, undefined));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const roots: Array<ReturnType<typeof createRoot>> = [];
  const signal = new AbortController().signal;
  try {
    const initial = await getSession();
    async function addTab(tabSignal?: AbortSignal): Promise<GuideTab> {
      const view = document.createElement("div");
      const root = createRoot(view);
      roots.push(root);
      let actions: Omit<GuideTab, "view"> | null = null;
      function Probe() {
        const [session, setSession] = useState(initial);
        const guide = useFirstCardAdditionOnboarding({
          session, owner, signal: tabSignal ?? signal, verifiedAndReady: true, cachedLegacyOwner: false,
          localReadVersion: 0, unavailableMessage: "Unavailable",
          applyPreferences: (userId, preferences, canApply) => setSession((current) =>
            current.userId !== userId || canApply?.() === false ? current : {
              ...current, preferences: { ...current.preferences, ...preferences },
            }),
        });
        actions = { guide: () => guide, refreshSession: async () => {
          const read = beginAccountPreferenceRead();
          const finish = guide.beginPreferenceRead(owner);
          let fresh: SessionInfo | null = null;
          try {
            const result = await revalidateSession();
            fresh = result;
            setSession((previous) => mergeRefreshedSessionPreferences(previous, result, read));
          } finally {
            finish(fresh);
          }
        } };
        return <output>{String(guide.completed)}</output>;
      }
      await act(async () => root.render(<Probe />));
      await expectGuide(view, "false");
      function readActions(): Omit<GuideTab, "view"> {
        if (actions === null) throw new Error("Guide probe did not render");
        return actions;
      }
      return { view, guide: () => readActions().guide(), refreshSession: () => readActions().refreshSession() };
    }
    function enqueueRead(): PromiseWithResolvers<Response> {
      const response = Promise.withResolvers<Response>();
      fetchMock.mockReturnValueOnce(response.promise);
      return response;
    }
    await run({ addTab, enqueueRead, signal, requests: () => fetchMock.mock.calls,
      showTabs: () => { visibility.mockReturnValue("visible"); } });
  } finally {
    await act(async () => { for (const root of roots) root.unmount(); });
    window.localStorage.clear();
    await clearWebSyncCache();
    resetApiClientStateForTests();
    visibility.mockRestore();
    vi.unstubAllGlobals();
  }
}

async function expectGuide(view: HTMLDivElement, value: string): Promise<void> {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(view.textContent).toBe(value);
  });
}

it.each([true, false])("adopts authoritative %s after a peer has acknowledged the same marker", async (laterCompleted) => {
  await runGuideScenario(async ({ addTab, enqueueRead, signal }) => {
    const fast = await addTab();
    const slow = await addTab();
    const first = enqueueRead();
    const later = enqueueRead();
    await act(async () => fast.guide().reconcileRemoteAddition(owner));
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: markerKey }));
      slow.guide().onSyncSettled(owner, signal, []);
    });
    const marker = window.localStorage.getItem(markerKey);
    expect(marker).not.toBeNull();
    expect(slow.view.textContent).toBe("null");

    await act(async () => first.resolve(accountResponse(!laterCompleted, null)));
    expect(window.localStorage.getItem(`${markerKey}:ack`)).toBe(marker);
    await expectGuide(fast.view, String(!laterCompleted));
    await act(async () => later.resolve(accountResponse(laterCompleted, laterCompleted ? null : "2026-03-10T09:00:00.000123Z")));
    await expectGuide(slow.view, String(laterCompleted));
  });
});

it("rejects a response older than a newly acknowledged addition", async () => {
  await runGuideScenario(async ({ addTab, showTabs, enqueueRead, requests }) => {
    const tab = await addTab();
    const old = enqueueRead();
    const newMarkerRead = enqueueRead();
    await act(async () => tab.guide().reconcileRemoteAddition(owner));
    await act(async () => {
      window.localStorage.setItem(markerKey, "new-remote-addition");
      window.localStorage.setItem(`${markerKey}:ack`, "new-remote-addition");
      showTabs();
      window.dispatchEvent(new StorageEvent("storage", { key: markerKey }));
      old.resolve(accountResponse(true, null));
    });
    expect(requests()).toHaveLength(3);
    expect(tab.view.textContent).toBe("null");
    await act(async () => newMarkerRead.resolve(accountResponse(false, null)));
    await expectGuide(tab.view, "false");
  });
});

it.each(["broad", "narrow"])("fences an old %s read after a peer reset", async (kind) => {
  await runGuideScenario(async ({ addTab, enqueueRead, requests, signal }) => {
    const tab = await addTab();
    const old = enqueueRead();
    const fresh = enqueueRead();
    let broad: Promise<void> | null = null;
    await act(async () => {
      if (kind === "broad") broad = tab.refreshSession();
      else tab.guide().onSyncSettled(owner, signal, []);
    });
    await act(async () => {
      window.localStorage.setItem(`${markerKey}:settings`, "peer-reset");
      window.dispatchEvent(new StorageEvent("storage", { key: `${markerKey}:settings` }));
      old.resolve(accountResponse(true, null));
      await broad;
    });
    await vi.waitFor(() => expect(requests()).toHaveLength(3));
    expect(tab.view.textContent).toBe("null");
    await act(async () => fresh.resolve(accountResponse(false, "2026-03-10T09:00:00.000123Z")));
    await expectGuide(tab.view, "false");
  });
});

it.each(["broad", "narrow"])("rereads once when an overlapping %s read returns a conflicting result", async (older) => {
  await runGuideScenario(async ({ addTab, enqueueRead, requests, signal }) => {
    const tab = await addTab();
    const stale = enqueueRead();
    const current = enqueueRead();
    const retried = older === "narrow" ? enqueueRead() : null;
    const verification = enqueueRead();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let broad: Promise<void> | null = null;
      function startBroad(): void { broad = tab.refreshSession(); }
      function startNarrow(): void { tab.guide().onSyncSettled(owner, signal, []); }
      await act(async () => { if (older === "broad") startBroad(); else startNarrow(); });
      await act(async () => { if (older === "broad") startNarrow(); else startBroad(); });
      await act(async () => current.resolve(accountResponse(older === "broad", null)));
      if (retried === null) {
        await act(async () => {
          stale.resolve(accountResponse(false, null));
          await broad;
        });
      } else {
        await act(async () => {
          await broad;
          stale.reject(new TypeError("Failed to fetch"));
        });
        await vi.waitFor(() => expect(requests()).toHaveLength(4));
        expect(warning).toHaveBeenCalledOnce();
        await act(async () => retried.resolve(accountResponse(true, null)));
      }
      const accountReadCount = retried === null ? 3 : 4;
      await vi.waitFor(() => expect(requests()).toHaveLength(accountReadCount + 1));
      expect(requests().slice(1).every(([url, init]) => String(url).endsWith("/me") && init?.method === "GET")).toBe(true);
      await act(async () => verification.resolve(accountResponse(older === "narrow", null)));
      await expectGuide(tab.view, older === "narrow" ? "true" : "false");
      expect(requests()).toHaveLength(accountReadCount + 1);
      expect(window.localStorage.getItem(markerKey)).toBeNull();
    } finally {
      warning.mockRestore();
    }
  });
});

it.each(["verification", "lifecycle"])("keeps the lifecycle result in a verification batch when the %s read finishes first", async (first) => {
  await runGuideScenario(async ({ addTab, enqueueRead, requests, signal }) => {
    const tab = await addTab();
    const narrow = enqueueRead();
    const broad = enqueueRead();
    const verification = enqueueRead();
    const overlapping = enqueueRead();
    const resolved = enqueueRead();
    const cutoff = "2026-03-10T09:00:00.001001Z";
    let read: Promise<void> | null = null;
    await act(async () => tab.guide().onSyncSettled(owner, signal, []));
    await act(async () => { read = tab.refreshSession(); });
    await act(async () => {
      narrow.resolve(accountResponse(true, null));
      broad.resolve(accountResponse(false, null));
      await read;
    });
    expect(requests()).toHaveLength(4);
    await act(async () => { read = tab.refreshSession(); });
    async function finishVerification(): Promise<void> {
      await act(async () => verification.resolve(accountResponse(true, null)));
    }
    async function finishLifecycle(): Promise<void> {
      await act(async () => {
        overlapping.resolve(accountResponse(false, cutoff));
        await read;
      });
    }
    if (first === "verification") {
      await finishVerification();
      expect(requests()).toHaveLength(5);
      await finishLifecycle();
    } else {
      await finishLifecycle();
      expect(requests()).toHaveLength(5);
      await finishVerification();
    }
    expect(requests()).toHaveLength(6);
    await act(async () => resolved.resolve(accountResponse(false, cutoff)));
    await expectGuide(tab.view, "false");
    expect(requests()).toHaveLength(6);
  });
});

it("keeps an explicit reset when overlapping broad and narrow reads later return true", async () => {
  await runGuideScenario(async ({ addTab, enqueueRead, signal }) => {
    await putCloudSettings({
      installationId: owner.installationId, cloudState: "linked", linkedUserId: owner.userId,
      linkedWorkspaceId: "workspace-1", linkedEmail: null, onboardingCompleted: true, updatedAt: new Date().toISOString(),
    });
    const tab = await addTab();
    const narrow = enqueueRead();
    const broad = enqueueRead();
    const patch = enqueueRead();
    const afterPatch = enqueueRead();
    await act(async () => tab.guide().onSyncSettled(owner, signal, []));
    let broaderRead: Promise<void> | null = null;
    await act(async () => { broaderRead = tab.refreshSession(); });
    await act(async () => {
      patch.resolve(accountResponse(false, null));
      await tab.guide().setCompleted(false);
    });
    await act(async () => {
      broad.resolve(accountResponse(true, null));
      narrow.resolve(accountResponse(true, null));
      await broaderRead;
    });
    await expectGuide(tab.view, "false");
    await act(async () => afterPatch.resolve(accountResponse(false, null)));
  });
});

async function createPendingCard(createdAt: string, signal: AbortSignal): Promise<void> {
  await putCloudSettings({
    installationId: owner.installationId, cloudState: "linked", linkedUserId: owner.userId,
    linkedWorkspaceId: "workspace-1", linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
  });
  await createCardLocally({
    workspaceId: "workspace-1", userId: owner.userId, clientUpdatedAt: createdAt,
    input: { frontText: "Question", backText: "Answer", tags: [] },
  }, { hasFailed: () => false, isFailed: false, markFailed: () => "not_recovery", signal, throwIfFailed: () => {} });
}

it.each([true, false])("reconciles an accepted reset after its PATCH response is lost when the immediate GET sees the commit: %s", async (seesCommit) => {
  await runGuideScenario(async ({ addTab, enqueueRead, requests, signal }) => {
    // The creation looks newer than this browser's clock, but is older than the server's reset by one microsecond.
    const createdAt = "2026-03-10T09:00:00.001000Z";
    const resetAt = "2026-03-10T09:00:00.001001Z";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-10T08:59:00Z"));
    try {
      const tab = await addTab();
      await createPendingCard(createdAt, signal);
      const initialRead = enqueueRead();
      let refresh: Promise<void> | null = null;
      await act(async () => { refresh = tab.refreshSession(); });
      await act(async () => {
        initialRead.resolve(accountResponse(false, null));
        await refresh;
      });
      await expectGuide(tab.view, "true");

      const old = enqueueRead();
      const patch = enqueueRead();
      const recovered = enqueueRead();
      await act(async () => { refresh = tab.refreshSession(); });
      let failure: Promise<unknown> | null = null;
      await act(async () => {
        failure = tab.guide().setCompleted(false).catch((error: unknown) => error);
      });
      await vi.waitFor(() => expect(requests().at(-1)?.[1]?.method).toBe("PATCH"));
      await act(async () => {
        patch.reject(new TypeError("Failed to fetch"));
        expect(await failure).toBeInstanceOf(Error);
      });
      expect(tab.view.textContent).toBe("null");
      await act(async () => {
        old.resolve(accountResponse(true, null));
        await refresh;
      });
      expect(tab.view.textContent).toBe("null");
      await act(async () => recovered.resolve(accountResponse(false, seesCommit ? resetAt : null)));
      if (!seesCommit) {
        expect(tab.view.textContent).toBe("null");
        const lifecycle = enqueueRead();
        await act(async () => { refresh = tab.refreshSession(); });
        await act(async () => {
          lifecycle.resolve(accountResponse(false, resetAt));
          await refresh;
        });
      }
      await expectGuide(tab.view, "false");

      const ackRead = enqueueRead();
      const marker = window.localStorage.getItem(markerKey);
      await act(async () => tab.guide().onSyncSettled(owner, signal, [createdAt, resetAt]));
      expect(window.localStorage.getItem(markerKey)).toBe(marker);
      expect(tab.view.textContent).toBe("false");
      await act(async () => ackRead.resolve(accountResponse(false, resetAt)));
      await expectGuide(tab.view, "false");
      expect(requests().filter(([, init]) => init?.method === "PATCH").map(([, init]) => JSON.parse(String(init?.body)))).toEqual(
        [{ firstCardAdditionOnboardingCompleted: false }],
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

it("keeps lifecycle rechecks eligible after a peer observes a canceled Settings write in flight", async () => {
  await runGuideScenario(async ({ addTab, enqueueRead, requests, signal }) => {
    const controller = new AbortController();
    const writer = await addTab(controller.signal);
    const peer = await addTab();
    await createPendingCard("2026-03-10T09:00:00.001000Z", signal);
    const patch = enqueueRead();
    let saving: Promise<void> | null = null;
    await act(async () => { saving = writer.guide().setCompleted(false); });
    await vi.waitFor(() => expect(requests().at(-1)?.[1]?.method).toBe("PATCH"));

    async function readPeer(resetAt: string | null): Promise<void> {
      const response = enqueueRead();
      await act(async () => {
        const read = peer.refreshSession();
        response.resolve(accountResponse(false, resetAt));
        await read;
      });
    }
    const settingsKey = `${markerKey}:settings`;
    await act(async () => window.dispatchEvent(new StorageEvent("storage", { key: settingsKey })));
    expect(peer.view.textContent).toBe("null");
    await readPeer(null);
    await expectGuide(peer.view, "true");
    expect(window.localStorage.getItem(settingsKey)).toMatch(/^pending:/);

    await act(async () => {
      controller.abort();
      patch.reject(controller.signal.reason);
      await saving;
      window.dispatchEvent(new StorageEvent("storage", { key: settingsKey }));
    });
    expect(window.localStorage.getItem(settingsKey)).toMatch(/^ambiguous:/);
    expect(peer.view.textContent).toBe("null");
    await readPeer("2026-03-10T09:00:00.001001Z");
    await expectGuide(peer.view, "false");
    expect(requests().filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
  });
});

it("uses the cutoff from a full session read for pending additions and exact ACKs from this owner", async () => {
  await runGuideScenario(async ({ addTab, enqueueRead, signal }) => {
    const tab = await addTab();
    const createdAt = "2026-03-10T09:00:00.001001Z";
    await createPendingCard(createdAt, signal);
    let refresh: Promise<void> | null = null;
    const before = enqueueRead();
    await act(async () => { refresh = tab.refreshSession(); });
    await act(async () => {
      before.resolve(accountResponse(false, "2026-03-10T09:00:00.001000Z"));
      await refresh;
    });
    await expectGuide(tab.view, "true");
    const reset = enqueueRead();
    await act(async () => { refresh = tab.refreshSession(); });
    await act(async () => {
      reset.resolve(accountResponse(false, createdAt));
      await refresh;
    });
    await expectGuide(tab.view, "false");
    const legacy = enqueueRead();
    await act(async () => { refresh = tab.refreshSession(); });
    await act(async () => {
      legacy.resolve(accountResponse(false, undefined));
      await refresh;
    });
    await expectGuide(tab.view, "false");
    const acknowledgement = enqueueRead();
    await act(async () => tab.guide().onSyncSettled(owner, signal, [createdAt]));
    expect(window.localStorage.getItem(markerKey)).toBeNull();
    await act(async () => acknowledgement.resolve(accountResponse(false, createdAt)));
    await expectGuide(tab.view, "false");

    await rememberCardAdditionReset(owner, "2026-03-10T09:00:01.000Z");
    const withoutReset = enqueueRead();
    await act(async () => { refresh = tab.refreshSession(); });
    await act(async () => {
      withoutReset.resolve(accountResponse(false, null));
      await refresh;
    });
    await expectGuide(tab.view, "true");
    const eligible = enqueueRead();
    await act(async () => tab.guide().onSyncSettled(owner, signal, [createdAt]));
    expect(window.localStorage.getItem(markerKey)).not.toBeNull();
    await act(async () => eligible.resolve(accountResponse(true, null)));
    await expectGuide(tab.view, "true");
  });
});
