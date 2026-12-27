import {
  accountAgentConnectionsRoute,
  accountDangerZoneRoute,
  accountLegalRoute,
  accountOpenSourceRoute,
  accountStatusRoute,
  accountSupportRoute,
  buildLibraryAiImportRoute,
  buildSettingsAccessDetailRoute,
  cardsRoute,
  catalogImportRoutePrefix,
  chatRoute,
  friendInviteRoutePrefix,
  libraryAnkiExportRoute,
  libraryDecksRoute,
  libraryExportRoute,
  libraryImportRoute,
  libraryNibomoExportRoute,
  libraryNibomoImportRoute,
  libraryRoute,
  librarySpreadsheetImportRoute,
  libraryTagDetailRoute,
  libraryTagsRoute,
  normalizeRoutePath,
  progressRoute,
  reviewRoute,
  settingsAIChatSuggestionsRoute,
  settingsAccentColorRoute,
  settingsAccentTextColorRoute,
  settingsAccessRoute,
  settingsAnalyticsRoute,
  settingsChatInstructionsRoute,
  settingsCurrentWorkspaceRoute,
  settingsDeleteCurrentWorkspaceRoute,
  settingsDeviceRoute,
  settingsFeedbackRoute,
  settingsHubRoute,
  settingsLanguageRoute,
  settingsLaterRoute,
  settingsLeaderboardParticipationRoute,
  settingsNotificationsRoute,
  settingsOfflineMediaRoute,
  settingsOwnOpenAIKeyRoute,
  settingsPracticeRoute,
  settingsResetStudyProgressRoute,
  settingsReviewAnimationsRoute,
  settingsSchedulerRoute,
  settingsServerRoute,
  settingsSubscriptionRoute,
  settingsThemeRoute,
  shareRoute,
  splitWorkspaceRoutePath,
} from "../routes";
import { aiImportSources } from "../screens/settings/workspace/packages/aiImportSources";
import type { AnalyticsSurface } from "./events";

const destinationSurfaces = new Map<string, AnalyticsSurface>([
  [reviewRoute, "review"],
  [cardsRoute, "cards"],
  [progressRoute, "progress"],
  [chatRoute, "ai"],
  [shareRoute, "share"],
  [libraryDecksRoute, "decks"],
  [libraryTagsRoute, "tags"],
  [libraryTagDetailRoute, "tags"],
  [libraryRoute, "library"],
  [libraryImportRoute, "library_import"],
  [libraryNibomoImportRoute, "library_import_nibomo"],
  [librarySpreadsheetImportRoute, "library_import_spreadsheet"],
  [libraryExportRoute, "library_export"],
  [libraryNibomoExportRoute, "library_export_nibomo"],
  [libraryAnkiExportRoute, "library_export_anki"],
  [settingsHubRoute, "settings"],
  [settingsSubscriptionRoute, "settings_subscription"],
  [settingsCurrentWorkspaceRoute, "settings_current_workspace"],
  [settingsChatInstructionsRoute, "settings_chat_instructions"],
  [settingsThemeRoute, "settings_theme"],
  [settingsAccentColorRoute, "settings_accent_color"],
  [settingsAccentTextColorRoute, "settings_accent_text_color"],
  [settingsReviewAnimationsRoute, "settings_review_animations"],
  [settingsAIChatSuggestionsRoute, "settings_ai_chat_suggestions"],
  [settingsLaterRoute, "settings_later"],
  [settingsPracticeRoute, "settings_practice"],
  [settingsOwnOpenAIKeyRoute, "settings_own_openai_key"],
  [settingsLeaderboardParticipationRoute, "settings_leaderboard_participation"],
  [settingsAnalyticsRoute, "settings_analytics"],
  [settingsOfflineMediaRoute, "settings_offline_media"],
  [settingsLanguageRoute, "settings_language"],
  [settingsFeedbackRoute, "settings_feedback"],
  [settingsDeviceRoute, "settings_device"],
  [settingsAccessRoute, "settings_access"],
  [buildSettingsAccessDetailRoute("camera"), "settings_access_camera"],
  [buildSettingsAccessDetailRoute("microphone"), "settings_access_microphone"],
  [buildSettingsAccessDetailRoute("photos-and-files"), "settings_access_photo_library"],
  [settingsNotificationsRoute, "settings_notifications"],
  [settingsSchedulerRoute, "settings_scheduling"],
  [accountStatusRoute, "settings_account"],
  [accountLegalRoute, "settings_legal"],
  [accountSupportRoute, "settings_support"],
  [accountOpenSourceRoute, "settings_open_source"],
  [settingsServerRoute, "settings_server"],
  [accountAgentConnectionsRoute, "settings_agent_connections"],
  [accountDangerZoneRoute, "settings_danger_zone"],
  [settingsResetStudyProgressRoute, "settings_reset_study_progress"],
  [settingsDeleteCurrentWorkspaceRoute, "settings_delete_current_workspace"],
  ...aiImportSources.map(({ id }) => [buildLibraryAiImportRoute(id), "library_import_source"] as const),
]);

function isSingleSegmentRoute(pathname: string, prefix: string): boolean {
  if (pathname.startsWith(`${prefix}/`) === false) {
    return false;
  }

  const segments = pathname.slice(prefix.length + 1).split("/");
  return segments.length === 1 && segments[0] !== "";
}

function readDeckRouteSegments(pathname: string): ReadonlyArray<string> {
  if (pathname.startsWith(`${libraryDecksRoute}/`) === false) {
    return [];
  }

  return pathname.slice(libraryDecksRoute.length + 1).split("/");
}

function isDeckDetailRoute(pathname: string): boolean {
  const deckSegments = readDeckRouteSegments(pathname);
  return deckSegments.length === 1 && deckSegments[0] !== "" && deckSegments[0] !== "new";
}

/** `/library/decks/new` and `/library/decks/:deckId/edit` are the same deck form component. */
function isDeckEditorRoute(pathname: string): boolean {
  const deckSegments = readDeckRouteSegments(pathname);
  if (deckSegments.length === 1) {
    return deckSegments[0] === "new";
  }

  return deckSegments.length === 2 && deckSegments[0] !== "" && deckSegments[1] === "edit";
}

/** Redirects, diagnostics and unmatched paths have no screen. Catalog install steps report themselves. */
export function resolveAnalyticsSurface(rawPathname: string): AnalyticsSurface | null {
  const pathname = normalizeRoutePath(splitWorkspaceRoutePath(rawPathname).appPath);

  if (isSingleSegmentRoute(pathname, cardsRoute)) {
    return "card_editor";
  }

  if (isSingleSegmentRoute(pathname, friendInviteRoutePrefix)) {
    return "friend_invite_accept";
  }

  if (isSingleSegmentRoute(pathname, catalogImportRoutePrefix)) {
    return "catalog";
  }

  if (isDeckEditorRoute(pathname)) {
    return "deck_editor";
  }

  if (isDeckDetailRoute(pathname)) {
    return "deck_detail";
  }

  return destinationSurfaces.get(pathname) ?? null;
}
