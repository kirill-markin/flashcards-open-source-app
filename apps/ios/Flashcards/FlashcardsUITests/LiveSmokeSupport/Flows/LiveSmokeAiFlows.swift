import XCTest

extension LiveSmokeTestCase {
    @MainActor
    func assertAiEntrySurfaceVisible() throws {
        let consentButton = self.app.buttons[LiveSmokeIdentifier.aiConsentAcceptButton]
        if self.waitForOptionalElement(
            consentButton,
            identifier: LiveSmokeIdentifier.aiConsentAcceptButton,
            timeout: LiveSmokeConfiguration.optionalProbeTimeoutSeconds
        ) {
            return
        }

        try self.assertElementExists(
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
        )
    }

    @MainActor
    func createAiCardWithConfirmation() throws {
        try self.assertScreenVisible(screen: .ai, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)

        let aiConsentButton = self.app.buttons[LiveSmokeIdentifier.aiConsentAcceptButton]
        if self.waitForOptionalElement(
            aiConsentButton,
            identifier: LiveSmokeIdentifier.aiConsentAcceptButton,
            timeout: LiveSmokeConfiguration.optionalProbeTimeoutSeconds
        ) {
            try self.tapButton(
                identifier: LiveSmokeIdentifier.aiConsentAcceptButton,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            )
            try self.waitForAiComposerAfterConsent()
        }

        var latestCompletedSqlSummaries: [String] = []

        for attempt in 1...aiCreatePromptMaximumAttempts {
            try self.assertElementDisabled(
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            )
            try self.replaceAiComposerText(
                aiCreatePromptText,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            )
#if targetEnvironment(macCatalyst)
            self.app.typeKey(XCUIKeyboardKey.escape.rawValue, modifierFlags: [])
#else
            try self.dismissAiComposerKeyboard()
#endif
            let messageRowsBeforeSend = self.app.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiMessageRow)
                .count
            let completedMarkerCountBeforeWait = self.app.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiToolCallCompletedStatus)
                .count
            let errorMarkerCountBeforeWait = self.visibleAssistantErrorMessageCount()
            let assistantTextCountBeforeWait = self.visibleMeaningfulAssistantTextMessages().count
            try self.assertElementEnabled(
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            )
            self.logActionStart(action: "ai_send_\(attempt)", identifier: LiveSmokeIdentifier.aiComposerSendButton)
            try self.tapButton(
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            )
            self.logActionEnd(
                action: "ai_send_\(attempt)",
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                result: "success",
                note: "AI create request sent"
            )
            try self.assertAiRunStartedOrFinished(
                timeout: LiveSmokeConfiguration.longUiTimeoutSeconds,
                completedMarkerCountBeforeWait: completedMarkerCountBeforeWait,
                errorMarkerCountBeforeWait: errorMarkerCountBeforeWait,
                assistantTextCountBeforeWait: assistantTextCountBeforeWait
            )
            try self.waitForUserAiMessageRowCountIncrease(
                previousCount: messageRowsBeforeSend,
                timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
            )
            latestCompletedSqlSummaries = try self.waitForCompletedAiInsertToolCall(
                timeout: aiCreateRunCompletionTimeoutSeconds
            )
            try self.assertElementLabel(
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                expectedLabel: "Send message",
                timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
            )
            try self.assertElementDisabled(
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
            )
            return
        }

        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "AI create flow did not produce a completed SQL INSERT INTO cards after \(aiCreatePromptMaximumAttempts) attempts. CompletedSqlToolCalls: \(latestCompletedSqlSummaries)",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    /// The composer has no Done button: tapping the transcript above it dismisses the keyboard.
    @MainActor
    func dismissAiComposerKeyboard() throws {
        try self.runWithInlineRawScreenStateOnFailure(action: "dismiss_ai_composer_keyboard") {
            let transcript = self.element(identifier: LiveSmokeIdentifier.aiScreen)
            guard self.waitForOptionalElement(
                transcript,
                identifier: LiveSmokeIdentifier.aiScreen,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            ) else {
                throw LiveSmokeFailure.missingElement(
                    identifier: LiveSmokeIdentifier.aiScreen,
                    timeoutSeconds: LiveSmokeConfiguration.shortUiTimeoutSeconds,
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }
            // Typing can hide the simulator's software keyboard for a moment and show it again, moving the composer
            // and resizing the transcript; a tap while they move lands mid-animation, where the transcript's scroll
            // view takes it.
            let composer = self.aiComposerTextFieldElement()
            var composerFrame = composer.frame
            var transcriptFrame = transcript.frame
            var settledAt = Date()
            let settleDeadline = Date(timeIntervalSinceNow: LiveSmokeConfiguration.shortUiTimeoutSeconds)
            while Date().timeIntervalSince(settledAt) < 0.6 {
                guard Date() < settleDeadline else {
                    throw LiveSmokeFailure.unexpectedAiConversationState(
                        message: "The AI composer and transcript never stopped moving before the keyboard dismissal tap.",
                        screen: self.currentScreenSummary(),
                        step: self.currentStepTitle
                    )
                }
                RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
                if composer.frame != composerFrame || transcript.frame != transcriptFrame {
                    composerFrame = composer.frame
                    transcriptFrame = transcript.frame
                    settledAt = Date()
                }
            }
            // A keyboard already gone would let the dismissal pass without the tap doing anything.
            guard self.softwareKeyboardIsVisible() else {
                throw LiveSmokeFailure.unexpectedAiConversationState(
                    message: "Expected the software keyboard before tapping the AI transcript to dismiss it.",
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }
            // A floating safe-area composer leaves the transcript's reported frame at full window height.
            // During keyboard relayout XCTest can also report the composer's pre-keyboard frame, so bound the
            // visible transcript by the keyboard as well. Keep the tap transcript-relative for Duo's inner display.
            let visibleTranscriptBottom = min(composerFrame.minY, self.app.keyboards.firstMatch.frame.minY)
            // Tap inside the transcript's side padding, clear of the centered Custom Instructions button.
            transcript.coordinate(withNormalizedOffset: CGVector(
                dx: 8 / transcriptFrame.width,
                dy: ((transcriptFrame.minY + visibleTranscriptBottom) / 2 - transcriptFrame.minY) / transcriptFrame.height
            )).tap()
            guard self.waitForSoftwareKeyboardVisibility(
                false,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            ) else {
                throw LiveSmokeFailure.unexpectedAiConversationState(
                    message: "Expected a tap on the AI transcript to dismiss the software keyboard.",
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }
        }
    }

    @MainActor
    func startNewAiChatAndAssertConversationReset() throws {
        let assistantErrorMessagesBeforeReset = self.visibleAssistantErrorMessageCount()

        try self.replaceAiComposerText("Hi", timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
#if !targetEnvironment(macCatalyst)
        guard self.waitForSoftwareKeyboardVisibility(true, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds) else {
            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "Expected the software keyboard to remain visible for the focused AI draft before New.",
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
#endif

        try self.tapButton(
            identifier: LiveSmokeIdentifier.aiNewChatButton,
            timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
        )

        try self.assertAiConversationResetElementExists(
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
        )
        try self.assertAiConversationResetEmptyChatStateVisible(
            timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
        )
        let composerValue = self.elementValue(element: self.aiComposerTextFieldElement())
        if composerValue.isEmpty == false && composerValue != aiComposerPlaceholderText {
            throw LiveSmokeFailure.unexpectedElementValue(
                identifier: LiveSmokeIdentifier.aiComposerTextField,
                expectedValue: "",
                actualValue: composerValue,
                timeoutSeconds: LiveSmokeConfiguration.longUiTimeoutSeconds,
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
        try self.assertElementDisabled(
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
        )

        let messageRows = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiMessageRow)
            .count
        if messageRows != 0 {
            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "Expected zero AI chat message rows after starting a new chat, found \(messageRows).",
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }

        let assistantErrorMessages = self.visibleAssistantErrorMessageCount()
        if assistantErrorMessages > assistantErrorMessagesBeforeReset {
            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "Expected no new AI assistant error messages after starting a new chat, found \(assistantErrorMessages - assistantErrorMessagesBeforeReset).",
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
    }

    @MainActor
    func continuePreviousAiChatFromHistory() throws {
        let timeout = LiveSmokeConfiguration.longUiTimeoutSeconds
        let currentChatPrompt = "Reply with exactly: current chat ok"
        let followUp = "Reply with exactly: history follow-up ok"
        try self.sendAiHistoryTestMessage(currentChatPrompt, timeout: timeout)
        try self.selectAiChatFromHistory(rowIdentifier: LiveSmokeIdentifier.aiHistorySessionRow, timeout: timeout)
        try self.assertAiTranscriptUserMessageVisible(text: aiResetPromptText, timeout: timeout)
        try self.sendAiHistoryTestMessage(followUp, timeout: timeout)

        try self.selectAiChatFromHistory(rowIdentifier: LiveSmokeIdentifier.aiHistoryCurrentSessionRow, timeout: timeout)
        try self.assertAiTranscriptUserMessageVisible(text: aiResetPromptText, timeout: timeout)
        try self.assertAiTranscriptUserMessageVisible(text: followUp, timeout: timeout)

        try self.selectAiChatFromHistory(rowIdentifier: LiveSmokeIdentifier.aiHistorySessionRow, timeout: timeout)
        try self.assertAiTranscriptUserMessageVisible(text: currentChatPrompt, timeout: timeout)
        XCTAssertFalse(self.aiTranscriptUserMessageElement(text: followUp).exists)
    }

    @MainActor
    private func sendAiHistoryTestMessage(_ text: String, timeout: TimeInterval) throws {
        try self.replaceAiComposerText(text, timeout: timeout)
        try self.assertElementEnabled(identifier: LiveSmokeIdentifier.aiComposerSendButton, timeout: timeout)
        let assistantCount = self.visibleMeaningfulAssistantTextMessages().count
        try self.tapButton(identifier: LiveSmokeIdentifier.aiComposerSendButton, timeout: timeout)
        try self.waitForCompletedAiTextResponse(
            assistantTextCountBeforeSend: assistantCount,
            timeout: aiCreateRunCompletionTimeoutSeconds
        )
    }

    @MainActor
    private func selectAiChatFromHistory(rowIdentifier: String, timeout: TimeInterval) throws {
        try self.tapButton(identifier: LiveSmokeIdentifier.aiHistoryButton, timeout: timeout)
        try self.assertElementExists(identifier: LiveSmokeIdentifier.aiHistoryList, timeout: timeout)
        try self.tapButton(identifier: rowIdentifier, timeout: timeout)
        _ = try self.waitForAiComposerUsable(timeout: timeout)
    }

    @MainActor
    private func assertAiTranscriptUserMessageVisible(text: String, timeout: TimeInterval) throws {
        try self.runWithInlineRawScreenStateOnFailure(action: "assert_ai_transcript_user_message") {
            let element = self.aiTranscriptUserMessageElement(text: text)
            if self.waitForOptionalElement(
                element,
                identifier: LiveSmokeIdentifier.aiMessageRow,
                timeout: timeout
            ) {
                return
            }

            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "Expected the chat transcript to show the user message '\(text)' within "
                    + "\(formatDuration(seconds: timeout)).",
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
    }

    @MainActor
    private func aiTranscriptUserMessageElement(text: String) -> XCUIElement {
        self.app.descendants(matching: .any)
            .matching(NSPredicate(
                format: "identifier == %@ AND label CONTAINS %@",
                LiveSmokeIdentifier.aiMessageRow,
                text
            ))
            .firstMatch
    }

    // Both waits after 'New chat' can fail for very different reasons, and the composer wait fails
    // first whenever bootstrap failed, because the composer accessory is not rendered in that phase.
    // Route both through the same diagnosis so either failure reports the observed state.
    @MainActor
    func assertAiConversationResetElementExists(identifier: String, timeout: TimeInterval) throws {
        try self.runWithInlineRawScreenStateOnFailure(action: "assert_ai_conversation_reset.\(identifier)") {
            let element = self.app.descendants(matching: .any).matching(identifier: identifier).firstMatch
            if self.waitForOptionalElement(element, identifier: identifier, timeout: timeout) {
                return
            }

            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "Element '\(identifier)' did not appear within "
                    + "\(formatDuration(seconds: timeout)) after starting a new chat. "
                    + self.aiConversationResetDiagnosis(
                        awaitedDescription: "'\(identifier)'",
                        awaitedResolvesOnRequery: self.aiElementResolves(identifier: identifier)
                    ),
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
    }

    // Accepted limitation: a non-English launch gets no empty-state assertion at all, because the
    // empty chat state is only reachable by its English title. The zero-row and no-new-error checks
    // still run there, and 'LiveSmokeAiTests' launches English, so the release gate is unaffected.
    @MainActor
    func assertAiConversationResetEmptyChatStateVisible(timeout: TimeInterval) throws {
        guard self.currentLaunchLocalization == .english else {
            self.logSmokeBreadcrumb(
                event: "assertion_skipped",
                action: "assert_ai_conversation_reset.empty_chat_state",
                identifier: "label==\(aiEmptyChatStateTitleText)",
                timeoutSeconds: formatDuration(seconds: timeout),
                durationSeconds: "-",
                result: "skipped",
                note: "the empty chat state can only be matched by its English title and the app "
                    + "launched with localization '\(self.currentLaunchLocalization.rawValue)'"
            )
            return
        }

        try self.runWithInlineRawScreenStateOnFailure(
            action: "assert_ai_conversation_reset.empty_chat_state"
        ) {
            if self.waitForAiChatSurfaceTitle(title: aiEmptyChatStateTitleText, timeout: timeout) {
                return
            }

            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "No element labelled exactly '\(aiEmptyChatStateTitleText)' appeared within "
                    + "\(formatDuration(seconds: timeout)) after starting a new chat. "
                    + self.aiConversationResetDiagnosis(
                        awaitedDescription: "an element labelled exactly '\(aiEmptyChatStateTitleText)'",
                        awaitedResolvesOnRequery: self.aiChatSurfaceTitleIsVisible(
                            title: aiEmptyChatStateTitleText
                        )
                    ),
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
    }

    // Each branch may only name a cause its own observation proves. Where an observation has more
    // than one explanation, the branch reports what it saw and lists every explanation instead of
    // picking one, because a confidently wrong cause is worse than the bare timeout it replaces.
    // The transcript list itself is unobservable from XCUITest, so no branch may claim it did or did
    // not render; 'ai.messageRow' counts and the English surface titles are the only transcript
    // observations available.
    @MainActor
    func aiConversationResetDiagnosis(awaitedDescription: String, awaitedResolvesOnRequery: Bool) -> String {
        guard self.isApplicationRunning else {
            return "Observed: the application is not in the foreground (\(self.appStateDescription()))."
        }

        let emptyChatState = self.aiEmptyChatStateObservation()
        let bootstrapPhase = self.aiChatBootstrapPhaseObservation()
        let visibleText = " Visible text: \(self.visibleTextSnapshot())"

        if awaitedResolvesOnRequery {
            return "Observed: \(awaitedDescription) resolves on re-query immediately after the wait "
                + "expired. " + emptyChatState + " " + bootstrapPhase + visibleText
        }

        let messageRows = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiMessageRow)
            .count
        if messageRows > 0 {
            if self.aiChatBootstrapIsLoading() == false {
                return "Observed: \(messageRows) '\(LiveSmokeIdentifier.aiMessageRow)' elements resolve "
                    + "while chat bootstrap is not loading, so the previous conversation was not cleared. "
                    + emptyChatState + " " + bootstrapPhase + visibleText
            }

            return "Observed: \(messageRows) '\(LiveSmokeIdentifier.aiMessageRow)' elements resolve, and "
                + "chat bootstrap is not known to have finished. The row count cannot tell the two "
                + "explanations apart: either a re-bootstrap is still loading over the previous "
                + "transcript, or the previous conversation was never cleared. "
                + emptyChatState + " " + bootstrapPhase + visibleText
        }

        return "Observed: zero '\(LiveSmokeIdentifier.aiMessageRow)' elements resolve and "
            + "\(awaitedDescription) still does not resolve. "
            + emptyChatState + " " + bootstrapPhase + visibleText
    }

    // The empty chat state exposes no accessibility identifier XCUITest can resolve, so its English
    // title is the only handle the tests have on it.
    @MainActor
    func aiEmptyChatStateObservation() -> String {
        guard self.currentLaunchLocalization == .english else {
            return "The empty chat state was not probed: it can only be matched by its English title and "
                + "the app launched with localization '\(self.currentLaunchLocalization.rawValue)'."
        }

        if self.aiChatSurfaceTitleIsVisible(title: aiEmptyChatStateTitleText) {
            return "The empty chat state is on screen: an element labelled exactly "
                + "'\(aiEmptyChatStateTitleText)' resolves, and the app uses that label only for the "
                + "empty-chat-state title."
        }
        return "The empty chat state is not on screen: no element labelled exactly "
            + "'\(aiEmptyChatStateTitleText)' resolves. This exact-label probe does not rule out an empty "
            + "chat state whose label XCUITest exposes differently."
    }

    @MainActor
    func waitForAiChatSurfaceTitle(title: String, timeout: TimeInterval) -> Bool {
        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_ai_chat_surface_title",
            identifier: "label==\(title)",
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "wait begins"
        )
        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)
        var found = self.aiChatSurfaceTitleIsVisible(title: title)
        while found == false && Date() < deadline {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
            found = self.aiChatSurfaceTitleIsVisible(title: title)
        }
        self.logSmokeBreadcrumb(
            event: "wait_end",
            action: "wait_for_ai_chat_surface_title",
            identifier: "label==\(title)",
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: formatDuration(seconds: Date().timeIntervalSince(startedAt)),
            result: found ? "success" : "failure",
            note: "wait finished"
        )
        return found
    }

    // The failed-chat and loading-chat surfaces carry no accessibility identifier in app code, so
    // their English titles are the only handle the tests have on the bootstrap phase.
    @MainActor
    func aiChatBootstrapPhaseObservation() -> String {
        guard self.currentLaunchLocalization == .english else {
            return "Chat bootstrap phase was not probed: the failed-chat and loading-chat surfaces can only "
                + "be matched by their English titles and the app launched with localization "
                + "'\(self.currentLaunchLocalization.rawValue)'."
        }

        if self.aiChatSurfaceTitleIsVisible(title: aiFailedChatStateTitleText) {
            return "Chat bootstrap is in the failed phase: an element labelled exactly "
                + "'\(aiFailedChatStateTitleText)' is on screen, and the app uses that label only for the "
                + "failed-chat surface title."
        }
        if self.aiChatSurfaceTitleIsVisible(title: aiLoadingChatStateTitleText) {
            return "Chat bootstrap is in the loading phase: an element labelled exactly "
                + "'\(aiLoadingChatStateTitleText)' is on screen, and the app uses that label only for the "
                + "loading-chat surface title and for the composer primary button while bootstrap loads."
        }
        return "No element labelled exactly '\(aiFailedChatStateTitleText)' or "
            + "'\(aiLoadingChatStateTitleText)' is on screen. This exact-label probe does not rule out a "
            + "failed or loading chat surface whose label XCUITest exposes differently."
    }

    // Returns nil when the English-title probe cannot be trusted, so callers must not read a missing
    // 'Loading chat' label as proof that bootstrap finished.
    @MainActor
    func aiChatBootstrapIsLoading() -> Bool? {
        guard self.currentLaunchLocalization == .english else {
            return nil
        }

        return self.aiChatSurfaceTitleIsVisible(title: aiLoadingChatStateTitleText)
    }

    @MainActor
    func aiChatSurfaceTitleIsVisible(title: String) -> Bool {
        self.app.descendants(matching: .any)
            .matching(NSPredicate(format: "label == %@", title))
            .firstMatch
            .exists
    }

    @MainActor
    func aiElementResolves(identifier: String) -> Bool {
        self.app.descendants(matching: .any)
            .matching(identifier: identifier)
            .firstMatch
            .exists
    }

    @MainActor
    func waitForAiComposerAfterConsent() throws {
        let consentButton = self.app.buttons[LiveSmokeIdentifier.aiConsentAcceptButton]
        let consentFailure = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiConsentFailure).firstMatch
        let deadline = Date().addingTimeInterval(LiveSmokeConfiguration.longUiTimeoutSeconds)

        while Date() < deadline {
            if consentFailure.exists {
                throw LiveSmokeFailure.unexpectedAiConversationState(
                    message: "AI consent acknowledgement failed: \(consentFailure.label)",
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }

            if consentButton.exists == false {
                _ = try self.waitForAiComposerUsable(
                    timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
                )
                return
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        if consentButton.exists {
            throw LiveSmokeFailure.unexpectedAiConversationState(
                message: "AI consent gate did not dismiss after accepting consent.",
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }

        _ = try self.waitForAiComposerUsable(
            timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
        )
    }

    @MainActor
    func createGuestAiConversationForReset() throws {
        try self.assertScreenVisible(screen: .ai, timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)

        let aiConsentButton = self.app.buttons[LiveSmokeIdentifier.aiConsentAcceptButton]
        if self.waitForOptionalElement(
            aiConsentButton,
            identifier: LiveSmokeIdentifier.aiConsentAcceptButton,
            timeout: LiveSmokeConfiguration.optionalProbeTimeoutSeconds
        ) {
            try self.tapButton(
                identifier: LiveSmokeIdentifier.aiConsentAcceptButton,
                timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
            )
            try self.waitForAiComposerAfterConsent()
        }

        try self.assertElementDisabled(
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
        )
        let messageRowsBeforeSend = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiMessageRow)
            .count
        try self.prepareAiComposerForResetConversation(timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds)
        let assistantTextCountBeforeWait = self.visibleMeaningfulAssistantTextMessages().count
        try self.assertElementEnabled(
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
        )
        try self.tapButton(
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeout: LiveSmokeConfiguration.shortUiTimeoutSeconds
        )
        try self.waitForUserAiMessageRowCountIncrease(
            previousCount: messageRowsBeforeSend,
            timeout: LiveSmokeConfiguration.longUiTimeoutSeconds
        )
        try self.waitForCompletedAiTextResponse(
            assistantTextCountBeforeSend: assistantTextCountBeforeWait,
            timeout: aiCreateRunCompletionTimeoutSeconds
        )
    }

    @MainActor
    func replaceAiComposerText(_ text: String, timeout: TimeInterval) throws {
        let element = try self.waitForAiComposerUsable(timeout: timeout)
        try self.replaceTextSafely(
            text,
            inElement: element,
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            placeholderValue: aiComposerPlaceholderText,
            timeout: timeout
        )
    }

    @MainActor
    func prepareAiComposerForResetConversation(timeout: TimeInterval) throws {
        for _ in 1...aiResetPromptMaximumAttempts {
            try self.clearAndTypeAiComposerTextWithoutExactValueAssertion(
                aiResetPromptText,
                timeout: timeout
            )

            if self.waitForAiComposerSendEnabled(timeout: timeout) {
                return
            }
        }

        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "AI composer did not become sendable for the reset conversation after \(aiResetPromptMaximumAttempts) attempts.",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    @MainActor
    func aiComposerTextFieldElement() -> XCUIElement {
        self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiComposerTextField)
            .firstMatch
    }

    @MainActor
    func waitForAiComposerUsable(timeout: TimeInterval) throws -> XCUIElement {
        let element = self.aiComposerTextFieldElement()
        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)
        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_ai_composer_usable",
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "waiting for composer text input to become usable"
        )

        while Date() < deadline {
            if element.exists && element.isEnabled && element.isHittable {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_composer_usable",
                    identifier: LiveSmokeIdentifier.aiComposerTextField,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "composer text input is enabled and hittable"
                )
                return element
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        let durationSeconds = Date().timeIntervalSince(startedAt)
        self.logSmokeBreadcrumb(
            event: "wait_end",
            action: "wait_for_ai_composer_usable",
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: formatDuration(seconds: durationSeconds),
            result: "failure",
            note: "enabled=\(element.isEnabled) \(self.textInputFailureNote(element: element))"
        )
        throw LiveSmokeFailure.textInputNotReady(
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            timeoutSeconds: timeout,
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle,
            exists: element.exists,
            hittable: element.isHittable,
            hasKeyboardFocus: self.elementHasKeyboardFocus(element: element),
            softwareKeyboardVisible: self.softwareKeyboardIsVisible(),
            elementLabel: element.label,
            elementValue: self.elementValue(element: element)
        )
    }

    @MainActor
    func clearAndTypeAiComposerTextWithoutExactValueAssertion(
        _ text: String,
        timeout: TimeInterval
    ) throws {
        try self.runWithInlineRawScreenStateOnFailure(
            action: "replace_text_without_exact_match.\(LiveSmokeIdentifier.aiComposerTextField)"
        ) {
            let element = try self.waitForAiComposerUsable(timeout: timeout)
            try self.focusElementForTextInput(
                element,
                identifier: LiveSmokeIdentifier.aiComposerTextField,
                timeout: timeout
            )

            let existingValue = self.elementValue(element: element)
            if existingValue.isEmpty == false && existingValue != aiComposerPlaceholderText {
                let deleteSequence = String(repeating: XCUIKeyboardKey.delete.rawValue, count: existingValue.count)
                element.typeText(deleteSequence)
            }

            element.typeText(text)
        }
    }

    @MainActor
    func waitForAiComposerSendEnabled(timeout: TimeInterval) -> Bool {
        let sendButton = self.app.buttons[LiveSmokeIdentifier.aiComposerSendButton]
        let deadline = Date().addingTimeInterval(timeout)

        while Date() < deadline {
            if sendButton.exists && sendButton.isEnabled {
                return true
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        return false
    }

    @MainActor
    func aiComposerSuggestionButton(index: Int) -> XCUIElement {
        self.app.descendants(matching: .any)
            .matching(identifier: "\(LiveSmokeIdentifier.aiComposerSuggestionPrefix)\(index)")
            .firstMatch
    }

    @MainActor
    func tapAiComposerSuggestion(index: Int, timeout: TimeInterval) throws -> String {
        let button = self.aiComposerSuggestionButton(index: index)
        let identifier = "\(LiveSmokeIdentifier.aiComposerSuggestionPrefix)\(index)"
        if self.waitForOptionalElement(
            button,
            identifier: identifier,
            timeout: timeout
        ) == false {
            throw LiveSmokeFailure.missingElement(
                identifier: identifier,
                timeoutSeconds: timeout,
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }

        let text = button.label.trimmingCharacters(in: .whitespacesAndNewlines)
        try self.tapButton(button: button, identifier: identifier, timeout: timeout)
        return text
    }

    @MainActor
    func waitForAiComposerSuggestionCount(expectedCount: Int, timeout: TimeInterval) throws {
        let predicate = NSPredicate(
            format: "identifier BEGINSWITH %@",
            LiveSmokeIdentifier.aiComposerSuggestionPrefix
        )
        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)

        while Date() < deadline {
            let currentCount = self.app.descendants(matching: .any)
                .matching(predicate)
                .count
            if currentCount == expectedCount {
                return
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        let currentCount = self.app.descendants(matching: .any)
            .matching(predicate)
            .count
        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "Expected \(expectedCount) AI composer suggestions, found \(currentCount).",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    @MainActor
    func waitForAiComposerValue(_ expectedValue: String, timeout: TimeInterval) throws {
        let element = self.aiComposerTextFieldElement()
        if try self.waitForElementValueContaining(
            element,
            identifier: LiveSmokeIdentifier.aiComposerTextField,
            expectedValue: expectedValue,
            timeout: timeout
        ) == false {
            throw LiveSmokeFailure.unexpectedElementValue(
                identifier: LiveSmokeIdentifier.aiComposerTextField,
                expectedValue: expectedValue,
                actualValue: self.elementValue(element: element),
                timeoutSeconds: timeout,
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }
    }

    @MainActor
    func clearAiComposerText(timeout: TimeInterval) throws {
        try self.clearAndTypeAiComposerTextWithoutExactValueAssertion(
            "",
            timeout: timeout
        )
    }

    @MainActor
    func waitForUserAiMessageRowCountIncrease(
        previousCount: Int,
        timeout: TimeInterval
    ) throws {
        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)

        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_user_ai_message_row",
            identifier: LiveSmokeIdentifier.aiMessageRow,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "waiting for a new user AI message row"
        )

        while Date() < deadline {
            let currentCount = self.app.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiMessageRow)
                .count
            if currentCount > previousCount {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_user_ai_message_row",
                    identifier: LiveSmokeIdentifier.aiMessageRow,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "user AI message row count increased"
                )
                return
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        let currentCount = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiMessageRow)
            .count
        let durationSeconds = Date().timeIntervalSince(startedAt)
        self.logSmokeBreadcrumb(
            event: "wait_end",
            action: "wait_for_user_ai_message_row",
            identifier: LiveSmokeIdentifier.aiMessageRow,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: formatDuration(seconds: durationSeconds),
            result: "failure",
            note: "previous=\(previousCount) current=\(currentCount)"
        )
        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "Expected at least one new user AI message row after sending the prompt, but the count stayed at \(currentCount).",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    @MainActor
    func waitForCompletedAiTextResponse(
        assistantTextCountBeforeSend: Int,
        timeout: TimeInterval
    ) throws {
        let composer = self.aiComposerTextFieldElement()
        let sendButton = self.app.buttons[LiveSmokeIdentifier.aiComposerSendButton]
        let newChatButton = self.buttons(identifier: LiveSmokeIdentifier.aiNewChatButton).firstMatch
        let deadline = Date().addingTimeInterval(timeout)

        while Date() < deadline {
            if let errorMessage = self.latestVisibleAssistantErrorMessage() {
                throw LiveSmokeFailure.aiRunReportedError(
                    message: errorMessage,
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }

            if composer.exists, composer.isEnabled,
               sendButton.exists, sendButton.label == "Send message", sendButton.isEnabled == false,
               newChatButton.exists, newChatButton.isEnabled,
               self.visibleMeaningfulAssistantTextMessages().count > assistantTextCountBeforeSend {
                if let errorMessage = self.latestVisibleAssistantErrorMessage() {
                    throw LiveSmokeFailure.aiRunReportedError(
                        message: errorMessage,
                        screen: self.currentScreenSummary(),
                        step: self.currentStepTitle
                    )
                }
                return
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "AI request did not finish with a new non-error assistant reply and idle composer within \(formatDuration(seconds: timeout)).",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    @MainActor
    func waitForCompletedAiInsertToolCall(
        timeout: TimeInterval
    ) throws -> [String] {
        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)
        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_ai_insert_completion",
            identifier: LiveSmokeIdentifier.aiAssistantVisibleText,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "waiting for completed INSERT INTO cards tool call"
        )

        while Date() < deadline {
            if let errorMessage = self.latestVisibleAssistantErrorMessage() {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_insert_completion",
                    identifier: LiveSmokeIdentifier.aiAssistantErrorMessage,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "failure",
                    note: errorMessage
                )
                throw LiveSmokeFailure.aiRunReportedError(
                    message: errorMessage.isEmpty ? "Assistant error message is empty." : errorMessage,
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }

            try self.expandLatestAiWorkBlockIfCollapsed()
            let completedSqlSummaries = self.visibleCompletedAiSqlToolCallSummaries()
            if completedSqlSummaries.contains(where: { summary in
                summary.contains("INSERT INTO cards")
            }) {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_insert_completion",
                    identifier: LiveSmokeIdentifier.aiAssistantVisibleText,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "completed INSERT INTO cards became visible"
                )
                return completedSqlSummaries
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
        }

        let toolCallCheck = try self.completedAiInsertToolCallCheck()
        let assistantMessages = self.visibleMeaningfulAssistantTextMessages()
        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "AI create flow did not surface a completed SQL INSERT INTO cards within \(formatDuration(seconds: timeout)). CompletedSqlToolCalls: \(toolCallCheck.completedSqlSummaries). AssistantMessages: \(assistantMessages)",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    /// A finished reply collapses its work block and stops rendering its tool-call rows; earlier blocks stay as they are.
    @MainActor
    func expandLatestAiWorkBlockIfCollapsed() throws {
        let workBlocks = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiWorkBlock)
        let workBlockCount = workBlocks.count
        guard workBlockCount > 0 else {
            return
        }

        let latestWorkBlock = workBlocks.element(boundBy: workBlockCount - 1)
        let isExpanded = latestWorkBlock.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiWorkBlockContent)
            .firstMatch
            .exists
        guard isExpanded == false else {
            return
        }

        try self.tapExistingButton(
            latestWorkBlock.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiWorkBlockToggle)
                .firstMatch,
            identifier: LiveSmokeIdentifier.aiWorkBlockToggle,
            action: "expand_latest_ai_work_block",
            note: "latest AI work block expanded"
        )
    }

    @MainActor
    func assertAiRunStartedOrFinished(
        timeout: TimeInterval,
        completedMarkerCountBeforeWait: Int,
        errorMarkerCountBeforeWait: Int,
        assistantTextCountBeforeWait: Int
    ) throws {
        let sendButton = self.app.buttons[LiveSmokeIdentifier.aiComposerSendButton]
        let completedElements = self.app.descendants(matching: .any)
            .matching(identifier: LiveSmokeIdentifier.aiToolCallCompletedStatus)

        if self.waitForOptionalElement(
            sendButton,
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeout: timeout
        ) == false {
            throw LiveSmokeFailure.missingElement(
                identifier: LiveSmokeIdentifier.aiComposerSendButton,
                timeoutSeconds: timeout,
                screen: self.currentScreenSummary(),
                step: self.currentStepTitle
            )
        }

        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)
        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_ai_activity",
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "waiting for AI run start or completion"
        )

        while Date() < deadline {
            if let errorMessage = self.latestVisibleAssistantErrorMessage() {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_activity",
                    identifier: LiveSmokeIdentifier.aiAssistantErrorMessage,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "failure",
                    note: errorMessage
                )
                throw LiveSmokeFailure.aiRunReportedError(
                    message: errorMessage.isEmpty ? "Assistant error message is empty." : errorMessage,
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }

            if completedElements.count > completedMarkerCountBeforeWait {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_activity",
                    identifier: LiveSmokeIdentifier.aiToolCallCompletedStatus,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "AI run completed before stop state was observed"
                )
                return
            }

            if self.visibleMeaningfulAssistantTextMessages().count > assistantTextCountBeforeWait {
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_activity",
                    identifier: LiveSmokeIdentifier.aiAssistantVisibleText,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "AI run completed with visible assistant text"
                )
                return
            }

            if sendButton.exists, sendButton.label == "Stop response" {
                if sendButton.isEnabled == false {
                    throw LiveSmokeFailure.disabledElement(
                        identifier: LiveSmokeIdentifier.aiComposerSendButton,
                        screen: self.currentScreenSummary(),
                        step: self.currentStepTitle
                    )
                }
                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_ai_activity",
                    identifier: LiveSmokeIdentifier.aiComposerSendButton,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "AI run entered streaming state"
                )
                return
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
        }

        let durationSeconds = Date().timeIntervalSince(startedAt)
        self.logSmokeBreadcrumb(
            event: "wait_end",
            action: "wait_for_ai_activity",
            identifier: LiveSmokeIdentifier.aiComposerSendButton,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: formatDuration(seconds: durationSeconds),
            result: "failure",
            note: "AI run did not start or complete"
        )
        throw LiveSmokeFailure.unexpectedAiConversationState(
            message: "AI run did not enter streaming or completion state within \(formatDuration(seconds: timeout)).",
            screen: self.currentScreenSummary(),
            step: self.currentStepTitle
        )
    }

    @MainActor
    func completedAiInsertToolCallCheck() throws -> LiveSmokeAIToolCallCheck {
        let summaryTexts = self.elements(
            query: self.app.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiToolCallSummary)
        ).map(\.label).map { label in
            label.trimmingCharacters(in: .whitespacesAndNewlines)
        }.filter { label in
            label.isEmpty == false
        }
        let requestTexts = self.elements(
            query: self.app.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiToolCallRequestText)
        ).map(\.label).map { label in
            label.trimmingCharacters(in: .whitespacesAndNewlines)
        }.filter { label in
            label.isEmpty == false
        }
        let responseTexts = self.elements(
            query: self.app.descendants(matching: .any)
                .matching(identifier: LiveSmokeIdentifier.aiToolCallResponseText)
        ).map(\.label).map { label in
            label.trimmingCharacters(in: .whitespacesAndNewlines)
        }.filter { label in
            label.isEmpty == false
        }
        let completedSqlSummaries = summaryTexts.filter { summaryText in
            summaryText.contains("SQL query:") || summaryText.contains("SQL write:")
        }
        let summaryMatch = completedSqlSummaries.contains { summaryText in
            summaryText.contains("INSERT INTO cards")
        }
        let requestMatch = requestTexts.isEmpty || requestTexts.contains { requestText in
            requestText.contains("INSERT INTO cards")
        }
        let responseMatch = responseTexts.isEmpty || responseTexts.contains { responseText in
            responseText.contains("\"ok\":true")
        }
        let matchingInsertFound = summaryMatch && requestMatch && responseMatch

        return LiveSmokeAIToolCallCheck(
            matchingInsertFound: matchingInsertFound,
            completedSqlSummaries: completedSqlSummaries
        )
    }
}
