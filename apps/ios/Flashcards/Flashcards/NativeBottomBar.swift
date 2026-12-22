import SwiftUI

extension View {
    /// `floatsOverContent` suits a bar whose every control has its own glass: from iOS 26 the content scrolls beneath
    /// it with no panel in between. The Mac and iOS 18 keep the layout the other parameters choose.
    @ViewBuilder
    func nativeBottomBar<Content: View>(
        alignment: HorizontalAlignment,
        usesColumnLayout: Bool = false,
        showsBackground: Bool = true,
        floatsOverContent: Bool = false,
        @ViewBuilder content: () -> Content
    ) -> some View {
        #if targetEnvironment(macCatalyst)
        let floats = false
        #else
        let floats = floatsOverContent
        #endif
        if #available(iOS 26.0, *), floats {
            // The automatic style draws a hard-edged panel behind the bar from iOS 27.
            self.scrollEdgeEffectStyle(.soft, for: .bottom)
                .safeAreaBar(edge: .bottom, alignment: alignment, spacing: 0, content: content)
        } else if usesColumnLayout {
            // Keep the accessory in the same layout proposal as its content.
            // Floating keyboards must not relocate an independent safe-area bar.
            VStack(spacing: 0) {
                self.frame(maxWidth: .infinity, maxHeight: .infinity)
                content()
                    .frame(maxWidth: .infinity, alignment: Alignment(horizontal: alignment, vertical: .center))
                    // Extend the decorative style through the bottom safe area;
                    // foreground controls remain inside the column's layout bounds.
                    .background(
                        showsBackground ? AnyShapeStyle(.bar) : AnyShapeStyle(Color.clear),
                        ignoresSafeAreaEdges: .bottom
                    )
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if #available(iOS 26.0, *), showsBackground {
            self.safeAreaBar(edge: .bottom, alignment: alignment, spacing: 0, content: content)
        } else {
            self.safeAreaInset(edge: .bottom, alignment: alignment, spacing: 0) {
                content()
                    .frame(maxWidth: .infinity, alignment: Alignment(horizontal: alignment, vertical: .center))
                    .background(showsBackground ? AnyShapeStyle(.bar) : AnyShapeStyle(Color.clear))
            }
        }
    }
}
