import { useEffect, useState, type ReactElement } from "react";
import { isAuthRedirectError } from "../../api";
import { useAppData } from "../../appData";
import { canLoadProgressServerBase } from "../../appData/progress/progressSource";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  useAppErrorDialog,
} from "../../appError/AppErrorContext";
import { useChatSession } from "../../chat/sessionController";
import { isHeldAiUsageCurrent } from "../../chat/shared/chatAiLimitPolicy";
import { useAccountAccentColor } from "../../premium/accentColor";
import { useEntitlementSnapshot } from "../../premium/entitlementStore";
import type { StyleSetting } from "../../premium/stylePreview";
import { canOfferPremium, useEffectiveReviewReactionAnimationsEnabled, useStylePreview } from "../../premium/styleSettings";
import { useAccountTheme } from "../../premium/theme";
import { getAppConfig } from "../../config";
import { autoLocalePreference, useI18n } from "../../i18n";
import {
  accountAgentConnectionsRoute,
  accountDangerZoneRoute,
  accountLegalRoute,
  accountOpenSourceRoute,
  accountStatusRoute,
  accountSupportRoute,
  settingsAccessRoute,
  settingsAccentColorRoute,
  settingsAIChatSuggestionsRoute,
  settingsAnalyticsRoute,
  settingsCurrentWorkspaceRoute,
  settingsDeleteCurrentWorkspaceRoute,
  settingsDeviceRoute,
  settingsFeedbackRoute,
  settingsHubRoute,
  settingsLanguageRoute,
  settingsLaterRoute,
  settingsLeaderboardParticipationRoute,
  settingsNotificationsRoute,
  settingsOwnOpenAIKeyRoute,
  settingsOfflineMediaRoute,
  settingsPracticeRoute,
  settingsSubscriptionRoute,
  settingsReviewAnimationsRoute,
  settingsResetStudyProgressRoute,
  settingsSchedulerRoute,
  settingsServerRoute,
  settingsTestRoute,
  settingsThemeRoute,
  shareRoute,
} from "../../routes";
import { useWorkspacePath } from "../../useWorkspacePath";
import { useAIChatPreferences } from "../../chat/preferences/AIChatPreferencesContext";
import { useOwnOpenAIKeySetting } from "../../chat/preferences/ownOpenAIKeyStorage";
import { useTestMode } from "../../testMode";
import { FriendInviteCreateDialog } from "../friends/FriendInviteCreateDialog";
import { PremiumCrown, StyleIndicator, StylePreviewPanel, useSettingsOffer } from "./StylePreviewControls";
import {
  SettingsActionCard,
  SettingsExternalLinkCard,
  SettingsGroup,
  SettingsNavigationCard,
  SettingsShell,
} from "./SettingsShared";

// Opening offline status from Settings must not fetch another route bundle.
export { OfflineMediaSettingsScreen } from "./OfflineMediaSettingsScreen";

const appStoreListingUrl = "https://apps.apple.com/app/id6760538964";

function PremiumSettingsCard(): ReactElement {
  const { session } = useAppData();
  const entitlement = useEntitlementSnapshot(session?.userId ?? null);
  const { isKnownFree } = useStylePreview();
  const openOffer = useSettingsOffer();
  const { t } = useI18n();
  const workspacePath = useWorkspacePath();
  if (canOfferPremium(entitlement)) {
    return (
      <SettingsActionCard
        title={<>{t("stripe.offer.title")}{isKnownFree ? <PremiumCrown size={20} /> : null}</>}
        description={isKnownFree ? t("stripe.offer.description") : t("paywall.stylesPurchased")}
        value={isKnownFree ? null : t("paywall.moreAiMessages")}
        onClick={() => openOffer({ reason: "offer", entryPoint: "subscription_settings" })}
        testId="settings-row-subscription"
      />
    );
  }
  if (entitlement?.hasPremiumAi === true) {
    const status = entitlement.status === "in_grace" ? t("premium.grace")
      : entitlement.isTrial ? t("premium.trial") : entitlement.until === null ? t("premium.noExpiry") : t("common.active");
    return <PremiumAccessCard status={status} tier={entitlement.tier} />;
  }
  return (
    <SettingsNavigationCard title={t("stripe.offer.title")} description={t("premium.subscriptionDescription")}
      value={null} to={workspacePath(settingsSubscriptionRoute)} testId="settings-row-subscription" />
  );
}

