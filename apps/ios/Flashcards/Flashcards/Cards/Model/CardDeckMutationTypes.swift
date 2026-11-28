import Foundation

struct CardEditorInput: Hashable, Sendable {
    let frontText: String
    let backText: String
    let tags: [String]
    let statusChange: CardStatus?

    init(frontText: String, backText: String, tags: [String]) {
        self.init(frontText: frontText, backText: backText, tags: tags, statusChange: nil)
    }

    init(frontText: String, backText: String, tags: [String], statusChange: CardStatus?) {
        self.frontText = frontText
        self.backText = backText
        self.tags = tags
        self.statusChange = statusChange
    }
}

struct CardTextEdit: Hashable, Sendable {
    let draft: String
    let observed: String
}

struct CardTagsEdit: Hashable, Sendable {
    let draft: [String]
    let observed: [String]
}

struct CardEditorPatch: Hashable, Sendable {
    let front: CardTextEdit?
    let back: CardTextEdit?
    let tags: CardTagsEdit?
    let status: CardStatus?

    var isEmpty: Bool {
        self.front == nil && self.back == nil && self.tags == nil && self.status == nil
    }
}

struct CardUpdateInput: Hashable, Sendable {
    let cardId: String
    let input: CardEditorInput
}

struct BulkDeleteCardsResult: Hashable, Sendable {
    let deletedCardIds: [String]
    let deletedCount: Int
}

struct DeckEditorInput: Hashable, Sendable {
    let name: String
    let filterDefinition: DeckFilterDefinition
}

func deckEditorEmptyRulesValidationMessage() -> String {
    aiSettingsLocalized(
        "settings.workspace.decks.emptyRuleValidation",
        "Choose at least one tag, or use All Cards on Review."
    )
}

struct DeckUpdateInput: Hashable, Sendable {
    let deckId: String
    let input: DeckEditorInput
}

struct BulkDeleteDecksResult: Hashable, Sendable {
    let deletedDeckIds: [String]
    let deletedCount: Int
}
