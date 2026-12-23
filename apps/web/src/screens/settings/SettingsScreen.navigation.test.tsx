// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import ReactDOM from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDataContextValue } from "../../appData";
import { AppErrorDialogProvider } from "../../appError/AppErrorContext";
import { I18nProvider } from "../../i18n";
import {
  accountDangerZoneRoute,
  accountStatusRoute,
  buildWorkspaceRoute,
  settingsAIChatSuggestionsRoute,
  settingsCurrentWorkspaceRoute,
  settingsFeedbackRoute,
  settingsHubRoute,
  settingsLanguageRoute,
  settingsLeaderboardParticipationRoute,
  settingsNotificationsRoute,
  settingsReviewAnimationsRoute,
  settingsSchedulerRoute,
  settingsServerRoute,
  shareRoute,
} from "../../routes";
import type {
  Card,
  Deck,
  ResetWorkspaceProgressResponse,
  ReviewFilter,
  WorkspaceResetProgressPreview,
} from "../../types";
import { SettingsScreen } from "./SettingsScreen";

const testWorkspaceId: string = "workspace-1";

function workspacePath(appPath: string): string {
  return buildWorkspaceRoute(testWorkspaceId, appPath);
}

const {
  useAppDataMock,
  isTestModeEnabledRef,
} = vi.hoisted(() => ({
  useAppDataMock: vi.fn(),
  isTestModeEnabledRef: { current: false },
}));

vi.mock("../../appData", () => ({
  useAppData: useAppDataMock,
}));

vi.mock("../../testMode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../testMode")>();
  return {
    ...actual,
    useTestMode: () => ({
      isTestModeEnabled: isTestModeEnabledRef.current,
    }),
  };
});

type Mutable<Type> = {
  -readonly [Key in keyof Type]: Type[Key];
};

type SettingsScreenTestHarness = Readonly<{
  clickRow: (testId: string) => Promise<void>;
  getContainer: () => HTMLDivElement;
  renderSettingsScreen: () => Promise<void>;
}>;

type NavigatorWithOptionalShare = Navigator & {
  share?: (data: ShareData) => Promise<void>;
};

function throwNotUsed(functionName: string): never {
  throw new Error(`${functionName} was not expected in this test`);
}

function createStorageMock(): Storage {
  const state = new Map<string, string>();

  return {
    get length(): number {
      return state.size;
    },
    clear(): void {
      state.clear();
    },
    getItem(key: string): string | null {
      return state.get(key) ?? null;
    },
    key(index: number): string | null {
      return [...state.keys()][index] ?? null;
    },
    removeItem(key: string): void {
      state.delete(key);
    },
    setItem(key: string, value: string): void {
      state.set(key, value);
    },
  };
}

