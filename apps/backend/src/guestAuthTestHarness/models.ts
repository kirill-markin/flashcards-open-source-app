import type { AccentTextColor } from "../auth/ensureUser";
import type { CardStatus } from "../cards/status";

export type GuestSessionState = Readonly<{
  session_id: string;
  session_secret_hash: string;
  user_id: string;
  platform: "ios" | "android" | null;
  analytics_consent: "granted" | "declined" | null;
  product_analytics_enabled: boolean | null;
  revoked_at: string | null;
}>;

export type UserSettingsState = Readonly<{
  accent_color: string;
  accent_text_color: AccentTextColor;
  theme: "dark" | "light";
  follow_system_appearance: boolean;
  user_id: string;
  workspace_id: string | null;
  email: string | null;
  analytics_consent: "granted" | "declined" | null;
  product_analytics_enabled: boolean | null;
  first_review_onboarding_completed: boolean;
  first_card_addition_onboarding_completed: boolean;
  progress_time_zone: string | null;
  paywall_intro_shown_at: string | null;
  paywall_intro_local_date: string | null;
  paywall_intro_time_zone: string | null;
  paywall_follow_up_shown_at: string | null;
  paywall_last_shown_at: string | null;
  paywall_periodic_shown_at: string | null;
  paywall_chat_result_shown_at: string | null;
  paywall_app_open_shown_at: string | null;
}>;

export type WorkspaceState = Readonly<{
  workspace_id: string;
  name: string;
  created_at: string;
  fsrs_algorithm: string;
  fsrs_desired_retention: number;
  fsrs_learning_steps_minutes: ReadonlyArray<number>;
  fsrs_relearning_steps_minutes: ReadonlyArray<number>;
  fsrs_maximum_interval_days: number;
  fsrs_enable_fuzz: boolean;
  fsrs_client_updated_at: string;
  fsrs_last_modified_by_replica_id: string;
  fsrs_last_operation_id: string;
  fsrs_updated_at: string;
}>;

export type WorkspaceReplicaState = Readonly<{
  replica_id: string;
  workspace_id: string;
  user_id: string;
  actor_kind: "client_installation" | "workspace_seed" | "workspace_reset" | "agent_connection" | "ai_chat";
  installation_id: string | null;
  actor_key: string | null;
  platform: "ios" | "android" | "web" | "system";
  app_version: string | null;
  created_at: string;
  last_seen_at: string;
}>;

export type InstallationState = Readonly<{
  installation_id: string;
  user_id: string;
  platform: "ios" | "android" | "web";
  app_version: string | null;
  os_name: string | null;
  device_type: string | null;
  is_automation: boolean;
}>;

export type CardState = Readonly<{
  card_id: string;
  workspace_id: string;
  front_text: string;
  back_text: string;
  card_type?: string;
  status?: CardStatus;
  metadata?: Readonly<{
    version: 1;
    source: Readonly<{
      label: string | null;
      author: string | null;
      comment: string | null;
      createdAt: string | null;
      importedAt: string | null;
      importId: string | null;
    }> | null;
  }>;
  tags: ReadonlyArray<string>;
  effort_level: string;
  due_at: string | null;
  created_at: string;
  reps: number;
  lapses: number;
  fsrs_card_state: string;
  fsrs_step_index: number | null;
  fsrs_stability: number | null;
  fsrs_difficulty: number | null;
  fsrs_last_reviewed_at: string | null;
  fsrs_scheduled_days: number | null;
  client_updated_at: string;
  last_modified_by_replica_id: string;
  last_operation_id: string;
  updated_at: string;
  deleted_at: string | null;
}>;

export type DeckState = Readonly<{
  deck_id: string;
  workspace_id: string;
  name: string;
  filter_definition: Readonly<Record<string, unknown>>;
  created_at: string;
  client_updated_at: string;
  last_modified_by_replica_id: string;
  last_operation_id: string;
  updated_at: string;
  deleted_at: string | null;
}>;

