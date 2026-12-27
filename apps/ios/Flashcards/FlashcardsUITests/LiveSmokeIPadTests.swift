import UIKit
import XCTest

final class LiveSmokeIPadTests: LiveSmokeTestCase {
    @MainActor
    func testIPadCompanionPreservesDraftAndRevealedReviewAcrossSections() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "This smoke requires an iPad.")
#if !targetEnvironment(macCatalyst)
        defer { XCUIDevice.shared.orientation = .portrait }
#endif
        try self.exerciseCompanionDraftAndRevealedAnswer()
#if !targetEnvironment(macCatalyst)
        try self.assertReviewFilterLifetimeAcrossCompanionLayouts()
#endif
    }

#if !targetEnvironment(macCatalyst)
    @MainActor
    func testIPadCompanionPreservesDraftAndRevealedAnswer() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "This smoke requires an iPad.")
        defer { XCUIDevice.shared.orientation = .portrait }
        try self.exerciseCompanionDraftAndRevealedAnswer()
    }
#endif

    @MainActor
    private func exerciseCompanionDraftAndRevealedAnswer() throws {

        try self.launchApplication(launchScenario: .guestAIReviewCard, selectedTab: .review)
#if !targetEnvironment(macCatalyst)
        XCUIDevice.shared.orientation = .landscapeLeft
#endif
        try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.assertScreenVisible(screen: .review, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#if !targetEnvironment(macCatalyst)
        try self.assertCompanionControlsAreReachableAfterBackground()
        try self.assertCompanionSharesFloatingTabRow()
#endif
        #if targetEnvironment(macCatalyst)
        try self.tapButton(identifier: LiveSmokeIdentifier.reviewShowAnswerButton, timeout: LiveSmokeConfiguration.reviewInteractionTimeoutSeconds)
        #else
        // After reactivation XCTest can return a hit point outside this landscape button's measured frame.
        self.app.buttons[LiveSmokeIdentifier.reviewShowAnswerButton].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        #endif
        try self.waitForReviewAnswerReveal()
        try self.tapButton(identifier: LiveSmokeIdentifier.reviewAiButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.acceptCompanionConsentIfPresented()
        try self.assertElementExists(identifier: LiveSmokeIdentifier.aiComposerCardAttachmentChip, timeout: LiveSmokeConfiguration.longUiTimeoutSeconds)
        let composer = try self.waitForAiComposerUsable(timeout: LiveSmokeConfiguration.longUiTimeoutSeconds)
        try self.focusElementForTextInput(composer, identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        #if targetEnvironment(macCatalyst)
        let draft = "1"
        self.app.typeKey(draft, modifierFlags: [])
        self.app.typeKey(XCUIKeyboardKey.escape.rawValue, modifierFlags: [])
        #else
        var draft = "Keep this unsent companion draft"
        XCTAssertTrue(self.waitForSoftwareKeyboardVisibility(true, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
        for character in draft {
            self.app.keys.matching(NSPredicate(format: "label ==[c] %@", character == " " ? "space" : String(character))).firstMatch.tap()
        }
        #endif

        #if targetEnvironment(macCatalyst)
        let libraryDestination: LiveSmokeSelectedTab = .cards
        #else
        let libraryDestination: LiveSmokeSelectedTab = .library
        #endif
        #if targetEnvironment(macCatalyst)
        let destinations: [LiveSmokeSelectedTab] = [libraryDestination, .progress, .review]
        #else
        let destinations: [LiveSmokeSelectedTab] = [.progress, libraryDestination, .settings, .review]
        #endif
        for destination in destinations {
            try self.tapTabBarItem(identifier: destination.itemIdentifier, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertScreenVisible(screen: destination.screen, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            #if !targetEnvironment(macCatalyst)
            XCTAssertTrue(self.softwareKeyboardIsVisible(), "A side-chat section switch must keep the software keyboard up.")
            self.app.keys.matching(NSPredicate(format: "label ==[c] %@", "x")).firstMatch.tap()
            draft.append("x")
            #else
            try self.waitForAiComposerValue(draft, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            #endif
            try self.assertElementExists(identifier: LiveSmokeIdentifier.aiComposerCardAttachmentChip, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        }
        #if !targetEnvironment(macCatalyst)
        let hideKeyboard = self.app.buttons["Hide keyboard"].firstMatch
        XCTAssertTrue(hideKeyboard.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
        hideKeyboard.tap()
        XCTAssertTrue(self.waitForSoftwareKeyboardVisibility(false, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds), "The system hide key must dismiss the side-chat keyboard.")
        try self.focusElementForTextInput(composer, identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        XCTAssertTrue(self.waitForSoftwareKeyboardVisibility(true, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds), "The composer must regain its keyboard after a deliberate dismissal.")
        try self.dismissAiComposerKeyboard()
        try self.waitForAiComposerValue(draft, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        #endif
        try self.waitForReviewAnswerReveal()
        try self.assertTextExists("Smoke guest AI review answer", timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.aiMessageRow, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.waitForReviewAnswerReveal()
        try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.waitForAiComposerValue(draft, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
    }

#if !targetEnvironment(macCatalyst)
    @MainActor
    private func assertCompanionControlsAreReachableAfterBackground() throws {
        XCUIDevice.shared.press(.home)
        self.app.activate()
        try self.assertScreenVisible(screen: .review, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        let toggle = self.app.buttons[LiveSmokeIdentifier.aiCompanionToggle].firstMatch
        let filter = self.app.buttons[LiveSmokeIdentifier.reviewFilterMenu].firstMatch
        let history = self.app.buttons[LiveSmokeIdentifier.aiHistoryButton].firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
        XCTAssertTrue(filter.isHittable)
        XCTAssertTrue(toggle.isHittable)
        XCTAssertTrue(history.isHittable)
    }

    @MainActor
    private func assertCompanionSharesFloatingTabRow() throws {
        let startsInSidebar = self.isTabBarFloating == false
        if startsInSidebar {
            try self.toggleTabBarPlacement(floating: true)
        }
        let reviewRow = [
            LiveSmokeIdentifier.aiCompanionToggle, LiveSmokeIdentifier.reviewFilterMenu,
            LiveSmokeIdentifier.reviewProgressBadge, LiveSmokeIdentifier.reviewOptionsButton
        ]
        try self.assertCompanionRow(controls: reviewRow + [LiveSmokeIdentifier.aiHistoryButton])
        try self.step("find the leaderboard in Review options and close the panel") {
            let timeout = LiveSmokeConfiguration.shortUiTimeoutSeconds
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewOptionsButton, timeout: timeout)
            let leaderboard = self.app.buttons[LiveSmokeIdentifier.reviewLeaderboardShortcut].firstMatch
            XCTAssertTrue(leaderboard.waitForExistence(timeout: timeout))
            XCTAssertTrue(leaderboard.isHittable)
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewOptionsCloseButton, timeout: timeout)
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewOptionsCloseButton, timeout: timeout)
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewLeaderboardShortcut, timeout: timeout)
        }
        try self.tapTabBarItem(identifier: LiveSmokeIdentifier.rootTabProgressItem, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.tapTabBarItem(identifier: LiveSmokeIdentifier.rootTabReviewItem, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.assertCompanionRow(controls: reviewRow + [LiveSmokeIdentifier.aiHistoryButton])

        try self.step("open History in the pane and return with its Back") {
            try self.tapButton(identifier: LiveSmokeIdentifier.aiHistoryButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertElementExists(identifier: LiveSmokeIdentifier.aiHistoryList, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertElementExists(identifier: LiveSmokeIdentifier.aiHistorySearchField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertCompanionRow(controls: reviewRow + [LiveSmokeIdentifier.aiHistoryButton])
            try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionBackButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.aiHistoryList, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertCompanionRow(controls: reviewRow + [LiveSmokeIdentifier.aiHistoryButton])
        }

        try self.step("keep the shared row above a pushed Settings page") {
            try self.tapTabBarItem(identifier: LiveSmokeIdentifier.rootTabSettingsItem, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            let themeRow = self.app.descendants(matching: .any).matching(identifier: LiveSmokeIdentifier.settingsThemeRow).firstMatch
            XCTAssertTrue(themeRow.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
            themeRow.tap()
            let sectionBack = self.app.navigationBars.buttons.matching(identifier: "BackButton").firstMatch
            XCTAssertTrue(sectionBack.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
            try self.assertCompanionRow(controls: [LiveSmokeIdentifier.aiCompanionToggle, LiveSmokeIdentifier.aiHistoryButton])
            try self.assertOnTabRow(sectionBack, name: "The section's Back")
            sectionBack.tap()
            try self.tapTabBarItem(identifier: LiveSmokeIdentifier.rootTabReviewItem, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        }
        if startsInSidebar {
            try self.toggleTabBarPlacement(floating: false)
        }
    }

    /// Floating tabs sit on the bar's row; a sidebar lists them further down. Geometry, so any locale reads it.
    @MainActor
    private var isTabBarFloating: Bool {
        let reviewTab = self.app.buttons[LiveSmokeIdentifier.rootTabReviewItem].firstMatch
        return reviewTab.exists && reviewTab.frame.minY < 80
    }

    @MainActor
    private func toggleTabBarPlacement(floating: Bool) throws {
        let toggle = self.app.buttons.matching(NSPredicate(format: "identifier ==[c] 'ToggleSidebar'")).firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
        toggle.tap()
        let deadline = Date().addingTimeInterval(LiveSmokeConfiguration.shortUiTimeoutSeconds)
        while self.isTabBarFloating != floating && Date() < deadline {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
        }
        XCTAssertEqual(self.isTabBarFloating, floating, "The tab bar must finish moving before its row is measured.")
    }

    @MainActor
    private func floatingTabBarFrame() -> CGRect {
        [LiveSmokeIdentifier.rootTabReviewItem, LiveSmokeIdentifier.rootTabProgressItem, LiveSmokeIdentifier.rootTabSettingsItem]
            .map { self.app.buttons[$0].firstMatch }
            .filter(\.exists)
            .reduce(CGRect.null) { $0.union($1.frame) }
    }

    @MainActor
    private func assertCompanionRow(controls: [String]) throws {
        XCTAssertTrue(self.app.buttons[LiveSmokeIdentifier.rootTabReviewItem].firstMatch.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds))
        for identifier in controls {
            let control = self.app.buttons[identifier].firstMatch
            XCTAssertTrue(control.waitForExistence(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds), "\(identifier) must be on the bar.")
            try self.assertOnTabRow(control, name: identifier)
        }
    }

    @MainActor
    private func assertOnTabRow(_ control: XCUIElement, name: String) throws {
        let tabBar = self.floatingTabBarFrame()
        XCTAssertTrue(control.isHittable, "\(name) must be directly reachable, not in an overflow menu.")
        XCTAssertEqual(control.frame.midY, tabBar.midY, accuracy: 6, "\(name) must share the floating tab bar's row.")
        XCTAssertFalse(control.frame.intersects(tabBar), "\(name) must stay clear of the floating tab bar.")
    }

    @MainActor
    private func assertReviewFilterLifetimeAcrossCompanionLayouts() throws {
        try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        XCUIDevice.shared.orientation = .portrait
        try self.waitForReviewAnswerReveal()
        let allCards = self.app.buttons[LiveSmokeIdentifier.reviewFilterAllCardsToggle].firstMatch
        let tagToggleIdentifier = LiveSmokeIdentifier.reviewFilterTagTogglePrefix + "smoke-guest-ai-review"

        try self.step("retain a pending filter and revealed card through popup rotation") {
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewFilterMenu, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.tapButton(identifier: tagToggleIdentifier, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "0")
            for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
                XCUIDevice.shared.orientation = orientation
                try self.assertElementExists(identifier: LiveSmokeIdentifier.reviewFilterAllCardsToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
                XCTAssertEqual(self.elementValue(element: allCards), "0", "Rotation must preserve the pending filter while its control stays in place.")
                try self.waitForReviewAnswerReveal()
            }
            self.recordReviewFilterLayout(name: "review-filter-portrait")
            try self.tapButton(identifier: tagToggleIdentifier, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "1", "Removing the last tag must select All cards.")
            try self.dismissReviewFilterWithOutsideTap()
            try self.waitForReviewAnswerReveal()
        }

        try self.step("commit the pending filter when rotation removes its companion toolbar control") {
            XCUIDevice.shared.orientation = .landscapeLeft
            try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.waitForAiComposerValue("Keep this unsent companion draftxxxx", timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertElementExists(identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewFilterMenu, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "1")
            try self.tapButton(identifier: tagToggleIdentifier, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "0")
            self.recordReviewFilterLayout(name: "review-filter-companion-landscape")

            XCUIDevice.shared.orientation = .portrait
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewFilterAllCardsToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewFilterMenu, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "0", "Relocating the control must commit its pending filter.")
            XCTAssertEqual(self.elementValue(element: self.app.buttons[tagToggleIdentifier].firstMatch), "1")
            try self.tapButton(identifier: tagToggleIdentifier, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.dismissReviewFilterWithOutsideTap()
            try self.assertElementExists(identifier: LiveSmokeIdentifier.reviewShowAnswerButton, timeout: LiveSmokeConfiguration.reviewInteractionTimeoutSeconds)
        }

        try self.step("reopen the native popup after hiding the companion") {
            XCUIDevice.shared.orientation = .landscapeLeft
            try self.assertElementExists(identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewFilterMenu, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "1")
            try self.dismissReviewFilterWithOutsideTap()
            try self.tapButton(identifier: LiveSmokeIdentifier.aiCompanionToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.aiComposerTextField, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewFilterMenu, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            XCTAssertEqual(self.elementValue(element: allCards), "1")
            try self.dismissReviewFilterWithOutsideTap()
        }
    }

    @MainActor
    private func dismissReviewFilterWithOutsideTap() throws {
        let dismissRegion = self.app.otherElements[LiveSmokeIdentifier.popoverDismissRegion].firstMatch
        try self.tapButton(button: dismissRegion, identifier: LiveSmokeIdentifier.popoverDismissRegion, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewFilterAllCardsToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
    }

    @MainActor
    private func recordReviewFilterLayout(name: String) {
        let screenshot = XCTAttachment(screenshot: self.app.screenshot())
        screenshot.name = name
        screenshot.lifetime = .keepAlways
        self.add(screenshot)
        self.add(self.makeTextAttachment(name: name + "-hierarchy", text: self.app.debugDescription))
    }
#endif

    @MainActor
    func testIPadReviewHardwareKeysRespectFilterAndRateCards() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "This smoke requires an iPad hardware-key surface.")
        for key in ["1", "2", "3", "4"] {
            try self.launchApplication(launchScenario: .guestAIReviewCard, selectedTab: .review)
            try self.assertElementExists(identifier: LiveSmokeIdentifier.reviewShowAnswerButton, timeout: LiveSmokeConfiguration.reviewInteractionTimeoutSeconds)
#if targetEnvironment(macCatalyst)
            self.app.activate()
#else
            let studySurface = self.app.descendants(matching: .any).matching(identifier: LiveSmokeIdentifier.reviewScreen).firstMatch
            studySurface.clickOrTap()
#endif
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewCardTagChipPrefix + "smoke-guest-ai-review", timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#if targetEnvironment(macCatalyst)
            try self.waitForNativeTagFilterSheet(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#endif
            self.app.typeKey(XCUIKeyboardKey.space.rawValue, modifierFlags: [])
            self.app.typeKey(key, modifierFlags: [])
#if targetEnvironment(macCatalyst)
            try self.cancelNativeTagFilterSheet(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#else
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewTagFilterCancelButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#endif
#if targetEnvironment(macCatalyst)
            self.app.activate()
#else
            studySurface.clickOrTap()
#endif
            self.app.typeKey(key, modifierFlags: [])
            XCTAssertTrue(self.app.buttons[LiveSmokeIdentifier.reviewShowAnswerButton].exists, "A rating key must not submit a hidden answer.")
            self.app.typeKey(XCUIKeyboardKey.space.rawValue, modifierFlags: [])
            try self.waitForReviewAnswerReveal()
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewFilterMenu, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            self.app.typeKey(key, modifierFlags: [])
            try self.assertElementExists(identifier: LiveSmokeIdentifier.reviewFilterAllCardsToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            let dismissRegion = self.app.otherElements[LiveSmokeIdentifier.popoverDismissRegion].firstMatch
            try self.tapButton(button: dismissRegion, identifier: LiveSmokeIdentifier.popoverDismissRegion, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewFilterAllCardsToggle, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.waitForReviewAnswerReveal()
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewCardTagChipPrefix + "smoke-guest-ai-review", timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#if targetEnvironment(macCatalyst)
            try self.waitForNativeTagFilterSheet(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#endif
            self.app.typeKey(XCUIKeyboardKey.space.rawValue, modifierFlags: [])
            self.app.typeKey(key, modifierFlags: [])
#if targetEnvironment(macCatalyst)
            try self.cancelNativeTagFilterSheet(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#else
            try self.tapButton(identifier: LiveSmokeIdentifier.reviewTagFilterCancelButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#endif
            try self.waitForReviewAnswerReveal()
#if targetEnvironment(macCatalyst)
            self.app.activate()
#else
            studySurface.clickOrTap()
#endif
            self.app.typeKey(key, modifierFlags: [])
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewRateGoodButton, timeout: LiveSmokeConfiguration.reviewInteractionTimeoutSeconds)
            try self.assertElementDoesNotExist(identifier: LiveSmokeIdentifier.reviewShowAnswerButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.assertScreenVisible(screen: .review, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        }
    }

#if targetEnvironment(macCatalyst)
    @MainActor
    private func waitForNativeTagFilterSheet(timeout: TimeInterval) throws {
        let sheet = self.app.sheets.firstMatch
        if self.waitForOptionalElement(sheet, identifier: "review.tagFilter.nativeSheet", timeout: timeout) == false {
            throw LiveSmokeFailure.missingElement(identifier: "review.tagFilter.nativeSheet", timeoutSeconds: timeout, screen: self.currentScreenSummary(), step: self.currentStepTitle)
        }
    }

    @MainActor
    private func cancelNativeTagFilterSheet(timeout: TimeInterval) throws {
        let sheet = self.app.sheets.firstMatch
        self.app.typeKey(XCUIKeyboardKey.escape.rawValue, modifierFlags: [])
        if sheet.waitForNonExistence(timeout: timeout) == false {
            throw LiveSmokeFailure.elementDidNotDisappear(identifier: "review.tagFilter.nativeSheet", timeoutSeconds: timeout, screen: self.currentScreenSummary(), step: self.currentStepTitle)
        }
    }
#endif

    @MainActor
    private func acceptCompanionConsentIfPresented() throws {
        let consent = self.app.buttons[LiveSmokeIdentifier.aiConsentAcceptButton]
        if self.waitForOptionalElement(consent, identifier: LiveSmokeIdentifier.aiConsentAcceptButton, timeout: LiveSmokeConfiguration.optionalProbeTimeoutSeconds) {
            try self.tapButton(identifier: LiveSmokeIdentifier.aiConsentAcceptButton, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            try self.waitForAiComposerAfterConsent()
        }
    }
}