function createAppData(): Mutable<AppDataContextValue> {
  return {
    sessionLoadState: "ready",
    sessionVerificationState: "verified",
    isSessionVerified: true,
    sessionErrorMessage: "",
    sessionTechnicalError: null,
    session: {
      userId: "user-1",
      selectedWorkspaceId: testWorkspaceId,
      authTransport: "session",
      csrfToken: "csrf-token-1",
      preferences: {
        accentColor: "#FF6719",
        accentTextColor: "automatic",
        theme: "dark",
        followSystemAppearance: false,
        reviewReactionAnimationsEnabled: true,
        aiChatSuggestionsEnabled: true,
        firstReviewOnboardingCompleted: true,
      },
      profile: {
        email: "user@example.com",
        locale: "en",
        createdAt: "2026-03-10T00:00:00.000Z",
      },
    },
    activeWorkspace: {
      workspaceId: testWorkspaceId,
      name: "Primary",
      createdAt: "2026-03-10T00:00:00.000Z",
      isSelected: true,
    },
    availableWorkspaces: [],
    isChoosingWorkspace: false,
    workspaceSettings: {
      algorithm: "fsrs-6",
      desiredRetention: 0.9,
      learningStepsMinutes: [1, 10],
      relearningStepsMinutes: [10],
      maximumIntervalDays: 36500,
      enableFuzz: true,
      clientUpdatedAt: "2026-03-10T00:00:00.000Z",
      lastModifiedByReplicaId: "replica-1",
      lastOperationId: "operation-1",
      updatedAt: "2026-03-10T00:00:00.000Z",
    },
    cloudSettings: {
      installationId: "installation-1",
      cloudState: "linked",
      linkedUserId: "user-1",
      linkedWorkspaceId: testWorkspaceId,
      linkedEmail: "user@example.com",
      onboardingCompleted: true,
      updatedAt: "2026-03-10T00:00:00.000Z",
    },
    localReadVersion: 0,
    localCardCount: 0,
    isSyncing: false,
    selectedReviewFilter: { kind: "allCards" } satisfies ReviewFilter,
    errorMessage: "",
    technicalError: null,
    setErrorMessage: vi.fn(),
    setAccountPreferences: vi.fn(),
    firstReviewOnboardingCompleted: true,
    setFirstReviewOnboardingCompleted: vi.fn(async (): Promise<void> => undefined),
    firstCardAdditionOnboardingCompleted: true,
    reconcileCardAdditionOnboarding: vi.fn(),
    setFirstCardAdditionOnboardingCompleted: vi.fn(async (): Promise<void> => undefined),
    refreshAccountPreferences: vi.fn(async () => ({
      accentColor: "#FF6719",
      accentTextColor: "automatic",
      theme: "dark",
      followSystemAppearance: false,
      reviewReactionAnimationsEnabled: true,
      aiChatSuggestionsEnabled: true,
      firstReviewOnboardingCompleted: true,
    })),
    refreshConnectedAccount: vi.fn(async (): Promise<void> => undefined),
    initialize: vi.fn(async (): Promise<void> => undefined),
    chooseWorkspace: vi.fn(async (_workspaceId: string): Promise<void> => undefined),
    createWorkspace: vi.fn(async (_name: string): Promise<null> => null),
    renameWorkspace: vi.fn(async (_workspaceId: string, _name: string): Promise<void> => undefined),
    deleteWorkspace: vi.fn(async (_workspaceId: string, _confirmationText: string): Promise<void> => undefined),
    loadWorkspaceResetProgressPreview: vi.fn(async (_workspaceId: string): Promise<WorkspaceResetProgressPreview> => throwNotUsed("loadWorkspaceResetProgressPreview")),
    resetWorkspaceProgress: vi.fn(async (_workspaceId: string, _confirmationText: string): Promise<ResetWorkspaceProgressResponse> => throwNotUsed("resetWorkspaceProgress")),
    runSync: vi.fn(async (): Promise<void> => undefined),
    requireActiveWorkspaceSync: vi.fn(async (): Promise<void> => undefined),
    runMediaUploadTransfers: vi.fn(),
    refreshLocalData: vi.fn(async (): Promise<void> => undefined),
    getCardById: vi.fn(async (_cardId: string): Promise<Card> => throwNotUsed("getCardById")),
    getDeckById: vi.fn(async (_deckId: string): Promise<Deck> => throwNotUsed("getDeckById")),
    createCardItem: vi.fn(async (_input): Promise<Card> => throwNotUsed("createCardItem")),
    createDeckItem: vi.fn(async (_input): Promise<Deck> => throwNotUsed("createDeckItem")),
    updateCardItem: vi.fn(async (_cardId: string, _input): Promise<Card> => throwNotUsed("updateCardItem")),
    updateDeckItem: vi.fn(async (_deckId: string, _input): Promise<Deck> => throwNotUsed("updateDeckItem")),
    deleteCardItem: vi.fn(async (_cardId: string): Promise<Card> => throwNotUsed("deleteCardItem")),
    deleteDeckItem: vi.fn(async (_deckId: string): Promise<Deck> => throwNotUsed("deleteDeckItem")),
    selectReviewFilter: vi.fn(),
    openReview: vi.fn(),
    submitReviewItem: vi.fn(async (_cardId: string, _rating: 0 | 1 | 2 | 3): Promise<Card> => throwNotUsed("submitReviewItem")),
  };
}

