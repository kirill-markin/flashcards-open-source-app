import SwiftUI

@MainActor
final class SettledSearchAnalytics {
    private var pending: (query: String, owner: AnalyticsInteractionOwner)?
    private var result: (event: AnalyticsEvent, screen: AnalyticsSurface)?

    // The Cards model is shared across windows. Only the field receiving the edit arms a report.
    func edit(from previous: String, to text: String) {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query != previous.trimmingCharacters(in: .whitespacesAndNewlines) else { return }
        self.cancel()
        guard !query.isEmpty, let owner = AnalyticsInteractionOwner() else { return }
        self.pending = (query, owner)
    }

    func cancel() {
        self.pending = nil
        self.result = nil
    }

    func commitCatalogSearch(query: String, resultCount: Int) {
        guard self.pending?.query == query else { return }
        self.result = (.catalogSearched(query: AnalyticsCatalogQuery(query), resultCount: resultCount), .catalog)
        self.commit()
    }

    func commit() {
        defer { self.cancel() }
        guard let pending, let result else { return }
        pending.owner.track(result.event, screen: result.screen)
    }

    struct Results: ViewModifier {
        let search: SettledSearchAnalytics
        let query: String
        let resultCount: Int?
        let screen: AnalyticsSurface
        let event: (String, Int) -> AnalyticsEvent

        private struct Result: Equatable {
            let query: String
            let count: Int?
        }

        func body(content: Content) -> some View {
            let result = Result(query: self.query.trimmingCharacters(in: .whitespacesAndNewlines), count: self.resultCount)
            content
                .onChange(of: result) { _, value in
                    guard let pending = self.search.pending, pending.query == value.query, pending.owner.isCurrent else {
                        self.search.cancel()
                        return
                    }
                    self.search.result = value.count.map { (self.event(value.query, $0), self.screen) }
                }
                .task(id: result) {
                    guard result.count != nil, self.search.pending?.query == result.query else { return }
                    do {
                        try await Task.sleep(for: .milliseconds(500))
                    } catch {
                        return
                    }
                    guard !Task.isCancelled, self.search.pending?.query == result.query else { return }
                    self.search.commit()
                }
                .onDisappear { self.search.cancel() }
        }
    }
}
