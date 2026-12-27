import Foundation

func localizedAIChatAccuracyWarningText(_ text: String) -> String {
    guard text == aiChatAccuracyWarningText else {
        return text
    }

    return aiSettingsLocalized(
        "ai.warning.accuracy",
        "AI responses can be inaccurate or incomplete. Review important results before relying on them."
    )
}

func localizedCloudAccountStateTitle(_ cloudState: CloudAccountState) -> String {
    switch cloudState {
    case .disconnected:
        return aiSettingsLocalized("cloud.state.disconnected", "Disconnected")
    case .linkingReady:
        return aiSettingsLocalized("cloud.state.linkingReady", "Linking ready")
    case .guest:
        return aiSettingsLocalized("cloud.state.guest", "Guest")
    case .linked:
        return aiSettingsLocalized("cloud.state.linked", "Linked")
    }
}

func localizedCloudCredentialRecoveryBlockedMessage(reason: CloudCredentialRecoveryReason) -> String {
    switch reason {
    case .linkedCredentialsMissing:
        return aiSettingsLocalized(
            "settings.sync.recovery.linkedCredentialsMissing",
            "Secure sign-in credentials are missing on this device. Local data is preserved. Sign in again to reconnect sync."
        )
    case .linkedWorkspaceUnavailable:
        return aiSettingsLocalized(
            "settings.sync.recovery.linkedWorkspaceUnavailable",
            "Cloud access to the linked workspace changed. Local data is preserved. Sign in again after the original account and workspace access are restored."
        )
    case .guestSessionMissing:
        return aiSettingsLocalized(
            "settings.sync.recovery.guestSessionMissing",
            "Guest credentials are missing on this device. Local data is preserved, but the old guest cloud account cannot be recovered without its token."
        )
    case .invalidStoredState:
        return aiSettingsLocalized(
            "settings.sync.recovery.invalidStoredState",
            "Cloud credential recovery data stored on this device is invalid. Sync is paused until you reconnect or reset cloud identity."
        )
    }
}

func localizedCustomGuestWorkspacePauseMessage() -> String {
    aiSettingsLocalized(
        "settings.sync.customGuestWorkspacePaused.message",
        "This custom server cannot access this guest workspace. The server may be incompatible or misconfigured. Sync is paused, and your local cards and pending changes are safe on this device."
    )
}

func localizedCloudCredentialRecoveryWrongLinkedAccountMessage() -> String {
    aiSettingsLocalized(
        "settings.sync.recovery.wrongLinkedAccount",
        "Sign in with the original cloud account to reconnect preserved local data."
    )
}

func localizedCloudCredentialRecoveryWrongLinkedWorkspaceMessage() -> String {
    aiSettingsLocalized(
        "settings.sync.recovery.wrongLinkedWorkspace",
        "Select the original cloud workspace to reconnect preserved local data."
    )
}

func localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage() -> String {
    aiSettingsLocalized(
        "settings.sync.recovery.interruptedUpgradeAccount",
        "Sign in with the account used for the interrupted account upgrade."
    )
}

func localizedCloudCredentialRecoveryUpgradeWorkspaceMessage(workspaceName: String) -> String {
    aiSettingsLocalizedFormat(
        "settings.sync.recovery.upgradeWorkspace",
        "Account upgrade recovery must finish in workspace %@.",
        workspaceName
    )
}

func localizedAccessPermissionKindTitle(_ kind: AccessPermissionKind) -> String {
    switch kind {
    case .photos:
        return aiSettingsLocalized("settings.access.kind.photos", "Photos")
    case .camera:
        return aiSettingsLocalized("settings.access.kind.camera", "Camera")
    case .microphone:
        return aiSettingsLocalized("settings.access.kind.microphone", "Microphone")
    }
}

func localizedAccessPermissionDescription(_ kind: AccessPermissionKind) -> String {
    switch kind {
    case .photos:
        return aiSettingsLocalized("settings.access.description.photos", "Photo library access is separate from AI attachments. The photo picker shares only the photos you choose.")
    case .camera:
        return aiSettingsLocalized("settings.access.description.camera", "Take photos for AI chat. Photos you attach are sent to OpenAI for AI processing.")
    case .microphone:
        return aiSettingsLocalized("settings.access.description.microphone", "Record dictation audio and send it to OpenAI to transcribe text for AI chat.")
    }
}

func localizedAccessPermissionStatusTitle(_ status: AccessPermissionStatus) -> String {
    switch status {
    case .allowed:
        return aiSettingsLocalized("settings.access.status.allowed", "Allowed")
    case .askEveryTime:
        return aiSettingsLocalized("settings.access.status.askEveryTime", "Ask every time")
    case .blocked:
        return aiSettingsLocalized("settings.access.status.blocked", "Blocked")
    case .limited:
        return aiSettingsLocalized("settings.access.status.limited", "Limited")
    case .unavailable:
        return aiSettingsLocalized("settings.access.status.unavailable", "Unavailable")
    }
}

