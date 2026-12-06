import XCTest

extension LiveSmokeTestCase {
    @MainActor
    func typeTextSafely(
        _ text: String,
        intoElement element: XCUIElement,
        identifier: String,
        timeout: TimeInterval
    ) throws {
        try self.runWithInlineRawScreenStateOnFailure(action: "type_text.\(identifier)") {
            try self.focusElementForTextInput(
                element,
                identifier: identifier,
                timeout: timeout
            )
            self.logActionStart(action: "type_text", identifier: identifier)
            self.typeTextReliably(text, intoElement: element)
            if try self.waitForElementValueContaining(
                element,
                identifier: identifier,
                expectedValue: text,
                timeout: timeout
            ) == false {
                throw LiveSmokeFailure.unexpectedElementValue(
                    identifier: identifier,
                    expectedValue: text,
                    actualValue: self.elementValue(element: element),
                    timeoutSeconds: timeout,
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }
            self.logActionEnd(action: "type_text", identifier: identifier, result: "success", note: "text typed")
        }
    }

    @MainActor
    func typeTextSafely(
        _ text: String,
        intoElementWithIdentifier identifier: String,
        timeout: TimeInterval
    ) throws {
        let element = self.app.descendants(matching: .any).matching(identifier: identifier).firstMatch
        try self.typeTextSafely(
            text,
            intoElement: element,
            identifier: identifier,
            timeout: timeout
        )
    }

    @MainActor
    func replaceTextSafely(
        _ text: String,
        inElement element: XCUIElement,
        identifier: String,
        placeholderValue: String,
        timeout: TimeInterval
    ) throws {
        try self.runWithInlineRawScreenStateOnFailure(action: "replace_text.\(identifier)") {
            try self.focusElementForTextInput(
                element,
                identifier: identifier,
                timeout: timeout
            )

            self.logActionStart(action: "replace_text", identifier: identifier)
            let existingValue = self.elementValue(element: element)
            if existingValue.isEmpty == false && existingValue != placeholderValue {
                let deleteSequence = String(repeating: XCUIKeyboardKey.delete.rawValue, count: existingValue.count)
                self.typeTextReliably(deleteSequence, intoElement: element)
            }
            self.typeTextReliably(text, intoElement: element)

            if try self.waitForElementValueContaining(
                element,
                identifier: identifier,
                expectedValue: text,
                timeout: timeout
            ) == false {
                throw LiveSmokeFailure.unexpectedElementValue(
                    identifier: identifier,
                    expectedValue: text,
                    actualValue: self.elementValue(element: element),
                    timeoutSeconds: timeout,
                    screen: self.currentScreenSummary(),
                    step: self.currentStepTitle
                )
            }

            self.logActionEnd(action: "replace_text", identifier: identifier, result: "success", note: "text replaced")
        }
    }

    @MainActor
    func replaceTextSafely(
        _ text: String,
        inElementWithIdentifier identifier: String,
        timeout: TimeInterval
    ) throws {
        let element = self.app.descendants(matching: .any).matching(identifier: identifier).firstMatch
        try self.replaceTextSafely(
            text,
            inElement: element,
            identifier: identifier,
            placeholderValue: element.placeholderValue ?? "",
            timeout: timeout
        )
    }

    @MainActor
    private func typeTextReliably(
        _ text: String,
        intoElement element: XCUIElement
    ) {
        element.typeText(text)
    }

    @MainActor
    func focusElementForTextInput(
        _ element: XCUIElement,
        identifier: String,
        timeout: TimeInterval
    ) throws {
#if targetEnvironment(macCatalyst)
        self.app.activate()
#endif
        if self.waitForOptionalElement(
            element,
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

        let startedAt = Date()
        let deadline = startedAt.addingTimeInterval(timeout)
#if targetEnvironment(macCatalyst)
        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_text_input_hittable",
            identifier: identifier,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "waiting for text input to exist and be hittable"
        )

        while Date() < deadline {
            if element.exists && element.isHittable {
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_text_input_hittable",
                    identifier: identifier,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: Date().timeIntervalSince(startedAt)),
                    result: "success",
                    note: "text input exists and is hittable; hasKeyboardFocus=\(self.elementHasKeyboardFocus(element: element))"
                )
                self.logActionStart(action: "click_text_input", identifier: identifier)
                element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).click()
                while Date() < deadline && self.elementHasKeyboardFocus(element: element) == false {
                    RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
                }
                guard self.elementHasKeyboardFocus(element: element) else {
                    self.logActionEnd(
                        action: "click_text_input",
                        identifier: identifier,
                        result: "failure",
                        note: self.textInputFailureNote(element: element)
                    )
                    throw LiveSmokeFailure.textInputNotReady(
                        identifier: identifier,
                        timeoutSeconds: timeout,
                        screen: self.currentScreenSummary(),
                        step: self.currentStepTitle,
                        exists: element.exists,
                        hittable: element.isHittable,
                        hasKeyboardFocus: false,
                        softwareKeyboardVisible: self.softwareKeyboardIsVisible(),
                        elementLabel: element.label,
                        elementValue: self.elementValue(element: element)
                    )
                }
                self.logActionEnd(
                    action: "click_text_input",
                    identifier: identifier,
                    result: "success",
                    note: "keyboard focus acquired"
                )
                return
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        let durationSeconds = Date().timeIntervalSince(startedAt)
        let failureNote = "exists=\(element.exists) hittable=\(element.isHittable) label=\(element.label) value=\(self.elementValue(element: element))"
        self.logSmokeBreadcrumb(
            event: "wait_end",
            action: "wait_for_text_input_hittable",
            identifier: identifier,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: formatDuration(seconds: durationSeconds),
            result: "failure",
            note: failureNote
        )
        throw LiveSmokeFailure.stepFailed(
            title: self.currentStepTitle,
            durationSeconds: durationSeconds,
            underlyingMessage: "Text input '\(identifier)' did not become hittable within \(formatDuration(seconds: timeout)) on screen: \(self.currentScreenSummary()). \(failureNote)"
        )
#else
        var didRetryActivation = false
        self.logSmokeBreadcrumb(
            event: "wait_start",
            action: "wait_for_text_input_focus",
            identifier: identifier,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: "-",
            result: "start",
            note: "waiting for keyboard focus"
        )

        while Date() < deadline {
            if element.exists && element.isHittable {
                element.clickOrTap()
                if self.elementHasKeyboardFocus(element: element) {
                    let durationSeconds = Date().timeIntervalSince(startedAt)
                    self.logSmokeBreadcrumb(
                        event: "wait_end",
                        action: "wait_for_text_input_focus",
                        identifier: identifier,
                        timeoutSeconds: formatDuration(seconds: timeout),
                        durationSeconds: formatDuration(seconds: durationSeconds),
                        result: "success",
                        note: "keyboard focus acquired"
                    )
                    return
                }

                if didRetryActivation == false {
                    self.app.activate()
                    didRetryActivation = true
                    RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
                    continue
                }

                let durationSeconds = Date().timeIntervalSince(startedAt)
                self.logSmokeBreadcrumb(
                    event: "wait_end",
                    action: "wait_for_text_input_focus",
                    identifier: identifier,
                    timeoutSeconds: formatDuration(seconds: timeout),
                    durationSeconds: formatDuration(seconds: durationSeconds),
                    result: "success",
                    note: "keyboard focus not reported but element is hittable, proceeding"
                )
                return
            }

            if didRetryActivation == false {
                self.app.activate()
                didRetryActivation = true
            }

            RunLoop.current.run(until: Date(timeIntervalSinceNow: liveSmokeFocusPollIntervalSeconds))
        }

        let durationSeconds = Date().timeIntervalSince(startedAt)
        self.logSmokeBreadcrumb(
            event: "wait_end",
            action: "wait_for_text_input_focus",
            identifier: identifier,
            timeoutSeconds: formatDuration(seconds: timeout),
            durationSeconds: formatDuration(seconds: durationSeconds),
            result: "failure",
            note: self.textInputFailureNote(element: element)
        )
        throw LiveSmokeFailure.textInputNotReady(
            identifier: identifier,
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
#endif
    }

    @MainActor
    func elementHasKeyboardFocus(element: XCUIElement) -> Bool {
        (element.value(forKey: "hasKeyboardFocus") as? Bool) == true
    }

    @MainActor
    func softwareKeyboardIsVisible() -> Bool {
        let keyboard = self.app.keyboards.firstMatch
        // XCTest can retain the keyboard and its keys below the window after dismissal.
        return keyboard.exists && !keyboard.frame.intersection(self.app.frame).isEmpty
    }

    @MainActor
    func waitForSoftwareKeyboardVisibility(_ isVisible: Bool, timeout: TimeInterval) -> Bool {
        let expectation = XCTNSPredicateExpectation(
            predicate: NSPredicate { _, _ in self.softwareKeyboardIsVisible() == isVisible },
            object: nil
        )
        return XCTWaiter.wait(for: [expectation], timeout: timeout) == .completed
    }

    @MainActor
    func textInputFailureNote(element: XCUIElement) -> String {
        "exists=\(element.exists) hittable=\(element.isHittable) hasKeyboardFocus=\(self.elementHasKeyboardFocus(element: element)) softwareKeyboardVisible=\(self.softwareKeyboardIsVisible()) value=\(self.elementValue(element: element))"
    }
}
