import Foundation

let localCardCreateBatchLimit: Int = 5_000
private let localCardEditBatchLimit: Int = 100

struct SpreadsheetImportScope: Equatable, Sendable {
    let workspaceId: String
    let installationId: String
    let linkedUserId: String?

    init(workspaceId: String, cloudSettings: CloudSettings) {
        self.workspaceId = workspaceId
        self.installationId = cloudSettings.installationId
        self.linkedUserId = cloudSettings.linkedUserId
    }

    static func changedError() -> LocalStoreError {
        .validation(aiSettingsLocalized(
            "settings.workspace.import.anki.workspaceChanged",
            "The workspace or account changed. Go back to Library and start the import again."
        ))
    }
}

extension LocalDatabase {
    func saveCard(
        workspaceId: String,
        input: CardEditorInput,
        cardId: String?,
        mediaAssetIdsReadyForUpload: Set<String>
    ) throws -> Card {
        try self.cardStore.validateCardInput(input: input)
        return try self.core.inTransaction {
            let now = nowIsoTimestamp()
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            let persistedCard = try self.persistCardMutation(
                workspaceId: workspaceId,
                input: input,
                initialMetadata: nil,
                cardId: cardId,
                cloudSettings: cloudSettings,
                now: now
            )
            try self.prepareCardMediaUploadsAfterSave(
                workspaceId: workspaceId,
                input: input,
                mediaAssetIdsReadyForUpload: mediaAssetIdsReadyForUpload,
                createdAt: now
            )
            return persistedCard
        }
    }

    #if !os(watchOS)
    func editCard(
        workspaceId: String,
        cardId: String,
        patch: CardEditorPatch,
        mediaAssetIdsReadyForUpload: Set<String>
    ) throws -> Card {
        try self.editCardWithTagAdditions(
            workspaceId: workspaceId,
            cardId: cardId,
            patch: patch,
            mediaAssetIdsReadyForUpload: mediaAssetIdsReadyForUpload
        ).card
    }

    func editCardWithTagAdditions(
        workspaceId: String,
        cardId: String,
        patch: CardEditorPatch,
        mediaAssetIdsReadyForUpload: Set<String>
    ) throws -> (card: Card, addedTagKeys: Set<String>) {
        try self.core.inTransaction {
            let currentCard = try self.cardStore.loadCard(workspaceId: workspaceId, cardId: cardId)
            let input = CardEditorInput(
                frontText: self.resolveCardTextEdit(edit: patch.front, current: currentCard.frontText),
                backText: self.resolveCardTextEdit(edit: patch.back, current: currentCard.backText),
                tags: patch.tags.map {
                    reconcileDraftTags(draftTags: $0.draft, observedTags: $0.observed, refreshedTags: currentCard.tags)
                } ?? currentCard.tags,
                statusChange: patch.status
            )
            if patch.front != nil {
                try self.cardStore.validateCardInput(input: input)
            }
            guard input.frontText != currentCard.frontText
                    || input.backText != currentCard.backText
                    || input.tags != currentCard.tags
                    || (patch.status.map { $0 != currentCard.status } ?? false) else {
                return (currentCard, [])
            }

            let now = nowIsoTimestamp()
            let persistedCard = try self.persistResolvedCardMutation(
                workspaceId: workspaceId,
                input: input,
                initialMetadata: nil,
                previousCard: currentCard,
                cloudSettings: self.workspaceSettingsStore.loadCloudSettings(),
                now: now
            )
            try self.prepareCardMediaUploadsAfterSave(
                workspaceId: workspaceId,
                input: input,
                mediaAssetIdsReadyForUpload: mediaAssetIdsReadyForUpload,
                createdAt: now
            )
            let addedTagKeys: Set<String>
            if patch.tags != nil && persistedCard.tags != currentCard.tags {
                addedTagKeys = Set(persistedCard.tags.map(normalizeTagKey))
                    .subtracting(currentCard.tags.map(normalizeTagKey))
            } else {
                addedTagKeys = []
            }
            return (persistedCard, addedTagKeys)
        }
    }

