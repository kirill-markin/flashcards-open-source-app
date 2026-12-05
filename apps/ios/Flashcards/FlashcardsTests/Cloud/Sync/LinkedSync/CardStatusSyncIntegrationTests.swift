import Foundation
import XCTest
@testable import Flashcards

final class CardStatusSyncIntegrationTests: LocalDatabaseTestCase {
    override func tearDownWithError() throws {
        CloudSyncRunnerTestURLProtocol.reset()
        try super.tearDownWithError()
    }

    func testUpgradeRecoversAcknowledgedSuspensionAndMergesLegacyEditEcho() async throws {
        let oldDatabase = try self.makeDatabase()
        let workspaceId = try oldDatabase.workspaceSettingsStore.loadWorkspace().workspaceId
        let original = try self.saveCard(database: oldDatabase, workspaceId: workspaceId, id: nil, front: "Before")
        let previouslyPulled = try self.saveCard(database: oldDatabase, workspaceId: workspaceId, id: nil, front: "Already pulled")
        let originalOperations = try oldDatabase.loadOutboxEntries(workspaceId: workspaceId, limit: 100)
        try oldDatabase.deleteOutboxEntries(operationIds: originalOperations.map(\.operationId))
        let legacyEdit = try self.saveCard(database: oldDatabase, workspaceId: workspaceId, id: original.cardId, front: "Offline edit")
        try oldDatabase.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: 81)
        try oldDatabase.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: true)
        try oldDatabase.core.executeScript(
            sql: """
            UPDATE outbox SET payload_json = json_remove(payload_json, '$.previouslyReviewable');
            DROP INDEX idx_cards_workspace_due_millis_active;
            DROP INDEX idx_cards_workspace_new_due_active;
            DROP INDEX idx_cards_workspace_fsrs_last_reviewed_millis_due_active;
            ALTER TABLE cards DROP COLUMN status;
            ALTER TABLE sync_state DROP COLUMN needs_card_status_hydration;
            ALTER TABLE sync_state DROP COLUMN pending_remote_card_refresh_token;
            PRAGMA user_version = 25;
            """,
            errorContext: "Failed to create the schema 25 sync fixture"
        )
        let databaseURL = oldDatabase.databaseURL
        try oldDatabase.close()
        self.database = nil

        let database = try LocalDatabase(databaseURL: databaseURL)
        self.database = database
        XCTAssertTrue(try database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId))
        XCTAssertEqual(try database.loadLastAppliedHotChangeId(workspaceId: workspaceId), 81)
        let migratedOutbox = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100)
        XCTAssertEqual(migratedOutbox.map(\.operationId), [legacyEdit.lastOperationId])

        let echo = try Self.makeSuspendedRemoteJSON(card: legacyEdit)
        let alreadyAcknowledged = try Self.makeSuspendedRemoteJSON(card: previouslyPulled)
        let savedOperationId = legacyEdit.lastOperationId
        let savedCardId = legacyEdit.cardId
        let savedAcknowledgedCardId = previouslyPulled.cardId
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let url = try XCTUnwrap(request.url)
            let body: String
            switch url.lastPathComponent {
            case "push":
                let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
                let push = try JSONDecoder().decode(LegacyEditPush.self, from: data)
                XCTAssertEqual(push.operations.map(\.operationId), [savedOperationId])
                let payload = try XCTUnwrap(push.operations.first?.payload)
                XCTAssertEqual(payload.frontText, "Offline edit")
                XCTAssertFalse(payload.hasStatus)
                body = """
                {"operations":[{"operationId":"\(savedOperationId)","entityType":"card",
                  "entityId":"\(savedCardId)","status":"applied","resultingHotChangeId":82}]}
                """
            case "pull" where url.path.hasSuffix("/sync/review-history/pull"):
                body = #"{"reviewEvents":[],"nextReviewSequenceId":0,"hasMore":false}"#
            case "pull":
                let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
                let pull = try JSONDecoder().decode(HotPullCursor.self, from: data)
                XCTAssertEqual(pull.afterHotChangeId, 81)
                body = """
                {"changes":[{"changeId":82,"entityType":"card","entityId":"\(savedCardId)",
                  "action":"upsert","payload":\(echo)}],"nextHotChangeId":82,"hasMore":false}
                """
            case "bootstrap":
                body = """
                {"entries":[{"entityType":"card","entityId":"\(savedAcknowledgedCardId)",
                  "action":"upsert","payload":\(alreadyAcknowledged)}],"nextCursor":null,
                  "hasMore":false,"bootstrapHotChangeId":82,"remoteIsEmpty":false}
                """
            default:
                throw URLError(.badURL)
            }

            let response = try XCTUnwrap(
                HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)
            )
            return (response, Data(body.utf8))
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CloudSyncRunnerTestURLProtocol.self]
        let runner = CloudSyncRunner(
            database: database,
            transport: CloudSyncTransport(session: URLSession(configuration: config), decoder: makeFlashcardsRemoteJSONDecoder())
        )
        let result = try await runner.runLinkedSync(linkedSession: CloudLinkedSession(
            userId: "user-1",
            workspaceId: workspaceId,
            email: "user@example.test",
            configurationMode: .official,
            apiBaseUrl: "https://api.example.test/v1",
            authorization: .bearer("test")
        ))

        XCTAssertEqual(result.acknowledgedOperationCount, 1)
        XCTAssertEqual(result.reviewScheduleImpactingPullChangeCount, 2)
        XCTAssertFalse(try database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId))
        XCTAssertEqual(try database.loadLastAppliedHotChangeId(workspaceId: workspaceId), 82)
        XCTAssertTrue(try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).isEmpty)
        XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: savedCardId).frontText, "Offline edit")
        XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: savedCardId).status, .suspended)
        XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: savedAcknowledgedCardId).status, .suspended)

        let now = Date()
        XCTAssertEqual(
            try database.loadReviewCounts(workspaceId: workspaceId, reviewQueryDefinition: .allCards, now: now),
            ReviewCounts(dueCount: 0, totalCount: 0)
        )
        XCTAssertEqual(try database.loadWorkspaceReviewDueBadgeSnapshot(workspaceId: workspaceId, now: now).dueCount, 0)
        XCTAssertEqual(try database.loadActiveCardCount(workspaceId: workspaceId), 2)
        XCTAssertThrowsError(try database.submitReview(
            workspaceId: workspaceId,
            reviewSubmission: ReviewSubmission(
                cardId: savedCardId,
                rating: .good,
                reviewedAtClient: formatIsoTimestamp(date: now),
                reviewedTimeZone: nil
            )
        ))
        XCTAssertTrue(try database.loadReviewEvents(workspaceId: workspaceId).isEmpty)
        XCTAssertTrue(try database.loadReviewHead(
            workspaceId: workspaceId, resolvedReviewFilter: .allCards, reviewQueryDefinition: .allCards, now: now, limit: 2
        ).seedReviewQueue.isEmpty)

        let edited = try self.saveCard(database: database, workspaceId: workspaceId, id: savedCardId, front: "Text only")
        XCTAssertEqual(edited.status, .suspended)
        let resumed = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: edited.frontText, backText: edited.backText, tags: edited.tags, statusChange: .active),
            cardId: edited.cardId,
            mediaAssetIdsReadyForUpload: []
        )
        XCTAssertEqual(resumed.status, .active)
        XCTAssertEqual(resumed.dueAt, original.dueAt)
        XCTAssertEqual(resumed.fsrsCardState, original.fsrsCardState)
        XCTAssertEqual(
            try database.loadReviewCounts(workspaceId: workspaceId, reviewQueryDefinition: .allCards, now: now),
            ReviewCounts(dueCount: 1, totalCount: 1)
        )
        let cardPayloads = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).map { entry in
            guard case .card(let payload) = entry.operation.payload else {
                throw LocalStoreError.validation("Expected a card outbox operation")
            }
            return payload
        }
        XCTAssertEqual(cardPayloads.count, 2)
        XCTAssertEqual(cardPayloads.filter { $0.status == .active }.count, 1)
        XCTAssertEqual(cardPayloads.filter { $0.status == nil }.count, 1)
    }

    func testStatusOnlySaveUsesCurrentContentAndScheduleAndDoesNotLeakStatusIntoNextEdit() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let original = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Editor original")
        let refreshed = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: "Current", backText: "![image](fcasset:current)", tags: ["current"]),
            cardId: original.cardId,
            mediaAssetIdsReadyForUpload: []
        )
        let reviewed = try database.submitReview(
            workspaceId: workspaceId,
            reviewSubmission: ReviewSubmission(
                cardId: original.cardId, rating: .good, reviewedAtClient: nowIsoTimestamp(), reviewedTimeZone: nil
            )
        ).ratedCard
        let beforeStatus = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100)
        try database.deleteOutboxEntries(operationIds: beforeStatus.map(\.operationId))

        let suspended = try database.editCard(
            workspaceId: workspaceId,
            cardId: original.cardId,
            patch: CardEditorPatch(front: nil, back: nil, tags: nil, status: .suspended),
            mediaAssetIdsReadyForUpload: []
        )
        XCTAssertEqual(suspended.status, .suspended)
        XCTAssertEqual(suspended.frontText, refreshed.frontText)
        XCTAssertEqual(suspended.backText, refreshed.backText)
        XCTAssertEqual(suspended.tags, refreshed.tags)
        XCTAssertEqual(suspended.dueAt, reviewed.dueAt)
        XCTAssertEqual(suspended.fsrsCardState, reviewed.fsrsCardState)
        XCTAssertEqual(suspended.fsrsLastReviewedAt, reviewed.fsrsLastReviewedAt)
        XCTAssertEqual(suspended.lastOperationId, reviewed.lastOperationId)

        _ = try database.editCard(
            workspaceId: workspaceId,
            cardId: original.cardId,
            patch: CardEditorPatch(
                front: CardTextEdit(draft: "Local text edit", observed: original.frontText),
                back: nil, tags: nil, status: nil
            ),
            mediaAssetIdsReadyForUpload: []
        )
        let operations = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).map(\.operation)
        let encoded = try JSONEncoder().encode(operations.map(SyncOperationEnvelope.init(operation:)))
        let wire = try JSONDecoder().decode([LegacyEditPush.Operation].self, from: encoded)
        XCTAssertEqual(wire.map(\.statusOnly), [true, nil])
        XCTAssertEqual(wire.map(\.payload.status), [.suspended, nil])
        XCTAssertEqual(wire.map(\.payload.frontText), ["Current", "Local text edit"])
        XCTAssertEqual(wire.map(\.payload.backText), [refreshed.backText, refreshed.backText])
    }

    func testIgnoredStatusReconcilesAfterItsCanonicalFullRowWasAlreadyPulled() async throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let original = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Original")
        try database.deleteOutboxEntries(operationIds: [original.lastOperationId])
        _ = try database.editCard(
            workspaceId: workspaceId,
            cardId: original.cardId,
            patch: CardEditorPatch(front: nil, back: nil, tags: nil, status: .suspended),
            mediaAssetIdsReadyForUpload: []
        )
        let operation = try XCTUnwrap(database.loadOutboxEntries(workspaceId: workspaceId, limit: 1).first)
        let canonical = try Self.makeRemoteJSON(card: original, status: .active, frontText: "Remote edit")
        let remote = try makeFlashcardsRemoteJSONDecoder().decode(RemoteCardChangePayload.self, from: Data(canonical.utf8))
        _ = try database.applySyncBootstrapEntry(
            workspaceId: workspaceId,
            entry: SyncBootstrapEntry(
                entityType: .card, entityId: original.cardId, action: .upsert,
                payload: .card(CloudSyncMapper.makeCard(workspaceId: workspaceId, payload: remote))
            )
        )
        let overlaid = try database.loadActiveCard(workspaceId: workspaceId, cardId: original.cardId)
        XCTAssertEqual(overlaid.frontText, "Remote edit")
        XCTAssertEqual(overlaid.status, .suspended)
        try database.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: 81)
        try database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: true)
        let cardId = original.cardId
        let operationId = operation.operationId
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let url = try XCTUnwrap(request.url)
            let body: String
            switch url.lastPathComponent {
            case "push":
                body = """
                {"operations":[{"operationId":"\(operationId)","entityType":"card",
                  "entityId":"\(cardId)","status":"ignored","resultingHotChangeId":81}]}
                """
            case "pull" where url.path.hasSuffix("/sync/review-history/pull"):
                body = #"{"reviewEvents":[],"nextReviewSequenceId":0,"hasMore":false}"#
            case "pull":
                body = #"{"changes":[],"nextHotChangeId":81,"hasMore":false}"#
            case "bootstrap":
                body = """
                {"entries":[{"entityType":"card","entityId":"\(cardId)","action":"upsert","payload":\(canonical)}],
                  "nextCursor":null,"hasMore":false,"bootstrapHotChangeId":81,"remoteIsEmpty":false}
                """
            default:
                throw URLError(.badURL)
            }
            return try Self.response(request: request, body: body)
        }

        let result = try await Self.makeRunner(database: database).runLinkedSync(linkedSession: Self.session(workspaceId: workspaceId))
        XCTAssertEqual(result.acknowledgedOperationCount, 1)
        XCTAssertEqual(result.reviewScheduleImpactingPullChangeCount, 1)
        XCTAssertTrue(try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).isEmpty)
        XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: cardId).status, .active)
    }

    func testCommittedPullKeepsRefreshPendingWhenStatusHydrationFails() async throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let card = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Original")
        try database.deleteOutboxEntries(operationIds: [card.lastOperationId])
        try database.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: 81)
        try database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: true)
        try database.workspaceSyncStateStore.requireCardStatusHydration(workspaceId: workspaceId)
        let cardId = card.cardId
        let canonical = try Self.makeSuspendedRemoteJSON(card: card)
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let url = try XCTUnwrap(request.url)
            switch url.lastPathComponent {
            case "pull" where url.path.hasSuffix("/sync/review-history/pull"):
                return try Self.response(request: request, body: #"{"reviewEvents":[],"nextReviewSequenceId":0,"hasMore":false}"#)
            case "pull":
                return try Self.response(request: request, body: """
                {"changes":[{"changeId":82,"entityType":"card","entityId":"\(cardId)",
                  "action":"upsert","payload":\(canonical)}],"nextHotChangeId":82,"hasMore":false}
                """)
            case "bootstrap":
                throw URLError(.notConnectedToInternet)
            default:
                throw URLError(.badURL)
            }
        }

        do {
            _ = try await Self.makeRunner(database: database).runLinkedSync(linkedSession: Self.session(workspaceId: workspaceId))
            XCTFail("Expected status hydration to fail after the hot pull commits")
        } catch {
            XCTAssertEqual(try database.loadLastAppliedHotChangeId(workspaceId: workspaceId), 82)
            XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: cardId).status, .suspended)
        }
        let token = try XCTUnwrap(database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId))
        let databaseURL = database.databaseURL
        try database.close()
        self.database = nil
        let reopened = try LocalDatabase(databaseURL: databaseURL)
        self.database = reopened
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let url = try XCTUnwrap(request.url)
            let body: String
            switch url.lastPathComponent {
            case "pull" where url.path.hasSuffix("/sync/review-history/pull"):
                body = #"{"reviewEvents":[],"nextReviewSequenceId":0,"hasMore":false}"#
            case "pull":
                let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
                XCTAssertEqual(try JSONDecoder().decode(HotPullCursor.self, from: data).afterHotChangeId, 82)
                body = #"{"changes":[],"nextHotChangeId":82,"hasMore":false}"#
            case "bootstrap":
                body = """
                {"entries":[{"entityType":"card","entityId":"\(cardId)","action":"upsert","payload":\(canonical)}],
                  "nextCursor":null,"hasMore":false,"bootstrapHotChangeId":82,"remoteIsEmpty":false}
                """
            default:
                throw URLError(.badURL)
            }
            return try Self.response(request: request, body: body)
        }

        let retry = try await Self.makeRunner(database: reopened).runLinkedSync(linkedSession: Self.session(workspaceId: workspaceId))
        XCTAssertFalse(retry.appliedPullChanges)
        XCTAssertFalse(try reopened.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId))
        XCTAssertEqual(try reopened.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId), token)
    }

    func testAutomaticGuestCleanupRechecksSuspensionAndLeavesExplicitDeleteAvailable() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        try database.seedOnboardingDemoCardIntoEmptyWorkspace(workspaceId: workspaceId)
        let demo = try XCTUnwrap(database.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId).first)
        XCTAssertTrue(isUntouchedOnboardingDemoCard(card: demo))
        _ = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Account card")
        let captured = GuestUpgradeDemoCardCleanup(guestCardIds: [demo.cardId], untouchedDemoCardIds: [demo.cardId])
        XCTAssertFalse(try database.queueGuestUpgradeDemoCleanup(workspaceId: workspaceId, cleanup: captured))
        try database.deleteOutboxEntries(operationIds: [demo.lastOperationId])
        XCTAssertTrue(try database.queueGuestUpgradeDemoCleanup(workspaceId: workspaceId, cleanup: captured))
        XCTAssertFalse(try database.queueGuestUpgradeDemoCleanup(workspaceId: workspaceId, cleanup: captured))
        let capturedBatch = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100)
        XCTAssertTrue(capturedBatch.contains { $0.operation.action == .deleteGuestDemo })
        _ = try database.editCard(
            workspaceId: workspaceId,
            cardId: demo.cardId,
            patch: CardEditorPatch(front: nil, back: nil, tags: nil, status: .suspended),
            mediaAssetIdsReadyForUpload: []
        )
        let dispatched = try database.outboxStore.claimNextPushBatch(
            workspaceId: workspaceId, limit: 100, deferringUserAdditionsForInstallationId: nil
        )
        XCTAssertFalse(dispatched.contains { $0.operation.action == .deleteGuestDemo })
        XCTAssertFalse(try database.queueGuestUpgradeDemoCleanup(workspaceId: workspaceId, cleanup: captured))
        XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: demo.cardId).status, .suspended)
        let deleted = try database.deleteCard(workspaceId: workspaceId, cardId: demo.cardId)
        XCTAssertNotNil(deleted.deletedAt)
        let operations = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).map(\.operation)
        let demoOperations = operations.filter { $0.entityId == demo.cardId }
        XCTAssertEqual(demoOperations.map(\.action), [.upsert, .upsert])
        guard case .card(let explicitDelete) = try XCTUnwrap(demoOperations.last).payload else {
            return XCTFail("Expected an ordinary card tombstone")
        }
        XCTAssertEqual(explicitDelete.deletedAt, deleted.deletedAt)
    }

    func testGuestCleanupReplaysClaimedOperationAfterLocalSuspensionAndLostResponse() async throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let syncBasePath = "/workspaces/\(workspaceId)/sync"
        try database.seedOnboardingDemoCardIntoEmptyWorkspace(workspaceId: workspaceId)
        let demo = try XCTUnwrap(database.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId).first)
        let account = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Account card")
        try database.deleteOutboxEntries(operationIds: [demo.lastOperationId, account.lastOperationId])
        XCTAssertTrue(try database.queueGuestUpgradeDemoCleanup(
            workspaceId: workspaceId,
            cleanup: GuestUpgradeDemoCardCleanup(guestCardIds: [demo.cardId], untouchedDemoCardIds: [demo.cardId])
        ))
        let operationId = try XCTUnwrap(database.loadOutboxEntries(workspaceId: workspaceId, limit: 1).first?.operationId)
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
            XCTAssertEqual(try JSONDecoder().decode(PushOperationIds.self, from: data).operations.map(\.operationId), [operationId])
            throw URLError(.networkConnectionLost)
        }
        do {
            _ = try await Self.makeRunner(database: database).pushOutboxBatches(
                linkedSession: Self.session(workspaceId: workspaceId),
                workspaceId: workspaceId, installationId: installationId, syncBasePath: syncBasePath, deferringUserAdditions: false
            )
            XCTFail("Expected the cleanup response to be lost")
        } catch {
            let pending = try XCTUnwrap(database.loadOutboxEntries(workspaceId: workspaceId, limit: 1).first)
            XCTAssertEqual(pending.operationId, operationId)
            XCTAssertTrue(pending.guestDemoCleanupDispatched)
        }
        _ = try database.editCard(
            workspaceId: workspaceId,
            cardId: demo.cardId,
            patch: CardEditorPatch(front: nil, back: nil, tags: nil, status: .suspended),
            mediaAssetIdsReadyForUpload: []
        )
        let databaseURL = database.databaseURL
        try database.close()
        self.database = nil
        let reopened = try LocalDatabase(databaseURL: databaseURL)
        self.database = reopened
        let queued = try reopened.loadOutboxEntries(workspaceId: workspaceId, limit: 2)
        XCTAssertEqual(queued.map(\.operation.action), [.deleteGuestDemo, .upsert])
        let statusOperationId = try XCTUnwrap(queued.last?.operationId)
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
            XCTAssertEqual(
                try JSONDecoder().decode(PushOperationIds.self, from: data).operations.map(\.operationId),
                [operationId, statusOperationId]
            )
            return try Self.response(request: request, body: """
            {"operations":[
              {"operationId":"\(operationId)","entityType":"card","entityId":"\(demo.cardId)","status":"duplicate"},
              {"operationId":"\(statusOperationId)","entityType":"card","entityId":"\(demo.cardId)",
                "status":"applied","resultingHotChangeId":82}]}
            """)
        }
        let result = try await Self.makeRunner(database: reopened).pushOutboxBatches(
            linkedSession: Self.session(workspaceId: workspaceId),
            workspaceId: workspaceId, installationId: installationId, syncBasePath: syncBasePath, deferringUserAdditions: false
        )
        XCTAssertEqual(result.acknowledgedOperationCount, 2)
        XCTAssertTrue(try reopened.loadOutboxEntries(workspaceId: workspaceId, limit: 2).isEmpty)
    }

    func testIgnoredStatusAcknowledgementRebasesRemainingStatusEditsBeforeNextBatchFails() async throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let card = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Active card")
        try database.deleteOutboxEntries(operationIds: [card.lastOperationId])
        try database.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: 81)
        for index in 0 ..< 99 {
            _ = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Other \(index)")
        }
        for status in [CardStatus.suspended, .active] {
            _ = try database.editCard(
                workspaceId: workspaceId, cardId: card.cardId,
                patch: CardEditorPatch(front: nil, back: nil, tags: nil, status: status),
                mediaAssetIdsReadyForUpload: []
            )
        }
        let queued = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 101)
        let firstBatch = queued.prefix(100)
        let firstIds = firstBatch.map(\.operationId)
        let remainingIds = queued.suffix(1).map(\.operationId)
        let response = try JSONEncoder().encode(SyncPushResponse(operations: firstBatch.map { entry in
            let isIgnoredStatus = entry.operation.entityId == card.cardId
            return SyncOperationResult(
                operationId: entry.operationId, entityType: .card, entityId: entry.operation.entityId,
                status: isIgnoredStatus ? "ignored" : "applied",
                resultingHotChangeId: isIgnoredStatus ? 81 : 82, error: nil
            )
        }))
        let cardId = card.cardId
        let canonical = try Self.makeSuspendedRemoteJSON(card: card)
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let url = try XCTUnwrap(request.url)
            if url.lastPathComponent == "bootstrap" {
                return try Self.response(request: request, body: """
                {"entries":[{"entityType":"card","entityId":"\(cardId)","action":"upsert","payload":\(canonical)}],
                  "nextCursor":null,"hasMore":false,"bootstrapHotChangeId":81,"remoteIsEmpty":false}
                """)
            }
            XCTAssertEqual(url.lastPathComponent, "push")
            let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
            let ids = try JSONDecoder().decode(PushOperationIds.self, from: data).operations.map(\.operationId)
            if ids == firstIds {
                return (try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)), response)
            }
            XCTAssertEqual(ids, remainingIds)
            throw URLError(.notConnectedToInternet)
        }
        do {
            _ = try await Self.makeRunner(database: database).pushOutboxBatches(
                linkedSession: Self.session(workspaceId: workspaceId),
                workspaceId: workspaceId, installationId: installationId, syncBasePath: "/workspaces/\(workspaceId)/sync", deferringUserAdditions: false
            )
            XCTFail("Expected the second push batch to fail")
        } catch let error as URLError where error.code == .notConnectedToInternet {
            XCTAssertEqual(try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).map(\.operationId), remainingIds)
            XCTAssertEqual(
                try database.loadPendingReviewScheduleCardTotalDelta(workspaceIds: [workspaceId], installationId: installationId),
                1
            )
        }
    }

    func testGuestCleanupPushUsesCanonicalVersionAndWaitsForPull() async throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let syncBasePath = "/workspaces/\(workspaceId)/sync"
        try database.seedOnboardingDemoCardIntoEmptyWorkspace(workspaceId: workspaceId)
        let demo = try XCTUnwrap(database.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId).first)
        let accountCard = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Account card")
        try database.deleteOutboxEntries(operationIds: [demo.lastOperationId, accountCard.lastOperationId])
        let captured = GuestUpgradeDemoCardCleanup(guestCardIds: [demo.cardId], untouchedDemoCardIds: [demo.cardId])
        let runner = Self.makeRunner(database: database)
        let session = Self.session(workspaceId: workspaceId)

        for status in ["ignored", "applied"] {
            XCTAssertTrue(try database.queueGuestUpgradeDemoCleanup(workspaceId: workspaceId, cleanup: captured))
            let queued = try XCTUnwrap(database.loadOutboxEntries(workspaceId: workspaceId, limit: 1).first)
            let operationId = queued.operationId
            let clientUpdatedAt = queued.operation.clientUpdatedAt
            XCTAssertFalse(queued.reviewScheduleImpact)
            CloudSyncRunnerTestURLProtocol.requestHandler = { request in
                XCTAssertEqual(request.url?.lastPathComponent, "push")
                let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
                let requestBody = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
                let operations = try XCTUnwrap(requestBody["operations"] as? [[String: Any]])
                XCTAssertEqual(operations.count, 1)
                let operation = try XCTUnwrap(operations.first)
                XCTAssertEqual(operation["entityType"] as? String, "card")
                XCTAssertEqual(operation["entityId"] as? String, demo.cardId)
                XCTAssertEqual(operation["action"] as? String, "delete_guest_demo")
                XCTAssertEqual(operation["clientUpdatedAt"] as? String, clientUpdatedAt)
                XCTAssertEqual(operation["payload"] as? [String: String], [
                    "expectedLastOperationId": demo.lastOperationId,
                    "expectedClientUpdatedAt": demo.clientUpdatedAt
                ])
                return try Self.response(request: request, body: """
                {"operations":[{"operationId":"\(operationId)","entityType":"card",
                  "entityId":"\(demo.cardId)","status":"\(status)",
                  "resultingHotChangeId":\(status == "applied" ? "1" : "null")}]}
                """)
            }
            let pushResult = try await runner.pushOutboxBatches(
                linkedSession: session, workspaceId: workspaceId, installationId: installationId, syncBasePath: syncBasePath, deferringUserAdditions: false
            )
            XCTAssertEqual(pushResult.acknowledgedOperationCount, 1)
            XCTAssertFalse(syncAppliedRemoteChanges(result: pushResult))
            XCTAssertEqual(try database.loadActiveCard(workspaceId: workspaceId, cardId: demo.cardId), demo)
            XCTAssertTrue(try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100).isEmpty)
        }

        let tombstone = try Self.remoteCardJSON(card: demo, fields: [
            "clientUpdatedAt": "2099-02-01T00:00:00.000Z",
            "deletedAt": "2099-02-01T00:00:00.000Z"
        ])
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            XCTAssertEqual(request.url?.lastPathComponent, "pull")
            return try Self.response(request: request, body: """
            {"changes":[{"changeId":1,"entityType":"card","entityId":"\(demo.cardId)",
              "action":"upsert","payload":\(tombstone)}],"nextHotChangeId":1,"hasMore":false}
            """)
        }
        let pullResult = try await runner.pullHotChanges(
            linkedSession: session, workspaceId: workspaceId, installationId: installationId, syncBasePath: syncBasePath
        )
        XCTAssertEqual(pullResult.reviewScheduleImpactingPullChangeCount, 1)
        XCTAssertThrowsError(try database.loadActiveCard(workspaceId: workspaceId, cardId: demo.cardId))
    }

    func testStatusPublicationRefreshesPeerContentAndScheduleWhileRatingEchoSkips() async throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let syncBasePath = "/workspaces/\(workspaceId)/sync"
        let original = try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: "Stale text", backText: "Answer", tags: [], statusChange: .suspended),
            cardId: nil, mediaAssetIdsReadyForUpload: []
        )
        try database.deleteOutboxEntries(operationIds: [original.lastOperationId])
        let statusSave = try database.editCard(
            workspaceId: workspaceId, cardId: original.cardId,
            patch: CardEditorPatch(front: nil, back: nil, tags: nil, status: .active),
            mediaAssetIdsReadyForUpload: []
        )
        XCTAssertEqual(statusSave.lastOperationId, original.lastOperationId)
        XCTAssertEqual(statusSave.clientUpdatedAt, original.clientUpdatedAt)
        let statusOperationId = try XCTUnwrap(database.loadOutboxEntries(workspaceId: workspaceId, limit: 1).first).operationId
        let cardId = original.cardId
        let dueAt = "2026-01-04T00:00:00.000Z"
        let publication = try Self.remoteCardJSON(card: original, fields: [
            "clientUpdatedAt": "2099-02-01T00:00:00.000Z",
            "updatedAt": "2099-02-01T00:00:00.000Z",
            "status": "active",
            "frontText": "Peer text",
            "dueAt": dueAt,
            "reps": 1,
            "fsrsCardState": "review",
        ])
        CloudSyncRunnerTestURLProtocol.requestHandler = { request in
            let body: String
            switch request.url?.lastPathComponent {
            case "push":
                let data = try LinkedSyncRunnerTestTransportSupport.requestBodyData(request: request)
                let push = try JSONDecoder().decode(LegacyEditPush.self, from: data)
                XCTAssertEqual(push.operations.map(\.operationId), [statusOperationId])
                XCTAssertEqual(push.operations.first?.statusOnly, true)
                body = """
                {"operations":[{"operationId":"\(statusOperationId)","entityType":"card",
                  "entityId":"\(cardId)","status":"applied","resultingHotChangeId":1}]}
                """
            case "pull":
                body = """
                {"changes":[{"changeId":1,"entityType":"card","entityId":"\(cardId)",
                  "action":"upsert","payload":\(publication)}],"nextHotChangeId":1,"hasMore":false}
                """
            default:
                throw URLError(.badURL)
            }
            return try Self.response(request: request, body: body)
        }
        let runner = Self.makeRunner(database: database)
        let session = Self.session(workspaceId: workspaceId)
        let push = try await runner.pushOutboxBatches(
            linkedSession: session, workspaceId: workspaceId, installationId: installationId, syncBasePath: syncBasePath, deferringUserAdditions: false
        )
        XCTAssertEqual(push.acknowledgedOperationCount, 1)
        let pull = try await runner.pullHotChanges(
            linkedSession: session, workspaceId: workspaceId, installationId: installationId, syncBasePath: syncBasePath
        )
        XCTAssertTrue(syncAppliedRemoteChanges(result: pull))
        XCTAssertEqual(pull.reviewScheduleImpactingPullChangeCount, 1)
        let library = try database.loadCardsListSnapshot(workspaceId: workspaceId, searchText: "", filter: nil)
        let refreshed = try XCTUnwrap(library.cards.first { $0.cardId == original.cardId })
        XCTAssertEqual(refreshed.frontText, "Peer text")
        XCTAssertEqual(refreshed.dueAt, dueAt)
        let staleEditor = CardFormState(
            editorSessionId: UUID(), readOnlyMetadata: cardEditorReadOnlyMetadata(card: statusSave),
            frontText: statusSave.frontText, backText: statusSave.backText, frontTextSelection: nil, backTextSelection: nil,
            observedFrontText: statusSave.frontText, observedBackText: statusSave.backText, observedTags: statusSave.tags,
            tags: statusSave.tags, status: statusSave.status, observedStatus: statusSave.status, mediaAssetIdsReadyForUpload: []
        )
        let editor = cardFormStateByReconcilingSyncedCard(formState: staleEditor, refreshedCard: refreshed)
        XCTAssertEqual(editor.frontText, "Peer text")
        XCTAssertEqual(editor.readOnlyMetadata?.dueAt, dueAt)
        XCTAssertEqual(editor.readOnlyMetadata?.reps, 1)
        let review = try database.loadReviewHead(
            workspaceId: workspaceId, resolvedReviewFilter: .allCards, reviewQueryDefinition: .allCards, now: Date(), limit: 2
        )
        XCTAssertEqual(review.seedReviewQueue.first?.frontText, "Peer text")

        let unrated = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Rated locally")
        let rated = try database.submitReview(
            workspaceId: workspaceId,
            reviewSubmission: ReviewSubmission(
                cardId: unrated.cardId, rating: .good, reviewedAtClient: nowIsoTimestamp(), reviewedTimeZone: nil
            )
        ).ratedCard
        let echo = try Self.remoteCardJSON(card: rated, fields: [
            "clientUpdatedAt": "2099-02-01T00:00:00.000Z",
            "lastModifiedByReplicaId": "server-replica",
            "updatedAt": "2099-02-01T00:00:00.000Z",
        ])
        XCTAssertEqual(try self.applyCardPublication(echo, database: database, workspaceId: workspaceId), .skipped)
    }

    private func applyCardPublication(
        _ json: String,
        database: LocalDatabase,
        workspaceId: String
    ) throws -> SyncApplyResult {
        let payload = try makeFlashcardsRemoteJSONDecoder().decode(RemoteCardChangePayload.self, from: Data(json.utf8))
        return try database.applySyncChange(
            workspaceId: workspaceId,
            change: SyncChange(
                changeId: 1, entityType: .card, entityId: payload.cardId, action: .upsert,
                payload: .card(CloudSyncMapper.makeCard(workspaceId: workspaceId, payload: payload))
            )
        )
    }

    private static func remoteCardJSON(card: Card, fields: [String: Any]) throws -> String {
        var payload = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(card)) as? [String: Any])
        payload.merge(fields, uniquingKeysWith: { _, incoming in incoming })
        return String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
    }

    func testPendingLegacyDeleteOfSuspendedCardDoesNotReduceReviewTotal() throws {
        let database = try self.makeDatabase()
        let workspaceId = try database.workspaceSettingsStore.loadWorkspace().workspaceId
        let installationId = try database.workspaceSettingsStore.loadCloudSettings().installationId
        let suspended = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Suspended")
        let rated = try self.saveCard(database: database, workspaceId: workspaceId, id: nil, front: "Rated")
        let creates = try database.loadOutboxEntries(workspaceId: workspaceId, limit: 100)
        try database.deleteOutboxEntries(operationIds: creates.map(\.operationId))
        let deletedCard = try database.deleteCard(workspaceId: workspaceId, cardId: suspended.cardId)
        try database.core.execute(
            sql: "UPDATE outbox SET payload_json = json_remove(payload_json, '$.previouslyReviewable') WHERE operation_id = ?",
            values: [.text(deletedCard.lastOperationId)]
        )
        _ = try database.submitReview(
            workspaceId: workspaceId,
            reviewSubmission: ReviewSubmission(
                cardId: rated.cardId, rating: .good, reviewedAtClient: nowIsoTimestamp(), reviewedTimeZone: nil
            )
        )
        _ = try database.core.inTransaction {
            try database.syncApplier.applyRemoteCardStatus(
                workspaceId: workspaceId, cardId: suspended.cardId, status: .suspended, isReviewable: false
            )
        }

        XCTAssertTrue(try database.hasPendingReviewScheduleImpactingCardOperation(
            workspaceId: workspaceId, installationId: installationId
        ))
        XCTAssertEqual(try database.loadPendingReviewScheduleCardTotalDelta(
            workspaceIds: [workspaceId], installationId: installationId
        ), 0)
    }

    private static func response(request: URLRequest, body: String) throws -> (HTTPURLResponse, Data) {
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
        return (response, Data(body.utf8))
    }

    private static func makeRunner(database: LocalDatabase) -> CloudSyncRunner {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CloudSyncRunnerTestURLProtocol.self]
        return CloudSyncRunner(
            database: database,
            transport: CloudSyncTransport(session: URLSession(configuration: config), decoder: makeFlashcardsRemoteJSONDecoder())
        )
    }

    private static func session(workspaceId: String) -> CloudLinkedSession {
        CloudLinkedSession(
            userId: "user-1",
            workspaceId: workspaceId,
            email: "user@example.test",
            configurationMode: .official,
            apiBaseUrl: "https://api.example.test/v1",
            authorization: .bearer("test")
        )
    }

    private func saveCard(database: LocalDatabase, workspaceId: String, id: String?, front: String) throws -> Card {
        try database.saveCard(
            workspaceId: workspaceId,
            input: CardEditorInput(frontText: front, backText: "Answer", tags: []),
            cardId: id,
            mediaAssetIdsReadyForUpload: []
        )
    }

    private static func makeSuspendedRemoteJSON(card: Card) throws -> String {
        try Self.makeRemoteJSON(card: card, status: .suspended, frontText: card.frontText)
    }

    private static func makeRemoteJSON(card: Card, status: CardStatus, frontText: String) throws -> String {
        var payload = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(card)) as? [String: Any])
        payload["status"] = status.rawValue
        payload["frontText"] = frontText
        if frontText != card.frontText {
            payload["clientUpdatedAt"] = "2099-02-01T00:00:00.000Z"
            payload["lastOperationId"] = UUID().uuidString.lowercased()
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
    }
}

private struct HotPullCursor: Decodable {
    let afterHotChangeId: Int64
}

private struct PushOperationIds: Decodable {
    struct Operation: Decodable {
        let operationId: String
    }

    let operations: [Operation]
}

private struct LegacyEditPush: Decodable {
    struct Operation: Decodable {
        struct Payload: Decodable {
            let frontText: String
            let backText: String
            let status: CardStatus?
            let hasStatus: Bool

            enum CodingKeys: String, CodingKey {
                case frontText
                case backText
                case status
            }

            init(from decoder: Decoder) throws {
                let container = try decoder.container(keyedBy: CodingKeys.self)
                self.frontText = try container.decode(String.self, forKey: .frontText)
                self.backText = try container.decode(String.self, forKey: .backText)
                self.status = try container.decodeIfPresent(CardStatus.self, forKey: .status)
                self.hasStatus = container.contains(.status)
            }
        }

        let operationId: String
        let statusOnly: Bool?
        let payload: Payload
    }

    let operations: [Operation]
}