func localizedAccessPermissionPrimaryActionTitle(_ status: AccessPermissionStatus) -> String? {
    switch status {
    case .askEveryTime:
        return aiSettingsLocalized("settings.access.action.request", "Request access")
    case .allowed, .blocked, .limited:
        #if targetEnvironment(macCatalyst)
        return String(
            localized: "shared.action.open_system_settings",
            table: "Foundation",
            comment: "Mac permission action title to open System Settings"
        )
        #else
        return aiSettingsLocalized("settings.access.action.openSettings", "Open Settings")
        #endif
    case .unavailable:
        return nil
    }
}

func localizedAccessPermissionGuidance(kind: AccessPermissionKind, status: AccessPermissionStatus) -> String {
    switch (kind, status) {
    case (.photos, .limited):
        #if targetEnvironment(macCatalyst)
        return aiSettingsLocalized(
            "settings.access.guidance.mac.photos.limited",
            "Library access is limited. You can still choose photos for AI attachments, or open System Settings > Privacy & Security > Photos to change it."
        )
        #else
        return aiSettingsLocalized(
            "settings.access.guidance.photos.limited",
            "Library access is limited. You can still choose photos for AI attachments."
        )
        #endif
    case (.photos, .blocked):
        #if targetEnvironment(macCatalyst)
        return aiSettingsLocalized(
            "settings.access.guidance.mac.photos.blocked",
            "Library access is off. You can still choose photos for AI attachments, or open System Settings > Privacy & Security > Photos to change it."
        )
        #else
        return aiSettingsLocalized(
            "settings.access.guidance.photos.blocked",
            "Library access is off. You can still choose photos for AI attachments."
        )
        #endif
    case (.camera, .blocked):
        #if targetEnvironment(macCatalyst)
        return aiSettingsLocalized(
            "settings.access.guidance.mac.camera.blocked",
            "Camera access is turned off for Nibomo. Open System Settings > Privacy & Security > Camera to change it."
        )
        #else
        return aiSettingsLocalized(
            "settings.access.guidance.camera.blocked",
            "Camera access is turned off for Nibomo. Open Settings > Privacy & Security > Camera to change it."
        )
        #endif
    case (.microphone, .blocked):
        #if targetEnvironment(macCatalyst)
        return aiSettingsLocalized(
            "settings.access.guidance.mac.microphone.blocked",
            "Microphone access is turned off for Nibomo. Open System Settings > Privacy & Security > Microphone to change it."
        )
        #else
        return aiSettingsLocalized(
            "settings.access.guidance.microphone.blocked",
            "Microphone access is turned off for Nibomo. Open Settings > Privacy & Security > Microphone to change it."
        )
        #endif
    case (_, .askEveryTime):
        #if targetEnvironment(macCatalyst)
        return aiSettingsLocalized(
            "settings.access.guidance.mac.askEveryTime",
            "Request access now, or open System Settings later if you want to manage it manually."
        )
        #else
        return aiSettingsLocalized(
            "settings.access.guidance.askEveryTime",
            "Request access now, or open Settings later if you want to manage it manually."
        )
        #endif
    case (_, .allowed):
        #if targetEnvironment(macCatalyst)
        return aiSettingsLocalized(
            "settings.access.guidance.mac.allowed",
            "Open System Settings > Privacy & Security if you want to turn this access off."
        )
        #else
        return aiSettingsLocalized(
            "settings.access.guidance.allowed",
            "Open Settings if you want to turn this access off."
        )
        #endif
    case (_, .limited):
        return aiSettingsLocalized(
            "settings.access.guidance.limited",
            "Open Settings to review or expand this access."
        )
    case (_, .unavailable):
        return aiSettingsLocalized(
            "settings.access.guidance.unavailable",
            "This access is unavailable on the current device."
        )
    }
}

func localizedReviewNotificationPermissionStatusTitle(_ status: ReviewNotificationPermissionStatus) -> String {
    switch status {
    case .allowed:
        return aiSettingsLocalized("settings.notifications.permission.allowed", "Allowed")
    case .notRequested:
        return aiSettingsLocalized("settings.notifications.permission.notRequested", "Not requested")
    case .blocked:
        return aiSettingsLocalized("settings.notifications.permission.blocked", "Blocked")
    }
}