export type ReviewEventState = Readonly<{
  review_event_id: string;
  workspace_id: string;
  card_id: string;
  replica_id: string;
  client_event_id: string;
  rating: number;
  reviewed_at_client: string;
  reviewed_at_server: string;
  reviewed_time_zone?: string | null;
  reviewed_local_date?: string | null;
  reviewed_time_zone_source?: string | null;
  // Immutable authorship. Optional because seeded historical fixtures may predate it;
  // new harness inserts populate it from the request scope, like the real backend.
  reviewed_by_user_id?: string | null;
}>;

export type MediaBlobState = Readonly<{
  media_blob_id: string;
  sha256: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  normalization_version: string;
  created_at: string;
  updated_at: string;
}>;

export type MediaAssetState = Readonly<{
  media_asset_id: string;
  workspace_id: string;
  media_blob_id: string;
  source_url: string | null;
  created_at: string;
  client_updated_at: string;
  last_modified_by_replica_id: string;
  last_operation_id: string;
  updated_at: string;
  deleted_at: string | null;
}>;

export type WorkspaceMembershipRole = "owner" | "member";

export type GuestUpgradeHistoryState = Readonly<{
  upgrade_id: string;
  source_guest_user_id: string;
  source_guest_workspace_id: string;
  source_guest_session_id: string;
  source_guest_session_secret_hash: string | null;
  target_subject_user_id: string;
  target_user_id: string;
  target_workspace_id: string;
  selection_type: string;
  requested_existing_workspace_id?: string | null;
  dropped_entities: Readonly<{
    cardIds: ReadonlyArray<string>;
    deckIds: ReadonlyArray<string>;
    reviewEventIds: ReadonlyArray<string>;
    mediaAssetIds?: ReadonlyArray<string>;
  }> | null;
}>;

export type GuestReplicaAliasState = Readonly<{
  source_guest_replica_id: string;
  upgrade_id: string;
  target_replica_id: string;
}>;

export type HotChangeState = Readonly<{
  change_id: number;
  workspace_id: string;
  entity_type: string;
  entity_id: string;
}>;

export type FeedbackPromptEventState = Readonly<{
  prompt_event_id: string;
  user_id: string;
  workspace_id: string | null;
}>;

export type FeedbackSubmissionState = Readonly<{
  feedback_submission_id: string;
  user_id: string;
  workspace_id: string | null;
  message: string;
}>;

export type PurchaseState = Readonly<{
  purchase_id: string;
  user_id: string | null;
  previous_user_id: string | null;
  status: string;
}>;

export type GrantState = Readonly<{
  grant_id: string;
  user_id: string;
}>;

/** The durable per-person billing facts, as the harness needs them: identity plus the three handles. */
export type UserBillingStateState = Readonly<{
  user_id: string;
  trial_consumed_at: string | null;
  trial_provider: string | null;
  ever_purchased_at: string | null;
  stripe_customer_id: string | null;
  apple_app_account_token: string | null;
  google_obfuscated_account_id: string | null;
}>;

export type EntitlementSnapshotState = Readonly<{
  user_id: string;
  tier: string;
}>;

export type AiUsageEventState = Readonly<{
  usage_event_id: string;
  user_id: string;
  workspace_id: string | null;
}>;

export type PublicProfileState = Readonly<{
  user_id: string;
  public_profile_id: string;
  leaderboard_participation_enabled: boolean;
}>;

export type PublicReviewActivityFactState = Readonly<{
  review_event_id: string;
  metric_version: string;
  public_profile_id: string;
  reviewed_by_user_id: string | null;
  rating: number;
  reviewed_at_client: string;
  reviewed_at_server: string;
  is_countable: boolean;
  exclusion_reason: string | null;
}>;

