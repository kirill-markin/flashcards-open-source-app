import SwiftUI

private let progressColumnMaxWidth: CGFloat = 600

/// Where a Progress card goes when the screen is wide enough for two columns. Each card keeps its side, so a card that
/// loads or changes height never moves another across.
enum ProgressSectionColumn {
    case leading
    case trailing
    case both
}

private struct ProgressSectionColumnKey: LayoutValueKey {
    static let defaultValue: ProgressSectionColumn = .both
}

extension View {
    func progressSectionColumn(_ column: ProgressSectionColumn) -> some View {
        self.layoutValue(key: ProgressSectionColumnKey.self, value: column)
    }
}

/// Two columns of Progress cards, or one in the cards' own order where two would be narrower than
/// `minimumColumnWidth`. Being one layout, it keeps each card's state through rotation, resizing and the side chat.
struct ProgressColumnsLayout: Layout {
    let minimumColumnWidth: CGFloat
    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.replacingUnspecifiedDimensions().width
        let height = self.frames(width: width, subviews: subviews).map(\.maxY).max() ?? 0
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (subview, frame) in zip(subviews, self.frames(width: bounds.width, subviews: subviews)) {
            subview.place(
                at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                proposal: ProposedViewSize(width: frame.width, height: frame.height)
            )
        }
    }

    private func frames(width: CGFloat, subviews: Subviews) -> [CGRect] {
        let hasTwoColumns = width >= self.minimumColumnWidth * 2 + self.spacing
        let contentWidth = min(
            width,
            hasTwoColumns ? progressColumnMaxWidth * 2 + self.spacing : flashcardsReadableContentMaxWidth
        )
        let columnWidth = (contentWidth - self.spacing) / 2
        let leadingX = (width - contentWidth) / 2
        var leadingY: CGFloat = 0
        var trailingY: CGFloat = 0

        return subviews.map { subview in
            let column = hasTwoColumns ? subview[ProgressSectionColumnKey.self] : .both
            let frameWidth = column == .both ? contentWidth : columnWidth
            let height = subview.sizeThatFits(ProposedViewSize(width: frameWidth, height: nil)).height
            let origin: CGPoint
            switch column {
            case .leading:
                origin = CGPoint(x: leadingX, y: leadingY)
                leadingY += height + self.spacing
            case .trailing:
                origin = CGPoint(x: leadingX + columnWidth + self.spacing, y: trailingY)
                trailingY += height + self.spacing
            case .both:
                origin = CGPoint(x: leadingX, y: max(leadingY, trailingY))
                leadingY = origin.y + height + self.spacing
                trailingY = leadingY
            }
            return CGRect(origin: origin, size: CGSize(width: frameWidth, height: height))
        }
    }
}