func localizedReviewNotificationPermissionActionTitle(_ status: ReviewNotificationPermissionStatus) -> String {
    switch status {
    case .allowed, .blocked:
        #if targetEnvironment(macCatalyst)
        return String(
            localized: "shared.action.open_system_settings",
            table: "Foundation",
            comment: "Mac permission action title to open System Settings"
        )
        #else
        return aiSettingsLocalized("settings.notifications.permission.action.openSettings", "Open Settings")
        #endif
    case .notRequested:
        return aiSettingsLocalized("settings.notifications.permission.action.allow", "Allow Notifications")
    }
}

func localizedReviewNotificationModeTitle(_ mode: ReviewNotificationMode) -> String {
    switch mode {
    case .daily:
        return aiSettingsLocalized("settings.notifications.mode.daily", "Once daily")
    case .inactivity:
        return aiSettingsLocalized("settings.notifications.mode.inactivity", "After a break")
    }
}

func localizedAIAttachmentMenuActionTitle(_ action: AIChatAttachmentMenuAction) -> String {
    switch action {
    case .takePhoto:
        return aiSettingsLocalized("ai.composer.attachment.takePhoto", "Take Photo")
    case .choosePhoto:
        return aiSettingsLocalized("ai.composer.attachment.choosePhoto", "Choose Photo")
    case .chooseFile:
        return aiSettingsLocalized("ai.composer.attachment.chooseFile", "Choose File")
    }
}

func premiumOfferTitle() -> String {
    aiSettingsLocalized("premium.offer.title", "Premium")
}

func premiumAILimitTitle() -> String {
    aiSettingsLocalized("premium.aiLimit.title", "AI message limit reached")
}

enum PremiumCopy {
    static let upgrade = aiSettingsLocalized("premium.settings.upgrade", "Upgrade")
    static let lifetime = aiSettingsLocalized("premium.settings.lifetime", "Lifetime")
    static let stylesPurchased = aiSettingsLocalized("premium.settings.stylesPurchased", "Styles purchased")
    static let moreAI = aiSettingsLocalized("premium.settings.moreAI", "More AI messages")
    static let crownLabel = aiSettingsLocalized("premium.accessibility.available", "Available with Premium")
    static let changedLabel = aiSettingsLocalized("premium.accessibility.changed", "Changed for this preview")

    static let keepStyles = aiSettingsLocalized("premium.preview.keep", "Keep my styles")

    static func previewTime(remainingSeconds: Int) -> String {
        Duration.seconds(remainingSeconds).formatted(.time(pattern: .minuteSecond))
    }

    static func previewTimer(remainingSeconds: Int) -> String {
        aiSettingsLocalizedFormat("premium.preview.timer", "Preview · %@", previewTime(remainingSeconds: remainingSeconds))
    }

    static let previewExplanation = aiSettingsLocalized(
        "premium.preview.explanation",
        "If you don’t save your changes, the default look will return when the preview ends."
    )
    static let restoreDefaults = aiSettingsLocalized("premium.preview.reset", "Restore defaults")
    static let defaultsRestored = aiSettingsLocalized("premium.preview.restored", "Default look restored")
    static let keepPrevious = aiSettingsLocalized("premium.preview.keepPrevious", "Keep this look")

    static func previewRemaining(remainingSeconds: Int) -> String {
        let duration = Duration.seconds(remainingSeconds).formatted(.units(allowed: [.minutes, .seconds], width: .wide))
        return aiSettingsLocalizedFormat("premium.preview.remaining", "Style preview, %@ left", duration)
    }

    static let continueFree = aiSettingsLocalized("premium.offer.continueFree", "Continue for free")
    static let stylesTitle = aiSettingsLocalized("premium.styles.title", "Lifetime styles")
    static let stylesOnly = aiSettingsLocalized("premium.styles.only", "Get lifetime styles only")

    static func buyStyles(displayPrice: String) -> String {
        aiSettingsLocalizedFormat("premium.styles.buy", "Buy lifetime styles for %@", displayPrice)
    }

    static let stylesTerms = aiSettingsLocalized(
        "premium.styles.terms",
        "One-time purchase. Your AI message limit stays the same."
    )
    static let stylesIncluded = aiSettingsLocalized(
        "premium.styles.included",
        "All styles are included while your Premium subscription is active."
    )
    static let styleSelection = aiSettingsLocalized("premium.styles.selection", "Your style choices")
    static let notesTitle = aiSettingsLocalized("premium.offer.notes", "Make more cards from your notes")
    static let lectureTitle = aiSettingsLocalized("premium.offer.lecture", "Turn your next lecture into cards")
    static let allStyles = aiSettingsLocalized("premium.offer.allStyles", "All styles")

    static func messageLimit(_ limit: Int) -> String {
        if limit == 1 {
            return aiSettingsLocalized("premium.offer.messageLimit.one", "One AI message a month")
        }
        return aiSettingsLocalizedFormat("premium.offer.messageLimit.other", "Up to %@ AI messages a month", limit.formatted())
    }