export type MutableState = {
  currentUserId: string | null;
  currentWorkspaceId: string | null;
  nextHotChangeId: number;
  guestSession: GuestSessionState | null;
  deletedSubjectHashes: Set<string>;
  identityMappings: Map<string, string>;
  userSettings: Map<string, UserSettingsState>;
  workspaces: Map<string, WorkspaceState>;
  workspaceMemberships: Set<string>;
  workspaceMembershipRoles: Map<string, WorkspaceMembershipRole>;
  workspaceReplicas: Array<WorkspaceReplicaState>;
  installations: Map<string, InstallationState>;
  cards: Array<CardState>;
  decks: Array<DeckState>;
  reviewEvents: Array<ReviewEventState>;
  mediaBlobs: Array<MediaBlobState>;
  mediaAssets: Array<MediaAssetState>;
  guestUpgradeHistory: Array<GuestUpgradeHistoryState>;
  guestReplicaAliases: Array<GuestReplicaAliasState>;
  hotChanges: Array<HotChangeState>;
  feedbackPromptEvents: Array<FeedbackPromptEventState>;
  feedbackSubmissions: Array<FeedbackSubmissionState>;
  purchases: Array<PurchaseState>;
  grants: Array<GrantState>;
  userBillingState: Array<UserBillingStateState>;
  entitlementSnapshots: Array<EntitlementSnapshotState>;
  aiUsageEvents: Array<AiUsageEventState>;
  publicProfiles: Array<PublicProfileState>;
  publicReviewActivityFacts: Array<PublicReviewActivityFactState>;
};

export type ReviewEventClientEventDedupMergeFixture = Readonly<{
  state: MutableState;
  guestToken: string;
  targetSubject: string;
  targetWorkspaceId: string;
  cardId: string;
  guestReviewEventId: string;
  targetReviewEventId: string;
}>;

export type GuestUpgradeExecutorParam = string | number | boolean | Date | null | ReadonlyArray<string>;

export type GuestUpgradeExecutorScope = Readonly<{
  requireCurrentUserScope: (userId: string) => void;
  requireCurrentWorkspaceScope: (userId: string, workspaceId: string) => void;
}>;

export type GuestUpgradeHandlerContext = Readonly<{
  state: MutableState;
  scope: GuestUpgradeExecutorScope;
}>;

export function membershipKey(userId: string, workspaceId: string): string {
  return `${userId}:${workspaceId}`;
}

/** Records on the fixture's guest session the analytics answer a person with no account gave. */
export function setGuestSessionAnalyticsConsent(
  state: MutableState,
  analyticsConsent: "granted" | "declined",
): void {
  const guestSession = state.guestSession;
  if (guestSession === null) {
    throw new Error("Cannot set analytics consent: the fixture holds no guest session.");
  }

  state.guestSession = {
    ...guestSession,
    analytics_consent: analyticsConsent,
  };
}

/** Records on the fixture's guest session the product-analytics switch a guest set. */
export function setGuestSessionProductAnalyticsEnabled(
  state: MutableState,
  productAnalyticsEnabled: boolean,
): void {
  const guestSession = state.guestSession;
  if (guestSession === null) {
    throw new Error("Cannot set the product analytics switch: the fixture holds no guest session.");
  }

  state.guestSession = {
    ...guestSession,
    product_analytics_enabled: productAnalyticsEnabled,
  };
}

/** Records on the fixture's account row an analytics answer the upgrade must not overwrite. */
export function setUserSettingsAnalyticsConsent(
  state: MutableState,
  userId: string,
  analyticsConsent: "granted" | "declined",
): void {
  const current = state.userSettings.get(userId);
  if (current === undefined) {
    throw new Error(`Cannot set analytics consent: the fixture holds no user_settings row for ${userId}.`);
  }

  state.userSettings.set(userId, {
    ...current,
    analytics_consent: analyticsConsent,
  });
}

/** Records on the fixture's account row a switch answer the upgrade must not overwrite. */
export function setUserSettingsProductAnalyticsEnabled(
  state: MutableState,
  userId: string,
  productAnalyticsEnabled: boolean,
): void {
  const current = state.userSettings.get(userId);
  if (current === undefined) {
    throw new Error(
      `Cannot set the product analytics switch: the fixture holds no user_settings row for ${userId}.`,
    );
  }

  state.userSettings.set(userId, {
    ...current,
    product_analytics_enabled: productAnalyticsEnabled,
  });
}

export function addWorkspaceMembership(
  state: MutableState,
  userId: string,
  workspaceId: string,
  role: WorkspaceMembershipRole,
): void {
  const key = membershipKey(userId, workspaceId);
  state.workspaceMemberships.add(key);
  state.workspaceMembershipRoles.set(key, role);
}
