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
  clearStoredChatDraftForSessionIfUnchanged, createUpdatedChatDraft, loadChatDraftWorkspaceState,
  loadStoredChatDraftForSession, readGuestDraftsForSignIn,
  retireCheckoutChatDraftSource,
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
  const remove = window.localStorage.removeItem.bind(window.localStorage);
  const removals = vi.spyOn(window.localStorage, "removeItem").mockImplementation((name) => {
    if (!name.startsWith("flashcards-chat-drafts::workspace-1::" + sessionId + "::")) remove(name);
  });
  return () => { writes.mockRestore(); removals.mockRestore(); };
}

function changeDestinationAtSave(destination: StoredChatDraft | undefined): void {
  const prefix = "flashcards-chat-drafts::workspace-1::destination::";
  const storage = window.localStorage;
  const compete = () => expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination })).toBe(true);
  if (loadChatDraftWorkspaceState(owner.workspaceId).destination === undefined) {
    const set = storage.setItem.bind(storage);
    const writes = vi.spyOn(storage, "setItem").mockImplementation((name, value) => {
      if (name.startsWith(prefix)) {
        writes.mockRestore();
        compete();
      }
      set(name, value);
    });
    return;
  }
  // An interrupted move reuses its copy. Replace it just after the editor reads it for the retry.
  const get = storage.getItem.bind(storage);
  let reads = 0;
  const lookup = vi.spyOn(storage, "getItem").mockImplementation((name) => {
    const value = get(name);
    if (name.startsWith(prefix) && ++reads === 2) {
      lookup.mockRestore();
      compete();
    }
    return value;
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
    useAppDataMock.mockReturnValue({ ...verified, session: { userId: "user-2", canonicalAccountId: "account-2", preferences: { aiChatSuggestionsEnabled: true } },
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
    vi.spyOn(stylePreview, "freezeStylePreview").mockImplementation(async (userId, preview, signal) => {
      const id = await freeze(userId, preview, signal);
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
    const retry = await freeze(owner.userId, selection, new AbortController().signal);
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
      if (key.startsWith("flashcards-chat-drafts::workspace-1::" + sessionId + "::")) {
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
    const draft = { inputText: "legacy", pendingAttachments: [], updatedAt: Date.now() };
    const draftsBySessionId = drafts === "only" ? { [sessionId]: draft } : { [sessionId]: draft, other: draft };
    window.localStorage.setItem(key, JSON.stringify({ version: 1, draftsBySessionId }));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    blockDraftWrites();
    if (action === "clear") await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, ""));
    else await click("chat-send-button");
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(action === "send" ? 1 : 0);
    expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.draftSaveFailed", undefined));
    expect(queryChatComposerInput(getContainer())?.value).toBe("legacy");
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual(draftsBySessionId);
  });

  it.each([
    ["session", "send"], ["session", "clear"], ["legacy", "send"], ["shared legacy", "send"], ["old session", "clear"],
  ])("preserves a peer replacement during %s cleanup on %s", async (source, action) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const key = "flashcards-chat-drafts::workspace-1";
    const original = { inputText: "accepted text", pendingAttachments: [], updatedAt: Date.now() };
    const peer: StoredChatDraft = source === "session" ? { ...original, revisionId: crypto.randomUUID() }
      : { ...original, inputText: "other tab", updatedAt: source === "old session" ? original.updatedAt + 1 : original.updatedAt };
    const other = { ...original, inputText: "unrelated" };
    const sessionKey = key + "::" + sessionId;
    if (source === "session") expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: original })).toBe(true);
    else if (source === "old session") window.localStorage.setItem(sessionKey, JSON.stringify({ ...original, revisionId: crypto.randomUUID() }));
    else window.localStorage.setItem(key, JSON.stringify({ version: 1,
      draftsBySessionId: source === "legacy" ? { [sessionId]: original } : { [sessionId]: original, other } }));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    const set = window.localStorage.setItem.bind(window.localStorage);
    const remove = window.localStorage.removeItem.bind(window.localStorage);
    vi.spyOn(window.localStorage, "removeItem").mockImplementation((name) => {
      if (name.startsWith(sessionKey + "::")) set(sessionKey + "::" + peer.revisionId, JSON.stringify(peer));
      remove(name);
    });
    vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
      if (name.startsWith("flashcards-chat-drafts::retired:")) {
        set(key, JSON.stringify({ version: 1, draftsBySessionId: { [sessionId]: peer, other } }));
      }
      set(name, value);
    });
    if (action === "send") await click("chat-send-button");
    else await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, ""));
    await flushAsync();
    expect(startChatRunMock).toHaveBeenCalledTimes(action === "send" ? 1 : 0);
    expect(composer.draft.inputText).toBe(peer.inputText);
    const expected = source === "session" ? { [sessionId]: peer } : { [sessionId]: peer, other };
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual(expected);
    expect(readGuestDraftsForSignIn(owner.workspaceId)).toEqual(expected);
    expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)).toEqual(peer);
    expect(composer.getDraftNavigationBlocker()).toBeNull();
  });

  it("saves and clears independent drafts beside a malformed legacy map without relaxing sign-in", async () => {
    const key = "flashcards-chat-drafts::workspace-1";
    window.localStorage.setItem(key, "{");
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const input = queryChatComposerInput(getContainer())!;
    await act(async () => setTextareaValue(input, "draft"));
    await act(async () => setTextareaValue(input, "edited"));
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBe("edited");
    expect(() => readGuestDraftsForSignIn(owner.workspaceId)).toThrow("invalid");
    await act(async () => setTextareaValue(input, ""));
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBeNull();
    expect(window.localStorage.getItem(key)).toBe("{");
  });

  it("reconciles interrupted edits without displacing another conversation", async () => {
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const input = queryChatComposerInput(getContainer())!;
    const storage = window.localStorage;
    await act(async () => setTextareaValue(input, "first"));
    const first = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const prefix = "flashcards-chat-drafts::workspace-1::" + sessionId + "::";
    const key = prefix + first.revisionId;
    const raw = storage.getItem(key)!;
    storage.setItem("flashcards-chat-drafts::workspace-1", JSON.stringify({ version: 1, draftsBySessionId: { other: first } }));
    await act(async () => setTextareaValue(input, "second"));
    expect(loadChatDraftWorkspaceState(owner.workspaceId).other).toEqual(first);
    // Recreate the durable state after publication but before predecessor cleanup.
    storage.setItem(key, raw);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(input.value).toBe("second");
    await click("chat-send-button");
    await flushAsync();
    expect(storage.getItem(key)).toBeNull();
    expect(readStoredDraftInputText(owner.workspaceId, sessionId)).toBeNull();

    await act(async () => setTextareaValue(input, "predecessor"));
    const previous = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const previousKey = prefix + previous.revisionId;
    const peer = { ...previous, inputText: "interrupted peer", updatedAt: previous.updatedAt + 10000, revisionId: crypto.randomUUID() };
    const remove = storage.removeItem.bind(storage);
    const interruption = vi.spyOn(storage, "removeItem").mockImplementation((name) => {
      if (name === previousKey) throw new DOMException("Interrupted", "SecurityError");
      remove(name);
    });
    const set = storage.setItem.bind(storage);
    const writes = vi.spyOn(storage, "setItem").mockImplementation((name, value) => {
      if (name.startsWith(prefix)) {
        writes.mockRestore();
        expect(() => storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer })).toThrow("Interrupted");
        interruption.mockRestore();
      }
      set(name, value);
    });
    await act(async () => setTextareaValue(input, "local edit"));
    expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId, previous)).toEqual(peer);
    expect(input.value).toBe("local edit");
    expect(loadChatDraftWorkspaceState(owner.workspaceId)[sessionId]).toEqual(peer);
    expect(unloadPrevented()).toBe(true);
  });

  it.each(["original", "recovered", "second recovery", "second recovery with peer"])("retires only the submitted revision (%s)", async (session) => {
    const recoverAgain = session.startsWith("second recovery");
    if (recoverAgain) {
      await renderRefusedImport();
      await click("chat-attachment-remove");
    } else {
      await renderChatPanel();
      await act(async () => setTextareaValue(queryChatComposerInput(getContainer())!, "same text"));
    }
    const accept = startChatRunMock.getMockImplementation()!;
    const gate = Promise.withResolvers<void>();
    if (session !== "original") startChatRunMock.mockRejectedValueOnce(createChatSessionIdConflictError());
    startChatRunMock.mockImplementationOnce(async (...args) => {
      await gate.promise;
      if (recoverAgain) throw new ApiErrorMock(409, "Chat changed", "CHAT_SESSION_NOT_CURRENT");
      return accept(...args);
    });
    await click("chat-send-button");
    await flushAsync();
    const sessionId = createNewChatSessionMock.mock.calls.at(-1)![0];
    const copy = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const peer = session === "second recovery" ? null : { ...copy, revisionId: crypto.randomUUID() };
    if (peer !== null) {
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer })).toBe(true);
      await act(async () => { window.dispatchEvent(new StorageEvent("storage", {
        key: "flashcards-chat-drafts::workspace-1::" + sessionId,
      })); });
    }
    if (recoverAgain) {
      getCurrentChatSnapshotMock.mockResolvedValueOnce(createChatSnapshot({ sessionId: "destination", conversationScopeId: "destination" }));
    }
    await act(async () => gate.resolve());
    await flushAsync();
    if (recoverAgain) expect(readStoredDraftInputText(owner.workspaceId, "destination")).toBe(copy.inputText);
    expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)).toEqual(peer);
    expect(queryChatComposerInput(getContainer())?.value).toBe(copy.inputText);
  });

  it("retains the saved card when the browser silently ignores its deletion", async () => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const card = { type: "card" as const, attachmentId: "attachment", cardId: "card", frontText: "Q", backText: "A", tags: [] };
    await act(async () => { expect(composer.replacePendingAttachments([card])).toBe(true); });
    vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => undefined);
    await act(async () => { expect(composer.replacePendingAttachments([])).toBe(false); });
    expect(composer.draft.pendingAttachments).toEqual([card]);
    expect(useAppDataMock().setErrorMessage).toHaveBeenCalledWith(translateMessage("en", "chatPanel.errors.draftSaveFailed", undefined));
  });

  it("preserves both ordinary revisions on a same-text collision and retry", async () => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const source = createUpdatedChatDraft({ inputText: "same message", pendingAttachments: [] });
    const destination = { ...source, updatedAt: source.updatedAt + 1, revisionId: crypto.randomUUID() };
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

  it.each([
    "first move", "retry", "first move release", "retry release", "parallel publication", "parallel publication at release", "source edit",
  ])("preserves competing edits and files at source removal (%s)", async (attempt) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    await act(async () => composer.replaceInputText("source"));
    await selectAttachmentFiles([new File(["local"], "attached.txt")]);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const files = composer.draft.pendingAttachments;
    const move = () => composer.moveDraftToSession(sessionId, source.updatedAt, "destination", composer.draft);
    if (attempt.startsWith("retry")) {
      const allow = blockRetirement(sessionId);
      await act(async () => { expect(move()).toBeNull(); });
      allow();
    }
    const destination = createUpdatedChatDraft({ inputText: "peer", pendingAttachments: [] });
    const set = window.localStorage.setItem.bind(window.localStorage);
    const prefix = attempt.endsWith("release") ? "flashcards-chat-drafts::release:" : "flashcards-chat-drafts::moving:";
    const writes = vi.spyOn(window.localStorage, "setItem").mockImplementation((key, raw) => {
      if (key.startsWith(prefix)) {
        writes.mockRestore();
        if (attempt.startsWith("parallel publication")) {
          set("flashcards-chat-drafts::workspace-1::destination::" + destination.revisionId, JSON.stringify(destination));
        } else {
          const target = attempt === "source edit" ? sessionId : "destination";
          expect(storeChatDraftWorkspaceState(owner.workspaceId, { [target]: destination })).toBe(true);
        }
      }
      set(key, raw);
    });
    if (attempt === "source edit") {
      await act(async () => { expect(move()).not.toBeNull(); });
      expect(loadChatDraftWorkspaceState(owner.workspaceId)).toMatchObject({
        [sessionId]: destination, destination: { inputText: source.inputText },
      });
      expect(composer.otherDraftFiles[0].attachment).toBe(files[0]);
      return;
    }
    await act(async () => { expect(move()).toBeNull(); });
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({ [sessionId]: source, destination });
    expect(composer.draft.pendingAttachments).toBe(files);
    await act(async () => composer.clearDraft());
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({ destination });
  });

  it.each(["late reservation", "blocked release", "contested clear"])("keeps both drafts on rollback with a %s", async (race) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    await act(async () => composer.replaceInputText("source"));
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const destination = createUpdatedChatDraft({ inputText: "peer", pendingAttachments: [] });
    const storage = window.localStorage;
    const set = storage.setItem.bind(storage);
    const remove = storage.removeItem.bind(storage);
    const rollback = vi.fn((release: string, operation: string) => {
      const copy = readGuestDraftsForSignIn(owner.workspaceId).destination;
      expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)).toBeNull();
      set("flashcards-chat-drafts::workspace-1::destination::" + destination.revisionId, JSON.stringify(destination));
      if (race === "contested clear") {
        expect(clearStoredChatDraftForSessionIfUnchanged(owner.workspaceId, "destination", copy, copy.updatedAt))
          .toEqual({ status: "failed" });
      }
      vi.spyOn(storage, "removeItem").mockImplementation((key) => {
        if (key === release && race === "blocked release") return;
        remove(key);
        if (key === release && race === "late reservation") remove(operation + ":pending");
      });
    });
    vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      set(key, value);
      if (key.startsWith("flashcards-chat-drafts::release:")) rollback(key, value);
    });
    await act(async () => {
      expect(composer.moveDraftToSession(sessionId, source.updatedAt, "destination", source)).toBeNull();
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(readGuestDraftsForSignIn(owner.workspaceId)).toEqual({ [sessionId]: source, destination });
    expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)).toEqual(source);
  });

  it.each([
    "edit", "clear", "send", "edit at cleanup", "legacy edit", "edit with blocked cleanup",
    "overlapping sends", "overlapping sends with blocked cleanup", "send at rollback", "send after index shift",
  ])("keeps a visible move committed on destination %s", async (action) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const storage = window.localStorage;
    const workspace = "flashcards-chat-drafts::workspace-1";
    if (action === "send after index shift") storage.setItem("unrelated", "1");
    if (action === "legacy edit") {
      const draft = { inputText: "source", pendingAttachments: [], updatedAt: Date.now() };
      storage.setItem(workspace, JSON.stringify({ version: 1, draftsBySessionId: { [sessionId]: draft } }));
      await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: workspace })); });
    } else await act(async () => composer.replaceInputText("source"));
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const destination = action.includes("edit") ? createUpdatedChatDraft({ inputText: "later edit", pendingAttachments: [] }) : undefined;
    const change = vi.fn(() => {
      const visible = readGuestDraftsForSignIn(owner.workspaceId);
      expect(visible[sessionId]).toBeUndefined();
      expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)).toBeNull();
      const copy = visible.destination;
      expect(copy.inputText).toBe(source.inputText);
      expect(loadStoredChatDraftForSession(owner.workspaceId, "destination")).toEqual(copy);
      const allow = destination === undefined ? blockDraftWrites() : undefined;
      const send = () => expect(clearStoredChatDraftForSessionIfUnchanged(owner.workspaceId, "destination", copy, copy.updatedAt))
        .toEqual({ status: "ok", remaining: null });
      if (action.startsWith("overlapping")) {
        const get = storage.getItem.bind(storage);
        const secondSend = vi.fn(send);
        const reads = vi.spyOn(storage, "getItem").mockImplementation((key) => {
          const value = get(key);
          if (key.endsWith(":pending") && value !== null) {
            reads.mockRestore();
            secondSend();
          }
          return value;
        });
        send();
        expect(secondSend).toHaveBeenCalledOnce();
      } else if (action === "send after index shift") {
        const key = storage.key.bind(storage);
        const scan = vi.spyOn(storage, "key").mockImplementation((index) => {
          const value = key(index);
          if (/^flashcards-chat-drafts::moving:workspace-1:[^:]+$/u.test(key(index + 1) ?? "")) {
            scan.mockRestore();
            storage.removeItem("unrelated");
          }
          return value;
        });
        send();
        expect(storage.getItem("unrelated")).toBeNull();
      } else if (action.startsWith("send")) {
        send();
      } else {
        expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination }, { destination: copy })).toBe(true);
      }
      allow?.();
    });
    const blocked = action.endsWith("blocked cleanup") || action === "send at rollback";
    const sourceKey = workspace + "::" + sessionId + "::" + source.revisionId;
    if (blocked || action === "edit at cleanup") {
      const remove = storage.removeItem.bind(storage);
      vi.spyOn(storage, "removeItem").mockImplementation((key) => {
        if (key === sourceKey && blocked) return;
        if ((action === "edit at cleanup" && key === sourceKey)
          || (action === "send at rollback" && key.startsWith("flashcards-chat-drafts::release:"))) change();
        remove(key);
      });
    }
    if (action !== "edit at cleanup" && action !== "send at rollback") {
      const set = storage.setItem.bind(storage);
      const prefix = action === "legacy edit" ? "flashcards-chat-drafts::retired:" : "flashcards-chat-drafts::release:";
      const writes = vi.spyOn(storage, "setItem").mockImplementation((key, raw) => {
        set(key, raw);
        if (!key.startsWith(prefix)) return;
        writes.mockRestore();
        change();
      });
    }
    await act(async () => {
      const moved = composer.moveDraftToSession(sessionId, source.updatedAt, "destination", source);
      if (blocked) expect(moved).toBeNull();
      else expect(moved).not.toBeNull();
    });
    expect(change).toHaveBeenCalledOnce();
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual(destination === undefined ? {} : { destination });
    expect(storage.getItem(sourceKey) !== null).toBe(blocked);
  });

  it.each(["map", "session with peer", "quota"])("acknowledges a legacy send independently of move rollback (%s)", async (mode) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const storage = window.localStorage;
    const workspace = "flashcards-chat-drafts::workspace-1";
    const source = { inputText: "sent", pendingAttachments: [], updatedAt: Date.now() };
    const peer = createUpdatedChatDraft({ inputText: "peer", pendingAttachments: [] });
    if (mode === "session with peer") storage.setItem(workspace + "::" + sessionId, JSON.stringify(source));
    else storage.setItem(workspace, JSON.stringify({ version: 1, draftsBySessionId: { [sessionId]: source } }));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: workspace })); });
    const set = storage.setItem.bind(storage);
    const accept = vi.fn(() => {
      expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)).toBeNull();
      if (mode === "session with peer") expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer })).toBe(true);
      const allow = mode === "quota" ? blockDraftWrites() : undefined;
      const result = clearStoredChatDraftForSessionIfUnchanged(owner.workspaceId, sessionId, source, source.updatedAt);
      allow?.();
      expect(result).toEqual(mode === "quota" ? { status: "failed" } : { status: "ok", remaining: mode === "map" ? null : peer });
      set(workspace + "::destination::" + peer.revisionId, JSON.stringify(peer));
    });
    const writes = vi.spyOn(storage, "setItem").mockImplementation((key, raw) => {
      set(key, raw);
      if (key.startsWith("flashcards-chat-drafts::retired:")) {
        writes.mockRestore();
        accept();
      }
    });
    await act(async () => {
      expect(composer.moveDraftToSession(sessionId, source.updatedAt, "destination", composer.draft)).toBeNull();
    });
    expect(accept).toHaveBeenCalledOnce();
    const remaining = mode === "map" ? {} : { [sessionId]: mode === "quota" ? source : peer };
    expect(readGuestDraftsForSignIn(owner.workspaceId)).toEqual({ ...remaining, destination: peer });
  });

  it.each(["release", "operation"])("reconciles an interrupted move on the %s event alone", async (event) => {
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const input = queryChatComposerInput(getContainer())!;
    await act(async () => setTextareaValue(input, "source"));
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const storage = window.localStorage;
    const key = "flashcards-chat-drafts::workspace-1::" + sessionId + "::" + source.revisionId;
    const release = "flashcards-chat-drafts::release:" + key;
    const operation = "flashcards-chat-drafts::moving:workspace-1:" + crypto.randomUUID();
    storage.setItem(operation, JSON.stringify({ source: key, destinations: [] }));
    storage.setItem(release, operation);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(input.value).toBe("");
    const changed = event === "release" ? release : operation;
    storage.removeItem(changed);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: changed })); });
    expect(input.value).toBe("source");
  });

  it("restores the source on the permission event alone while the release and operation remain", async () => {
    await renderChatPanel();
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const input = queryChatComposerInput(getContainer())!;
    await act(async () => setTextareaValue(input, "source"));
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const storage = window.localStorage;
    const id = crypto.randomUUID();
    const operation = "flashcards-chat-drafts::moving:workspace-1:" + id;
    const permission = operation + ":permission";
    const sourceKey = "flashcards-chat-drafts::release:flashcards-chat-drafts::workspace-1::" + sessionId + "::" + source.revisionId;
    const release = sourceKey + ":" + id;
    storage.setItem(operation + ":pending", "1");
    storage.setItem(operation + ":unconfirmed", "1");
    storage.setItem(permission, "1");
    storage.setItem(operation, JSON.stringify({ source: sourceKey, destinations: [] }));
    storage.setItem(release, operation);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: release })); });
    expect(input.value).toBe("");
    storage.removeItem(permission);
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: permission })); });
    expect(input.value).toBe("source");
    expect(storage.getItem(release)).toBe(operation);
    expect(storage.getItem(operation)).not.toBeNull();
  });

  it.each([
    "clear", "send", "send during release", "send beside legacy", "send beside replacement", "send after rollback",
  ])("keeps a retired recovery copy gone at quota (%s)", async (action) => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    await act(async () => composer.replaceInputText("source"));
    const card = { type: "card" as const, attachmentId: "attachment", cardId: "card", frontText: "Q", backText: "A", tags: [] };
    await act(async () => { expect(composer.replacePendingAttachments([card])).toBe(true); });
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const source = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const storage = window.localStorage;
    const prefix = "flashcards-chat-drafts::workspace-1::" + sessionId + "::";
    const original = prefix + source.revisionId;
    const backup = prefix + "move:" + source.revisionId;
    const destination = createUpdatedChatDraft({ inputText: "destination", pendingAttachments: [] });
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination })).toBe(true);
    storage.setItem(backup, JSON.stringify({ ...source, moveDestinations: [
      "flashcards-chat-drafts::workspace-1::destination::" + destination.revisionId,
    ] }));
    storage.removeItem(original);
    const set = storage.setItem.bind(storage);
    const remove = storage.removeItem.bind(storage);
    const peer = action === "send beside legacy" ? { inputText: "legacy", pendingAttachments: [], updatedAt: source.updatedAt - 1 }
      : action === "send beside replacement" || action === "send after rollback" ? createUpdatedChatDraft({ inputText: "peer source", pendingAttachments: [] }) : null;
    const competing = createUpdatedChatDraft({ inputText: "competing destination", pendingAttachments: [] });
    const retire = vi.fn(() => {
      if (action === "clear") {
        expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: undefined }, { [sessionId]: source })).toBe(true);
      } else {
        expect(clearStoredChatDraftForSessionIfUnchanged(owner.workspaceId, sessionId, source, source.updatedAt))
          .toEqual({ status: "ok", remaining: peer });
      }
    });
    const removals = vi.spyOn(storage, "removeItem").mockImplementation((key) => {
      if (key.startsWith("flashcards-chat-drafts::moving:")) {
        removals.mockRestore();
        const allow = action === "send after rollback" ? blockDraftWrites() : undefined;
        retire();
        allow?.();
      }
      remove(key);
    });
    const writes = vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
      if (!key.startsWith("flashcards-chat-drafts::release:")) return set(key, value);
      writes.mockRestore();
      if (action === "send during release" || peer !== null) {
        set(key, value);
        if (peer !== null) {
          if (action === "send beside legacy") {
            set("flashcards-chat-drafts::workspace-1", JSON.stringify({ version: 1,
              draftsBySessionId: { [sessionId]: peer } }));
          } else {
            expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: peer }, { [sessionId]: null })).toBe(true);
          }
          set("flashcards-chat-drafts::workspace-1::destination::" + competing.revisionId, JSON.stringify(competing));
        }
        if (action === "send after rollback") return;
        removals.mockRestore();
        const allow = blockDraftWrites();
        retire();
        allow();
        expect(storage.getItem(backup)).toBeNull();
        return;
      }
      const allow = blockDraftWrites();
      expect(storeChatDraftWorkspaceState(owner.workspaceId, {
        destination: createUpdatedChatDraft({ inputText: "peer", pendingAttachments: [] }),
      })).toBe(false);
      allow();
      set(key, value);
    });
    await act(async () => {
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { [sessionId]: undefined, destination },
        { [sessionId]: source, destination })).toBe(action === "send during release");
    });
    expect(retire).toHaveBeenCalledOnce();
    expect(storage.getItem(original)).toBeNull();
    expect(storage.getItem(backup)).toBeNull();
    expect(readGuestDraftsForSignIn(owner.workspaceId)).toEqual(peer === null ? { destination } : { [sessionId]: peer, destination: competing });
  });

  it("retains a pending edit and card when move verification removes the predecessor during publication", async () => {
    await renderChatPanelShell(<MemoryRouter><Probe /><ChatPanel mode="fullscreen" /></MemoryRouter>, false);
    const sessionId = createNewChatSessionMock.mock.calls[0][0];
    const input = queryChatComposerInput(getContainer())!;
    await act(async () => setTextareaValue(input, "destination"));
    const card = { type: "card" as const, attachmentId: "attachment", cardId: "card", frontText: "Q", backText: "A", tags: [] };
    await act(async () => { expect(composer.replacePendingAttachments([card])).toBe(true); });
    const previous = loadChatDraftWorkspaceState(owner.workspaceId)[sessionId];
    const source = createUpdatedChatDraft(previous);
    expect(storeChatDraftWorkspaceState(owner.workspaceId, { source })).toBe(true);
    const prefix = "flashcards-chat-drafts::workspace-1::" + sessionId + "::";
    const storage = window.localStorage;
    const set = storage.setItem.bind(storage);
    const writes = vi.spyOn(storage, "setItem").mockImplementation((key, raw) => {
      if (!key.startsWith(prefix)) return set(key, raw);
      writes.mockRestore();
      const retry = vi.spyOn(storage, "setItem").mockImplementation((name, value) => {
        set(name, value);
        if (!name.startsWith("flashcards-chat-drafts::moving:")) return;
        retry.mockRestore();
        set(key, raw);
        expect(loadStoredChatDraftForSession(owner.workspaceId, sessionId)?.inputText).toBe("pending edit");
      });
      expect(storeChatDraftWorkspaceState(owner.workspaceId, { source: undefined, [sessionId]: previous },
        { source, [sessionId]: previous })).toBe(false);
      expect(storage.getItem(prefix + previous.revisionId)).toBeNull();
    });
    await act(async () => setTextareaValue(input, "pending edit"));
    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: prefix + previous.revisionId })); });
    expect(loadChatDraftWorkspaceState(owner.workspaceId)).toEqual({ source });
    expect(input.value).toBe("pending edit");
    expect(composer.draft.pendingAttachments).toEqual([card]);
    expect(composer.getDraftNavigationBlocker()).toBe("unsaved");
    expect(unloadPrevented()).toBe(true);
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
    ["at retirement", "changed", "keep"],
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
    const destination = revision === "retyped" ? { ...copy, revisionId: crypto.randomUUID() }
      : revision === "changed" ? { ...copy, inputText: "another tab", revisionId: crypto.randomUUID() }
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
    if (timing === "at retirement") {
      const set = window.localStorage.setItem.bind(window.localStorage);
      const writes = vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
        if (name.startsWith("flashcards-chat-drafts::retired:")) {
          writes.mockRestore();
          expect(storeChatDraftWorkspaceState(owner.workspaceId, { destination })).toBe(true);
        }
        set(name, value);
      });
    }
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
    const peer = { ...saved, updatedAt: saved.updatedAt + 1, revisionId: crypto.randomUUID() };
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
    const peer = { ...saved, inputText: "Peer edit", revisionId: crypto.randomUUID() };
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
      [sessionId]: { inputText: sent.inputText, pendingAttachments: [], updatedAt: sent.updatedAt, revisionId: expect.any(String), parkedImportText: true },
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
