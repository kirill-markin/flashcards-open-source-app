import Foundation
import Lottie
import OSLog
import UIKit

let reviewReactionLottieFallbackVariant: ReviewReactionVariant = .fallbackCrownBounce

private let reviewReactionLottieAssetLogger: Logger = Logger(
    subsystem: appBundleIdentifier(),
    category: "review_reactions"
)

struct ReviewReactionLottieAssetConfiguration: Hashable, Sendable {
    let variant: ReviewReactionVariant
    let assetName: String
    let assetDescription: String
    let frameScale: CGFloat
}

struct ReviewReactionLottieAssetFailure: Hashable, Sendable {
    let variant: ReviewReactionVariant
    let assetName: String
    let assetDescription: String
    let failureReason: String
    let message: String
}

struct ReviewReactionLottieAssetReadiness: Hashable, Sendable {
    let readyVariants: Set<ReviewReactionVariant>
    let pendingVariants: Set<ReviewReactionVariant>
    let failedVariants: Set<ReviewReactionVariant>
}

enum ReviewReactionLottieAssetStatus: Hashable, Sendable {
    case ready
    case pending
    case failed
    case notLottie
}

enum ReviewReactionLottieAssetLoadResult: @unchecked Sendable {
    case ready(variant: ReviewReactionVariant, animation: LottieAnimation)
    case failed(failure: ReviewReactionLottieAssetFailure)
}

typealias ReviewReactionLottieAssetLoadHandler = @MainActor @Sendable (ReviewReactionLottieAssetLoadResult) -> Void
typealias ReviewReactionLottieAssetPrewarmCompletionHandler = @MainActor @Sendable () -> Void

struct ReviewReactionLottieAssetStore {
    let readyAnimations: [ReviewReactionVariant: LottieAnimation]
    let failedAssets: [ReviewReactionVariant: ReviewReactionLottieAssetFailure]
    let pendingVariants: Set<ReviewReactionVariant>

    var readyVariants: Set<ReviewReactionVariant> {
        Set(self.readyAnimations.keys)
    }

    var failedVariants: Set<ReviewReactionVariant> {
        Set(self.failedAssets.keys)
    }

    var availableVariants: Set<ReviewReactionVariant> {
        self.readyVariants.union(self.failedVariants)
    }

    var readiness: ReviewReactionLottieAssetReadiness {
        ReviewReactionLottieAssetReadiness(
            readyVariants: self.readyVariants,
            pendingVariants: self.pendingVariants,
            failedVariants: self.failedVariants
        )
    }

    func recordingLoadResult(loadResult: ReviewReactionLottieAssetLoadResult) -> ReviewReactionLottieAssetStore {
        switch loadResult {
        case .ready(let variant, let animation):
            return self.recordingReadyAsset(variant: variant, animation: animation)
        case .failed(let failure):
            return self.recordingFailedAsset(failure: failure)
        }
    }

    private func recordingReadyAsset(
        variant: ReviewReactionVariant,
        animation: LottieAnimation
    ) -> ReviewReactionLottieAssetStore {
        var nextReadyAnimations: [ReviewReactionVariant: LottieAnimation] = self.readyAnimations
        var nextFailedAssets: [ReviewReactionVariant: ReviewReactionLottieAssetFailure] = self.failedAssets
        var nextPendingVariants: Set<ReviewReactionVariant> = self.pendingVariants

        nextReadyAnimations[variant] = animation
        nextFailedAssets.removeValue(forKey: variant)
        nextPendingVariants.remove(variant)

        return ReviewReactionLottieAssetStore(
            readyAnimations: nextReadyAnimations,
            failedAssets: nextFailedAssets,
            pendingVariants: nextPendingVariants
        )
    }

    private func recordingFailedAsset(
        failure: ReviewReactionLottieAssetFailure
    ) -> ReviewReactionLottieAssetStore {
        var nextReadyAnimations: [ReviewReactionVariant: LottieAnimation] = self.readyAnimations
        var nextFailedAssets: [ReviewReactionVariant: ReviewReactionLottieAssetFailure] = self.failedAssets
        var nextPendingVariants: Set<ReviewReactionVariant> = self.pendingVariants

        nextReadyAnimations.removeValue(forKey: failure.variant)
        nextFailedAssets[failure.variant] = failure
        nextPendingVariants.remove(failure.variant)

        return ReviewReactionLottieAssetStore(
            readyAnimations: nextReadyAnimations,
            failedAssets: nextFailedAssets,
            pendingVariants: nextPendingVariants
        )
    }
}

