package com.flashcardsopensourceapp.feature.review.reaction

import android.animation.ValueAnimator
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import java.util.UUID
import kotlin.random.Random

internal const val reviewReactionMaximumActiveEvents: Int = 1

private const val reviewReactionReducedMotionDurationMillis: Int = 340

internal enum class ReviewReactionMotionMode {
    STANDARD,
    REDUCED
}

internal enum class ReviewReactionVariant {
    AGAIN_SNAIL,
    AGAIN_HEDGEHOG,
    AGAIN_GHOST,
    AGAIN_SPROUT,
    HARD_DRAGON,
    HARD_CRAB,
    HARD_MOLE,
    HARD_YETI,
    GOOD_CAT,
    GOOD_FROG,
    GOOD_PENGUIN,
    GOOD_FOX,
    EASY_AXOLOTL,
    EASY_JACKALOPE,
    EASY_MOTH,
    EASY_PHOENIX,
    FALLBACK_CROWN_BOUNCE
}

internal val ReviewRating.reviewReactionDebugIdentifier: String
    get() = when (this) {
        ReviewRating.AGAIN -> "again"
        ReviewRating.HARD -> "hard"
        ReviewRating.GOOD -> "good"
        ReviewRating.EASY -> "easy"
    }

internal val ReviewReactionVariant.debugIdentifier: String
    get() = when (this) {
        ReviewReactionVariant.AGAIN_SNAIL -> "againSnail"
        ReviewReactionVariant.AGAIN_HEDGEHOG -> "againHedgehog"
        ReviewReactionVariant.AGAIN_GHOST -> "againGhost"
        ReviewReactionVariant.AGAIN_SPROUT -> "againSprout"
        ReviewReactionVariant.HARD_DRAGON -> "hardDragon"
        ReviewReactionVariant.HARD_CRAB -> "hardCrab"
        ReviewReactionVariant.HARD_MOLE -> "hardMole"
        ReviewReactionVariant.HARD_YETI -> "hardYeti"
        ReviewReactionVariant.GOOD_CAT -> "goodCat"
        ReviewReactionVariant.GOOD_FROG -> "goodFrog"
        ReviewReactionVariant.GOOD_PENGUIN -> "goodPenguin"
        ReviewReactionVariant.GOOD_FOX -> "goodFox"
        ReviewReactionVariant.EASY_AXOLOTL -> "easyAxolotl"
        ReviewReactionVariant.EASY_JACKALOPE -> "easyJackalope"
        ReviewReactionVariant.EASY_MOTH -> "easyMoth"
        ReviewReactionVariant.EASY_PHOENIX -> "easyPhoenix"
        ReviewReactionVariant.FALLBACK_CROWN_BOUNCE -> "fallbackCrownBounce"
    }

internal data class ReviewReactionVariantDistributionEntry(
    val rating: ReviewRating,
    val variant: ReviewReactionVariant,
    val weight: Int
) {
    val id: String
        get() = "${rating.reviewReactionDebugIdentifier}.${variant.debugIdentifier}"

    val probabilityPercent: Double
        get() = weight.toDouble() / reviewReactionVariantTotalWeight(rating = rating).toDouble() * 100.0
}

internal val allReviewReactionVariantDistributionEntries: List<ReviewReactionVariantDistributionEntry> = listOf(
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.AGAIN, variant = ReviewReactionVariant.AGAIN_SNAIL, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.AGAIN, variant = ReviewReactionVariant.AGAIN_HEDGEHOG, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.AGAIN, variant = ReviewReactionVariant.AGAIN_GHOST, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.AGAIN, variant = ReviewReactionVariant.AGAIN_SPROUT, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.HARD, variant = ReviewReactionVariant.HARD_DRAGON, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.HARD, variant = ReviewReactionVariant.HARD_CRAB, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.HARD, variant = ReviewReactionVariant.HARD_MOLE, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.HARD, variant = ReviewReactionVariant.HARD_YETI, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.GOOD, variant = ReviewReactionVariant.GOOD_CAT, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.GOOD, variant = ReviewReactionVariant.GOOD_FROG, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.GOOD, variant = ReviewReactionVariant.GOOD_PENGUIN, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.GOOD, variant = ReviewReactionVariant.GOOD_FOX, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.EASY, variant = ReviewReactionVariant.EASY_AXOLOTL, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.EASY, variant = ReviewReactionVariant.EASY_JACKALOPE, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.EASY, variant = ReviewReactionVariant.EASY_MOTH, weight = 25),
    ReviewReactionVariantDistributionEntry(rating = ReviewRating.EASY, variant = ReviewReactionVariant.EASY_PHOENIX, weight = 25)
)

