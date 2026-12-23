import SwiftUI

private let reviewFilterPopoverWidth: CGFloat = 320
private let reviewFilterPopoverHeight: CGFloat = 420
private let reviewFilterSelectionColumnWidth: CGFloat = 20
private let reviewFilterRowHorizontalPadding: CGFloat = 16
private let reviewFilterRowVerticalPadding: CGFloat = 11
private let reviewFilterRowSpacing: CGFloat = 12

struct ReviewFilterPopover: View {
    @Environment(\.locale) private var locale

    @Binding var reviewFilter: ReviewFilter
    let decks: [Deck]
    let reviewScreen: ReviewScreenModel
    let store: FlashcardsStore
    let onEditDecks: () -> Void
    /// All cards and deck rows are a single choice, so they apply and close at once; tag rows keep it open.
    let onSingleChoice: () -> Void

    @State private var scrollPosition: ScrollPosition = ScrollPosition(idType: String.self)

    private var sortedDecks: [Deck] {
        self.decks.sorted { left, right in
            deckNamePrecedes(
                leftName: left.name,
                leftId: left.deckId,
                rightName: right.name,
                rightId: right.deckId,
                locale: self.locale
            )
        }
    }

    private var tagSummaries: [WorkspaceTagSummary]? {
        self.reviewScreen.tagSummaries(in: self.store)
    }

    private var storedTagNames: [String] {
        self.tagSummaries?.map(\.tag) ?? []
    }

    private var selectedTagKeys: Set<String> {
        guard case .tags(let tags) = self.reviewFilter else {
            return []
        }

        return Set(
            resolveExactStoredTagNames(
                requestedTagNames: tags,
                storedTagNames: self.storedTagNames
            ).map(normalizeTagKey)
        )
    }

    var body: some View {
        RecentTagBadgeList(store: self.store) { recentTagKeys in
            self.filterList(recentTagKeys: recentTagKeys)
        }
    }

    private func filterList(recentTagKeys: Set<String>) -> some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                self.allCardsButton
                    .id("all-cards")

                if case .catalogImport(_, let title) = self.reviewFilter {
                    self.selectionButton(
                        title: title,
                        isSelected: true,
                        badgeTitle: nil,
                        accessibilityIdentifier: self.reviewFilter.id,
                        action: {
                            self.reviewFilter = .allCards
                            self.onSingleChoice()
                        }
                    )
                    .id(self.reviewFilter.id)
                }

                ForEach(self.sortedDecks, id: \.deckId) { deck in
                    self.deckButton(deck: deck)
                        .id("deck:\(deck.deckId)")
                }

                self.editDecksButton
                    .id("edit-decks")

                Divider()
                    .padding(.vertical, 4)

                if let tagSummaries {
                    ForEach(tagSummaries, id: \.tag) { tagSummary in
                        self.tagButton(tagSummary: tagSummary, recentTagKeys: recentTagKeys)
                            .id("tag:\(normalizeTagKey(tag: tagSummary.tag))")
                    }
                } else if self.reviewScreen.failedTagRead == self.store.reviewTagReadKey {
                    Text(aiSettingsLocalized("common.unavailable", "Unavailable"))
                        .foregroundStyle(.secondary)
                } else {
                    ProgressView()
                        .padding()
                }
            }
            .scrollTargetLayout()
        }
        .scrollPosition(self.$scrollPosition)
        .accessibilityIdentifier(UITestIdentifier.reviewFilterScrollSurface)
        .frame(width: reviewFilterPopoverWidth, height: reviewFilterPopoverHeight)
    }

    private var allCardsButton: some View {
        let isSelected = self.reviewFilter == .allCards
        return self.selectionButton(
            title: localizedAllCardsLabel(),
            isSelected: isSelected,
            badgeTitle: nil,
            accessibilityIdentifier: UITestIdentifier.reviewFilterAllCardsAction,
            action: {
                self.reviewFilter = .allCards
                self.onSingleChoice()
            }
        )
    }

    private func deckButton(deck: Deck) -> some View {
        let deckFilter = ReviewFilter.deck(deckId: deck.deckId)
        let isSelected = self.reviewFilter == deckFilter
        return self.selectionButton(
            title: deck.name,
            isSelected: isSelected,
            badgeTitle: nil,
            accessibilityIdentifier: UITestIdentifier.reviewFilterDeckActionPrefix + deck.deckId,
            action: {
                self.reviewFilter = isSelected ? .allCards : deckFilter
                self.onSingleChoice()
            }
        )
    }

    private var editDecksButton: some View {
        Button(action: self.onEditDecks) {
            HStack(spacing: reviewFilterRowSpacing) {
                Image(systemName: "square.stack.3d.up")
                    .frame(width: reviewFilterSelectionColumnWidth)
                Text(String(localized: "Edit decks", table: "ReviewCards"))
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, reviewFilterRowHorizontalPadding)
            .padding(.vertical, reviewFilterRowVerticalPadding)
            .frame(minHeight: appMinimumTouchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func tagButton(tagSummary: WorkspaceTagSummary, recentTagKeys: Set<String>) -> some View {
        let tagKey = normalizeTagKey(tag: tagSummary.tag)
        return self.selectionButton(
            title: "\(tagSummary.tag) (\(tagSummary.cardsCount.formatted()))",
            isSelected: self.selectedTagKeys.contains(tagKey),
            badgeTitle: recentTagKeys.contains(tagKey) ? recentTagBadgeTitle(locale: self.locale) : nil,
            accessibilityIdentifier: UITestIdentifier.reviewFilterTagTogglePrefix + tagSummary.tag,
            action: {
                self.toggleTag(tag: tagSummary.tag)
            }
        )
    }

    private func selectionButton(
        title: String,
        isSelected: Bool,
        badgeTitle: String?,
        accessibilityIdentifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: reviewFilterRowSpacing) {
                // Always rendered so the row height does not depend on selection.
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .opacity(isSelected ? 1 : 0)
                    .frame(width: reviewFilterSelectionColumnWidth)

                Text(title)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if let badgeTitle {
                    RecentTagBadgeLabel(title: badgeTitle)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, reviewFilterRowHorizontalPadding)
            .padding(.vertical, reviewFilterRowVerticalPadding)
            .frame(minHeight: appMinimumTouchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(badgeTitle.map { "\(title), \($0)" } ?? title)
        .accessibilityValue(isSelected ? "1" : "0")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(accessibilityIdentifier)
    }

    private func toggleTag(tag: String) {
        switch self.reviewFilter {
        case .allCards, .deck, .catalogImport:
            self.reviewFilter = makeReviewTagsFilter(tags: [tag])
        case .tags(let tags):
            self.reviewFilter = reviewTagsFilterByTogglingTag(
                tags: tags,
                tag: tag,
                storedTagNames: self.storedTagNames
            )
        }
    }
}
