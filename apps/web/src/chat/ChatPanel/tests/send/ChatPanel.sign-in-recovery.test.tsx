// @vitest-environment jsdom
import { locks } from "node:worker_threads";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiErrorMock, createChatSessionIdConflictError, createChatSnapshot, createNewChatSessionMock,
  getCurrentChatSnapshotMock, loadAiUsageMock, prepareAttachmentMock,
  queryChatComposerInput, queryChatMicrophoneButton, readStoredDraftInputText,
  setTextareaValue, setupChatPanelTest, startChatRunMock, useAppDataMock,
} from "../support/ChatPanelTestSupport";
import { createSessionResponse } from "../../../../api/ApiTestSupport";
import * as stripeApi from "../../../../api/endpoints/stripeBilling";
import { resetApiClientStateForTests, resumeVerifiedBrowserSession } from "../../../../api/transport/transport";
import { parseSessionInfoResponse } from "../../../../apiContracts/account";
import { beginGuestSignIn } from "../../../../appData/session/guest/browserGuestConversion";
import {
  browserGuestLockName, readPendingGuestConversion, runWithGuestChatDraftCheck, startGuestChatDictation,
  writeBrowserGuestState, type PendingGuestConversion,
} from "../../../../appData/session/guest/browserGuestStorage";
import { I18nProvider, translateMessage } from "../../../../i18n";
import { OfferSignIn, StripeGuestDraft } from "../../../../premium/StripeBillingFeedback";
import { StripeBillingContext, useAccountStripeBilling, type StripeBilling } from "../../../../premium/useStripeBilling";
import { withStripeCheckoutLock } from "../../../../premium/stripeIntent";
import * as stylePreview from "../../../../premium/stylePreview";
import { GuestSignIn } from "../../../../screens/settings/account/guest/GuestSignIn";
import type { BinaryPendingAttachment } from "../../../attachments/FileAttachment";
import { useChatDraft } from "../../../composer/drafts/ChatDraftContext";
import {
  createUpdatedChatDraft, loadChatDraftWorkspaceState, readGuestDraftsForSignIn, retireCheckoutChatDraftSource,
  storeChatDraftWorkspaceState, unmarkedGuestDraftId, type StoredChatDraft,
} from "../../../composer/drafts/chatDraftStorage";
import {
  clearCatalogChatHandoff, holdCatalogChatDuringGuestSignIn,
  prepareCatalogChatGuestSignIn, readCatalogChatGuestSignInUserId,
} from "../../../handoff/catalogChatHandoff";
import { storeChatSessionWarmStartSnapshot, withChatSessionWarmStartLock } from "../../../sessionController/lifecycle/warmStart";
import { ChatPanel } from "../../ChatPanel";

const {
  flushAsync, getContainer, hideChatPanel, renderChatPanelShell, renderChatPanel, selectAttachmentFiles, unmountChatPanel,
} = setupChatPanelTest();
const owner = { userId: "user-1", workspaceId: "workspace-1", initialSeedAllowed: false, pending: null };
const guestFixture = await createSessionResponse({
  profile: { email: null }, preferences: { firstCardAdditionOnboardingCompleted: true, firstCardAdditionOnboardingResetAt: null },
}).json();

const consumeContinuation = vi.fn();
const updateRestoredIntent = vi.fn();
let billing: StripeBilling;
function GuestBilling(): ReactElement {
  const preview = stylePreview.useStoredStylePreview(owner.userId);
  billing = useAccountStripeBilling(consumeContinuation, updateRestoredIntent, {
    country: "US", quote: null, error: null, loading: false, select: vi.fn(), restore: vi.fn(), retry: vi.fn(),
  }, preview, null, null);
  return <StripeBillingContext.Provider value={billing}><StripeGuestDraft /></StripeBillingContext.Provider>;
}

let composer: ReturnType<typeof useChatDraft>;
function Probe(): null {
  composer = useChatDraft();
  return null;
}

function initializeGuest(): void {
  vi.stubGlobal("fetch", async () => { throw new Error("Unexpected guest request"); });
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  writeBrowserGuestState({ status: "owned", owner });
  vi.spyOn(stripeApi, "loadStripeOffer").mockResolvedValue({
    environment: "sandbox", checkoutAvailable: true, checkoutUnavailableReason: null, premiumPriceUnavailable: true,
    premiumAiMonthlyMessages: 1000, basePrice: null, selectedOffer: null, trialEligible: null,
    styles: { salesAvailable: true, salesUnavailableReason: null, price: { currency: "usd", unitAmount: 999, taxBehavior: "inclusive" } },
  });
  const session = resumeVerifiedBrowserSession({
    ...parseSessionInfoResponse(guestFixture, "GET /session"),
    authTransport: "guest",
    browserGuestCapabilities: { isGuest: true, platformFundedAi: true, ownKeyAi: true, requiresAccountLinking: true },
  });
  useAppDataMock.mockReturnValue({ ...useAppDataMock(), session });
  const available = { lifetimeLimit: 5, lifetimeRemaining: 5, sharedDailyLimit: 100, sharedAvailable: true };
  loadAiUsageMock.mockResolvedValue({
    accountKind: "guest", browserGuestCapabilities: session.browserGuestCapabilities,
    browserGuestAiTrial: {
      version: 1, enabled: true, sharedResetsAt: "2099-01-01T00:00:00Z", maxRecordingSeconds: 120,
      chat: available, dictation: available, images: available,
    },
    usage: { monthEndsAt: "2099-01-01T00:00:00Z", remainingMessages: null, ownKeyMessages: 0 },
  });
}

function blockDraftWrites(): () => void {
  const set = window.localStorage.setItem.bind(window.localStorage);
  const writes = vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
    if (name.startsWith("flashcards-chat-drafts::")) throw new DOMException("Full", "QuotaExceededError");
    set(name, value);
  });
  return () => writes.mockRestore();
}

