import XCTest
@testable import Flashcards

private struct ExpectedReviewReactionDistribution {
    let rating: ReviewReactionRating
    let entries: [ExpectedReviewReactionDistributionEntry]
}

private struct ExpectedReviewReactionDistributionEntry {
    let variant: ReviewReactionVariant
    let weight: Int
}

private let expectedReviewReactionDistributions: [ExpectedReviewReactionDistribution] = [
    ExpectedReviewReactionDistribution(
        rating: .again,
        entries: [
            ExpectedReviewReactionDistributionEntry(variant: .againSnail, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .againHedgehog, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .againGhost, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .againSprout, weight: 25)
        ]
    ),
    ExpectedReviewReactionDistribution(
        rating: .hard,
        entries: [
            ExpectedReviewReactionDistributionEntry(variant: .hardDragon, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .hardCrab, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .hardMole, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .hardYeti, weight: 25)
        ]
    ),
    ExpectedReviewReactionDistribution(
        rating: .good,
        entries: [
            ExpectedReviewReactionDistributionEntry(variant: .goodCat, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .goodFrog, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .goodPenguin, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .goodFox, weight: 25)
        ]
    ),
    ExpectedReviewReactionDistribution(
        rating: .easy,
        entries: [
            ExpectedReviewReactionDistributionEntry(variant: .easyAxolotl, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .easyJackalope, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .easyMoth, weight: 25),
            ExpectedReviewReactionDistributionEntry(variant: .easyPhoenix, weight: 25)
        ]
    )
]

final class ReviewReactionVariantSelectionTests: XCTestCase {
    func testVariantBoundaries() {
        for distribution in expectedReviewReactionDistributions {
            var startRoll = 0
            for entry in distribution.entries {
                let endRoll = startRoll + entry.weight - 1
                XCTAssertEqual(selectReviewReactionVariant(rating: distribution.rating, roll: startRoll), entry.variant)
                XCTAssertEqual(selectReviewReactionVariant(rating: distribution.rating, roll: endRoll), entry.variant)
                startRoll += entry.weight
            }
        }
    }

    func testLottieAssetConfigurationsMatchDistributedVariants() {
        let distributedVariants: Set<ReviewReactionVariant> = Set(
            allReviewReactionVariantDistributionEntries.map(\.variant)
        )
        let configuredVariants: Set<ReviewReactionVariant> = Set(
            reviewReactionLottieAssetConfigurations.map(\.variant)
        )

        XCTAssertEqual(configuredVariants, distributedVariants)
    }

    func testLottieAssetConfigurationNamesAreUnique() {
        let assetNames: [String] = reviewReactionLottieAssetConfigurations.map(\.assetName)

        XCTAssertEqual(Set(assetNames).count, assetNames.count)
    }

    func testLottieAssetConfigurationVariantsAreUnique() {
        let variants: [ReviewReactionVariant] = reviewReactionLottieAssetConfigurations.map(\.variant)

        XCTAssertEqual(Set(variants).count, variants.count)
    }

    func testReviewReactionLottiePrewarmAssetConfigurationsInterleaveRatingGroups() {
        let prewarmVariants: [ReviewReactionVariant] = reviewReactionLottiePrewarmAssetConfigurations().map(\.variant)
        let configuredVariants: [ReviewReactionVariant] = reviewReactionLottieAssetConfigurations.map(\.variant)

        XCTAssertEqual(prewarmVariants.count, configuredVariants.count)
        XCTAssertEqual(Set(prewarmVariants), Set(configuredVariants))
        XCTAssertEqual(
            Array(prewarmVariants.prefix(4)),
            [.againSnail, .hardDragon, .goodCat, .easyAxolotl]
        )
        XCTAssertEqual(
            Array(prewarmVariants.dropFirst(4).prefix(4)),
            [.againHedgehog, .hardCrab, .goodFrog, .easyJackalope]
        )
    }

    func testConfiguredLottieAssetsLoad() {
        var failedAssetMessages: [String] = []

        for assetConfiguration in reviewReactionLottieAssetConfigurations {
            let loadResult: ReviewReactionLottieAssetLoadResult = loadReviewReactionLottieAsset(
                assetConfiguration: assetConfiguration
            )
            switch loadResult {
            case .ready(let variant, _):
                XCTAssertEqual(variant, assetConfiguration.variant)
            case .failed(let failure):
                failedAssetMessages.append(
                    "\(failure.assetName): \(failure.failureReason) \(failure.message)"
                )
            }
        }

        XCTAssertTrue(failedAssetMessages.isEmpty, failedAssetMessages.joined(separator: "\n"))
    }

    func testReadyVariantSelectionPreservesBoundariesWhenAllRatingVariantsAreReady() {
        for distribution in expectedReviewReactionDistributions {
            let readyVariants: Set<ReviewReactionVariant> = Set(distribution.entries.map(\.variant))
            var startRoll: Int = 0
            for entry in distribution.entries {
                let endRoll: Int = startRoll + entry.weight - 1
                XCTAssertEqual(
                    selectReadyReviewReactionVariant(
                        rating: distribution.rating,
                        readyVariants: readyVariants,
                        roll: startRoll
                    ),
                    entry.variant
                )
                XCTAssertEqual(
                    selectReadyReviewReactionVariant(
                        rating: distribution.rating,
                        readyVariants: readyVariants,
                        roll: endRoll
                    ),
                    entry.variant
                )
                startRoll += entry.weight
            }
        }
    }

