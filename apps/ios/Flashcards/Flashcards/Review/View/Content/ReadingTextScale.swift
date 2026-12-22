import SwiftUI
import UIKit

extension EnvironmentValues {
    /// Multiplies the size of card and chat text; stays 1 outside `scalesWithReadingTextSize`.
    @Entry var readingTextScale: CGFloat = 1
}

extension View {
    /// Applies the Mac app's text size to the card or chat text inside this view.
    func scalesWithReadingTextSize() -> some View {
        #if targetEnvironment(macCatalyst)
        self.modifier(MacReadingTextSizeScope())
        #else
        self
        #endif
    }
}

extension UIFont {
    /// Returns the same font at 1, because a resized text-style font stops following Dynamic Type.
    func scaledForReading(_ scale: CGFloat) -> UIFont {
        scale == 1 ? self : self.withSize(self.pointSize * scale)
    }
}