function blockRetirement(sessionId: string): () => void {
  const set = window.localStorage.setItem.bind(window.localStorage);
  const writes = vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
    if (name.startsWith("flashcards-chat-drafts::retired:workspace-1:") && name.includes(sessionId)) {
      throw new DOMException("Full", "QuotaExceededError");
    }
    set(name, value);
  });
  return () => writes.mockRestore();
}

function changeDestinationAtSave(destination: StoredChatDraft | undefined): void {
  const key = "flashcards-chat-drafts::workspace-1::destination";
  const get = window.localStorage.getItem.bind(window.localStorage);
  // Only an existing key is read while taking the initial workspace snapshot.
  let readsUntilSave = get(key) === null ? 1 : 2;
  const reads = vi.spyOn(window.localStorage, "getItem").mockImplementation((name) => {
    if (name === key && --readsUntilSave === 0) {
      reads.mockRestore();
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination })).toBe(true);
    }
    return get(name);
  });
}

async function click(testId: "chat-attachment-remove" | "chat-new-button" | "chat-send-button"): Promise<void> {
  const button = getContainer().querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
}

function unloadPrevented(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  act(() => clearCatalogChatHandoff());
  resetApiClientStateForTests();
  Reflect.deleteProperty(navigator, "locks");
  vi.restoreAllMocks();
});

