import Foundation

@MainActor
extension FlashcardsStore {
    func loadReviewPromptCounters(now: Date) throws -> ReviewPromptCounters {
        let database = try requireLocalDatabase(database: self.database)
        let timeZone = TimeZone.current
        let today = try makeStoreReviewCurrentLocalDayRange(
            now: now,
            calendar: makeStoreReviewLocalCalendar(timeZone: timeZone),
            dayStartHour: reviewPromptDayStartHour
        )
        return ReviewPromptCounters(
            totalReviews: try database.loadReviewEventCount(),
            reviewsToday: try database.loadAppWideReviewEventCount(start: today.start, end: today.end),
            reviewDays: try database.loadAppWideReviewDayCount(timeZone: timeZone, dayStartHour: reviewPromptDayStartHour)
        )
    }

    func previousReviewDays(now: Date, timeZone: TimeZone) throws -> [String] {
        let database = try requireLocalDatabase(database: self.database)
        let calendar = makeStoreReviewLocalCalendar(timeZone: timeZone)
        func dayStart(_ date: Date) throws -> Date {
            try makeStoreReviewCurrentLocalDayRange(
                now: date, calendar: calendar, dayStartHour: reviewPromptDayStartHour
            ).start
        }

        // Two indexed lookups skip today's answers and jump over each complete study day.
        var before = try dayStart(now)
        var days: [String] = []
        while days.count < 2, let value = try database.core.scalarOptionalText(
            sql: "SELECT MAX(reviewed_at_client) FROM review_events WHERE reviewed_at_client < ?",
            values: [.text(formatIsoTimestamp(date: before))]
        ) {
            guard let date = parseIsoTimestamp(value: value) else {
                throw LocalStoreError.database("Invalid review event timestamp: \(value)")
            }
            before = try dayStart(date)
            days.append(paywallLocalDate(now: before, timeZone: timeZone))
        }
        return days
    }

    func clearReviewPromptStateForTests() {
        self.reviewHardReminderLastShownAt = nil
        self.userDefaults.removeObject(forKey: reviewHardReminderLastShownAtUserDefaultsKey)
        self.reviewNotificationPrePromptLastShownAt = nil
        self.userDefaults.removeObject(forKey: reviewNotificationPrePromptLastShownAtUserDefaultsKey)
        self.clearStoreReviewPromptStateForTests()
        self.clearGuestSignInAfterReviewPromptState()
        self.clearAutomaticFeedbackPromptStateForTests()
    }

    /// Adopts and caches a valid remote config; an invalid one is reported and the active config kept.
    func applyRemoteReviewPromptConfig(json: ReviewPromptRemoteConfigJSON) {
        let config: ReviewPromptConfig
        do {
            config = try parseRemoteReviewPromptConfig(json: json)
        } catch {
            captureReviewPromptConfigSilentFailure(error: error, action: "review_prompt_remote_config", stage: "validate")
            return
        }
        guard config != self.activeReviewPromptConfig else {
            return
        }
        do {
            let data = try self.encoder.encode(config)
            self.userDefaults.set(data, forKey: reviewPromptRemoteConfigUserDefaultsKey)
        } catch {
            captureReviewPromptConfigSilentFailure(error: error, action: "review_prompt_config_cache_save", stage: "encode")
            return
        }
        self.activeReviewPromptConfig = config
    }

    func captureReviewPromptFailure(error: Error, stage: String) {
        FlashcardsObservability.captureSilentFailure(
            error: error,
            scope: IOSObservationScope(
                feature: .prompts,
                userId: self.cloudSettings?.linkedUserId,
                workspaceId: self.workspace?.workspaceId,
                requestId: nil,
                clientRequestId: nil,
                sessionId: nil,
                runId: nil,
                cloudState: self.cloudSettings?.cloudState,
                configurationMode: try? self.currentCloudServiceConfiguration().mode
            ),
            action: "review_prompt_walk",
            stage: stage,
            statusCode: nil,
            backendCode: nil,
            requestId: nil
        )
    }
}
