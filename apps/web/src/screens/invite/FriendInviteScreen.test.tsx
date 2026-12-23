// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import ReactDOM from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppErrorDialogProvider } from "../../appError/AppErrorContext";
import { I18nProvider } from "../../i18n";
import { progressLeaderboardRoute } from "../../routes";
import type { SessionInfo } from "../../types";
import { defaultReviewTimingPreferences } from "../../types/account";
import { FriendInviteScreen } from "./FriendInviteScreen";

const {
  acceptFriendInvitationMock,
  clearPersistedProgressLeaderboardMock,
  probeBrowserGuestSessionMock,
  useAppDataMock,
  invalidateServerProgressMock,
  previewFriendInvitationMock,
} = vi.hoisted(() => ({
  acceptFriendInvitationMock: vi.fn(),
  clearPersistedProgressLeaderboardMock: vi.fn(),
  probeBrowserGuestSessionMock: vi.fn(),
  useAppDataMock: vi.fn(),
  invalidateServerProgressMock: vi.fn(),
  previewFriendInvitationMock: vi.fn(),
}));

vi.mock("../../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../api")>();
  return {
    ...actual,
    acceptFriendInvitation: acceptFriendInvitationMock,
    buildLoginUrl: (returnUrl: string, localeHint: string): string => (
      `https://auth.example.test/login?redirect_uri=${encodeURIComponent(returnUrl)}&locale=${encodeURIComponent(localeHint)}`
    ),
    isAuthRedirectError: (_error: unknown): boolean => false,
    previewFriendInvitation: previewFriendInvitationMock,
  };
});

vi.mock("../../api/endpoints/guestAuth", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api/endpoints/guestAuth")>(),
  probeBrowserGuestSession: probeBrowserGuestSessionMock,
}));

vi.mock("../../localDb/sync/cloudSettings", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../localDb/sync/cloudSettings")>(),
  loadCloudSettings: async () => null,
}));

vi.mock("../../appData", () => ({
  AppDataProvider: (props: Readonly<{ children: ReactNode }>): ReactNode => props.children,
  useAppData: useAppDataMock,
}));

vi.mock("../../appData/progress/invalidation/progressInvalidation", () => ({
  invalidateServerProgress: invalidateServerProgressMock,
}));

vi.mock("../../appData/progress/storage/progressStorage", () => ({
  clearPersistedProgressLeaderboard: clearPersistedProgressLeaderboardMock,
}));

function createSession(): SessionInfo {
  return {
    userId: "user-1",
    selectedWorkspaceId: "workspace-1",
    authTransport: "session",
    csrfToken: "csrf-token-1",
    preferences: {
      ...defaultReviewTimingPreferences,
      accentColor: "#FF6719",
      accentTextColor: "automatic",
      theme: "dark",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: true,
      aiChatSuggestionsEnabled: true,
      firstReviewOnboardingCompleted: true,
      analyticsConsent: null,
      productAnalyticsEnabled: null,
    },
    profile: {
      email: "user@example.com",
      locale: "en",
      createdAt: "2026-04-10T00:00:00.000Z",
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (valueSetter === undefined) {
    throw new Error("HTMLInputElement value setter is unavailable");
  }

  valueSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function waitForEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("FriendInviteScreen", () => {
  let container: HTMLDivElement;
  let root: ReactDOM.Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);
    previewFriendInvitationMock.mockReset();
    probeBrowserGuestSessionMock.mockReset();
    probeBrowserGuestSessionMock.mockResolvedValue({ registeredSession: { present: true }, guestSession: { status: "absent" } });
    useAppDataMock.mockReset();
    useAppDataMock.mockReturnValue({
      sessionLoadState: "ready", isSessionVerified: true, session: createSession(),
      cloudSettings: null, sessionTechnicalError: null, sessionErrorMessage: "", initialize: vi.fn(),
    });
    acceptFriendInvitationMock.mockReset();
    clearPersistedProgressLeaderboardMock.mockReset();
    invalidateServerProgressMock.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  async function renderInviteScreen(): Promise<void> {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/invite/raw-token"]}>
          <I18nProvider>
            <AppErrorDialogProvider>
              <Routes>
                <Route path="/invite/:token" element={<FriendInviteScreen />} />
              </Routes>
            </AppErrorDialogProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    await waitForEffects();
  }

  it("renders inactive invite copy without loading a session", async () => {
    previewFriendInvitationMock.mockResolvedValue({ status: "inactive" });

    await renderInviteScreen();

    expect(container.querySelector("[data-testid='friend-invite-inactive']")).not.toBeNull();
    expect(container.textContent).toContain("This link is no longer active. Ask for a new one.");
    expect(probeBrowserGuestSessionMock).not.toHaveBeenCalled();
    expect(useAppDataMock).not.toHaveBeenCalled();
  });

  it("renders preview failures without inactive invite copy", async () => {
    previewFriendInvitationMock.mockRejectedValue(new Error("Preview request failed"));

    await renderInviteScreen();

    expect(container.querySelector("[data-testid='friend-invite-error']")).not.toBeNull();
    expect(container.querySelector("[data-testid='friend-invite-inactive']")).toBeNull();
    expect(container.textContent).toContain("A technical error occurred. Try again or restart the app.");
    expect(probeBrowserGuestSessionMock).not.toHaveBeenCalled();
    expect(useAppDataMock).not.toHaveBeenCalled();
  });

  it("accepts an active invite and renders the success links", async () => {
    previewFriendInvitationMock.mockResolvedValue({
      status: "active",
      expiresAt: "2026-04-22T10:00:00.000Z",
    });
    acceptFriendInvitationMock.mockResolvedValue({ status: "accepted" });

    await renderInviteScreen();

    const input = container.querySelector("[data-testid='friend-invite-display-name-input']");
    if (!(input instanceof HTMLInputElement)) {
      throw new Error("Invite display name input was not found");
    }
    const acceptButton = container.querySelector("[data-testid='friend-invite-accept-button']");
    if (!(acceptButton instanceof HTMLButtonElement)) {
      throw new Error("Invite accept button was not found");
    }

    await act(async () => {
      setInputValue(input, "Alex");
      acceptButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(acceptFriendInvitationMock).toHaveBeenCalledWith("raw-token", {
      inviterDisplayName: "Alex",
    });
    expect(clearPersistedProgressLeaderboardMock).toHaveBeenCalledTimes(1);
    expect(invalidateServerProgressMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-testid='friend-invite-success']")).not.toBeNull();
    expect(container.textContent).toContain("You are now friends");
    expect(container.textContent).toContain("Mobile apps require signing in with the same email.");
    expect(container.querySelector("[data-testid='friend-invite-success-grid']")).not.toBeNull();
    const webLink = container.querySelector("[data-testid='friend-invite-success-link-web']");
    if (!(webLink instanceof HTMLAnchorElement)) {
      throw new Error("Invite web app link was not found");
    }
    expect(webLink.getAttribute("href")).toBe(`${window.location.origin}${progressLeaderboardRoute}`);
    expect(webLink.getAttribute("target")).toBe("_blank");
  });

  it("keeps accept disabled until a display name is entered", async () => {
    previewFriendInvitationMock.mockResolvedValue({
      status: "active",
      expiresAt: "2026-04-22T10:00:00.000Z",
    });

    await renderInviteScreen();

    const acceptButton = container.querySelector("[data-testid='friend-invite-accept-button']");
    if (!(acceptButton instanceof HTMLButtonElement)) {
      throw new Error("Invite accept button was not found");
    }

    expect(acceptButton.disabled).toBe(true);
    expect(acceptFriendInvitationMock).not.toHaveBeenCalled();
  });
});