function clickElement(element: Element): void {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

function LocationProbe(): ReactElement {
  const location = useLocation();

  return <span data-testid="location-pathname">{location.pathname}</span>;
}

function setupSettingsScreenTest(): SettingsScreenTestHarness {
  let container: HTMLDivElement | null = null;
  let root: ReactDOM.Root | null = null;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    isTestModeEnabledRef.current = false;
    useAppDataMock.mockReset();
    useAppDataMock.mockReturnValue(createAppData());
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: createStorageMock(),
    });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: undefined,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = ReactDOM.createRoot(container);
  });

  afterEach(() => {
    const currentRoot = root;
    if (currentRoot !== null) {
      act(() => currentRoot.unmount());
    }
    container?.remove();
    container = null;
    root = null;
    vi.restoreAllMocks();
  });

  function getContainer(): HTMLDivElement {
    if (container === null) {
      throw new Error("Settings test container is not ready");
    }

    return container;
  }

  async function renderSettingsScreen(): Promise<void> {
    const currentRoot = root;
    if (currentRoot === null) {
      throw new Error("Settings test root is not ready");
    }

    await act(async () => {
      currentRoot.render(
        <I18nProvider>
          <AppErrorDialogProvider>
            <MemoryRouter initialEntries={[workspacePath(settingsHubRoute)]}>
              <SettingsScreen />
              <LocationProbe />
            </MemoryRouter>
          </AppErrorDialogProvider>
        </I18nProvider>,
      );
    });
  }

  async function clickRow(testId: string): Promise<void> {
    const row = getContainer().querySelector(`[data-testid='${testId}']`);
    if (!(row instanceof HTMLAnchorElement)) {
      throw new Error(`Settings row ${testId} was not found`);
    }

    await act(async () => {
      clickElement(row);
    });
  }

  return {
    clickRow,
    getContainer,
    renderSettingsScreen,
  };
}

const {
  clickRow,
  getContainer,
  renderSettingsScreen,
} = setupSettingsScreenTest();

function textContent(): string {
  return getContainer().textContent ?? "";
}

function expectGroupLabelNotClickable(label: string): void {
  const heading = Array.from(getContainer().querySelectorAll("h2")).find((element) => element.textContent === label);
  expect(heading).toBeTruthy();
  expect(heading?.closest("a,button")).toBeNull();
}

function expectRowVisible(testId: string): void {
  expect(getContainer().querySelector(`[data-testid='${testId}']`)).not.toBeNull();
}