    func testReadyVariantSelectionReturnsNilWhenRatingHasNoReadyVariants() {
        let readyVariants: Set<ReviewReactionVariant> = [.hardDragon, .goodFrog, .easyAxolotl]

        XCTAssertEqual(
            reviewReactionReadyVariantTotalWeight(
                rating: .again,
                readyVariants: readyVariants
            ),
            0
        )
        XCTAssertNil(
            selectReadyReviewReactionVariant(
                rating: .again,
                readyVariants: readyVariants,
                roll: 0
            )
        )
    }

    func testReadyVariantSelectionUsesReadySameRatingVariantWhenHigherWeightVariantIsPending() {
        let readyVariants: Set<ReviewReactionVariant> = [.goodFrog]

        XCTAssertEqual(
            reviewReactionReadyVariantTotalWeight(
                rating: .good,
                readyVariants: readyVariants
            ),
            25
        )
        XCTAssertEqual(
            selectReadyReviewReactionVariant(
                rating: .good,
                readyVariants: readyVariants,
                roll: 0
            ),
            .goodFrog
        )
        XCTAssertEqual(
            selectReadyReviewReactionVariant(
                rating: .good,
                readyVariants: readyVariants,
                roll: 24
            ),
            .goodFrog
        )
    }

    func testAvailableVariantSelectionPreservesBoundariesWhenAllRatingVariantsAreAvailable() {
        for distribution in expectedReviewReactionDistributions {
            let availableVariants: Set<ReviewReactionVariant> = Set(distribution.entries.map(\.variant))
            var startRoll: Int = 0
            for entry in distribution.entries {
                let endRoll: Int = startRoll + entry.weight - 1
                XCTAssertEqual(
                    selectAvailableReviewReactionVariant(
                        rating: distribution.rating,
                        availableVariants: availableVariants,
                        roll: startRoll
                    ),
                    entry.variant
                )
                XCTAssertEqual(
                    selectAvailableReviewReactionVariant(
                        rating: distribution.rating,
                        availableVariants: availableVariants,
                        roll: endRoll
                    ),
                    entry.variant
                )
                startRoll += entry.weight
            }
        }
    }

    func testAvailableVariantSelectionReturnsNilWhenRatingHasNoAvailableVariants() {
        let availableVariants: Set<ReviewReactionVariant> = [.hardDragon, .goodFrog, .easyAxolotl]

        XCTAssertEqual(
            reviewReactionAvailableVariantTotalWeight(
                rating: .again,
                availableVariants: availableVariants
            ),
            0
        )
        XCTAssertNil(
            selectAvailableReviewReactionVariant(
                rating: .again,
                availableVariants: availableVariants,
                roll: 0
            )
        )
    }

    func testAvailableVariantSelectionCanChooseFailedAssetFallbackCandidate() {
        let availableVariants: Set<ReviewReactionVariant> = [.goodCat]

        XCTAssertEqual(
            reviewReactionAvailableVariantTotalWeight(
                rating: .good,
                availableVariants: availableVariants
            ),
            25
        )
        XCTAssertEqual(
            selectAvailableReviewReactionVariant(
                rating: .good,
                availableVariants: availableVariants,
                roll: 0
            ),
            .goodCat
        )
        XCTAssertEqual(
            selectAvailableReviewReactionVariant(
                rating: .good,
                availableVariants: availableVariants,
                roll: 24
            ),
            .goodCat
        )
    }

    func testLottieAssetStoreAvailableVariantsExcludePendingVariants() {
        let failedAsset: ReviewReactionLottieAssetFailure = ReviewReactionLottieAssetFailure(
            variant: .goodCat,
            assetName: "ReviewGoodCat",
            assetDescription: "test asset",
            failureReason: "decode_failed",
            message: "test failure"
        )
        let store: ReviewReactionLottieAssetStore = ReviewReactionLottieAssetStore(
            readyAnimations: [:],
            failedAssets: [.goodCat: failedAsset],
            pendingVariants: [.goodFrog]
        )

        XCTAssertEqual(store.availableVariants, [.goodCat])
    }

    func testPendingLottieAssetDoesNotUseCrownFallback() {
        let readiness: ReviewReactionLottieAssetReadiness = ReviewReactionLottieAssetReadiness(
            readyVariants: [],
            pendingVariants: [.goodCat],
            failedVariants: []
        )

        XCTAssertEqual(reviewReactionLottieAssetStatus(variant: .goodCat, readiness: readiness), .pending)
        XCTAssertFalse(shouldUseReviewReactionCrownFallback(variant: .goodCat, readiness: readiness))
    }

    func testFailedLottieAssetUsesCrownFallback() {
        let readiness: ReviewReactionLottieAssetReadiness = ReviewReactionLottieAssetReadiness(
            readyVariants: [],
            pendingVariants: [],
            failedVariants: [.goodCat]
        )

        XCTAssertEqual(reviewReactionLottieAssetStatus(variant: .goodCat, readiness: readiness), .failed)
        XCTAssertTrue(shouldUseReviewReactionCrownFallback(variant: .goodCat, readiness: readiness))
    }

    func testProbabilityPercentagesUseWeights() {
        for distribution in expectedReviewReactionDistributions {
            let totalWeight = distribution.entries.reduce(0) { result, entry in
                result + entry.weight
            }
            let expectedPercentages = distribution.entries.map { entry in
                Double(entry.weight) / Double(totalWeight) * 100
            }
            let actualPercentages = reviewReactionVariantDistributionEntries(rating: distribution.rating).map(\.probabilityPercent)
            XCTAssertEqual(actualPercentages.count, expectedPercentages.count)
            for index in expectedPercentages.indices {
                XCTAssertEqual(actualPercentages[index], expectedPercentages[index], accuracy: 0.0001)
            }
        }
    }
}