describe("chat sign-in and draft storage", () => {
  it("hides parked prompts from an unverified warm start and rejects recovery actions from an earlier owner", async () => {
    const verified = useAppDataMock();
    const cached = { ...verified, isSessionVerified: false, sessionVerificationState: "unverified" };
    const parked = { ...createUpdatedChatDraft({ inputText: "Private prompt", pendingAttachments: [] }), parkedImportText: true as const };
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { parked })).toBe(true);
    await storeChatSessionWarmStartSnapshot(owner.workspaceId, createChatSnapshot(), false, false);
    const render = () => renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    useAppDataMock.mockReturnValue(cached);
    await render();
    expect(composer.otherDraftFiles).toEqual([]);
    expect(getContainer().querySelector('[data-testid="chat-other-draft-files"]')).toBeNull();
    useAppDataMock.mockReturnValue(verified);
    await render();
    const [recovery] = composer.otherDraftFiles;
    expect(recovery.attachment).toEqual({ type: "text", inputText: parked.inputText });
    expect(recovery.isCurrent()).toBe(true);
    useAppDataMock.mockReturnValue(cached);
    await render();
    await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "Private new edit"));
    expect(composer.otherDraftFiles).toEqual([]);
    expect(recovery.isCurrent()).toBe(false);
    await act(async () => recovery.remove());
    expect(composer.draft.inputText).toBe("Private new edit");
    useAppDataMock.mockReturnValue({ ...verified, session: { userId: "user-2", canonicalAccountId: "account-2" },
      activeWorkspace: { ...verified.activeWorkspace, workspaceId: "workspace-2" } });
    await render();
    await act(async () => recovery.remove());
    expect(composer.otherDraftFiles).toEqual([]);
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({ parked });
  });

  it.each(["ordinary", "offer"])("keeps a file finishing during the chat lock wait on %s sign-in", async (entry) => {
    initializeGuest();
    await renderChatPanelShell(<MemoryRouter><GuestBilling /><Probe /><ChatPanel mode="fullscreen" />
      <GuestSignIn label="Sign in" testId="sign-in" /></MemoryRouter>, false);
    const offer = document.createElement("div");
    const root = createRoot(offer);
    const dismiss = vi.fn();
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lock = withChatSessionWarmStartLock(() => { waiting.resolve(); return release.promise; });
    try {
      await waiting.promise;
      if (entry === "offer") await act(async () => {
        root.render(<I18nProvider><StripeBillingContext.Provider value={billing}>
          <OfferSignIn label="Sign in" returnPath="/chat" onDismiss={dismiss} />
        </StripeBillingContext.Provider></I18nProvider>);
      });
      const file = new File(["local"], "attached.txt", { type: "text/plain" });
      const copy = Promise.withResolvers<BinaryPendingAttachment>();
      prepareAttachmentMock.mockReturnValueOnce(copy.promise);
      await selectAttachmentFiles([file]);
      const button = entry === "offer" ? offer.querySelector<HTMLButtonElement>('[data-testid="premium-guest-sign-in"]')
        : getContainer().querySelector<HTMLButtonElement>('[data-testid="sign-in"]');
      expect(button?.disabled).toBe(false);
      await act(async () => button!.click());
      expect(readCatalogChatGuestSignInUserId()).toBeNull();
      expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.guestAttachmentSignIn", undefined));
      await act(async () => copy.resolve({ type: "binary", fileName: file.name, mediaType: file.type, blob: file }));
      expect(composer.draft.pendingAttachments[0]).toMatchObject({ blob: file });
      expect(dismiss).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await lock;
      await act(async () => root.unmount());
    }
    expect(composer.getDraftNavigationBlocker()).toBe("files");
    expect(readPendingGuestConversion()).toBeNull();
  });

  it("rechecks the guest editor after a delayed Stripe capture and preserves the preview and file", async () => {
    initializeGuest();
    await stylePreview.updateStylePreview(owner.userId, () => true, ["theme", "light"], vi.fn());
    await renderChatPanelShell(<MemoryRouter><GuestBilling /><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    await act(async () => withStripeCheckoutLock(owner.userId, new AbortController().signal, async () => {}));
    expect(billing.offer?.styles?.salesAvailable).toBe(true);
    const freeze = stylePreview.freezeStylePreview;
    const captured = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(stylePreview, "freezeStylePreview").mockImplementation(async (userId, preview) => {
      const id = await freeze(userId, preview);
      captured.resolve(id);
      await resume.promise;
      return id;
    });
    let purchase: Promise<void>;
    const file = new File(["local"], "attached.txt", { type: "text/plain" });
    const copy = Promise.withResolvers<BinaryPendingAttachment>();
    prepareAttachmentMock.mockReturnValueOnce(copy.promise);
    try {
      await act(async () => { purchase = billing.purchase(null, null, "styles"); await captured.promise; });
      await selectAttachmentFiles([file]);
    } finally {
      resume.resolve();
      await act(async () => purchase);
    }
    expect(billing.status).toBe("interrupted");
    expect(readCatalogChatGuestSignInUserId()).toBeNull();
    expect(readPendingGuestConversion()).toBeNull();
    expect(stylePreview.readFrozenStylePreview(owner.userId, await captured.promise)).toBeNull();
    await act(async () => copy.resolve({ type: "binary", fileName: file.name, mediaType: file.type, blob: file }));
    expect(composer.draft.pendingAttachments[0]).toMatchObject({ blob: file });
    const [, selection] = vi.mocked(stylePreview.freezeStylePreview).mock.calls[0];
    const retry = await freeze(owner.userId, selection);
    expect(stylePreview.readFrozenStylePreview(owner.userId, retry)).toEqual(selection);
  });

  it("keeps a refused card reachable after New Chat without clearing a peer's revision", async () => {
    initializeGuest();
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const card = { type: "card" as const, attachmentId: "local", cardId: "card", frontText: "Q", backText: "A", tags: [] };
    await act(async () => { expect(composer.replacePendingAttachments([card])).toBe(true); });
    startChatRunMock.mockRejectedValueOnce(new ApiErrorMock(429, "Limit", "GUEST_AI_LIMIT_REACHED"));
    await click("chat-send-button");
    await flushAsync();
    const peer = createUpdatedChatDraft({ inputText: "", pendingAttachments: [{ ...card, attachmentId: "peer" }] });
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer })).toBe(true);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: "flashcards-chat-drafts::workspace-1::" + sessionId })); });
    await click("chat-new-button");
    const [first] = composer.otherDraftFiles;
    expect(first.attachment).toBe(card);
    expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
    const next = { ...card, frontText: "Correction" };
    await act(async () => { composer.replaceDraftForSession(sessionId, { inputText: "", pendingAttachments: [next] }); });
    await act(async () => first.remove());
    expect(composer.otherDraftFiles[0].attachment).toBe(next);
    const details = getContainer().querySelector<HTMLDetailsElement>('[data-testid="chat-other-draft-files"]')!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    const button = details.querySelector<HTMLButtonElement>('[data-testid="chat-attachment-remove"]');
    expect(button?.getAttribute("aria-label")).toBe(translateMessage("en", "chatPanel.actions.removeAttachment", undefined));
    await act(async () => button!.click());
    expect(composer.otherDraftFiles).toEqual([]);
    expect(composer.getDraftNavigationBlocker()).toBeNull();
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(peer);
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
  });

  it("protects a guest file through copying, refusal and parking until removal", async () => {
    initializeGuest();
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    expect(unloadPrevented()).toBe(false);
    await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "Saved text"));
    expect(unloadPrevented()).toBe(false);

    const file = new File(["local"], "attached.txt", { type: "text/plain" });
    const copy = Promise.withResolvers<BinaryPendingAttachment>();
    prepareAttachmentMock.mockReturnValueOnce(copy.promise);
    await selectAttachmentFiles([file]);
    expect(unloadPrevented()).toBe(true);
    await act(async () => copy.resolve({ type: "binary", fileName: file.name, mediaType: file.type, blob: file }));
    expect(unloadPrevented()).toBe(true);

    startChatRunMock.mockRejectedValueOnce(new ApiErrorMock(429, "Limit", "GUEST_AI_LIMIT_REACHED"));
    await click("chat-send-button");
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    expect(unloadPrevented()).toBe(true);
    await click("chat-new-button");
    expect(composer.otherDraftFiles).toHaveLength(1);
    expect(unloadPrevented()).toBe(true);
    const [recovery] = composer.otherDraftFiles;
    await act(async () => writeBrowserGuestState({ status: "owned", owner: { ...owner, userId: "user-2" } }));
    expect(composer.otherDraftFiles).toEqual([]);
    expect(recovery.isCurrent()).toBe(false);
    await act(async () => writeBrowserGuestState({ status: "owned", owner }));
    await act(async () => recovery.remove());
    expect(composer.otherDraftFiles[0].attachment).toMatchObject({ blob: file });
    await act(async () => composer.otherDraftFiles[0].remove());
    expect(unloadPrevented()).toBe(false);
  });

  it.each(["chat", "checkout"] as const)("rechecks an empty session during %s verification and restores the competing edit", async (entry) => {
    initializeGuest();
    await renderChatPanelShell(<MemoryRouter><GuestBilling /><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const drain = vi.fn();
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/v1/me") return Response.json(useAppDataMock().session);
      if (path !== "/v1/guest-auth/browser/session") throw new Error("Unexpected request " + path);
      const draft = createUpdatedChatDraft({ inputText: "competing edit", pendingAttachments: [] });
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: draft })).toBe(true);
      window.dispatchEvent(new StorageEvent("storage", { key: "flashcards-chat-drafts::workspace-1::" + sessionId }));
      return Response.json({
        guestSession: { status: "active", sessionId: "guest-session-1", userId: owner.userId, workspaceId: owner.workspaceId,
          purpose: "browser_product", platform: "web", csrfToken: "csrf-token-1", cookieRoundTripVerified: true },
        registeredSession: { present: false, csrfToken: null },
      });
    });
    await act(async () => {
      const release = holdCatalogChatDuringGuestSignIn(owner.userId);
      expect(release).not.toBeNull();
      try {
        const selection = entry === "chat"
          ? prepareCatalogChatGuestSignIn(owner.userId, owner.workspaceId, composer.prepareGuestChatDraft, "failed")
          : billing.prepareGuestDraft.current!(owner.userId, owner.workspaceId);
        expect(selection).toEqual({ emptyChatSessionId: sessionId });
        const checkout = entry === "checkout" ? { token: "checkout", stillHere: () => true } : undefined;
        await expect(beginGuestSignIn(owner.userId, owner.workspaceId, drain, (key) => key, selection, checkout))
          .rejects.toThrow("chatPanel.errors.currentChatDraftConflict");
      } finally {
        release?.();
      }
    });
    expect(readPendingGuestConversion()).toBeNull();
    expect(drain).not.toHaveBeenCalled();
    expect(queryChatComposerInput(getContainer())?.value).toBe("competing edit");
    expect(composer.getDraftNavigationBlocker()).toBeNull();
  });

  it("releases the losing sign-in hold without cancelling another tab's conversion", async () => {
    initializeGuest();
    const pending: PendingGuestConversion = {
      phase: "draining", sourceUserId: owner.userId, sourceWorkspaceId: owner.workspaceId, chatDraftId: "winner",
      guestWorkspaceSyncedAndOutboxDrained: false, destinationUserId: null, selection: null, selectionRequired: false, result: null,
    };
    await renderChatPanelShell(<MemoryRouter><ChatPanel mode="fullscreen" />
      <GuestSignIn label="Sign in" testId="sign-in" onPressed={() => writeBrowserGuestState({ status: "owned", owner: { ...owner, pending } })} />
    </MemoryRouter>, false);
    await act(async () => {
      getContainer().querySelector<HTMLButtonElement>('[data-testid="sign-in"]')!.click();
      await locks.request(browserGuestLockName, () => undefined);
    });
    expect(readCatalogChatGuestSignInUserId()).toBeNull();
    expect(readPendingGuestConversion()).toEqual(pending);
    await act(async () => writeBrowserGuestState({ status: "owned", owner }));
    expect(queryChatComposerInput(getContainer())?.disabled).toBe(false);
  });

  it("leaves storage alone on binary-only changes and preserves a concurrent write to another conversation", async () => {
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const set = window.localStorage.setItem.bind(window.localStorage);
    const writes = vi.spyOn(window.localStorage, "setItem");
    const removals = vi.spyOn(window.localStorage, "removeItem");
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    const remove = getContainer().querySelector<HTMLButtonElement>('[data-testid="chat-attachment-remove"]')!;
    await act(async () => remove.click());
    expect([...writes.mock.calls, ...removals.mock.calls].filter(([key]) => key.startsWith("flashcards-chat-drafts::"))).toEqual([]);
    writes.mockImplementation((key, raw) => {
      if (key === "flashcards-chat-drafts::workspace-1::" + sessionId) {
        storeChatDraftWorkspaceState(owner.workspaceId, { other: createUpdatedChatDraft({ inputText: "other", pendingAttachments: [] }) });
      }
      set(key, raw);
    });
    await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "draft"));
    expect(readStoredDraftInputText(owner.workspaceId, "other")).toBe("other");
    const before = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(before);
    expect(unloadPrevented()).toBe(true);
    await act(async () => getContainer().querySelector<HTMLButtonElement>('[data-testid="chat-send-button"]')!.click());
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    expect(unloadPrevented()).toBe(false);
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBeNull();
    expect(readStoredDraftInputText(owner.workspaceId, "other")).toBe("other");
  });

  it.each(["unchanged", "retyped", "initially empty"])("checks the last saved revision when clearing an unsaved edit (%s)", async (revision) => {
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const input = queryChatComposerInput(getContainer())!;
    if (revision !== "initially empty") await act(async () => setTextareaValue(input, "saved"));
    const allowWrites = blockDraftWrites();
    await act(async () => setTextareaValue(input, "unsaved"));
    await act(async () => setTextareaValue(input, "still unsaved"));
    allowWrites();
    expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.draftSaveFailed", undefined));
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    await click("chat-attachment-remove");
    const survivor = revision === "unchanged" ? null : revision === "retyped" ? "saved" : "other tab";
    if (survivor !== null) {
      const draft = createUpdatedChatDraft({ inputText: survivor, pendingAttachments: [] });
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: draft })).toBe(true);
      await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: "flashcards-chat-drafts::workspace-1::" + sessionId })); });
    }
    expect(input.value).toBe("still unsaved");
    expect(unloadPrevented()).toBe(true);
    await act(async () => setTextareaValue(input, ""));
    expect(unloadPrevented()).toBe(false);
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBe(survivor);
    expect(input.value).toBe(survivor ?? "");
  });

  it.each([
    ["clear", "only"], ["send", "only"], ["clear", "multiple"], ["send", "multiple"],
  ])("handles %s at quota with %s legacy drafts", async (action, drafts) => {
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const key = "flashcards-chat-drafts::workspace-1";
    const draft = createUpdatedChatDraft({ inputText: "legacy", pendingAttachments: [] });
    const draftsBySessionId = drafts === "only" ? { [sessionId]: draft } : { [sessionId]: draft, other: draft };
    window.localStorage.setItem(key, JSON.stringify({ version: 1, draftsBySessionId }));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    blockDraftWrites();
    if (action === "clear") await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, ""));
    else await click("chat-send-button");
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(action === "send" ? 1 : 0);
    if (drafts === "only") {
      expect(queryChatComposerInput(getContainer())?.value).toBe("");
      expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({});
      expect(window.localStorage.getItem(key)).toBeNull();
      expect(vi.mocked(window.localStorage.setItem).mock.calls.some(([name]) => name.startsWith(key))).toBe(false);
    } else {
      expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.draftSaveFailed", undefined));
      expect(queryChatComposerInput(getContainer())?.value).toBe("legacy");
      expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual(draftsBySessionId);
    }
  });

  it.each([
    ["session", "send"], ["session", "clear"], ["legacy", "send"], ["shared legacy", "send"],
  ])("preserves a same-time peer replacement during %s cleanup on %s", async (source, action) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const key = "flashcards-chat-drafts::workspace-1";
    const original = createUpdatedChatDraft({ inputText: "accepted text", pendingAttachments: [] });
    const peer = { ...original, inputText: "other tab" };
    const other = createUpdatedChatDraft({ inputText: "unrelated", pendingAttachments: [] });
    if (source === "session") expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: original })).toBe(true);
    else window.localStorage.setItem(key, JSON.stringify({ version: 1,
      draftsBySessionId: source === "legacy" ? { [sessionId]: original } : { [sessionId]: original, other } }));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const set = window.localStorage.setItem.bind(window.localStorage);
    const remove = window.localStorage.removeItem.bind(window.localStorage);
    const sessionKey = key + "::" + sessionId;
    const previous = JSON.parse(window.localStorage.getItem(sessionKey) ?? "{}");
    const replace = () => set(sessionKey, JSON.stringify({ ...previous, ...peer }));
    vi.spyOn(window.localStorage, "removeItem").mockImplementation((name) => {
      if (name === key) replace();
      remove(name);
    });
    vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
      if (name.startsWith("flashcards-chat-drafts::retired:")) replace();
      set(name, value);
    });
    if (action === "send") await click("chat-send-button");
    else await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, ""));
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(action === "send" ? 1 : 0);
    expect(composer.draft.inputText).toBe(peer.inputText);
    const expected = source === "shared legacy" ? { [sessionId]: peer, other } : { [sessionId]: peer };
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual(expected);
    expect(readGuestDraftsForSignIn(owner.workspaceId)).toEqual(expected);
    expect(composer.getDraftNavigationBlocker()).toBeNull();
  });

  it("retains the saved card when the browser silently ignores its deletion", async () => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const card = { type: "card" as const, attachmentId: "attachment", cardId: "card", frontText: "Q", backText: "A", tags: [] };
    await act(async () => { expect(composer.replacePendingAttachments([card])).toBe(true); });
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => undefined);
    await act(async () => { expect(composer.replacePendingAttachments([])).toBe(false); });
    expect(composer.draft.pendingAttachments).toEqual([card]);
    expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.draftSaveFailed", undefined));
  });

  it("preserves both ordinary revisions on a same-text collision and retry", async () => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const source = createUpdatedChatDraft({ inputText: "same message", pendingAttachments: [] });
    const destination = { ...source, updatedAt: source.updatedAt + 1 };
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: source })).toBe(true);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", {
      key: "flashcards-chat-drafts::workspace-1::" + sessionId,
    })); });
    const move = () => composer.moveDraftToSession(sessionId, source.updatedAt, "destination", source);
    changeDestinationAtSave(destination);
    await act(async () => { expect(move()).toBeNull(); });
    await act(async () => { expect(move()).toBeNull(); });
    const stored = loadChatDraftWorkspaceState(owner.workspaceId);
    expect(stored[sessionId]).toEqual(source);
    expect(stored.destination).toEqual(destination);
  });

  it("does not retry a send against a new session if the draft move fails", async () => {
    startChatRunMock.mockRejectedValueOnce(createChatSessionIdConflictError());
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "keep this edit"));
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    blockDraftWrites();
    await click("chat-send-button");
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    expect(queryChatComposerInput(getContainer())?.value).toBe("keep this edit");
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBe("keep this edit");
    expect(getContainer().querySelectorAll('[data-testid="chat-attachment-remove"]')).toHaveLength(1);
    expect(getContainer().querySelector('[data-testid="chat-other-draft-files"]')).toBeNull();
  });

  it.each([
    ["before", "unchanged", "keep"], ["before", "retyped", "keep"], ["before", "changed", "keep"],
    ["before", "unchanged", "add"], ["before", "unchanged", "remove one"], ["before", "retyped", "remove last"],
    ["before", "changed", "add"], ["before", "cleared", "add"],
    ["during", "changed", "add"], ["during", "retyped", "remove last"], ["during", "cleared", "remove one"],
  ])("checks the destination %s retry after a partial move (%s, %s file)", async (timing, revision, edit) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const key = "flashcards-chat-drafts::workspace-1";
    const source = createUpdatedChatDraft({ inputText: "legacy", pendingAttachments: [] });
    const other = createUpdatedChatDraft({ inputText: "other", pendingAttachments: [] });
    window.localStorage.setItem(key, JSON.stringify({ version: 1, draftsBySessionId: { [sessionId]: source, other } }));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    const extra = { type: "binary" as const, fileName: "second.txt", mediaType: "text/plain", blob: new Blob(["second"]) };
    async function addFile(): Promise<void> {
      await act(async () => { expect(composer.replacePendingAttachments([...composer.draft.pendingAttachments, extra])).toBe(true); });
    }
    if (edit === "remove one") await addFile();
    const draft = composer.draft;
    const move = () => composer.moveDraftToSession(sessionId, composer.draft.updatedAt, "destination", composer.draft);
    const allowRetirement = blockRetirement(sessionId);
    await act(async () => { expect(move()).toBeNull(); });
    allowRetirement();
    expect(composer.draft.pendingAttachments[0]).toBe(draft.pendingAttachments[0]);
    const copy = loadChatDraftWorkspaceState(owner.workspaceId).destination;
    expect(copy).toMatchObject({ inputText: "legacy", pendingAttachments: [] });
    const destination = revision === "retyped" ? { ...copy, updatedAt: copy.updatedAt + 1 }
      : revision === "changed" ? { ...copy, inputText: "another tab" }
      : revision === "cleared" ? undefined : copy;
    if (timing === "before" && revision !== "unchanged") {
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination })).toBe(true);
    }
    if (edit === "add") await addFile();
    if (edit === "remove one" || edit === "remove last") await click("chat-attachment-remove");
    const files = composer.draft.pendingAttachments;
    expect(files).toHaveLength(edit === "remove last" ? 0 : edit === "add" ? 2 : 1);
    expect(composer.draft.updatedAt).toBe(draft.updatedAt);
    if (timing === "during") changeDestinationAtSave(destination);
    await act(async () => { expect(move()).toBe(revision === "unchanged" ? copy.updatedAt : null); });
    const stored = loadChatDraftWorkspaceState(owner.workspaceId);
    expect(stored.destination).toEqual(destination);
    expect(stored.other).toEqual(other);
    if (revision === "unchanged") {
      expect(stored[sessionId]).toBeUndefined();
      expect(composer.otherDraftFiles).toHaveLength(files.length);
      files.forEach((file, index) => expect(composer.otherDraftFiles[index].attachment).toBe(file));
    } else {
      expect(stored[sessionId]).toEqual(source);
      expect(composer.draft.inputText).toBe(source.inputText);
      expect(composer.draft.pendingAttachments).toBe(files);
    }
  });

  async function renderRefusedImport(): Promise<string> {
    startChatRunMock.mockRejectedValueOnce(new ApiErrorMock(429, "Limit", "AI_LIMIT_REACHED"));
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    await act(async () => {
      composer.stageAiImportDraft(sessionId, {
        inputText: "Import this file",
        pendingAttachments: [{ type: "binary", fileName: "cards.txt", mediaType: "text/plain", blob: new Blob(["cards"]) }],
      });
    });
    await flushAsync();
    return sessionId;
  }

  it("protects a refused import outside the chat panel until the retry is accepted", async () => {
    await renderRefusedImport();
    expect(unloadPrevented()).toBe(true);
    await hideChatPanel();
    expect(unloadPrevented()).toBe(true);
    await renderChatPanel();
    await click("chat-send-button");
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(2);
    expect(unloadPrevented()).toBe(false);
  });

  it.each(["original", "edited before", "edited after"])("keeps a competing draft when releasing an import with another file (%s)", async (prompt) => {
    const sessionId = await renderRefusedImport();
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    const remaining = composer.draft.pendingAttachments[1];
    const edit = () => setTextareaValue(queryChatComposerInput(getContainer())!, "My local edit");
    if (prompt === "edited before") await act(async () => edit());
    const remote = createUpdatedChatDraft({ inputText: "another tab", pendingAttachments: [] });
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: remote })).toBe(true);
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "flashcards-chat-drafts::workspace-1::" + sessionId }));
    });
    await click("chat-attachment-remove");
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(remote);
    expect(composer.draft.pendingAttachments).toHaveLength(1);
    expect(composer.draft.pendingAttachments[0]).toBe(remaining);
    if (prompt === "edited after") await act(async () => edit());
    await click("chat-attachment-remove");
    expect(queryChatComposerInput(getContainer())?.value).toBe(prompt === "original" ? remote.inputText : "My local edit");
    if (prompt !== "original") {
      expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
      await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "My local edit continued"));
      expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.currentChatDraftConflict", undefined));
      await click("chat-new-button");
      expect(composer.otherDraftFiles[0].attachment).toEqual({ type: "text", inputText: "My local edit continued" });
      await act(async () => composer.otherDraftFiles[0].remove());
    }
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(remote);
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
  });

  it.each(["replaced", "cleared"])("keeps a released import edit %s by another tab before the last file is removed", async (change) => {
    const sessionId = await renderRefusedImport();
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "My local edit"));
    await click("chat-attachment-remove");
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBe("My local edit");
    const remote = change === "cleared" ? undefined : createUpdatedChatDraft({ inputText: "another tab", pendingAttachments: [] });
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: remote })).toBe(true);
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "flashcards-chat-drafts::workspace-1::" + sessionId }));
    });
    await click("chat-attachment-remove");
    expect(queryChatComposerInput(getContainer())?.value).toBe("My local edit");
    expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
    expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.currentChatDraftConflict", undefined));
    await click("chat-new-button");
    expect(composer.otherDraftFiles[0].attachment).toEqual({ type: "text", inputText: "My local edit" });
    await act(async () => composer.otherDraftFiles[0].remove());
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(remote);
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
  });

  async function renderRetypedImport(): Promise<string> {
    const sessionId = await renderRefusedImport();
    await click("chat-attachment-remove");
    const input = queryChatComposerInput(getContainer())!;
    await act(async () => setTextareaValue(input, ""));
    await act(async () => setTextareaValue(input, "My retyped prompt"));
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId].parkedImportText).toBe(true);
    return sessionId;
  }

  it.each(["storage", "hold", "peer"])("retries a parked autosave after quota and %s reconciliation", async (event) => {
    initializeGuest();
    const sessionId = await renderRetypedImport();
    const saved = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const input = queryChatComposerInput(getContainer())!;
    const allowWrites = blockDraftWrites();
    await act(async () => setTextareaValue(input, "Unsaved prompt"));
    allowWrites();
    expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
    const peer = { ...saved, updatedAt: saved.updatedAt + 1 };
    if (event === "peer") expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer })).toBe(true);
    await act(async () => {
      if (event === "hold") holdCatalogChatDuringGuestSignIn(owner.userId)!();
      else window.dispatchEvent(new StorageEvent("storage", { key: "flashcards-chat-drafts::workspace-1::other" }));
    });
    await act(async () => setTextareaValue(input, "Continue writing"));
    expect(input.value).toBe("Continue writing");
    const current = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    if (event === "peer") {
      expect(current).toEqual(peer);
      expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
    } else {
      expect(current).toMatchObject({ inputText: "Continue writing", parkedImportText: true });
      expect(composer.getDraftNavigationBlocker()).toBeNull();
    }
  });

  it.each(["move", "catalog", "retired source", "checkout"])("reconciles an edited parked prompt during %s", async (operation) => {
    const sessionId = await renderRetypedImport();
    const saved = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    await click("chat-new-button");
    const peer = { ...saved, inputText: "Peer edit" };
    if (operation === "move") await act(async () => composer.replaceInputText("Move this"));
    const transferring = operation === "retired source" || operation === "checkout";
    if (!transferring) expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer })).toBe(true);
    await act(async () => {
      if (operation === "move") {
        const { draft } = composer;
        expect(composer.moveDraftToSession(draft.sessionId, draft.updatedAt, "destination", draft)).not.toBeNull();
      } else if (operation === "catalog") {
        composer.stageCatalogDraftForSession("destination", { inputText: "Catalog topic", pendingAttachments: [] }, null);
      } else if (operation === "checkout") {
        retireCheckoutChatDraftSource(owner.workspaceId, unmarkedGuestDraftId(sessionId, saved.updatedAt), { sessionId, draft: saved });
      } else composer.stageCatalogDraftForSession("destination", saved, { sessionId, draft: saved });
    });
    if (transferring) {
      expect(composer.otherDraftFiles).toEqual([]);
      expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toBeUndefined();
      if (operation === "retired source") expect(readStoredDraftInputText(owner.workspaceId, "destination")).toBe(saved.inputText);
    } else {
      expect(composer.otherDraftFiles.map(({ attachment }) => attachment)).toEqual([{ type: "text", inputText: saved.inputText }]);
      expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
      await act(async () => composer.otherDraftFiles[0].remove());
      expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(peer);
    }
    expect(composer.getDraftNavigationBlocker()).toBeNull();
  });

  async function recover(): Promise<void> {
    startChatRunMock.mockRejectedValueOnce(new ApiErrorMock(409, "Chat changed", "CHAT_SESSION_NOT_CURRENT"));
    getCurrentChatSnapshotMock.mockResolvedValueOnce(createChatSnapshot({ sessionId: "destination", conversationScopeId: "destination" }));
    await click("chat-send-button");
    await flushAsync();
  }

  async function interruptMove(sessionId: string): Promise<void> {
    const allowRetirement = blockRetirement(sessionId);
    await recover();
    allowRetirement();
  }

  it.each(["direct", "write failed", "interrupted"])("keeps retyped import text accessible after current session recovery (%s)", async (move) => {
    const sessionId = await renderRetypedImport();
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    if (move === "write failed") {
      const allowWrites = blockDraftWrites();
      await recover();
      allowWrites();
      expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({ [sessionId]: source });
    } else if (move === "interrupted") {
      await interruptMove(sessionId);
      expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(source);
      expect(loadChatDraftWorkspaceState(owner.workspaceId).destination.parkedImportText).toBe(true);
      await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    }
    const files = composer.draft.pendingAttachments;
    await recover();
    expect(composer.draft.sessionId).toBe("destination");
    expect(composer.draft.pendingAttachments).toEqual(files);
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toBeUndefined();
    expect(loadChatDraftWorkspaceState(owner.workspaceId).destination).toMatchObject({ inputText: "My retyped prompt", parkedImportText: true });
    await click("chat-new-button");
    if (move === "interrupted") {
      expect(composer.otherDraftFiles[0].attachment).toBe(files[0]);
      await act(async () => composer.otherDraftFiles[0].remove());
    }
    expect(composer.otherDraftFiles.map(({ attachment }) => attachment)).toEqual([{ type: "text", inputText: "My retyped prompt" }]);
    expect(startChatRunMock).toHaveBeenCalledTimes(move === "direct" ? 2 : 3);
  });

  it.each(["ordinary", "direct import", "interrupted import"])("keeps both drafts when another tab writes during the move (%s)", async (move) => {
    if (move === "ordinary") {
      await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
      await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "My draft"));
    } else {
      await renderRetypedImport();
    }
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const draft = composer.draft;
    if (move === "interrupted import") await interruptMove(sessionId);
    const destination = createUpdatedChatDraft({ inputText: "another tab", pendingAttachments: [] });
    changeDestinationAtSave(destination);
    await act(async () => {
      expect(composer.moveDraftToSession(sessionId, draft.updatedAt, "destination", draft)).toBeNull();
    });
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({ [sessionId]: source, destination });
    expect(composer.draft.inputText).toBe(source.inputText);
    expect(composer.draft.pendingAttachments).toBe(draft.pendingAttachments);
  });

  it.each([
    ["direct", "original"], ["interrupted", "original"], ["direct", "edited"], ["interrupted", "edited"],
  ])("reconciles the moved import prompt after the last file is removed (%s, %s)", async (move, prompt) => {
    const sessionId = await renderRefusedImport();
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    if (prompt === "edited") await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "My edit"));
    await click("chat-attachment-remove");
    const { inputText, pendingAttachments } = composer.draft;
    if (move === "interrupted") await interruptMove(sessionId);
    const copy = loadChatDraftWorkspaceState(owner.workspaceId).destination;
    await recover();
    expect(composer.draft.sessionId).toBe("destination");
    expect(composer.draft.pendingAttachments[0]).toBe(pendingAttachments[0]);
    const stored = loadChatDraftWorkspaceState(owner.workspaceId);
    expect(stored[sessionId]).toBeUndefined();
    expect(stored.destination).toMatchObject({ inputText, pendingAttachments: [], parkedImportText: true });
    if (move === "interrupted") expect(stored.destination).toEqual(copy);
    const destination = createUpdatedChatDraft({ inputText: "another tab", pendingAttachments: [] });
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination })).toBe(true);
    await click("chat-attachment-remove");
    expect(queryChatComposerInput(getContainer())?.value).toBe(prompt === "original" ? destination.inputText : "My edit");
    expect(composer.getDraftNavigationBlocker()).toBe(prompt === "original" ? null : "unsaved");
    expect(loadChatDraftWorkspaceState(owner.workspaceId).destination).toEqual(destination);
    expect(startChatRunMock).toHaveBeenCalledTimes(move === "direct" ? 2 : 3);
  });

  it("keeps a retyped import and its new attachment when a stale send tries to move only the text", async () => {
    const sessionId = await renderRetypedImport();
    const sent = composer.draft;
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    const file = composer.draft.pendingAttachments[0];
    expect(file.type).toBe("binary");
    await act(async () => {
      expect(composer.moveDraftToSession(sessionId, sent.updatedAt, "destination", sent)).toBeNull();
      expect(composer.moveDraftToSession(sessionId, sent.updatedAt, sessionId, sent)).toBeNull();
    });
    expect(composer.draft.pendingAttachments[0]).toBe(file);
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({
      [sessionId]: { inputText: sent.inputText, pendingAttachments: [], updatedAt: sent.updatedAt, parkedImportText: true },
    });
  });

  it.each(["source", "destination"])("does not claim a matching prompt from a newer %s revision", async (changed) => {
    const sessionId = await renderRetypedImport();
    const sent = composer.draft;
    const competing = createUpdatedChatDraft({ inputText: sent.inputText, pendingAttachments: [] });
    const target = changed === "source" ? sessionId : "destination";
    const newer = changed === "source" ? { ...competing, parkedImportText: true as const } : competing;
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { [target]: newer })).toBe(true);
    await act(async () => {
      const moved = composer.moveDraftToSession(sessionId, sent.updatedAt, "destination", sent);
      if (changed === "destination") expect(moved).toBeNull();
      else expect(moved).not.toBeNull();
    });
    const stored = loadChatDraftWorkspaceState(owner.workspaceId);
    expect(stored[target]).toEqual(newer);
    expect(stored[sessionId].parkedImportText).toBe(true);
    expect(stored.destination.parkedImportText).toBeUndefined();
  });

  it.each(["before", "after", "after clearing"])("keeps an edited import prompt accessible from New chat (%s)", async (order) => {
    const sessionId = await renderRefusedImport();
    const edit = () => setTextareaValue(queryChatComposerInput(getContainer())!, "My edited prompt");
    if (order === "before") await act(async () => edit());
    await click("chat-attachment-remove");
    if (order === "after clearing") {
      await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, ""));
      expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBeNull();
    }
    if (order !== "before") await act(async () => edit());
    await click("chat-new-button");
    expect(startChatRunMock).toHaveBeenCalledTimes(1);
    expect(queryChatComposerInput(getContainer())?.value).toBe("");
    expect(getContainer().querySelector('[data-testid="chat-other-draft-files"]')).not.toBeNull();
    expect(composer.otherDraftFiles.map(({ attachment }) => attachment)).toEqual([{ type: "text", inputText: "My edited prompt" }]);
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBe("My edited prompt");
  });

  it.each(["new chat", "unmount"])("releases a pending microphone prompt on %s and stops the late stream", async (action) => {
    initializeGuest();
    await renderChatPanel();
    const requested = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<MediaStream>();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const tracks = stream.getTracks();
    vi.spyOn(stream, "getTracks").mockReturnValue(tracks);
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(() => {
      requested.resolve();
      return permission.promise;
    });
    const start = vi.spyOn(MediaRecorder.prototype, "start");
    const publish = vi.fn();
    try {
      await act(async () => {
        queryChatMicrophoneButton(getContainer())!.click();
        await requested.promise;
      });
      expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, publish)).toBe("dictation");
      if (action === "unmount") await unmountChatPanel();
      else await click("chat-new-button");
      expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, publish)).toBeNull();
      expect(publish).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => permission.resolve(stream));
    }
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("blocks conversion from immediate microphone permission through React's recording hold", async () => {
    initializeGuest();
    await renderChatPanel();
    const grantCapture = Promise.withResolvers<void>();
    const request = navigator.locks.request.bind(navigator.locks);
    vi.spyOn(navigator.locks, "request").mockImplementation((name, options, callback) => {
      if (typeof options === "function") return request(name, options);
      if (options.mode === "shared" && !options.ifAvailable) {
        return grantCapture.promise.then(() => request(name, options, callback!));
      }
      return request(name, options, callback!);
    });
    const start = vi.spyOn(MediaRecorder.prototype, "start");
    const publish = vi.fn();
    try {
      await act(async () => queryChatMicrophoneButton(getContainer())!.click());
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(1);
      expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, publish)).toBe("dictation");
    } finally {
      grantCapture.resolve();
      await flushAsync();
    }
    expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, publish)).toBe("dictation");
    expect(publish).not.toHaveBeenCalled();
    const held = (await locks.query()).held?.filter((lock) => lock.name?.startsWith(browserGuestLockName + ":draft:"));
    expect(held).toHaveLength(1);
    await unmountChatPanel();
    expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, publish)).toBeNull();
  });

  it("ignores an old permission denial while a new recording holds the guest draft", async () => {
    initializeGuest();
    await renderChatPanel();
    const permission = Promise.withResolvers<PermissionStatus>();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
    vi.mocked(navigator.permissions.query).mockReturnValueOnce(permission.promise);
    await act(async () => queryChatMicrophoneButton(getContainer())!.click());
    expect(navigator.permissions.query).toHaveBeenCalledTimes(1);
    await click("chat-new-button");
    const start = vi.spyOn(MediaRecorder.prototype, "start");
    await act(async () => queryChatMicrophoneButton(getContainer())!.click());
    expect(start).toHaveBeenCalledTimes(1);
    await act(async () => permission.resolve({ state: "denied" } as PermissionStatus));
    expect(window.alert).not.toHaveBeenCalled();
    expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, vi.fn())).toBe("dictation");
  });

  it("releases the startup hold after permission is denied", async () => {
    initializeGuest();
    await renderChatPanel();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
    await act(async () => queryChatMicrophoneButton(getContainer())!.click());
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, vi.fn())).toBeNull();
  });

  it("still starts guest recording without Web Locks", async () => {
    initializeGuest();
    Reflect.deleteProperty(navigator, "locks");
    await renderChatPanel();
    const start = vi.spyOn(MediaRecorder.prototype, "start");
    await act(async () => queryChatMicrophoneButton(getContainer())!.click());
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("keeps the dictation lock during draft checks, and blocks conversion during a recording", async () => {
    initializeGuest();
    const start = vi.fn(async () => {});
    let click: Promise<boolean> | undefined;
    expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, () => {
      click = startGuestChatDictation(owner.userId, owner.workspaceId, start);
    })).toBeNull();
    expect(await click).toBe(false);
    expect(start).not.toHaveBeenCalled();
    const began = Promise.withResolvers<void>();
    const stop = Promise.withResolvers<void>();
    const recording = startGuestChatDictation(owner.userId, owner.workspaceId, () => {
      began.resolve();
      return stop.promise;
    });
    await began.promise;
    const publish = vi.fn();
    try {
      expect(await runWithGuestChatDraftCheck(owner.userId, owner.workspaceId, publish)).toBe("dictation");
      expect(publish).not.toHaveBeenCalled();
    } finally {
      stop.resolve();
      await recording;
    }
  });
});