    private func resolveCardTextEdit(edit: CardTextEdit?, current: String) -> String {
        guard let edit else {
            return current
        }
        return cardEditorTextByReconcilingMediaLifecycle(
            text: edit.draft,
            selection: nil,
            observedText: edit.observed,
            refreshedText: current
        ).text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    #endif

    func createCards(workspaceId: String, inputs: [CardEditorInput]) throws -> [Card] {
        try self.createCards(workspaceId: workspaceId, inputs: inputs, spreadsheetImportScope: nil)
    }

    func createSpreadsheetImportCards(scope: SpreadsheetImportScope, inputs: [CardEditorInput]) throws -> Int {
        try self.createCards(workspaceId: scope.workspaceId, inputs: inputs, spreadsheetImportScope: scope).count
    }

    private func createCards(
        workspaceId: String,
        inputs: [CardEditorInput],
        spreadsheetImportScope: SpreadsheetImportScope?
    ) throws -> [Card] {
        try self.validateCardBatchCount(count: inputs.count, maximumCount: localCardCreateBatchLimit)
        for input in inputs {
            try self.cardStore.validateCardInput(input: input)
        }

        return try self.core.inTransaction {
            let now = nowIsoTimestamp()
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            if let spreadsheetImportScope {
                let activeWorkspace = try self.workspaceSettingsStore.loadWorkspace()
                guard spreadsheetImportScope == SpreadsheetImportScope(
                    workspaceId: activeWorkspace.workspaceId,
                    cloudSettings: cloudSettings
                ) else {
                    throw SpreadsheetImportScope.changedError()
                }
            }
            var createdCards: [Card] = []
            createdCards.reserveCapacity(inputs.count)

            for input in inputs {
                createdCards.append(
                    try self.persistCardMutation(
                        workspaceId: workspaceId,
                        input: input,
                        initialMetadata: nil,
                        cardId: nil,
                        cloudSettings: cloudSettings,
                        now: now
                    )
                )
            }

            return createdCards
        }
    }

    func deleteCard(workspaceId: String, cardId: String) throws -> Card {
        return try self.core.inTransaction {
            let now = nowIsoTimestamp()
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            return try self.persistDeletedCard(
                workspaceId: workspaceId,
                cardId: cardId,
                cloudSettings: cloudSettings,
                now: now
            )
        }
    }

    func updateCards(workspaceId: String, updates: [CardUpdateInput]) throws -> [Card] {
        try self.validateCardBatchCount(count: updates.count, maximumCount: localCardEditBatchLimit)
        try self.validateUniqueCardIds(cardIds: updates.map { update in
            update.cardId
        })
        for update in updates {
            try self.cardStore.validateCardInput(input: update.input)
        }

        return try self.core.inTransaction {
            let now = nowIsoTimestamp()
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            var updatedCards: [Card] = []
            updatedCards.reserveCapacity(updates.count)

            for update in updates {
                updatedCards.append(
                    try self.persistCardMutation(
                        workspaceId: workspaceId,
                        input: update.input,
                        initialMetadata: nil,
                        cardId: update.cardId,
                        cloudSettings: cloudSettings,
                        now: now
                    )
                )
            }

            return updatedCards
        }
    }

    func deleteCards(workspaceId: String, cardIds: [String]) throws -> BulkDeleteCardsResult {
        try self.validateCardBatchCount(count: cardIds.count, maximumCount: localCardEditBatchLimit)
        try self.validateUniqueCardIds(cardIds: cardIds)

        return try self.core.inTransaction {
            let now = nowIsoTimestamp()
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()

            for cardId in cardIds {
                _ = try self.persistDeletedCard(
                    workspaceId: workspaceId,
                    cardId: cardId,
                    cloudSettings: cloudSettings,
                    now: now
                )
            }

            return BulkDeleteCardsResult(
                deletedCardIds: cardIds,
                deletedCount: cardIds.count
            )
        }
    }

    #if !os(watchOS)
    func queueGuestUpgradeDemoCleanup(workspaceId: String, cleanup: GuestUpgradeDemoCardCleanup) throws -> Bool {
        try self.core.inTransaction {
            let destinationCards = try self.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId)
            guard destinationCards.contains(where: { !cleanup.guestCardIds.contains($0.cardId) }) else {
                return false
            }

            let candidates = Set(cleanup.untouchedDemoCardIds)
            let eligibleCards = destinationCards.filter { candidates.contains($0.cardId) && isUntouchedOnboardingDemoCard(card: $0) }
            guard eligibleCards.isEmpty == false else {
                return false
            }

            let now = nowIsoTimestamp()
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            var didQueueCleanup = false
            for card in eligibleCards {
                if try self.outboxStore.enqueueGuestDemoCleanup(
                    workspaceId: workspaceId,
                    installationId: cloudSettings.installationId,
                    card: card,
                    clientUpdatedAt: now
                ) {
                    didQueueCleanup = true
                }
            }
            return didQueueCleanup
        }
    }
    #endif

    func persistCardMutation(
        workspaceId: String,
        input: CardEditorInput,
        initialMetadata: CardMetadata?,
        cardId: String?,
        cloudSettings: CloudSettings,
        now: String
    ) throws -> Card {
        let previousCard = try cardId.map { try self.cardStore.loadCard(workspaceId: workspaceId, cardId: $0) }
        let normalizedInput = CardEditorInput(
            frontText: input.frontText.trimmingCharacters(in: .whitespacesAndNewlines),
            backText: input.backText.trimmingCharacters(in: .whitespacesAndNewlines),
            tags: input.tags,
            statusChange: input.statusChange
        )
        return try self.persistResolvedCardMutation(
            workspaceId: workspaceId,
            input: normalizedInput,
            initialMetadata: initialMetadata,
            previousCard: previousCard,
            cloudSettings: cloudSettings,
            now: now
        )
    }

