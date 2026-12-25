export const maxUserPathEvents = 12;
export const defaultInactiveMinutes = 5;
export const maxInactiveMinutes = 1440;

// A screen:<surface> id matches only screen_viewed. Other events can carry the same screen.
export const userPathEvents = [
  { id: "screen:review", label: "Review" },
  { id: "screen:ai", label: "AI" },
  { id: "screen:library", label: "Library" },
  { id: "screen:progress", label: "Progress" },
  { id: "screen:settings", label: "Settings" },
  { id: "screen:catalog", label: "Catalog" },
  { id: "screen:cards", label: "Cards" },
  { id: "screen:card_editor", label: "Card editor" },
  { id: "screen:decks", label: "Decks" },
  { id: "screen:deck_detail", label: "Deck details" },
  { id: "screen:deck_editor", label: "Deck editor" },
  { id: "screen:tags", label: "Tags" },
  { id: "screen:signin", label: "Sign in" },
  { id: "screen:signin_after_review_prompt", label: "Sign-in prompt" },
  { id: "screen:notifications_pre_prompt", label: "Notification prompt" },
  { id: "screen:mobile_app_prompt", label: "Mobile app prompt" },
  { id: "screen:review_hard_reminder", label: "Hard reminder" },
  { id: "screen:catalog_import_signin", label: "Import sign-in" },
  { id: "screen:catalog_import_workspace", label: "Import workspace" },
  { id: "screen:catalog_import_confirm", label: "Confirm import" },
  { id: "screen:catalog_import_done", label: "Import done" },
  { id: "app_opened", label: "App opened" },
  { id: "notification_opened", label: "Notification opened" },
  { id: "widget_opened", label: "Widget opened" },
  { id: "navigation_selected", label: "Navigation selected" },
  { id: "review_card_revealed", label: "Answer shown" },
  { id: "review_answered", label: "Card answered" },
  { id: "inactive", label: "Inactive" },
  { id: "first_review_onboarding_completed", label: "Onboarding completed" },
  { id: "review_menu_opened", label: "Review menu opened" },
  { id: "review_queue_opened", label: "Review queue opened" },
  { id: "review_mode_changed", label: "Review mode changed" },
  { id: "review_deferred", label: "Review deferred" },
  { id: "practice_started", label: "Practice started" },
  { id: "practice_card_revealed", label: "Practice answer revealed" },
  { id: "practice_ended", label: "Practice ended" },
  { id: "card_create_started", label: "Card creation started" },
  { id: "manual_card_saved", label: "Manual card saved" },
  { id: "catalog_deck_install_started", label: "Deck install started" },
  { id: "prompt_answered", label: "Prompt answered" },
  { id: "auth_method_selected", label: "Sign-in method chosen" },
  { id: "signin_succeeded", label: "Signed in" },
  { id: "signin_failed", label: "Sign-in failed" },
  { id: "signed_out", label: "Signed out" },
  { id: "dictation_started", label: "Dictation started" },
  { id: "dictation_failed", label: "Dictation failed" },
  { id: "chat_file_upload_attempted", label: "Chat upload attempted" },
  { id: "chat_attachment_send_rejected", label: "Chat attachment rejected" },
  { id: "paywall_hint_shown", label: "Chat offer shown" },
  { id: "paywall_hint_tapped", label: "Chat offer tapped" },
  { id: "premium_settings_tapped", label: "Premium tapped" },
  { id: "paywall_opened", label: "Paywall opened" },
  { id: "paywall_shown", label: "Paywall shown" },
  { id: "paywall_choice", label: "Paywall choice" },
  { id: "purchase_started", label: "Purchase started" },
  { id: "checkout_launched", label: "Checkout launched" },
  { id: "purchase_finished", label: "Purchase result" },
  { id: "purchase_restore_finished", label: "Restore result" },
  { id: "subscription_management_opened", label: "Manage subscription" },
] as const;

export type UserPathEventId = (typeof userPathEvents)[number]["id"];

export function isUserPathEventId(value: string): value is UserPathEventId {
  return userPathEvents.some((event) => event.id === value);
}

const sessionSettings = { crossSessions: false, inactiveMinutes: defaultInactiveMinutes } as const;

export const userPathPresets = [
  {
    id: "journey",
    label: "User journey",
    crossSessions: true,
    inactiveMinutes: defaultInactiveMinutes,
    eventIds: [
      "app_opened", "screen:review", "review_card_revealed", "review_answered",
      "screen:ai", "screen:library", "screen:settings", "manual_card_saved", "inactive",
    ],
  },
  {
    ...sessionSettings,
    id: "navigation",
    label: "Navigation",
    eventIds: ["screen:review", "screen:ai", "screen:library"],
  },
  {
    ...sessionSettings,
    id: "onboarding",
    label: "Onboarding",
    eventIds: [
      "app_opened", "screen:review", "review_card_revealed", "first_review_onboarding_completed",
      "screen:signin_after_review_prompt", "screen:signin", "signin_succeeded",
    ],
  },
  {
    ...sessionSettings,
    id: "ai",
    label: "AI",
    eventIds: [
      "screen:review", "screen:ai", "dictation_started", "chat_file_upload_attempted",
      "paywall_hint_shown", "paywall_hint_tapped", "paywall_shown",
    ],
  },
  {
    ...sessionSettings,
    id: "premium",
    label: "Premium",
    eventIds: [
      "screen:settings", "premium_settings_tapped", "paywall_opened", "paywall_shown",
      "paywall_choice", "purchase_started", "purchase_finished",
    ],
  },
] as const satisfies ReadonlyArray<Readonly<{
  id: string;
  label: string;
  crossSessions: boolean;
  inactiveMinutes: number;
  eventIds: ReadonlyArray<UserPathEventId>;
}>>;
