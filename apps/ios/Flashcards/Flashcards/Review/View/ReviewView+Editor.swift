import SwiftUI

extension ReviewView {
    func normalizedEditedCardInput() -> CardEditorInput {
        CardEditorInput(
            frontText: cardFormState.frontText.trimmingCharacters(in: .whitespacesAndNewlines),
            backText: cardFormState.backText.trimmingCharacters(in: .whitespacesAndNewlines),
            tags: self.cardFormState.tags,
            statusChange: self.cardFormState.statusChange
        )
    }

    func editingCard() -> Card? {
        guard let editingCardId else {
            return nil
        }

        return store.cards.first { card in
            card.cardId == editingCardId
        }
    }

    func isEditedCardDirty() -> Bool {
        guard self.editingCardId != nil else {
            return false
        }
        guard self.editingCard() != nil else {
            return true
        }

        return self.cardFormState.editPatch.isEmpty == false
    }

    func reconcileEditingCardFormState() {
        guard self.isEditorPresented,
              let refreshedCard = self.editingCard() else {
            return
        }

        self.cardFormState = cardFormStateByReconcilingSyncedCard(
            formState: self.cardFormState,
            refreshedCard: refreshedCard
        )
    }

    func saveEditedCardForAIHandoff() -> AIChatCardReference? {
        guard let editingCardId else {
            self.screenErrorMessage = "Card not found."
            return nil
        }

        do {
            let savedCard = try store.editCard(
                cardId: editingCardId,
                patch: self.cardFormState.editPatch,
                mediaAssetIdsReadyForUpload: self.cardFormState.mediaAssetIdsReadyForUpload
            )
            self.screenErrorMessage = ""
            self.finishCardEditorSession()
            return AIChatCardReference(
                cardId: editingCardId,
                frontText: savedCard.frontText,
                backText: savedCard.backText,
                tags: savedCard.tags
            )
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
            return nil
        }
    }

    func beginEditing(card: Card) {
        self.editingCardId = card.cardId
        self.cardFormState = CardFormState(
            editorSessionId: UUID(),
            readOnlyMetadata: cardEditorReadOnlyMetadata(card: card),
            frontText: card.frontText,
            backText: card.backText,
            frontTextSelection: nil,
            backTextSelection: nil,
            observedFrontText: card.frontText,
            observedBackText: card.backText,
            observedTags: card.tags,
            tags: card.tags,
            status: card.status,
            observedStatus: card.status,
            mediaAssetIdsReadyForUpload: []
        )
        self.screenErrorMessage = ""
        self.isEditorPresented = true
    }

    func saveEditedCard() {
        guard let editingCardId else {
            self.screenErrorMessage = "Card not found."
            return
        }

        do {
            try store.editCard(
                cardId: editingCardId,
                patch: self.cardFormState.editPatch,
                mediaAssetIdsReadyForUpload: self.cardFormState.mediaAssetIdsReadyForUpload
            )
            self.screenErrorMessage = ""
            self.finishCardEditorSession()
            self.isEditorPresented = false
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
        }
    }

    func deleteEditingCard() {
        guard let editingCardId else {
            self.screenErrorMessage = "Card not found."
            return
        }

        do {
            try store.deleteCard(cardId: editingCardId)
            self.screenErrorMessage = ""
            self.finishCardEditorSession()
            self.isEditorPresented = false
            self.editingCardId = nil
        } catch {
            if let inlineErrorMessage = cardEditorInlineErrorMessage(error: error) {
                self.screenErrorMessage = inlineErrorMessage
            } else {
                self.screenErrorMessage = ""
                store.presentTechnicalError(error)
            }
        }
    }

    func finishCardEditorSession() {
        self.cardFormState.navigationPath = NavigationPath()
        self.cardFormState.editorSessionId = UUID()
        self.cardFormState.mediaAssetIdsReadyForUpload = []
    }
}