internal fun reviewReactionVariantDistributionEntries(
    rating: ReviewRating
): List<ReviewReactionVariantDistributionEntry> {
    return allReviewReactionVariantDistributionEntries.filter { entry: ReviewReactionVariantDistributionEntry ->
        entry.rating == rating
    }
}

internal fun reviewReactionVariantTotalWeight(rating: ReviewRating): Int {
    val entries: List<ReviewReactionVariantDistributionEntry> = reviewReactionVariantDistributionEntries(rating = rating)
    require(entries.isNotEmpty()) {
        "Review reaction distribution is missing a rating. rating=${rating.reviewReactionDebugIdentifier}"
    }

    var totalWeight = 0
    entries.forEach { entry: ReviewReactionVariantDistributionEntry ->
        require(entry.weight > 0) {
            "Review reaction weight must be positive. entryId=${entry.id} weight=${entry.weight}"
        }
        totalWeight += entry.weight
    }

    return totalWeight
}

internal data class ReviewReactionEvent(
    val id: String,
    val rating: ReviewRating,
    val variant: ReviewReactionVariant
)

internal fun selectReviewReactionVariant(
    rating: ReviewRating,
    roll: Int
): ReviewReactionVariant {
    val entries: List<ReviewReactionVariantDistributionEntry> = reviewReactionVariantDistributionEntries(rating = rating)
    val totalWeight: Int = reviewReactionVariantTotalWeight(rating = rating)
    require(roll in 0 until totalWeight) {
        "Review reaction roll must be in 0 until $totalWeight, received $roll."
    }

    var cumulativeWeight = 0
    for (entry in entries) {
        cumulativeWeight += entry.weight
        if (roll < cumulativeWeight) {
            return entry.variant
        }
    }

    error(
        "Review reaction distribution is missing a variant. " +
            "rating=${rating.reviewReactionDebugIdentifier} roll=$roll"
    )
}

internal fun selectReadyReviewReactionVariant(
    rating: ReviewRating,
    preferredVariant: ReviewReactionVariant,
    readyVariants: Set<ReviewReactionVariant>,
    replacementRoll: Int
): ReviewReactionVariant? {
    val readyEntries: List<ReviewReactionVariantDistributionEntry> =
        reviewReactionReadyDistributionEntries(
            rating = rating,
            readyVariants = readyVariants
        )
    val hasReadyPreferredVariant: Boolean = readyEntries.any { entry: ReviewReactionVariantDistributionEntry ->
        entry.variant == preferredVariant
    }
    if (hasReadyPreferredVariant) {
        return preferredVariant
    }

    if (readyEntries.isEmpty()) {
        return null
    }

    val totalReadyWeight: Int = readyEntries.sumOf { entry: ReviewReactionVariantDistributionEntry ->
        entry.weight
    }
    require(replacementRoll in 0 until totalReadyWeight) {
        "Review reaction replacement roll must be in 0 until $totalReadyWeight, received $replacementRoll."
    }

    var cumulativeWeight = 0
    for (entry in readyEntries) {
        cumulativeWeight += entry.weight
        if (replacementRoll < cumulativeWeight) {
            return entry.variant
        }
    }

    error(
        "Ready review reaction distribution is missing a variant. " +
            "rating=${rating.reviewReactionDebugIdentifier} replacementRoll=$replacementRoll"
    )
}

private fun reviewReactionReadyDistributionEntries(
    rating: ReviewRating,
    readyVariants: Set<ReviewReactionVariant>
): List<ReviewReactionVariantDistributionEntry> {
    return reviewReactionVariantDistributionEntries(rating = rating)
        .filter { entry: ReviewReactionVariantDistributionEntry ->
            entry.variant in readyVariants
        }
}

internal fun makeReviewReactionEventForReadyVariants(
    id: String,
    rating: ReviewRating,
    preferredVariant: ReviewReactionVariant,
    readyVariants: Set<ReviewReactionVariant>,
    replacementRoll: Int
): ReviewReactionEvent? {
    val variant: ReviewReactionVariant = selectReadyReviewReactionVariant(
        rating = rating,
        preferredVariant = preferredVariant,
        readyVariants = readyVariants,
        replacementRoll = replacementRoll
    ) ?: return null

    return ReviewReactionEvent(
        id = id,
        rating = rating,
        variant = variant
    )
}