let reviewReactionLottieAssetConfigurations: [ReviewReactionLottieAssetConfiguration] = [
    ReviewReactionLottieAssetConfiguration(
        variant: .againSnail,
        assetName: "ReviewAgainSnail",
        assetDescription: "Again snail reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .againHedgehog,
        assetName: "ReviewAgainHedgehog",
        assetDescription: "Again hedgehog reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .againGhost,
        assetName: "ReviewAgainGhost",
        assetDescription: "Again ghost reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .againSprout,
        assetName: "ReviewAgainSprout",
        assetDescription: "Again sprout reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .hardDragon,
        assetName: "ReviewHardDragon",
        assetDescription: "Hard dragon reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .hardCrab,
        assetName: "ReviewHardCrab",
        assetDescription: "Hard crab reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .hardMole,
        assetName: "ReviewHardMole",
        assetDescription: "Hard mole reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .hardYeti,
        assetName: "ReviewHardYeti",
        assetDescription: "Hard yeti reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .goodCat,
        assetName: "ReviewGoodCat",
        assetDescription: "Good cat reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .goodFrog,
        assetName: "ReviewGoodFrog",
        assetDescription: "Good frog reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .goodPenguin,
        assetName: "ReviewGoodPenguin",
        assetDescription: "Good penguin reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .goodFox,
        assetName: "ReviewGoodFox",
        assetDescription: "Good fox reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .easyAxolotl,
        assetName: "ReviewEasyAxolotl",
        assetDescription: "Easy axolotl reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .easyJackalope,
        assetName: "ReviewEasyJackalope",
        assetDescription: "Easy jackalope reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .easyMoth,
        assetName: "ReviewEasyMoth",
        assetDescription: "Easy moth reaction",
        frameScale: 0.62
    ),
    ReviewReactionLottieAssetConfiguration(
        variant: .easyPhoenix,
        assetName: "ReviewEasyPhoenix",
        assetDescription: "Easy phoenix reaction",
        frameScale: 0.62
    )
]

func makePendingReviewReactionLottieAssetStore() -> ReviewReactionLottieAssetStore {
    ReviewReactionLottieAssetStore(
        readyAnimations: [:],
        failedAssets: [:],
        pendingVariants: Set(allReviewReactionVariantDistributionEntries.map(\.variant))
    )
}

func loadReviewReactionLottieAsset(
    assetConfiguration: ReviewReactionLottieAssetConfiguration
) -> ReviewReactionLottieAssetLoadResult {
    guard let dataAsset: NSDataAsset = NSDataAsset(name: assetConfiguration.assetName) else {
        let failure: ReviewReactionLottieAssetFailure = ReviewReactionLottieAssetFailure(
            variant: assetConfiguration.variant,
            assetName: assetConfiguration.assetName,
            assetDescription: assetConfiguration.assetDescription,
            failureReason: "missing_data_asset",
            message: "Review Lottie data asset is missing."
        )
        logReviewReactionLottieAssetFailure(failure: failure)
        return .failed(failure: failure)
    }

    do {
        let animation: LottieAnimation = try LottieAnimation.from(data: dataAsset.data)
        guard animation.duration.isFinite, animation.duration > 0,
              assetConfiguration.frameScale.isFinite, assetConfiguration.frameScale > 0 else {
            return .failed(failure: makeReviewReactionConfigurationFailure(
                variant: assetConfiguration.variant,
                reason: "invalid_playback_configuration",
                message: "Bundled animation requires a positive finite duration and frame scale. duration=\(animation.duration) frameScale=\(assetConfiguration.frameScale)."
            ))
        }
        return .ready(variant: assetConfiguration.variant, animation: animation)
    } catch {
        let failure: ReviewReactionLottieAssetFailure = ReviewReactionLottieAssetFailure(
            variant: assetConfiguration.variant,
            assetName: assetConfiguration.assetName,
            assetDescription: assetConfiguration.assetDescription,
            failureReason: "decode_failed",
            message: String(describing: error)
        )
        logReviewReactionLottieAssetFailure(failure: failure)
        return .failed(failure: failure)
    }
}