    private func persistResolvedCardMutation(
        workspaceId: String,
        input: CardEditorInput,
        initialMetadata: CardMetadata?,
        previousCard: Card?,
        cloudSettings: CloudSettings,
        now: String
    ) throws -> Card {
        let operationId = UUID().uuidString.lowercased()
        let isInitialCreate = previousCard == nil
        let version = try previousCard.map {
            try self.outboxStore.nextCardMutationTimestamp(card: $0, proposed: now)
        } ?? now
        let statusChange = input.statusChange == previousCard?.status ? nil : input.statusChange
        let persistedCard: Card
        let statusOnly: Bool
        if let previousCard, let statusChange,
           input.frontText == previousCard.frontText,
           input.backText == previousCard.backText,
           input.tags == previousCard.tags {
            statusOnly = true
            persistedCard = try self.cardStore.updateCardStatus(card: previousCard, input: input, status: statusChange)
        } else {
            statusOnly = false
            persistedCard = try self.cardStore.saveCard(
                workspaceId: workspaceId,
                input: input,
                initialMetadata: initialMetadata,
                previousCard: previousCard,
                installationId: cloudSettings.installationId,
                operationId: operationId,
                clientUpdatedAt: version,
                now: now
            )
        }
        try self.outboxStore.enqueueCardUpsertOperation(
            workspaceId: workspaceId,
            installationId: cloudSettings.installationId,
            operationId: operationId,
            clientUpdatedAt: version,
            card: persistedCard,
            statusChange: statusChange,
            statusOnly: statusOnly,
            contentOnly: !isInitialCreate && !statusOnly,
            previouslyReviewable: previousCard?.isReviewable == true,
            isInitialCreate: isInitialCreate,
            reviewScheduleImpact: isInitialCreate || statusChange != nil
        )
        if isInitialCreate, persistedCard.metadata.creationKind == .userAdded,
           persistedCard.metadata.onboardingDemo == nil {
            try self.recordFirstCardAddition(operationId: operationId, createdAt: persistedCard.createdAt)
        }
        return persistedCard
    }

    private func persistDeletedCard(
        workspaceId: String,
        cardId: String,
        cloudSettings: CloudSettings,
        now: String
    ) throws -> Card {
        let operationId = UUID().uuidString.lowercased()
        let previousCard = try self.cardStore.loadCard(workspaceId: workspaceId, cardId: cardId)
        let version = try self.outboxStore.nextCardMutationTimestamp(card: previousCard, proposed: now)
        let deletedCard = try self.cardStore.deleteCard(
            workspaceId: workspaceId,
            cardId: cardId,
            installationId: cloudSettings.installationId,
            operationId: operationId,
            clientUpdatedAt: version,
            now: now
        )
        try self.outboxStore.enqueueCardUpsertOperation(
            workspaceId: workspaceId,
            installationId: cloudSettings.installationId,
            operationId: operationId,
            clientUpdatedAt: version,
            card: deletedCard,
            statusChange: nil,
            statusOnly: false,
            contentOnly: true,
            previouslyReviewable: previousCard.isReviewable,
            isInitialCreate: false,
            reviewScheduleImpact: true
        )
        return deletedCard
    }

    private func validateCardBatchCount(count: Int, maximumCount: Int) throws {
        if count < 1 {
            throw LocalStoreError.validation("Card batch must contain at least one item")
        }

        if count > maximumCount {
            throw LocalStoreError.validation("Card batch must contain at most \(maximumCount) items")
        }
    }

    func validateUniqueCardIds(cardIds: [String]) throws {
        let uniqueCardIds = Set(cardIds)
        if uniqueCardIds.count != cardIds.count {
            throw LocalStoreError.validation("Card batch must not contain duplicate cardId values")
        }
    }

    private func prepareCardMediaUploadsAfterSave(
        workspaceId: String,
        input: CardEditorInput,
        mediaAssetIdsReadyForUpload: Set<String>,
        createdAt: String
    ) throws {
        guard mediaAssetIdsReadyForUpload.isEmpty == false else {
            return
        }

        let referencedMediaAssetIds = managedMediaAssetIdsReferencedInMarkdown(text: input.frontText)
            .union(managedMediaAssetIdsReferencedInMarkdown(text: input.backText))
            .intersection(mediaAssetIdsReadyForUpload)
        for mediaAssetId in referencedMediaAssetIds.sorted() {
            _ = try self.prepareReferencedMediaAssetUploadForSavedCard(
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                createdAt: createdAt
            )
        }
    }
}
