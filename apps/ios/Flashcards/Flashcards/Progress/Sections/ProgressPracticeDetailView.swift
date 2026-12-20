import SwiftUI

private let practiceCardsPerPage = 50
let practiceHistoryLoading = String(
    localized: "progress.screen.practice.loading", defaultValue: "Loading practice history…", table: "Foundation"
)

struct ProgressPracticeDetailView: View {
    @Environment(FlashcardsStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var selectedRange: ClosedRange<String>?
    let identity: ProgressPracticeIdentity

    var body: some View {
        NavigationStack {
            List {
                if self.store.matchesPracticeIdentity(self.identity),
                   let snapshot = self.store.progressSnapshot, let practice = snapshot.practice,
                   practice.identity == self.identity {
                    let totals = self.selectedRange == nil ? practice.lifetime : practice.period
                    Section {
                        Picker(progressPracticeTitle, selection: self.$selectedRange) {
                            Text(String(
                                localized: "progress.screen.leaderboard.window.all_time", defaultValue: "All time",
                                table: "Foundation"
                            ))
                            .tag(ClosedRange<String>?.none)
                            if let first = snapshot.chartData.chartDays.first, let last = snapshot.chartData.chartDays.last {
                                Text((first.date..<last.date).formatted(.interval.year().month().day()))
                                    .tag(Optional(first.localDate...last.localDate))
                            }
                        }
                        .accessibilityIdentifier("progress-practice-period")
                        ProgressPracticeTotalsView(totals: totals)
                    }
                    if let totals {
                        Section(progressPracticeByCardTitle) {
                            if !practice.hasCompleteHistory {
                                ProgressView(practiceHistoryLoading)
                            } else if totals.answerCount == 0 {
                                Text(String(
                                    localized: "progress.screen.practice.empty", defaultValue: "No practice answers yet.",
                                    table: "Foundation"
                                ))
                                .foregroundStyle(.secondary)
                            } else {
                                ProgressPracticeCardRows(identity: self.identity, range: self.selectedRange, totals: totals)
                                    .id(totals)
                                    .id(self.selectedRange)
                            }
                        }
                    }
                }
            }
            .navigationTitle(progressPracticeTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(String(
                        localized: "progress.leaderboard_profile.done_button", defaultValue: "Done", table: "Foundation"
                    )) { self.dismiss() }
                }
            }
        }
    }
}

private struct ProgressPracticeCardRows: View {
    @State private var page = 0
    let identity: ProgressPracticeIdentity
    let range: ClosedRange<String>?
    let totals: ProgressPracticeTotals

    var body: some View {
        let count = self.totals.distinctCardCount
        let offset = self.page * practiceCardsPerPage
        if count > practiceCardsPerPage {
            Stepper(value: self.$page, in: 0...((count - 1) / practiceCardsPerPage)) {
                Text(verbatim: "\((offset + 1).formatted())–\(min(offset + practiceCardsPerPage, count).formatted())")
                    .monospacedDigit()
            }
            .accessibilityIdentifier("progress-practice-page")
        }
        ProgressPracticePage(identity: self.identity, range: self.range, offset: offset)
            .id(offset)
    }
}

private struct ProgressPracticePage: View {
    @Environment(FlashcardsStore.self) private var store
    @State private var cards: [ProgressPracticeCard]?
    let identity: ProgressPracticeIdentity
    let range: ClosedRange<String>?
    let offset: Int

    var body: some View {
        if let cards {
            if cards.isEmpty {
                Text(localizedProgressUnavailableErrorMessage())
            }
            ForEach(cards) { card in
                LabeledContent {
                    Text(card.answers.formatted()).monospacedDigit()
                } label: {
                    Text(card.front).lineLimit(3)
                    Text(card.workspace)
                }
            }
        } else {
            ProgressView(practiceHistoryLoading)
                .task { await self.load() }
        }
    }

    private func load() async {
        do {
            guard self.store.matchesPracticeIdentity(self.identity), let url = self.store.localDatabaseURL else { return }
            let result = try await self.identity.practiceCards(databaseURL: url, range: self.range, offset: self.offset)
            guard !Task.isCancelled, self.store.matchesPracticeIdentity(self.identity) else { return }
            self.cards = result
        } catch {
            guard !Task.isCancelled, self.store.matchesPracticeIdentity(self.identity),
                  !isRequestCancellationError(error: error) else { return }
            self.cards = []
            self.store.presentTechnicalError(error)
        }
    }
}

struct ProgressPracticeCard: Identifiable, Sendable {
    let id: String
    let workspace: String
    let front: String
    let answers: Int
}

extension ProgressPracticeIdentity {
    @concurrent
    func practiceCards(databaseURL: URL, range: ClosedRange<String>?, offset: Int) async throws -> [ProgressPracticeCard] {
        try self.readHistory(databaseURL: databaseURL) { core, scopes in
            guard let owner = scopes.first else { return [] }
            guard scopes.allSatisfy({ $0.ownerId == owner.ownerId }) else {
                throw LocalStoreError.database("Inconsistent Practice owner")
            }
            let workspaceIds = try core.encodeJsonString(value: scopes.map(\.workspaceId))
            var values: [SQLiteValue] = [.text(owner.ownerId), .text(workspaceIds)]
            var period = ""
            if let range {
                period = " AND answered_local_date BETWEEN ? AND ?"
                values += [.text(range.lowerBound), .text(range.upperBound)]
            }
            values += [.integer(Int64(practiceCardsPerPage)), .integer(Int64(offset))]
            return try core.query(
                sql: """
                SELECT p.workspace_id, w.name, p.card_id, substr(c.front_text, 1, 200), p.answers
                FROM (
                    SELECT workspace_id, card_id, COUNT(*) AS answers
                    FROM effective_practice_answers
                    WHERE owner_id = ? AND workspace_id IN (SELECT value FROM json_each(?))\(period)
                    GROUP BY workspace_id, card_id
                    ORDER BY answers DESC, workspace_id, card_id LIMIT ? OFFSET ?
                ) p
                JOIN workspaces w ON w.workspace_id = p.workspace_id
                LEFT JOIN cards c ON c.workspace_id = p.workspace_id AND c.card_id = p.card_id
                ORDER BY p.answers DESC, p.workspace_id, p.card_id
                """,
                values: values
            ) { statement in
                let workspaceId = DatabaseCore.columnText(statement: statement, index: 0)
                let cardId = DatabaseCore.columnText(statement: statement, index: 2)
                return ProgressPracticeCard(
                    id: "\(workspaceId)/\(cardId)", workspace: DatabaseCore.columnText(statement: statement, index: 1),
                    front: DatabaseCore.columnOptionalText(statement: statement, index: 3) ?? cardId,
                    answers: Int(DatabaseCore.columnInt64(statement: statement, index: 4))
                )
            }
        }
    }
}