    static func messageHint(_ limit: Int) -> String {
        if limit == 1 {
            return aiSettingsLocalized("premium.aiResult.messageHint.one", "One message a month with Premium")
        }
        return aiSettingsLocalizedFormat(
            "premium.aiResult.messageHint.other",
            "Up to %@ messages a month with Premium",
            limit.formatted()
        )
    }

    static let monthlyProduct = aiSettingsLocalizedFormat("premium.apple.monthlyProduct", "%@ · Monthly", premiumOfferTitle())
    static let annualProduct = aiSettingsLocalizedFormat("premium.apple.annualProduct", "%@ · Annual", premiumOfferTitle())

    static func annualPrice(displayPrice: String) -> String {
        aiSettingsLocalizedFormat("premium.apple.annualPrice", "%@ per year", displayPrice)
    }

    static func monthlyEquivalent(_ amount: String) -> String {
        aiSettingsLocalizedFormat("premium.apple.monthlyEquivalent", "About %@ per month", amount)
    }

    static func annualSavings(_ amount: String) -> String {
        aiSettingsLocalizedFormat("premium.apple.annualSavings", "Save %@ compared with 12 monthly payments.", amount)
    }

    static func monthlyPrice(displayPrice: String) -> String {
        aiSettingsLocalizedFormat("premium.apple.monthlyPrice", "%@ per month", displayPrice)
    }

    static func chargeToday(displayPrice: String) -> String {
        aiSettingsLocalizedFormat("premium.apple.chargeToday", "You’ll be charged %@ today.", displayPrice)
    }

    static func renewsOn(_ date: Date) -> String {
        aiSettingsLocalizedFormat("premium.apple.renewsOn", "Renews on %@.", date.formatted(date: .long, time: .omitted))
    }

    static func trialTerms(duration: String, displayPrice: String, firstChargeDate: Date) -> String {
        aiSettingsLocalizedFormat(
            "premium.apple.trialTerms",
            "%1$@ free, then %2$@ per month starting %3$@.",
            duration,
            displayPrice,
            firstChargeDate.formatted(date: .long, time: .omitted)
        )
    }

    static func annualTrialTerms(duration: String, displayPrice: String, firstChargeDate: Date) -> String {
        aiSettingsLocalizedFormat(
            "premium.apple.annualTrialTerms",
            "%1$@ free, then %2$@ per year starting %3$@.",
            duration,
            displayPrice,
            firstChargeDate.formatted(date: .long, time: .omitted)
        )
    }

    static let termsChanged = aiSettingsLocalized(
        "premium.apple.termsChanged",
        "The offer changed. Review the current price and terms before buying."
    )
    static let noPurchases = aiSettingsLocalized("premium.apple.noPurchases", "No purchases to restore.")
    static let stylesUnavailable = aiSettingsLocalized(
        "premium.apple.stylesUnavailable",
        "Lifetime styles are unavailable in the App Store."
    )
    static let subscriptionUnavailable = aiSettingsLocalized(
        "premium.apple.subscriptionUnavailable",
        "The Premium subscription is unavailable in the App Store."
    )

    static let resumeChat = aiSettingsLocalized("premium.aiLimit.resume", "Pick up where you left off")
    static let oneMessageLeft = aiSettingsLocalized("premium.aiLimit.oneLeft", "One message left")
    static let signIn = aiSettingsLocalized("premium.aiLimit.signIn", "Sign in and continue")
    static let ownKey = aiSettingsLocalized("premium.aiLimit.ownKey", "Use your own OpenAI key")
    static let externalAI = aiSettingsLocalized("premium.aiLimit.externalAI", "Use external AI via MCP")
    static let backToDraft = aiSettingsLocalized("premium.aiLimit.backToDraft", "Back to draft")
    static let messagesUsed = aiSettingsLocalized("premium.aiLimit.used", "AI messages used")
    static let messagesRemaining = aiSettingsLocalized("premium.aiLimit.remaining", "AI messages left")

    static func resetDate(_ date: Date) -> String {
        aiSettingsLocalizedFormat(
            "premium.aiLimit.resetDate",
            "Your message limit resets on %@.",
            date.formatted(date: .abbreviated, time: .shortened)
        )
    }

    static func cardsReady(count: Int) -> String {
        if count == 1 {
            return aiSettingsLocalized("premium.aiResult.cardsReady.one", "One card ready")
        }
        return aiSettingsLocalizedFormat("premium.aiResult.cardsReady.other", "%@ cards ready", count.formatted())
    }

    static let startReview = aiSettingsLocalized("premium.aiResult.startReview", "Start review")
}