async function clickButton(testId: string): Promise<void> {
  const button = getContainer().querySelector(`[data-testid='${testId}']`);
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Settings button ${testId} was not found`);
  }

  await act(async () => {
    clickElement(button);
  });
}

function rowIndex(testId: string): number {
  const rows = Array.from(getContainer().querySelectorAll("[data-testid]"));
  const index = rows.findIndex((row) => row.getAttribute("data-testid") === testId);
  if (index === -1) {
    throw new Error(`Settings row ${testId} was not found`);
  }

  return index;
}

function currentPathname(): string {
  const location = getContainer().querySelector("[data-testid='location-pathname']");
  if (location === null) {
    throw new Error("Location probe was not found");
  }

  return location.textContent ?? "";
}

describe("SettingsScreen navigation", () => {
  it("renders the shared first-level settings tree without clickable group labels", async () => {
    await renderSettingsScreen();

    expect(textContent()).toContain("Account");
    expect(textContent()).toContain("Style");
    expect(textContent()).toContain("Share");
    expect(textContent()).toContain("Feedback");
    expect(textContent()).toContain("General");
    expect(textContent()).toContain("Support");
    expect(textContent()).toContain("Advanced");
    expectGroupLabelNotClickable("Account");
    expectGroupLabelNotClickable("Style");
    expectGroupLabelNotClickable("Share");
    expectGroupLabelNotClickable("Feedback");
    expectGroupLabelNotClickable("General");
    expectGroupLabelNotClickable("Support");
    expectGroupLabelNotClickable("Advanced");

    [
      "settings-row-account-status",
      "settings-row-current-workspace",
      "settings-row-subscription",
      "settings-row-theme",
      "settings-row-accent-color",
      "settings-row-accent-text-color",
      "settings-row-review-animations",
      "settings-row-ai-chat-suggestions",
      "settings-row-review-reminders",
      "settings-row-leaderboard-participation",
      "settings-row-language",
      "settings-row-access",
      "settings-row-feedback",
      "settings-row-support",
      "settings-row-legal",
      "settings-row-open-source",
      "settings-row-own-openai-key",
      "settings-row-scheduling",
      "settings-row-agent-connections",
      "settings-row-server",
      "settings-row-device-diagnostics",
      "settings-row-analytics",
      "settings-row-reset-study-progress",
      "settings-row-delete-current-workspace",
      "settings-row-delete-account",
      "settings-row-review-app-store",
      "settings-row-private-feedback",
    ].forEach(expectRowVisible);
    expectRowVisible("settings-invite-open");
    expectRowVisible("settings-share-app-open");
    expect(getContainer().querySelector("[data-testid='settings-invite-open']")?.textContent).toBe("Add friend");
    expect(rowIndex("settings-row-subscription")).toBeLessThan(rowIndex("settings-group-feedback"));
    expect(rowIndex("settings-group-feedback")).toBeLessThan(rowIndex("settings-row-review-app-store"));
    expect(rowIndex("settings-row-review-app-store")).toBeLessThan(rowIndex("settings-row-private-feedback"));
    expect(rowIndex("settings-row-private-feedback")).toBeLessThan(rowIndex("settings-invite-open"));
    expect(rowIndex("settings-invite-open")).toBeLessThan(rowIndex("settings-share-app-open"));
    expect(rowIndex("settings-share-app-open")).toBeLessThan(rowIndex("settings-row-account-status"));
    expect(rowIndex("settings-row-private-feedback")).toBeLessThan(rowIndex("settings-row-account-status"));
    expect(rowIndex("settings-row-account-status")).toBeLessThan(rowIndex("settings-row-current-workspace"));
    expect(rowIndex("settings-row-current-workspace")).toBeLessThan(rowIndex("settings-row-theme"));
    expect(rowIndex("settings-row-theme")).toBeLessThan(rowIndex("settings-row-accent-color"));
    expect(rowIndex("settings-row-accent-color")).toBeLessThan(rowIndex("settings-row-accent-text-color"));
    expect(rowIndex("settings-row-accent-text-color")).toBeLessThan(rowIndex("settings-row-review-animations"));
    expect(rowIndex("settings-row-review-animations")).toBeLessThan(rowIndex("settings-row-ai-chat-suggestions"));
    expect(rowIndex("settings-row-ai-chat-suggestions")).toBeLessThan(rowIndex("settings-row-review-reminders"));
    expect(rowIndex("settings-row-review-reminders")).toBeLessThan(rowIndex("settings-row-leaderboard-participation"));
    expect(rowIndex("settings-row-leaderboard-participation")).toBeLessThan(rowIndex("settings-row-language"));
    expect(rowIndex("settings-row-support")).toBeLessThan(rowIndex("settings-row-legal"));
    expect(rowIndex("settings-row-open-source")).toBeLessThan(rowIndex("settings-row-own-openai-key"));
    expect(rowIndex("settings-row-own-openai-key")).toBeLessThan(rowIndex("settings-row-scheduling"));
    expect(rowIndex("settings-row-device-diagnostics")).toBeLessThan(rowIndex("settings-row-analytics"));
    expect(rowIndex("settings-row-analytics")).toBeLessThan(rowIndex("settings-row-reset-study-progress"));
    expect(getContainer().querySelector("[data-testid='settings-row-test']")).toBeNull();
    [
      "settings-row-decks",
      "settings-row-tags",
      "settings-row-import",
      "settings-row-export",
    ].forEach((testId) => {
      expect(getContainer().querySelector(`[data-testid='${testId}']`)).toBeNull();
    });
  });

  it("shows the Test row under Advanced when test mode is enabled", async () => {
    isTestModeEnabledRef.current = true;

    await renderSettingsScreen();

    expectRowVisible("settings-row-test");
  });

  it("opens the shared friend invite dialog from Settings", async () => {
    await renderSettingsScreen();

    await clickButton("settings-invite-open");

    expect(document.body.querySelector("[data-testid='progress-leaderboard-invite-name-input']")).not.toBeNull();
  });

  it("opens the invite sign-in prompt from Settings for unlinked accounts", async () => {
    useAppDataMock.mockReturnValue({
      ...createAppData(),
      cloudSettings: null,
    });

    await renderSettingsScreen();

    await clickButton("settings-invite-open");

    expect(document.body.querySelector("[data-testid='progress-leaderboard-invite-sign-in']")).not.toBeNull();
  });

  it("opens the native app share sheet from Settings", async () => {
    const shareMock = vi.fn(async (_data: ShareData): Promise<void> => undefined);
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: shareMock,
    });

    await renderSettingsScreen();

    await clickButton("settings-share-app-open");

    expect(shareMock).toHaveBeenCalledWith({
      title: "Study with Nibomo",
      text: "Open Nibomo on iOS, Android, or the web.",
      url: `${window.location.origin}${shareRoute}`,
    });
    expect(getContainer().querySelector("[data-testid='settings-share-app-status']")?.textContent).toBe("Share sheet opened.");
  });

  it("shows an explicit app share error when native sharing is unavailable", async () => {
    await renderSettingsScreen();

    await clickButton("settings-share-app-open");

    expect((navigator as NavigatorWithOptionalShare).share).toBeUndefined();
    expect(getContainer().querySelector("[data-testid='settings-share-app-error']")?.textContent).toBe("Sharing is not available in this browser.");
  });

  it("navigates representative root rows to their detail routes", async () => {
    await renderSettingsScreen();

    await clickRow("settings-row-account-status");
    expect(currentPathname()).toBe(workspacePath(accountStatusRoute));

    await clickRow("settings-row-current-workspace");
    expect(currentPathname()).toBe(workspacePath(settingsCurrentWorkspaceRoute));

    await clickRow("settings-row-language");
    expect(currentPathname()).toBe(workspacePath(settingsLanguageRoute));

    await clickRow("settings-row-review-reminders");
    expect(currentPathname()).toBe(workspacePath(settingsNotificationsRoute));

    await clickRow("settings-row-review-animations");
    expect(currentPathname()).toBe(workspacePath(settingsReviewAnimationsRoute));

    await clickRow("settings-row-ai-chat-suggestions");
    expect(currentPathname()).toBe(workspacePath(settingsAIChatSuggestionsRoute));

    await clickRow("settings-row-leaderboard-participation");
    expect(currentPathname()).toBe(workspacePath(settingsLeaderboardParticipationRoute));

    await clickRow("settings-row-scheduling");
    expect(currentPathname()).toBe(workspacePath(settingsSchedulerRoute));

    await clickRow("settings-row-server");
    expect(currentPathname()).toBe(workspacePath(settingsServerRoute));

    await clickRow("settings-row-delete-account");
    expect(currentPathname()).toBe(workspacePath(accountDangerZoneRoute));
  });

  it("navigates both feedback rows to the feedback settings screen", async () => {
    await renderSettingsScreen();

    await clickRow("settings-row-private-feedback");
    expect(currentPathname()).toBe(workspacePath(settingsFeedbackRoute));

    await clickRow("settings-row-feedback");

    expect(currentPathname()).toBe(workspacePath(settingsFeedbackRoute));
  });

  it("opens the locale-neutral App Store listing externally", async () => {
    await renderSettingsScreen();

    const reviewLink = getContainer().querySelector("[data-testid='settings-row-review-app-store']");
    expect(reviewLink).toBeInstanceOf(HTMLAnchorElement);
    expect(reviewLink?.getAttribute("href")).toBe("https://apps.apple.com/app/id6760538964");
    expect(reviewLink?.getAttribute("target")).toBe("_blank");
    expect(reviewLink?.getAttribute("rel")).toBe("noreferrer");
  });
});
