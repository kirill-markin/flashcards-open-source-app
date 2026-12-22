package com.flashcardsopensourceapp.feature.review.reaction

import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

private data class ExpectedReviewReactionDistribution(
    val rating: ReviewRating,
    val entries: List<ExpectedReviewReactionDistributionEntry>
)

private data class ExpectedReviewReactionDistributionEntry(
    val variant: ReviewReactionVariant,
    val weight: Int
)

private val expectedReviewReactionDistributions: List<ExpectedReviewReactionDistribution> = listOf(
    ExpectedReviewReactionDistribution(
        rating = ReviewRating.AGAIN,
        entries = listOf(
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.AGAIN_SNAIL, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.AGAIN_HEDGEHOG, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.AGAIN_GHOST, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.AGAIN_SPROUT, 25)
        )
    ),
    ExpectedReviewReactionDistribution(
        rating = ReviewRating.HARD,
        entries = listOf(
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.HARD_DRAGON, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.HARD_CRAB, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.HARD_MOLE, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.HARD_YETI, 25)
        )
    ),
    ExpectedReviewReactionDistribution(
        rating = ReviewRating.GOOD,
        entries = listOf(
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.GOOD_CAT, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.GOOD_FROG, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.GOOD_PENGUIN, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.GOOD_FOX, 25)
        )
    ),
    ExpectedReviewReactionDistribution(
        rating = ReviewRating.EASY,
        entries = listOf(
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.EASY_AXOLOTL, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.EASY_JACKALOPE, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.EASY_MOTH, 25),
            ExpectedReviewReactionDistributionEntry(ReviewReactionVariant.EASY_PHOENIX, 25)
        )
    )
)

class ReviewReactionVariantSelectionTest {
    @Test
    fun selectionUsesConfiguredBoundaries() {
        expectedReviewReactionDistributions.forEach { distribution: ExpectedReviewReactionDistribution ->
            var startRoll = 0
            distribution.entries.forEach { entry: ExpectedReviewReactionDistributionEntry ->
                val endRoll = startRoll + entry.weight - 1
                assertSelectedVariant(distribution.rating, startRoll, entry.variant)
                assertSelectedVariant(distribution.rating, endRoll, entry.variant)
                startRoll += entry.weight
            }
        }
    }

    @Test
    fun probabilityPercentagesUseWeights() {
        expectedReviewReactionDistributions.forEach { distribution: ExpectedReviewReactionDistribution ->
            val totalWeight: Int = distribution.entries.sumOf { entry: ExpectedReviewReactionDistributionEntry ->
                entry.weight
            }
            val expectedPercentages: List<Double> = distribution.entries.map { entry: ExpectedReviewReactionDistributionEntry ->
                entry.weight.toDouble() / totalWeight.toDouble() * 100.0
            }

            assertEquals(
                expectedPercentages,
                reviewReactionVariantDistributionEntries(rating = distribution.rating)
                    .map { entry: ReviewReactionVariantDistributionEntry -> entry.probabilityPercent }
            )
        }
    }

    @Test
    fun appendReactionEventDropsOldestWhenMaximumIsExceeded() {
        val firstEvent = makeTestReactionEvent(
            id = "reaction-1",
            rating = ReviewRating.AGAIN,
            variant = ReviewReactionVariant.AGAIN_SPROUT
        )
        val secondEvent = makeTestReactionEvent(
            id = "reaction-2",
            rating = ReviewRating.HARD,
            variant = ReviewReactionVariant.HARD_MOLE
        )
        val thirdEvent = makeTestReactionEvent(
            id = "reaction-3",
            rating = ReviewRating.GOOD,
            variant = ReviewReactionVariant.GOOD_FROG
        )
        val fourthEvent = makeTestReactionEvent(
            id = "reaction-4",
            rating = ReviewRating.EASY,
            variant = ReviewReactionVariant.EASY_MOTH
        )

        val result = appendReviewReactionEvent(
            events = listOf(firstEvent, secondEvent, thirdEvent),
            event = fourthEvent,
            maximumActiveEvents = 3
        )

        assertEquals(listOf(secondEvent, thirdEvent, fourthEvent), result)
    }

    @Test
    fun readySelectionSkipsEventWhenRatingHasNoReadyVariants() {
        assertNull(
            makeReviewReactionEventForReadyVariants(
                id = "reaction-1",
                rating = ReviewRating.GOOD,
                preferredVariant = ReviewReactionVariant.GOOD_FROG,
                readyVariants = emptySet(),
                replacementRoll = 0
            )
        )
    }

    @Test
    fun readySelectionReplacesUnavailablePreferredVariantWithReadyVariant() {
        val result: ReviewReactionEvent? = makeReviewReactionEventForReadyVariants(
            id = "reaction-1",
            rating = ReviewRating.AGAIN,
            preferredVariant = ReviewReactionVariant.AGAIN_SNAIL,
            readyVariants = setOf(
                ReviewReactionVariant.AGAIN_GHOST,
                ReviewReactionVariant.AGAIN_SPROUT
            ),
            replacementRoll = 25
        )

        assertEquals(
            makeTestReactionEvent(
                id = "reaction-1",
                rating = ReviewRating.AGAIN,
                variant = ReviewReactionVariant.AGAIN_SPROUT
            ),
            result
        )
    }
}

private fun assertSelectedVariant(
    rating: ReviewRating,
    roll: Int,
    expectedVariant: ReviewReactionVariant
) {
    assertEquals(
        expectedVariant,
        selectReviewReactionVariant(rating = rating, roll = roll)
    )
}

private fun makeTestReactionEvent(
    id: String,
    rating: ReviewRating,
    variant: ReviewReactionVariant
): ReviewReactionEvent {
    return ReviewReactionEvent(
        id = id,
        rating = rating,
        variant = variant
    )
}