func reviewReactionLottiePrewarmAssetConfigurations() -> [ReviewReactionLottieAssetConfiguration] {
    let ratingEntries: [[ReviewReactionVariantDistributionEntry]] = ReviewReactionRating.allCases.map { rating in
        reviewReactionVariantDistributionEntries(rating: rating)
    }
    let maximumVariantCount: Int = ratingEntries.map(\.count).max() ?? 0

    var orderedConfigurations: [ReviewReactionLottieAssetConfiguration] = []
    for index in 0..<maximumVariantCount {
        for entries in ratingEntries where index < entries.count {
            let variant: ReviewReactionVariant = entries[index].variant
            guard let assetConfiguration: ReviewReactionLottieAssetConfiguration = reviewReactionLottieAssetConfiguration(variant: variant) else {
                continue
            }
            orderedConfigurations.append(assetConfiguration)
        }
    }

    return orderedConfigurations
}

func startReviewReactionLottieAssetPrewarm(
    pendingVariants: Set<ReviewReactionVariant>,
    onLoadResult: @escaping ReviewReactionLottieAssetLoadHandler,
    onCompletion: @escaping ReviewReactionLottieAssetPrewarmCompletionHandler
) -> Task<Void, Never> {
    let pendingAssetConfigurations: [ReviewReactionLottieAssetConfiguration] = reviewReactionLottiePrewarmAssetConfigurations()
        .filter { assetConfiguration in
            pendingVariants.contains(assetConfiguration.variant)
        }

    return Task.detached(priority: .utility) {
        let configuredVariants: Set<ReviewReactionVariant> = Set(pendingAssetConfigurations.map(\.variant))
        for variant in pendingVariants.subtracting(configuredVariants) {
            guard Task.isCancelled == false else { break }
            await onLoadResult(.failed(failure: makeReviewReactionConfigurationFailure(
                variant: variant,
                reason: "missing_asset_configuration",
                message: "Add a bundled Lottie asset configuration for this review reaction variant."
            )))
        }
        for assetConfiguration in pendingAssetConfigurations {
            guard Task.isCancelled == false else {
                break
            }
            let loadResult: ReviewReactionLottieAssetLoadResult = loadReviewReactionLottieAsset(
                assetConfiguration: assetConfiguration
            )
            guard Task.isCancelled == false else {
                break
            }
            await MainActor.run {
                guard Task.isCancelled == false else {
                    return
                }
                onLoadResult(loadResult)
            }
        }
        await MainActor.run {
            onCompletion()
        }
    }
}

func isReviewReactionLottieVariant(variant: ReviewReactionVariant) -> Bool {
    reviewReactionLottieAssetConfigurations.contains { assetConfiguration in
        assetConfiguration.variant == variant
    }
}

func reviewReactionLottieAssetConfiguration(
    variant: ReviewReactionVariant
) -> ReviewReactionLottieAssetConfiguration? {
    reviewReactionLottieAssetConfigurations.first { assetConfiguration in
        assetConfiguration.variant == variant
    }
}

func reviewReactionLottieAssetStatus(
    variant: ReviewReactionVariant,
    readiness: ReviewReactionLottieAssetReadiness
) -> ReviewReactionLottieAssetStatus {
    guard variant != .fallbackCrownBounce else {
        return .notLottie
    }
    if readiness.readyVariants.contains(variant) {
        return .ready
    }
    if readiness.failedVariants.contains(variant) {
        return .failed
    }
    if readiness.pendingVariants.contains(variant) {
        return .pending
    }

    return .failed
}

func shouldUseReviewReactionCrownFallback(
    variant: ReviewReactionVariant,
    readiness: ReviewReactionLottieAssetReadiness
) -> Bool {
    reviewReactionLottieAssetStatus(variant: variant, readiness: readiness) == .failed
}

private func logReviewReactionLottieAssetFailure(failure: ReviewReactionLottieAssetFailure) {
    reviewReactionLottieAssetLogger.error(
        "Review Lottie asset failed. variant=\(failure.variant.debugIdentifier, privacy: .public) assetName=\(failure.assetName, privacy: .public) assetDescription=\(failure.assetDescription, privacy: .public) failureReason=\(failure.failureReason, privacy: .public) message=\(failure.message, privacy: .public)"
    )
}


func makeReviewReactionConfigurationFailure(
    variant: ReviewReactionVariant,
    reason: String,
    message: String
) -> ReviewReactionLottieAssetFailure {
    let configuration: ReviewReactionLottieAssetConfiguration? = reviewReactionLottieAssetConfiguration(variant: variant)
    return ReviewReactionLottieAssetFailure(
        variant: variant,
        assetName: configuration?.assetName ?? variant.debugIdentifier,
        assetDescription: configuration?.assetDescription ?? variant.debugIdentifier,
        failureReason: reason,
        message: message
    )
}