function PremiumAccessCard({ status, tier }: Readonly<{ status: string; tier: string }>): ReactElement {
  const { aiUsage, aiUsageLoadStatus, refreshAiUsage } = useChatSession();
  const { t, formatCount, messages } = useI18n();
  const workspacePath = useWorkspacePath();
  useEffect(() => { refreshAiUsage(); }, [refreshAiUsage]);
  const remaining = aiUsageLoadStatus === "ready" && aiUsage?.accountKind === "account" && isHeldAiUsageCurrent(aiUsage)
    ? aiUsage.usage.remainingMessages : null;
  const balance = remaining === null ? null : t("chatPanel.aiUsage.remaining", {
    count: formatCount(remaining, messages.chatPanel.aiUsage.countLabels.aiMessage),
  });
  return (
    <SettingsNavigationCard
      title={t("stripe.offer.title")}
      description={balance === null ? status : `${status} · ${balance}`}
      value={tier === "premium" ? t("stripe.subscription.manage") : null}
      to={workspacePath(settingsSubscriptionRoute)}
      testId="settings-row-subscription"
    />
  );
}

function accountStatusValue(linkedEmail: string | null, unavailableLabel: string): string {
  if (linkedEmail === null || linkedEmail === "") {
    return unavailableLabel;
  }

  return linkedEmail;
}

function formatShareErrorMessage(error: unknown, unavailableMessage: string): string {
  if (error instanceof Error && error.message !== "") {
    return error.message;
  }

  return unavailableMessage;
}