internal fun appendReviewReactionEvent(
    events: List<ReviewReactionEvent>,
    event: ReviewReactionEvent,
    maximumActiveEvents: Int
): List<ReviewReactionEvent> {
    require(maximumActiveEvents > 0) {
        "Review reactions require at least one active event slot."
    }

    val nextEvents: List<ReviewReactionEvent> = events + event
    if (nextEvents.size <= maximumActiveEvents) {
        return nextEvents
    }

    return nextEvents.takeLast(n = maximumActiveEvents)
}

internal enum class ReviewReactionSlotPhase {
    PREPARED,
    PLAYING,
    SPENT
}

/**
 * A mounted reaction. The Review screen keeps one prepared slot per rating, already drawn hidden, so
 * a rating never builds a Lottie layer tree in the next card's frame. A spent slot stays mounted and
 * hidden until it is replaced, so the frame that hides a reaction never disposes it.
 */
internal data class ReviewReactionSlot(
    val event: ReviewReactionEvent,
    val phase: ReviewReactionSlotPhase
)

/**
 * The one rating to build next, or null. Builds run one per frame. A spent slot is rebuilt only when
 * [isSpentSlotRebuildAllowed], so the frame after a touch-down stop never builds before the click.
 */
internal fun reviewReactionRatingToPrepare(
    slots: List<ReviewReactionSlot>,
    isSpentSlotRebuildAllowed: Boolean,
    configurationStore: ReviewReactionLottieConfigurationStore
): ReviewRating? {
    // Building while a reaction plays would compete with it and with the next card's frame.
    if (slots.any { slot: ReviewReactionSlot -> slot.phase == ReviewReactionSlotPhase.PLAYING }) {
        return null
    }

    return ReviewRating.entries.firstOrNull { rating: ReviewRating ->
        when (slots.firstOrNull { slot: ReviewReactionSlot -> slot.event.rating == rating }?.phase) {
            ReviewReactionSlotPhase.PREPARED,
            ReviewReactionSlotPhase.PLAYING -> false
            ReviewReactionSlotPhase.SPENT -> isSpentSlotRebuildAllowed
            // Waiting for every variant keeps the first pick on the full weighted distribution.
            null -> reviewReactionHasPendingVariants(rating = rating, configurationStore = configurationStore).not()
                && reviewReactionReadyVariants(rating = rating, configurationStore = configurationStore).isNotEmpty()
        }
    }
}

internal fun prepareReviewReactionSlot(
    slots: List<ReviewReactionSlot>,
    rating: ReviewRating,
    configurationStore: ReviewReactionLottieConfigurationStore
): List<ReviewReactionSlot> {
    val keptSlots: List<ReviewReactionSlot> = slots.filter { slot: ReviewReactionSlot ->
        slot.event.rating != rating
    }
    val event: ReviewReactionEvent = makeRandomReadyReviewReactionEvent(
        rating = rating,
        configurationStore = configurationStore
    ) ?: return keptSlots
    return keptSlots + ReviewReactionSlot(event = event, phase = ReviewReactionSlotPhase.PREPARED)
}

/**
 * Plays [event], a fresh variant built for a rating whose prepared slot was already consumed: a slot
 * plays at most once. Call it in a frame after the next card is on screen, never in the card's frame.
 */
internal fun playRequestedReviewReactionSlot(
    slots: List<ReviewReactionSlot>,
    event: ReviewReactionEvent
): List<ReviewReactionSlot> {
    return stopReviewReactionSlots(slots = slots).filter { slot: ReviewReactionSlot ->
        slot.event.rating != event.rating
    } + ReviewReactionSlot(event = event, phase = ReviewReactionSlotPhase.PLAYING)
}

/** Returns null when the rating has no prepared reaction. */
internal fun playPreparedReviewReactionSlot(
    slots: List<ReviewReactionSlot>,
    rating: ReviewRating
): List<ReviewReactionSlot>? {
    val preparedSlot: ReviewReactionSlot = slots.firstOrNull { slot: ReviewReactionSlot ->
        slot.event.rating == rating && slot.phase == ReviewReactionSlotPhase.PREPARED
    } ?: return null

    return stopReviewReactionSlots(slots = slots).map { slot: ReviewReactionSlot ->
        if (slot.event.id == preparedSlot.event.id) {
            slot.copy(phase = ReviewReactionSlotPhase.PLAYING)
        } else {
            slot
        }
    }
}

