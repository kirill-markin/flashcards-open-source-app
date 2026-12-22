import SwiftUI

/// Stands in for the placeholder while dictation runs on an empty draft.
struct AIChatDictationFieldStatus: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let state: AIChatDictationState
    let statusText: String
    let inputLevel: @MainActor () -> CGFloat

    var body: some View {
        Group {
            if self.state == .recording && self.reduceMotion == false {
                AIChatDictationWaveform(inputLevel: self.inputLevel)
            } else {
                HStack(spacing: 8) {
                    if self.state == .transcribing {
                        ProgressView()
                            .controlSize(.small)
                    }
                    Text(self.statusText)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(self.statusText)
    }
}

private let aiChatDictationWaveformBarWidth: CGFloat = 3
private let aiChatDictationWaveformBarStep: CGFloat = 6
private let aiChatDictationWaveformMinimumBarHeight: CGFloat = 3
private let aiChatDictationWaveformHeight: CGFloat = 24
private let aiChatDictationWaveformSampleInterval: Duration = .milliseconds(80)
/// More bars than the widest composer shows.
private let aiChatDictationWaveformMaximumSampleCount: Int = 240

/// Microphone levels, newest at the trailing edge, with resting dots where nothing was heard yet.
private struct AIChatDictationWaveform: View {
    @State private var levels: [CGFloat] = []
    let inputLevel: @MainActor () -> CGFloat

    var body: some View {
        Canvas { context, size in
            let barCount = Int((size.width + aiChatDictationWaveformBarStep - aiChatDictationWaveformBarWidth) / aiChatDictationWaveformBarStep)
            for index in 0..<max(0, barCount) {
                let level = index < self.levels.count ? self.levels[self.levels.count - 1 - index] : nil
                let height = max(aiChatDictationWaveformMinimumBarHeight, (level ?? 0) * size.height)
                let bar = CGRect(
                    x: size.width - aiChatDictationWaveformBarWidth - CGFloat(index) * aiChatDictationWaveformBarStep,
                    y: (size.height - height) / 2,
                    width: aiChatDictationWaveformBarWidth,
                    height: height
                )
                context.fill(
                    Capsule().path(in: bar),
                    with: .style(.tint.opacity(level == nil ? 0.35 : 0.95))
                )
            }
        }
        .frame(height: aiChatDictationWaveformHeight)
        .flipsForRightToLeftLayoutDirection(true)
        // Keeps the caret of a focused field clear of the first bar.
        .padding(.leading, aiChatDictationWaveformBarStep)
        .task {
            while Task.isCancelled == false {
                self.levels = (self.levels + [self.inputLevel()]).suffix(aiChatDictationWaveformMaximumSampleCount)
                try? await Task.sleep(for: aiChatDictationWaveformSampleInterval)
            }
        }
    }
}