function OnboardingSettingsSwitch({ completed, disabled, title, description, testId, save }: Readonly<{
  completed: boolean | null;
  disabled: boolean;
  title: string;
  description: string;
  testId: string;
  save: (completed: boolean) => Promise<void>;
}>): ReactElement {
  const { t } = useI18n();
  const { session, setErrorMessage } = useAppData();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const [isSaving, setIsSaving] = useState(false);

  async function toggle(): Promise<void> {
    if (completed === null || indexedDbOpenRecoveryState.hasFailed()) return;
    setIsSaving(true);
    try {
      await save(!completed);
    } catch (error) {
      if (!markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <article className="content-card settings-toggle-card" data-testid={`${testId}-settings-card`}>
      <div className="settings-nav-card-copy">
        <strong className="panel-subtitle">{title}</strong>
        <p className="subtitle">{description}</p>
      </div>
      <button className="settings-toggle-control" type="button" role="switch"
        aria-label={title} aria-checked={completed === true}
        disabled={isSaving || completed === null || session === null || disabled}
        data-state={completed === true ? "on" : "off"} data-testid={`${testId}-toggle`}
        onClick={() => { void toggle(); }}>
        <span className="settings-toggle-track" aria-hidden="true"><span className="settings-toggle-thumb" /></span>
        <span className="settings-toggle-value">
          {completed === null ? t("common.unavailable") : completed ? t("common.on") : t("common.off")}
        </span>
      </button>
    </article>
  );
}

export function SettingsScreen(): ReactElement {
  const {
    activeWorkspace,
    cloudSettings,
    firstReviewOnboardingCompleted,
    setFirstReviewOnboardingCompleted,
    firstCardAdditionOnboardingCompleted,
    setFirstCardAdditionOnboardingCompleted,
    isSessionVerified,
    refreshAccountPreferences,
    session,
    sessionVerificationState,
    setErrorMessage,
    workspaceSettings,
  } = useAppData();
  const workspacePath = useWorkspacePath();
  const { effectiveColor } = useAccountAccentColor();
  const { effectiveSelection } = useAccountTheme();
  const { active, isKnownFree } = useStylePreview();
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const { localePreference, getLocaleName, t } = useI18n();
  const { aiChatComposerSuggestionsEnabled } = useAIChatPreferences();
  const reviewReactionAnimationsEnabled = useEffectiveReviewReactionAnimationsEnabled();
  const { isEnabled: isOwnOpenAIKeyEnabled } = useOwnOpenAIKeySetting();
  const { isTestModeEnabled } = useTestMode();
  const [isInviteDialogOpen, setIsInviteDialogOpen] = useState<boolean>(false);
  const [shareStatusMessage, setShareStatusMessage] = useState<string>("");
  const [shareErrorMessage, setShareErrorMessage] = useState<string>("");
  const currentWorkspaceName = activeWorkspace?.name ?? t("common.unavailable");
  const isGuest = session?.browserGuestCapabilities?.isGuest === true;
  const accountStatus = isGuest ? `${t("guest.title")} · ${t("guest.signIn")}` : accountStatusValue(cloudSettings?.linkedEmail ?? session?.profile.email ?? null, t("common.unavailable"));
  const languagePreferenceLabel = localePreference === autoLocalePreference
    ? t("locale.preferenceAuto")
    : getLocaleName(localePreference);
  const schedulerValue = workspaceSettings === null ? t("common.unavailable") : workspaceSettings.algorithm.toUpperCase();
  const canCreateInvite = canLoadProgressServerBase(sessionVerificationState, cloudSettings);
  const appShareUrl = `${getAppConfig().appBaseUrl}${shareRoute}`;

  function styleTitle(title: string, setting: StyleSetting): ReactElement {
    return <>{title}{isKnownFree ? <StyleIndicator changed={active?.changes[setting] !== undefined} /> : null}</>;
  }

  function openInviteDialog(): void {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    setIsInviteDialogOpen(true);
  }

  function closeInviteDialog(): void {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    setIsInviteDialogOpen(false);
  }

  useEffect(() => {
    if (session === null || isSessionVerified === false) {
      return;
    }

    async function refreshPreferences(): Promise<void> {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      try {
        await refreshAccountPreferences();
        indexedDbOpenRecoveryState.throwIfFailed();
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
          return;
        }
        if (isAuthRedirectError(error)) {
          return;
        }

        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    }

    void refreshPreferences();
  }, [indexedDbOpenRecoveryState, isSessionVerified, refreshAccountPreferences, session?.userId, setErrorMessage]);

  async function shareApp(): Promise<void> {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    setShareStatusMessage("");
    setShareErrorMessage("");

    if (typeof navigator.share !== "function") {
      setShareErrorMessage(t("settingsHome.shareApp.shareUnavailable"));
      return;
    }

    try {
      await navigator.share({
        title: t("settingsHome.shareApp.shareTitle"),
        text: t("settingsHome.shareApp.shareText"),
        url: appShareUrl,
      });
      indexedDbOpenRecoveryState.throwIfFailed();
      setShareStatusMessage(t("settingsHome.shareApp.shared"));
    } catch (error) {
      if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error)) {
        return;
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }

      setShareErrorMessage(formatShareErrorMessage(error, t("settingsHome.shareApp.shareUnavailable")));
    }
  }

  return (
    <SettingsShell
      title={t("settingsHome.title")}
      subtitle={null}
      activeTab="general"
    >
      <SettingsGroup>
        <div className="settings-nav-list style-settings">
          <PremiumSettingsCard />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.feedback")} testId="settings-group-feedback">
        <div className="settings-nav-list">
          <SettingsExternalLinkCard
            title={t("settingsHome.reviewAppStore.title")}
            description={t("settingsHome.reviewAppStore.description")}
            href={appStoreListingUrl}
            testId="settings-row-review-app-store"
            opensInNewTab={true}
          />
          <SettingsNavigationCard
            title={t("settingsHome.privateFeedback.title")}
            description={t("settingsHome.privateFeedback.description")}
            value={null}
            to={workspacePath(settingsFeedbackRoute)}
            testId="settings-row-private-feedback"
          />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.share")}>
        <div className="settings-nav-list">
          <SettingsActionCard
            title={t("settingsHome.inviteFriend.actionText")}
            description={null}
            value={null}
            ariaLabel={t("settingsHome.inviteFriend.ariaLabel")}
            onClick={openInviteDialog}
            testId="settings-invite-open"
          />
          <SettingsActionCard
            title={t("settingsHome.shareApp.title")}
            description={t("settingsHome.shareApp.description")}
            value={t("settingsHome.shareApp.value")}
            onClick={() => {
              void shareApp();
            }}
            testId="settings-share-app-open"
          />
        </div>
        {shareStatusMessage === "" ? null : (
          <p className="settings-temporary-banner" role="status" data-testid="settings-share-app-status">
            {shareStatusMessage}
          </p>
        )}
        {shareErrorMessage === "" ? null : (
          <p className="error-banner" role="alert" data-testid="settings-share-app-error">
            {shareErrorMessage}
          </p>
        )}
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.account")}>
        <div className="settings-nav-list">
          <SettingsNavigationCard
            title={t("accountSettings.accountStatus.title")}
            description={isGuest ? t("guest.warning") : t("accountSettings.accountStatus.description")}
            value={accountStatus}
            to={workspacePath(accountStatusRoute)}
            testId="settings-row-account-status"
            guestAccountAttention={isGuest}
          />
          <SettingsNavigationCard
            title={t("settingsCurrentWorkspace.title")}
            description={t("settingsCurrentWorkspace.subtitle")}
            value={currentWorkspaceName}
            to={workspacePath(settingsCurrentWorkspaceRoute)}
            testId="settings-row-current-workspace"
          />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.style")}>
        <div className="settings-nav-list style-settings">
          <SettingsNavigationCard
            title={styleTitle(t("themeSettings.title"), "theme")}
            description={t("themeSettings.subtitle")}
            value={t(`themeSettings.${effectiveSelection}`)}
            to={workspacePath(settingsThemeRoute)}
            testId="settings-row-theme"
          />
          <SettingsNavigationCard
            title={styleTitle(t("accentColorSettings.title"), "accent_color")}
            description={t("accentColorSettings.subtitle")}
            value={effectiveColor}
            to={workspacePath(settingsAccentColorRoute)}
            testId="settings-row-accent-color"
          />
          <SettingsNavigationCard
            title={styleTitle(t("reviewAnimationsSettings.title"), "review_animations")}
            description={t("reviewAnimationsSettings.subtitle")}
            value={reviewReactionAnimationsEnabled ? t("common.on") : t("common.off")}
            to={workspacePath(settingsReviewAnimationsRoute)}
            testId="settings-row-review-animations"
          />
          <SettingsNavigationCard
            title={styleTitle(t("aiChatSuggestionsSettings.title"), "ai_chat_suggestions")}
            description={t("aiChatSuggestionsSettings.subtitle")}
            value={aiChatComposerSuggestionsEnabled ? t("common.on") : t("common.off")}
            to={workspacePath(settingsAIChatSuggestionsRoute)}
            testId="settings-row-ai-chat-suggestions"
          />
        </div>
        <StylePreviewPanel setting={null} />
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.general")}>
        <div className="settings-nav-list">
          <SettingsNavigationCard
            title={t("offlineMedia.title")}
            description={null}
            value={currentWorkspaceName}
            to={workspacePath(settingsOfflineMediaRoute)}
            testId="settings-row-offline-media"
          />
          <SettingsNavigationCard
            title={t("notificationsSettings.title")}
            description={t("notificationsSettings.subtitle")}
            value={t("notificationsSettings.value")}
            to={workspacePath(settingsNotificationsRoute)}
            testId="settings-row-review-reminders"
          />
          <SettingsNavigationCard
            title={t("leaderboardParticipationSettings.title")}
            description={t("leaderboardParticipationSettings.subtitle")}
            value={null}
            to={workspacePath(settingsLeaderboardParticipationRoute)}
            testId="settings-row-leaderboard-participation"
          />
          <SettingsNavigationCard
            title={t("settingsHome.language.title")}
            description={t("settingsHome.language.description")}
            value={languagePreferenceLabel}
            to={workspacePath(settingsLanguageRoute)}
            testId="settings-row-language"
          />
          <SettingsNavigationCard
            title={t("accessSettings.title")}
            description={t("accessSettings.subtitle")}
            value={t("settingsHome.access.value")}
            to={workspacePath(settingsAccessRoute)}
            testId="settings-row-access"
          />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.support")}>
        <div className="settings-nav-list">
          <SettingsNavigationCard
            title={t("settingsHome.feedback.title")}
            description={t("settingsHome.feedback.description")}
            value={t("settingsHome.feedback.value")}
            to={workspacePath(settingsFeedbackRoute)}
            testId="settings-row-feedback"
          />
          <SettingsNavigationCard
            title={t("support.title")}
            description={t("support.subtitle")}
            value={null}
            to={workspacePath(accountSupportRoute)}
            testId="settings-row-support"
          />
          <SettingsNavigationCard
            title={t("legal.title")}
            description={t("legal.subtitle")}
            value={null}
            to={workspacePath(accountLegalRoute)}
            testId="settings-row-legal"
          />
          <SettingsNavigationCard
            title={t("openSourceSettings.title")}
            description={t("openSourceSettings.subtitle")}
            value={t("accountSettings.openSource.value")}
            to={workspacePath(accountOpenSourceRoute)}
            testId="settings-row-open-source"
          />
        </div>
      </SettingsGroup>

      <SettingsGroup title={t("settingsHome.groups.advanced")}>
        <div className="settings-nav-list">
          <SettingsNavigationCard
            title={t("reviewScreen.actions.later")}
            description={t("reviewTimingSettings.laterSubtitle")}
            value={null}
            to={workspacePath(settingsLaterRoute)}
            parentPath={workspacePath(settingsHubRoute)}
            testId="settings-row-later"
          />
          <SettingsNavigationCard
            title={t("reviewScreen.mode.practice")}
            description={t("reviewTimingSettings.practiceSubtitle")}
            value={null}
            to={workspacePath(settingsPracticeRoute)}
            parentPath={workspacePath(settingsHubRoute)}
            testId="settings-row-practice"
          />
          <OnboardingSettingsSwitch
            completed={firstReviewOnboardingCompleted}
            disabled={isGuest && !isSessionVerified}
            title={t("firstReviewOnboardingSettings.title")}
            description={t("firstReviewOnboardingSettings.description")}
            testId="first-review-onboarding"
            save={setFirstReviewOnboardingCompleted}
          />
          <OnboardingSettingsSwitch
            key={session?.userId}
            completed={firstCardAdditionOnboardingCompleted}
            disabled={!isSessionVerified}
            title={t("firstCardAdditionOnboardingSettings.title")}
            description={t("firstCardAdditionOnboardingSettings.description")}
            testId="first-card-addition-onboarding"
            save={setFirstCardAdditionOnboardingCompleted}
          />
          {!isGuest ? <SettingsNavigationCard
            title={t("ownOpenAIKeySettings.title")}
            description={t("ownOpenAIKeySettings.subtitle")}
            value={isOwnOpenAIKeyEnabled ? t("common.on") : t("common.off")}
            to={workspacePath(settingsOwnOpenAIKeyRoute)}
            testId="settings-row-own-openai-key"
          /> : null}
          <SettingsNavigationCard
            title={t("workspaceScheduler.title")}
            description={t("workspaceScheduler.subtitle")}
            value={schedulerValue}
            to={workspacePath(settingsSchedulerRoute)}
            testId="settings-row-scheduling"
          />
          <SettingsNavigationCard
            title={t("agentConnections.title")}
            description={t("agentConnections.subtitle")}
            value={t("accountSettings.agentConnections.value")}
            to={workspacePath(accountAgentConnectionsRoute)}
            testId="settings-row-agent-connections"
          />
          <SettingsNavigationCard
            title={t("settingsHome.server.title")}
            description={t("settingsHome.server.description")}
            value={t("settingsHome.server.value")}
            to={workspacePath(settingsServerRoute)}
            testId="settings-row-server"
          />
          <SettingsNavigationCard
            title={t("settingsDevice.title")}
            description={t("settingsDevice.subtitle")}
            value={null}
            to={workspacePath(settingsDeviceRoute)}
            testId="settings-row-device-diagnostics"
          />
          <SettingsNavigationCard
            title={t("analyticsSettings.title")}
            description={t("analyticsSettings.subtitle")}
            value={null}
            to={workspacePath(settingsAnalyticsRoute)}
            testId="settings-row-analytics"
          />
          <SettingsNavigationCard
            title={t("settingsWorkspace.resetProgress.title")}
            description={t("settingsWorkspace.resetProgress.description")}
            value={t("settingsWorkspace.resetProgress.value")}
            to={workspacePath(settingsResetStudyProgressRoute)}
            testId="settings-row-reset-study-progress"
          />
          <SettingsNavigationCard
            title={t("settingsHome.deleteCurrentWorkspace.title")}
            description={t("settingsHome.deleteCurrentWorkspace.description")}
            value={t("settingsHome.deleteCurrentWorkspace.value")}
            to={workspacePath(settingsDeleteCurrentWorkspaceRoute)}
            testId="settings-row-delete-current-workspace"
          />
          <SettingsNavigationCard
            title={t("dangerZone.deleteTitle")}
            description={t("dangerZone.deleteDescription")}
            value={t("accountSettings.dangerZone.value")}
            to={workspacePath(accountDangerZoneRoute)}
            testId="settings-row-delete-account"
          />
          {isTestModeEnabled ? (
            <SettingsNavigationCard
              title={t("settingsTest.title")}
              description={t("settingsTest.subtitle")}
              value={t("settingsHome.test.value")}
              to={workspacePath(settingsTestRoute)}
              testId="settings-row-test"
            />
          ) : null}
        </div>
      </SettingsGroup>

      {isInviteDialogOpen ? (
        <FriendInviteCreateDialog
          canCreateInvite={canCreateInvite}
          authRedirectUrl={window.location.href}
          presentedOverSurface="settings"
          onClose={closeInviteDialog}
        />
      ) : null}
    </SettingsShell>
  );
}
