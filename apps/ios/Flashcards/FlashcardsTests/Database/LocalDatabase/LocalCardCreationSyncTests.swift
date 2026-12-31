import Foundation
import XCTest
@testable import Flashcards

final class LocalCardCreationSyncTests: LocalDatabaseTestCase {
    func testLocalCardCreationProvenanceReachesPushAndBootstrap() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        try database.seedOnboardingDemoCardIntoEmptyWorkspace(workspaceId: workspaceId)
        let seed = try XCTUnwrap(try database.loadActiveCards(workspaceId: workspaceId).first)
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, false)

        let manual = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: "Manual question", backText: "Answer", tags: []),
            cardId: nil,
            mediaAssetIdsReadyForUpload: []
        )
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, true)
        let importScope = SpreadsheetImportScope(
            workspaceId: workspaceId,
            cloudSettings: try database.workspaceSettingsStore.loadCloudSettings()
        )
        let importedInput = CardEditorInput(frontText: "Imported question", backText: "Answer", tags: [])
        XCTAssertEqual(1, try database.createSpreadsheetImportCards(scope: importScope, inputs: [importedInput]))
        let imported = try XCTUnwrap(try database.loadActiveCards(workspaceId: workspaceId).first { card in
            card.frontText == importedInput.frontText
        })

        _ = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: "Edited question", backText: "Answer", tags: []),
            cardId: manual.cardId,
            mediaAssetIdsReadyForUpload: []
        )
        _ = try database.submitReview(
            workspaceId: workspaceId,
            reviewSubmission: ReviewSubmission(
                cardId: manual.cardId, rating: .good, reviewedAtClient: nowIsoTimestamp(), reviewedTimeZone: "UTC"
            )
        )

        let pushOperations = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 10)
            .map(\.operation)
            .filter { $0.entityType == .card }
        XCTAssertEqual(3, pushOperations.filter { $0.entityId == manual.cardId }.count)
        XCTAssertEqual(1, pushOperations.filter { $0.entityId == imported.cardId }.count)
        XCTAssertEqual(1, pushOperations.filter { $0.entityId == seed.cardId }.count)
        let bootstrapEntries = try database.loadHotBootstrapPushSnapshot(
            workspaceId: workspaceId, installationId: importScope.installationId, deferringUserAdditions: false
        ).entries.filter { $0.entry.entityType == .card }
        XCTAssertEqual(Set([seed.cardId, manual.cardId, imported.cardId]), Set(bootstrapEntries.map(\.entry.entityId)))
        XCTAssertEqual(Set([manual.cardId, imported.cardId]), Set(bootstrapEntries.filter(\.pendingUserAddition).map(\.entry.entityId)))

        let encoder = JSONEncoder()
        let wireEntries = try pushOperations.map { try encoder.encode(SyncOperationEnvelope(operation: $0)) }
            + bootstrapEntries.map { try encoder.encode($0) }
        for data in wireEntries {
            let envelope = try JSONDecoder().decode(CardCreationWireEntry.self, from: data)
            let isSeed = envelope.entityId == seed.cardId
            XCTAssertEqual(isSeed ? nil : "user_added", envelope.payload.metadata.creationKind)
            XCTAssertEqual(isSeed, envelope.payload.metadata.onboardingDemo != nil)
        }
    }

    func testCardMaintenanceRefreshBlocksCardAndOutboxWritesUntilMatchingCompletion() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let refreshStore = database.cardMaintenanceRefreshStore
        let token = "refresh-token"
        let staleToken = "stale-token"
        let input = CardEditorInput(frontText: "Question", backText: "Answer", tags: [])

        func saveCard() throws -> Card {
            try database.saveCard(
                workspaceId: workspaceId,
                input: input,
                cardId: nil,
                mediaAssetIdsReadyForUpload: []
            )
        }

        func assertCardWriteBlocked() {
            XCTAssertThrowsError(try saveCard()) { error in
                guard case LocalStoreError.validation(let message) = error else {
                    XCTFail("Expected card maintenance validation error, received \(error)")
                    return
                }
                XCTAssertEqual(message, CardMaintenanceError.refreshRequiredMessage)
            }
            XCTAssertTrue(try database.loadActiveCards(workspaceId: workspaceId).isEmpty)
            XCTAssertTrue(try database.loadOutboxEntries(workspaceId: workspaceId, limit: 10).isEmpty)
        }

        try refreshStore.beginCardMaintenanceRefresh(
            workspaceId: workspaceId,
            token: token,
            previewFingerprint: "preview"
        )
        assertCardWriteBlocked()

        try refreshStore.acknowledgeCardMaintenanceRefresh(workspaceId: workspaceId, token: staleToken)
        XCTAssertEqual(try refreshStore.pendingCardMaintenanceRefresh(workspaceId: workspaceId)?.status, .unresolved)
        try refreshStore.acknowledgeCardMaintenanceRefresh(workspaceId: workspaceId, token: token)
        XCTAssertEqual(try refreshStore.pendingCardMaintenanceRefresh(workspaceId: workspaceId)?.status, .acknowledged)
        assertCardWriteBlocked()

        try refreshStore.finishCardMaintenanceRefresh(workspaceId: workspaceId, token: staleToken)
        assertCardWriteBlocked()

        try refreshStore.finishCardMaintenanceRefresh(workspaceId: workspaceId, token: token)
        let card = try saveCard()
        XCTAssertEqual(try database.loadActiveCards(workspaceId: workspaceId).map(\.cardId), [card.cardId])
        XCTAssertEqual(
            try database.loadOutboxEntries(workspaceId: workspaceId, limit: 10).map(\.operationId),
            [card.lastOperationId]
        )
    }

    func testEmptyRemoteBootstrapReplaysLiveCreationBeforeDeletionAndKeepsItsReview() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        try database.seedOnboardingDemoCardIntoEmptyWorkspace(workspaceId: workspaceId)
        let demo = try XCTUnwrap(try database.loadActiveCards(workspaceId: workspaceId).first)
        _ = try database.deleteCard(workspaceId: workspaceId, cardId: demo.cardId)

        let userId = "account"
        try database.updateCloudSettings(
            cloudState: .linked, linkedUserId: userId, linkedWorkspaceId: workspaceId,
            activeWorkspaceId: workspaceId, linkedEmail: nil
        )
        let card = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: "Question", backText: "Answer", tags: []),
            cardId: nil, mediaAssetIdsReadyForUpload: []
        )
        let state = try database.loadFirstCardAdditionOnboarding()
        let creationOperationId = try XCTUnwrap(state.pendingCreationOperationId)
        _ = try database.submitReview(
            workspaceId: workspaceId,
            reviewSubmission: ReviewSubmission(
                cardId: card.cardId, rating: .good, reviewedAtClient: nowIsoTimestamp(), reviewedTimeZone: "UTC"
            )
        )
        let deleted = try database.deleteCard(workspaceId: workspaceId, cardId: card.cardId)

        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let bootstrap = try database.loadHotBootstrapPushSnapshot(
            workspaceId: workspaceId, installationId: installationId, deferringUserAdditions: false
        )
        XCTAssertFalse(bootstrap.entries.contains { $0.entry.entityId == card.cardId })
        let demoEntry = try XCTUnwrap(bootstrap.entries.first { $0.entry.entityId == demo.cardId })
        XCTAssertFalse(demoEntry.pendingUserAddition)
        XCTAssertTrue(bootstrap.coveredOutboxEntries.allSatisfy { $0.operation.entityId == demo.cardId })
        let coveredOperationIds = bootstrap.coveredOutboxEntries.map(\.operationId)
        try database.core.inTransaction {
            try database.acknowledgeFirstCardAddition(operationIds: coveredOperationIds, userId: userId)
            try database.deleteOutboxEntries(operationIds: coveredOperationIds)
        }
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().pendingCreationOperationId, creationOperationId)

        let replay = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 10)
        XCTAssertEqual(replay.map(\.operation.entityType), [.card, .reviewEvent, .card, .card])
        XCTAssertEqual(replay.first?.operationId, creationOperationId)
        XCTAssertEqual(replay.last?.operationId, deleted.lastOperationId)
        guard case .card(let creation) = replay.first?.operation.payload,
              case .card(let deletion) = replay.last?.operation.payload else {
            return XCTFail("Expected creation and deletion snapshots")
        }
        XCTAssertNil(creation.deletedAt)
        XCTAssertEqual(creation.metadata.creationKind, .userAdded)
        XCTAssertEqual(creation.createdAt, card.createdAt)
        XCTAssertEqual(deletion.createdAt, card.createdAt)
        XCTAssertEqual(deletion.deletedAt, deleted.deletedAt)
    }

    func testPreRolloutOfflineGuestMigratesGrandfatheredCompletionIntoItsCloudGuest() throws {
        var database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        try database.core.execute(sql: "DROP TABLE main.first_card_addition_onboarding", values: [])
        try database.core.execute(sql: "PRAGMA user_version = 29", values: [])
        try database.close()
        database = try LocalDatabase(databaseURL: XCTUnwrap(self.databaseURL))
        self.database = database
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, true)

        let guest = CloudLinkedSession(
            userId: "grandfathered-guest", workspaceId: workspaceId, email: nil,
            configurationMode: .official, apiBaseUrl: "https://api.example.test/v1",
            authorization: .guest("guest-token")
        )
        try database.migrateLocalWorkspaceToLinkedWorkspace(
            localWorkspaceId: workspaceId, linkedSession: guest, remoteWorkspaceIsEmpty: true
        )
        let adoption = try XCTUnwrap(try database.guestFirstCardAdditionAdoption(session: guest))
        XCTAssertEqual(adoption.payload, GuestFirstCardAdditionAdoptionRequest(completed: true, resetAt: nil))
        try database.adoptFirstCardAdditionOnboarding(
            preferences: FirstCardAdditionOnboardingPreferences(completed: false, resetAt: nil, includesResetAt: true),
            userId: guest.userId, snapshot: database.beginFirstCardAdditionOnboardingSnapshot()
        )
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, true)
        XCTAssertEqual(try database.guestFirstCardAdditionAdoption(session: guest), adoption)
    }

    func testOfflineResetAdoptionPersistsAcrossGuestBindingAndAcceptsNewerCloudReset() throws {
        var database = try self.makeDatabase()
        let localWorkspace = try database.workspaceSettingsStore.loadWorkspace()
        let guest = CloudLinkedSession(
            userId: "guest-guide", workspaceId: "guest-guide-workspace", email: nil,
            configurationMode: .official, apiBaseUrl: "https://api.flashcards-open-source-app.com/v1",
            authorization: .guest("guest-token")
        )
        let before = try database.saveCard(
            workspaceId: localWorkspace.workspaceId,
            input: CardEditorInput(frontText: "Earlier question", backText: "Answer", tags: []),
            cardId: nil, mediaAssetIdsReadyForUpload: []
        )
        XCTAssertFalse(try database.hasPendingOfflineFirstCardAdditionAdoption())
        try database.core.inTransaction { try database.storeOfflineFirstCardAdditionOnboardingSettings(completed: false) }
        let cutoff = try XCTUnwrap(try database.loadFirstCardAdditionOnboarding().resetAt)
        XCTAssertFalse(try XCTUnwrap(try database.loadFirstCardAdditionOnboarding().displayedCompletion))

        try database.migrateLocalWorkspaceToLinkedWorkspace(
            localWorkspaceId: localWorkspace.workspaceId, linkedSession: guest, remoteWorkspaceIsEmpty: true
        )
        XCTAssertEqual(try database.workspaceSettingsStore.loadCloudSettings().cloudState, .guest)
        let adoption = try XCTUnwrap(try database.guestFirstCardAdditionAdoption(session: guest))
        XCTAssertEqual(adoption.payload, GuestFirstCardAdditionAdoptionRequest(completed: false, resetAt: cutoff))
        try database.close()
        database = try LocalDatabase(databaseURL: XCTUnwrap(self.databaseURL))
        self.database = database
        XCTAssertEqual(try database.guestFirstCardAdditionAdoption(session: guest), adoption)
        let officialAlias = CloudLinkedSession(
            userId: guest.userId, workspaceId: guest.workspaceId, email: nil,
            configurationMode: .official, apiBaseUrl: "https://api.nibomo.com/v1",
            authorization: guest.authorization
        )
        XCTAssertEqual(try database.guestFirstCardAdditionAdoption(session: officialAlias), adoption)
        let customAlias = CloudLinkedSession(
            userId: guest.userId, workspaceId: guest.workspaceId, email: nil,
            configurationMode: .custom, apiBaseUrl: officialAlias.apiBaseUrl,
            authorization: guest.authorization
        )
        XCTAssertNil(try database.guestFirstCardAdditionAdoption(session: customAlias))

        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let bootstrap = try database.loadHotBootstrapPushSnapshot(
            workspaceId: guest.workspaceId, installationId: installationId, deferringUserAdditions: false
        )
        let earlier = try XCTUnwrap(bootstrap.entries.first { $0.entry.entityType == .card })
        XCTAssertTrue(earlier.pendingUserAddition)
        guard case .card(let card) = earlier.entry.payload else { return XCTFail("Expected card") }
        XCTAssertEqual(card.createdAt, before.createdAt)
        XCTAssertEqual(card.metadata.creationKind, .userAdded)

        let initializerSnapshot = try database.beginFirstCardAdditionOnboardingSnapshot()
        let newerRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        let newerCutoff = "2099-12-02T18:00:00.123456Z"
        try database.adoptFirstCardAdditionOnboarding(
            preferences: FirstCardAdditionOnboardingPreferences(completed: false, resetAt: newerCutoff, includesResetAt: true),
            userId: guest.userId, snapshot: newerRead
        )
        try database.acknowledgeGuestFirstCardAdditionAdoption(
            adoption: adoption,
            preferences: FirstCardAdditionOnboardingPreferences(completed: true, resetAt: cutoff, includesResetAt: true),
            session: guest, snapshot: initializerSnapshot
        )
        XCTAssertNil(try database.guestFirstCardAdditionAdoption(session: guest))
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().resetAt, newerCutoff)
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, false)
        try database.updateCloudSettings(
            cloudState: .linked, linkedUserId: "unrelated", linkedWorkspaceId: guest.workspaceId,
            activeWorkspaceId: guest.workspaceId, linkedEmail: nil
        )
        XCTAssertNil(try database.loadFirstCardAdditionOnboarding().resetAt)
        XCTAssertNil(try database.loadFirstCardAdditionOnboarding().displayedCompletion)
        XCTAssertNil(try database.guestFirstCardAdditionAdoption(session: guest))
    }

    func testDelayedResetComparesAcknowledgedCreationWithReturnedCutoff() throws {
        var database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let userId = "account"
        try database.updateCloudSettings(
            cloudState: .linked, linkedUserId: userId, linkedWorkspaceId: workspaceId,
            activeWorkspaceId: workspaceId, linkedEmail: nil
        )
        let cached = FirstCardAdditionOnboardingPreferences(
            completed: false, resetAt: "2099-12-02T18:00:00.123456Z", includesResetAt: true
        )
        try database.adoptFirstCardAdditionOnboarding(
            preferences: cached, userId: userId, snapshot: database.beginFirstCardAdditionOnboardingSnapshot()
        )
        let previousState = try database.loadFirstCardAdditionOnboarding()
        let reset = try database.beginFirstCardAdditionOnboardingSnapshot()
        let staleRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        let card = try database.saveCard(
            workspaceId: workspaceId, input: CardEditorInput(frontText: "Question", backText: "Answer", tags: []),
            cardId: nil, mediaAssetIdsReadyForUpload: []
        )
        let creation = card.lastOperationId
        try database.core.inTransaction {
            try database.acknowledgeFirstCardAddition(operationIds: [creation], userId: userId)
            try database.deleteOutboxEntries(operationIds: [creation])
        }
        let acceptedReset = FirstCardAdditionOnboardingPreferences(
            completed: false, resetAt: "2001-12-02T18:00:00.123456Z", includesResetAt: true
        )
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, false)
        try database.storeCloudFirstCardAdditionOnboardingSettings(
            preferences: acceptedReset, previousState: previousState, snapshot: reset
        )
        try database.adoptFirstCardAdditionOnboarding(preferences: cached, userId: userId, snapshot: staleRead)
        try database.close()
        database = try LocalDatabase(databaseURL: XCTUnwrap(self.databaseURL))
        self.database = database
        let acknowledged = try database.loadFirstCardAdditionOnboarding()
        XCTAssertEqual(acknowledged.acknowledgedCreationAt, card.createdAt)
        XCTAssertEqual(acknowledged.displayedCompletion, true)
        XCTAssertTrue(acknowledged.hasPendingServerRead)

        try database.adoptFirstCardAdditionOnboarding(
            preferences: FirstCardAdditionOnboardingPreferences(
                completed: false, resetAt: card.createdAt, includesResetAt: true
            ), userId: userId, snapshot: database.beginFirstCardAdditionOnboardingSnapshot()
        )
        try database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: userId)
        let resetState = try database.loadFirstCardAdditionOnboarding()
        XCTAssertNil(resetState.acknowledgedCreationAt)
        XCTAssertEqual(resetState.displayedCompletion, false)
    }

    func testGuideCutoffRefreshIncludesPendingCreateInInactiveWorkspace() throws {
        let database = try self.makeDatabase()
        let first = try database.workspaceSettingsStore.loadWorkspace()
        let userId = "account"
        try database.updateCloudSettings(
            cloudState: .linked, linkedUserId: userId, linkedWorkspaceId: first.workspaceId,
            activeWorkspaceId: first.workspaceId, linkedEmail: nil
        )
        let card = try database.saveCard(
            workspaceId: first.workspaceId, input: CardEditorInput(frontText: "Question", backText: "Answer", tags: []),
            cardId: nil, mediaAssetIdsReadyForUpload: []
        )
        let snapshot = try database.beginFirstCardAdditionOnboardingSnapshot()
        let second = CloudWorkspaceSummary(
            workspaceId: UUID().uuidString.lowercased(), name: "Second", createdAt: nowIsoTimestamp(), isSelected: true
        )
        try database.switchActiveWorkspace(
            workspace: second, linkedSession: CloudLinkedSession(
                userId: userId, workspaceId: second.workspaceId, email: nil, configurationMode: .official,
                apiBaseUrl: "https://api.nibomo.com/v1", authorization: .bearer("test-token")
            )
        )
        try database.adoptFirstCardAdditionOnboarding(
            preferences: FirstCardAdditionOnboardingPreferences(
                completed: false, resetAt: "2001-12-02T18:00:00.123456Z", includesResetAt: true
            ), userId: userId, snapshot: snapshot
        )
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().pendingCreationOperationId, card.lastOperationId)

        try database.core.execute(
            sql: "UPDATE outbox SET installation_id = ? WHERE operation_id = ?",
            values: [.text("other-installation"), .text(card.lastOperationId)]
        )
        try database.adoptFirstCardAdditionOnboarding(
            preferences: FirstCardAdditionOnboardingPreferences(
                completed: false, resetAt: "2002-12-02T18:00:00.123456Z", includesResetAt: true
            ), userId: userId, snapshot: database.beginFirstCardAdditionOnboardingSnapshot()
        )
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, false)
    }

    func testGuideReadsSettleRefreshDebtAndRespectSettingsAndLegacyAuthority() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let userId = "account"
        try database.updateCloudSettings(
            cloudState: .linked, linkedUserId: userId, linkedWorkspaceId: workspaceId,
            activeWorkspaceId: workspaceId, linkedEmail: nil
        )
        let initialRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        try database.adoptFirstCardAdditionOnboarding(preferences: FirstCardAdditionOnboardingPreferences(completed: false, resetAt: nil, includesResetAt: false), userId: userId, snapshot: initialRead)

        let beforeWrite = try database.beginFirstCardAdditionOnboardingSnapshot()
        try database.recordFirstCardAdditionOnboardingRefresh(userId: userId)
        try database.adoptFirstCardAdditionOnboarding(preferences: FirstCardAdditionOnboardingPreferences(completed: false, resetAt: nil, includesResetAt: false), userId: userId, snapshot: beforeWrite)
        XCTAssertTrue(try database.loadFirstCardAdditionOnboarding().hasPendingServerRead)
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, false)
        let successfulRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        let failedNewerRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        XCTAssertGreaterThan(failedNewerRead.sequence, successfulRead.sequence)
        try database.adoptFirstCardAdditionOnboarding(preferences: FirstCardAdditionOnboardingPreferences(completed: true, resetAt: nil, includesResetAt: false), userId: userId, snapshot: successfulRead)
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, true)
        XCTAssertFalse(try database.loadFirstCardAdditionOnboarding().hasPendingServerRead)

        let staleRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        let write = try database.beginFirstCardAdditionOnboardingSnapshot()
        try database.storeCloudFirstCardAdditionOnboardingSettings(
            preferences: FirstCardAdditionOnboardingPreferences(completed: false, resetAt: nil, includesResetAt: false),
            previousState: database.loadFirstCardAdditionOnboarding(),
            snapshot: write
        )
        try database.adoptFirstCardAdditionOnboarding(preferences: FirstCardAdditionOnboardingPreferences(completed: true, resetAt: nil, includesResetAt: false), userId: userId, snapshot: staleRead)
        XCTAssertEqual(try database.loadFirstCardAdditionOnboarding().displayedCompletion, false)

        _ = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: "Question", backText: "Answer", tags: []),
            cardId: nil, mediaAssetIdsReadyForUpload: []
        )
        let creationOperationId = try XCTUnwrap(try database.loadFirstCardAdditionOnboarding().pendingCreationOperationId)
        try database.core.inTransaction {
            try database.acknowledgeFirstCardAddition(operationIds: [creationOperationId], userId: userId)
            try database.deleteOutboxEntries(operationIds: [creationOperationId])
        }
        let olderRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        let legacyRead = try database.beginFirstCardAdditionOnboardingSnapshot()
        try database.adoptFirstCardAdditionOnboarding(preferences: .legacy, userId: userId, snapshot: legacyRead)
        try database.adoptFirstCardAdditionOnboarding(preferences: FirstCardAdditionOnboardingPreferences(completed: false, resetAt: nil, includesResetAt: false), userId: userId, snapshot: olderRead)
        try database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: userId)
        let settled = try database.loadFirstCardAdditionOnboarding()
        XCTAssertFalse(settled.hasPendingServerRead)
        XCTAssertEqual(settled.displayedCompletion, true)
        XCTAssertEqual(settled.serverSupportsPreference, false)
    }
}

private struct CardCreationWireEntry: Decodable {
    struct Payload: Decodable {
        struct Metadata: Decodable {
            let creationKind: String?
            let onboardingDemo: OnboardingDemoMetadata?
        }

        let metadata: Metadata
    }

    let entityId: String
    let payload: Payload
}
