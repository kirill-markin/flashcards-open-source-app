import type { Locale } from "../i18n/types";

/** A recorded analytics consent decision. No decision at all is null, never a third choice value. */
export type AnalyticsConsentChoice = "granted" | "declined";

export const defaultAccentColor = "#FF6719";

export const accentTextColors = ["automatic", "black", "white"] as const;
export type AccentTextColor = (typeof accentTextColors)[number];
export const defaultAccentTextColor: AccentTextColor = "automatic";

export type AppTheme = "dark" | "light";

export const defaultAppTheme: AppTheme = "dark";

/** The Theme choice: a stored `theme`, or following the browser while `followSystemAppearance` is on. */
export type AppThemeSelection = AppTheme | "system";

export const defaultReviewTimingPreferences = {
  reviewLaterEnabled: true,
  reviewLaterDelaySeconds: 7200,
  practiceAgainSeconds: 60,
  practiceHardSeconds: 600,
  practiceGoodSeconds: 900,
  practiceEasySeconds: 1200,
  practiceLaterSeconds: 1500,
};

export type ReviewTimingPreferences = Readonly<typeof defaultReviewTimingPreferences>;
export type ReviewTimingField = keyof ReviewTimingPreferences;
export const reviewTimingFields = Object.keys(defaultReviewTimingPreferences) as ReadonlyArray<ReviewTimingField>;

export type ReviewTimingVersions = Partial<Readonly<Record<ReviewTimingField, number>>>;
// A warm snapshot cannot vouch for a verified read in this tab.
export const reviewTimingRead = Symbol("reviewTimingRead");

export type PendingReviewTiming = Readonly<{
  userId: string;
  installationId: string;
  values: Partial<ReviewTimingPreferences>;
  revisions: Partial<Readonly<Record<ReviewTimingField, string>>>;
}>;

export type AccountPreferences = ReviewTimingPreferences & Readonly<{
  /** Local overlay only. The fields beside it retain the last confirmed values for rollback. */
  pendingReviewTiming?: PendingReviewTiming;
  reviewTimingVersions?: ReviewTimingVersions;
  [reviewTimingRead]?: Readonly<{ generation: number; startedAt: number }>;
  accentColor: string;
  accentTextColor: AccentTextColor;
  theme: AppTheme;
  followSystemAppearance: boolean;
  reviewReactionAnimationsEnabled: boolean;
  aiChatSuggestionsEnabled: boolean;
  aiChatSuggestionsRevision?: string | null;
  firstReviewOnboardingCompleted: boolean;
  firstCardAdditionOnboardingCompleted?: boolean | null;
  firstCardAdditionOnboardingResetAt?: string | null;
  analyticsConsent: AnalyticsConsentChoice | null;
  /**
   * Whether this person is measured at all, or null where nobody has answered. Null reads as on:
   * the basis is legitimate interest, so only an explicit `false` turns collection off. It is not
   * `analyticsConsent`, which answers the cookie banner alone.
   */
  productAnalyticsEnabled: boolean | null;
}>;

/**
 * Who asked for an analytics preference write. `user_action` is the person answering on this
 * browser; `reconciliation` is this browser carrying over an answer it read somewhere earlier,
 * which nothing in the request can order against the stored one.
 */
export type AnalyticsPreferenceWriteOrigin = "user_action" | "reconciliation";

/**
 * One `PATCH /me/preferences` body. A field this type leaves out is a field the request does not
 * write, which is why it cannot be a loaded `AccountPreferences`: null means "no decision recorded"
 * there and the route refuses it rather than reading it as "leave alone", so every caller names the
 * one field it is changing.
 */
export type AccountPreferencesUpdate = Partial<ReviewTimingPreferences> & Readonly<{
  accentColor?: string;
  accentTextColor?: AccentTextColor;
  theme?: AppTheme;
  followSystemAppearance?: true;
  reviewReactionAnimationsEnabled?: boolean;
  aiChatSuggestionsEnabled?: boolean;
  legacySuggestionsSource?: string;
  expectedSuggestionsRevision?: string;
  firstReviewOnboardingCompleted?: boolean;
  firstCardAdditionOnboardingCompleted?: boolean;
  analyticsConsent?: AnalyticsConsentChoice;
  productAnalyticsEnabled?: boolean;
  /** The interface language on screen, the same tag analytics events carry as `uiLocale`. */
  locale?: Locale;
  /**
   * Who asked for the value beside it, one field per decision because one body can carry a person's
   * press on one and a reconciled answer on the other. Omitted is `user_action` on the route, which
   * is what every control a person presses wants, so only a reconciliation carrying an answer it
   * read earlier has to name it: the route refuses to overwrite a stored `declined` with a
   * `reconciliation` `granted`, and a stored `false` with a `reconciliation` `true`, because the two
   * answers cannot be ordered.
   */
  analyticsConsentOrigin?: AnalyticsPreferenceWriteOrigin;
  productAnalyticsEnabledOrigin?: AnalyticsPreferenceWriteOrigin;
}>;

export type AccountPreferencesEnvelope = Readonly<{
  preferences: AccountPreferences;
}>;

export type BrowserGuestCapabilities = Readonly<{
  isGuest: true;
  platformFundedAi: boolean;
  ownKeyAi: true;
  requiresAccountLinking: true;
}>;

export type SessionInfo = Readonly<{
  userId: string;
  canonicalAccountId?: string;
  linkedAccountIds?: ReadonlyArray<string>;
  selectedWorkspaceId: string | null;
  authTransport: string;
  browserGuestCapabilities?: BrowserGuestCapabilities | null;
  csrfToken: string | null;
  preferences: AccountPreferences;
  profile: Readonly<{
    email: string | null;
    locale: string;
    createdAt: string;
  }>;
}>;

export type CloudAccountState = "disconnected" | "linking-ready" | "linked" | "guest";

export type WorkspaceSummary = Readonly<{
  workspaceId: string;
  name: string;
  createdAt: string;
  isSelected: boolean;
  isVisible?: boolean;
}>;

export type WorkspaceDeletePreview = Readonly<{
  workspaceId: string;
  workspaceName: string;
  activeCardCount: number;
  confirmationText: string;
  isLastAccessibleWorkspace: boolean;
}>;

export type DeleteWorkspaceResponse = Readonly<{
  ok: true;
  deletedWorkspaceId: string;
  deletedCardsCount: number;
  workspace: WorkspaceSummary;
}>;

export const resetWorkspaceProgressConfirmationText: string = "reset all progress for all cards in this workspace";

export type WorkspaceResetProgressPreview = Readonly<{
  workspaceId: string;
  workspaceName: string;
  cardsToResetCount: number;
  confirmationText: string;
}>;

export type ResetWorkspaceProgressResponse = Readonly<{
  ok: true;
  workspaceId: string;
  cardsResetCount: number;
}>;

export type Workspace = Readonly<{
  workspaceId: string;
  name: string;
  createdAt: string;
}>;

export type UserSettings = Readonly<{
  userId: string;
  workspaceId: string;
  email: string | null;
  locale: string;
  createdAt: string;
}>;

export type CloudSettings = Readonly<{
  installationId: string;
  cloudState: CloudAccountState;
  linkedUserId: string | null;
  linkedWorkspaceId: string | null;
  linkedEmail: string | null;
  onboardingCompleted: boolean;
  updatedAt: string;
}>;

export type HomeSnapshot = Readonly<{
  deckCount: number;
  totalCards: number;
  dueCount: number;
  newCount: number;
  reviewedCount: number;
}>;