internal fun stopReviewReactionSlots(slots: List<ReviewReactionSlot>): List<ReviewReactionSlot> {
    return slots.map { slot: ReviewReactionSlot ->
        if (slot.phase == ReviewReactionSlotPhase.PLAYING) {
            slot.copy(phase = ReviewReactionSlotPhase.SPENT)
        } else {
            slot
        }
    }
}

internal fun finishReviewReactionSlot(
    slots: List<ReviewReactionSlot>,
    eventId: String
): List<ReviewReactionSlot> {
    return slots.map { slot: ReviewReactionSlot ->
        if (slot.event.id == eventId) {
            slot.copy(phase = ReviewReactionSlotPhase.SPENT)
        } else {
            slot
        }
    }
}

internal fun reviewReactionMotionModeFromAnimatorSettings(): ReviewReactionMotionMode {
    return if (ValueAnimator.areAnimatorsEnabled()) {
        ReviewReactionMotionMode.STANDARD
    } else {
        ReviewReactionMotionMode.REDUCED
    }
}

internal fun makeRandomReadyReviewReactionEvent(
    rating: ReviewRating,
    configurationStore: ReviewReactionLottieConfigurationStore
): ReviewReactionEvent? {
    val totalWeight: Int = reviewReactionVariantTotalWeight(rating = rating)
    val preferredRoll: Int = Random.nextInt(from = 0, until = totalWeight)
    val preferredVariant: ReviewReactionVariant = selectReviewReactionVariant(
        rating = rating,
        roll = preferredRoll
    )
    val readyVariants: Set<ReviewReactionVariant> = reviewReactionReadyVariants(
        rating = rating,
        configurationStore = configurationStore
    )
    val readyEntries: List<ReviewReactionVariantDistributionEntry> =
        reviewReactionReadyDistributionEntries(
            rating = rating,
            readyVariants = readyVariants
        )
    if (readyEntries.isEmpty()) {
        return null
    }

    val isPreferredVariantReady: Boolean = readyEntries.any { entry: ReviewReactionVariantDistributionEntry ->
        entry.variant == preferredVariant
    }
    val replacementRoll: Int = if (isPreferredVariantReady) {
        0
    } else {
        val totalReadyWeight: Int = readyEntries.sumOf { entry: ReviewReactionVariantDistributionEntry ->
            entry.weight
        }
        Random.nextInt(from = 0, until = totalReadyWeight)
    }

    return makeReviewReactionEventForReadyVariants(
        id = UUID.randomUUID().toString(),
        rating = rating,
        preferredVariant = preferredVariant,
        readyVariants = readyVariants,
        replacementRoll = replacementRoll
    )
}

internal fun reviewReactionAnimationDurationMillis(
    variant: ReviewReactionVariant,
    motionMode: ReviewReactionMotionMode
): Int {
    if (motionMode == ReviewReactionMotionMode.REDUCED) {
        return reviewReactionReducedMotionDurationMillis
    }

    return when (variant) {
        ReviewReactionVariant.FALLBACK_CROWN_BOUNCE -> 1_650
        ReviewReactionVariant.AGAIN_SNAIL,
        ReviewReactionVariant.AGAIN_GHOST,
        ReviewReactionVariant.AGAIN_SPROUT,
        ReviewReactionVariant.HARD_DRAGON,
        ReviewReactionVariant.HARD_CRAB,
        ReviewReactionVariant.HARD_YETI,
        ReviewReactionVariant.GOOD_CAT,
        ReviewReactionVariant.GOOD_FROG,
        ReviewReactionVariant.GOOD_PENGUIN,
        ReviewReactionVariant.EASY_AXOLOTL,
        ReviewReactionVariant.EASY_MOTH,
        ReviewReactionVariant.EASY_PHOENIX -> 2_000
        ReviewReactionVariant.HARD_MOLE,
        ReviewReactionVariant.GOOD_FOX,
        ReviewReactionVariant.EASY_JACKALOPE -> 2_200
        ReviewReactionVariant.AGAIN_HEDGEHOG -> 2_400
    }
}
