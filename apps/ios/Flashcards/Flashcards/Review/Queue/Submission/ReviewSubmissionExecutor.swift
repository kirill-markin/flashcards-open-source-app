import Foundation

protocol ReviewSubmissionExecuting: Sendable {
    func submitReview(workspaceId: String, submission: ReviewSubmission) async throws -> ReviewSubmissionChange
}

#if !os(watchOS)
protocol ReviewModeSubmissionExecuting: ReviewSubmissionExecuting {
    func recordStudy(_ request: StudySubmission) async throws -> StudyChange
    func undoStudy(owner: ReviewActionOwner, target: String, now: Date) async throws -> StudyChange
}

extension ReviewSubmissionExecutor: ReviewModeSubmissionExecuting {
    func recordStudy(_ request: StudySubmission) async throws -> StudyChange {
        try Task.checkCancellation()
        try self.outboxMutationGate.beginReviewSubmission()
        defer { self.outboxMutationGate.finishReviewSubmission() }
        return try self.resolvedDatabase().recordStudyAction(
            owner: request.owner, actionId: request.actionId, cardSnapshot: request.card,
            filter: StudyFilter(request.filter), occurredAt: request.occurredAt, tap: request.tap,
            restoredByOperationId: request.restoredByOperationId
        )
    }

    func undoStudy(owner: ReviewActionOwner, target: String, now: Date) async throws -> StudyChange {
        try Task.checkCancellation()
        try self.outboxMutationGate.beginReviewSubmission()
        defer { self.outboxMutationGate.finishReviewSubmission() }
        return try self.resolvedDatabase().undoStudyAction(owner: owner, targetActionId: target, now: now)
    }
}
#endif

struct ReviewSubmissionMutationState: Sendable {
    let revision: Int
    let activeSubmissionCount: Int
}

enum ReviewSubmissionProtectedPublication<Result> {
    case published(Result)
    case stale(ReviewSubmissionMutationState)
}

final class ReviewSubmissionOutboxMutationGate: @unchecked Sendable {
    private let lock: NSLock
    private var isBlockedForGuestUpgrade: Bool
    private var activeReviewSubmissionCount: Int
    private var activeReviewSubmissionWaiters: [CheckedContinuation<Void, Never>]
    private var reviewSubmissionMutationRevision: Int

    init() {
        self.lock = NSLock()
        self.isBlockedForGuestUpgrade = false
        self.activeReviewSubmissionCount = 0
        self.activeReviewSubmissionWaiters = []
        self.reviewSubmissionMutationRevision = 0
    }

    func beginReviewSubmission() throws {
        self.lock.lock()
        defer {
            self.lock.unlock()
        }

        guard self.isBlockedForGuestUpgrade == false else {
            throw PendingGuestUpgradeLocalMutationError.blocked
        }

        self.activeReviewSubmissionCount += 1
        self.reviewSubmissionMutationRevision += 1
    }

    func finishReviewSubmission() {
        let waiters: [CheckedContinuation<Void, Never>]

        self.lock.lock()
        guard self.activeReviewSubmissionCount > 0 else {
            self.lock.unlock()
            preconditionFailure("Review submission gate finished without an active submission")
        }

        self.activeReviewSubmissionCount -= 1
        self.reviewSubmissionMutationRevision += 1
        if self.activeReviewSubmissionCount == 0 {
            waiters = self.activeReviewSubmissionWaiters
            self.activeReviewSubmissionWaiters = []
        } else {
            waiters = []
        }
        self.lock.unlock()

        for waiter in waiters {
            waiter.resume()
        }
    }

    func blockNewReviewSubmissionsAndWaitForActiveSubmissions() async {
        let hasActiveReviewSubmissions = self.blockNewReviewSubmissions()
        guard hasActiveReviewSubmissions else {
            return
        }

        await withCheckedContinuation { continuation in
            if self.appendActiveReviewSubmissionWaiterOrShouldResumeImmediately(continuation: continuation) {
                continuation.resume()
            }
        }
    }

    func unblockReviewSubmissions() {
        self.lock.lock()
        self.isBlockedForGuestUpgrade = false
        self.lock.unlock()
    }

    func currentReviewSubmissionMutationState() -> ReviewSubmissionMutationState {
        self.lock.lock()
        defer {
            self.lock.unlock()
        }
        return self.reviewSubmissionMutationState()
    }

    @MainActor
    func publishIfReviewSubmissionMutationIsStable<Result>(
        expectedRevision: Int,
        publication: () -> Result
    ) -> ReviewSubmissionProtectedPublication<Result> {
        self.lock.lock()
        defer {
            self.lock.unlock()
        }

        let mutationState = self.reviewSubmissionMutationState()
        guard mutationState.revision == expectedRevision,
            mutationState.activeSubmissionCount == 0 else {
            return .stale(mutationState)
        }
        return .published(publication())
    }

    private func blockNewReviewSubmissions() -> Bool {
        self.lock.lock()
        self.isBlockedForGuestUpgrade = true
        let hasActiveReviewSubmissions = self.activeReviewSubmissionCount > 0
        self.lock.unlock()
        return hasActiveReviewSubmissions
    }

    private func appendActiveReviewSubmissionWaiterOrShouldResumeImmediately(
        continuation: CheckedContinuation<Void, Never>
    ) -> Bool {
        self.lock.lock()
        defer {
            self.lock.unlock()
        }

        if self.activeReviewSubmissionCount == 0 {
            return true
        }

        self.activeReviewSubmissionWaiters.append(continuation)
        return false
    }

    private func reviewSubmissionMutationState() -> ReviewSubmissionMutationState {
        ReviewSubmissionMutationState(
            revision: self.reviewSubmissionMutationRevision,
            activeSubmissionCount: self.activeReviewSubmissionCount
        )
    }
}

actor ReviewSubmissionExecutor: ReviewSubmissionExecuting {
    private let databaseURL: URL
    private let outboxMutationGate: ReviewSubmissionOutboxMutationGate
    private var database: LocalDatabase?

    init(databaseURL: URL, outboxMutationGate: ReviewSubmissionOutboxMutationGate) {
        self.databaseURL = databaseURL
        self.outboxMutationGate = outboxMutationGate
        self.database = nil
    }

    func submitReview(workspaceId: String, submission: ReviewSubmission) async throws -> ReviewSubmissionChange {
        try self.outboxMutationGate.beginReviewSubmission()
        defer { self.outboxMutationGate.finishReviewSubmission() }
        return try self.resolvedDatabase().submitReview(workspaceId: workspaceId, reviewSubmission: submission)
    }

    #if os(watchOS)
    func submitWatchReview(scope: ReviewModeScope, request: ReviewSubmissionRequest) throws -> ReviewSubmissionChange {
        try Task.checkCancellation()
        try self.outboxMutationGate.beginReviewSubmission()
        defer { self.outboxMutationGate.finishReviewSubmission() }
        return try self.resolvedDatabase().submitWatchReview(scope: scope, request: request)
    }
    #endif

    private func resolvedDatabase() throws -> LocalDatabase {
        if let database {
            return database
        }

        let database = try LocalDatabase(databaseURL: self.databaseURL)
        self.database = database
        return database
    }
}
