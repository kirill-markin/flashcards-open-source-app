import { describe, expect, it } from "vitest";
import {
  reviewReactionVariantDistributionEntries,
  reviewReactionVariantProbabilityPercent,
  selectReviewReactionVariant,
  type ReviewReactionRating,
  type ReviewReactionVariant,
} from "./reviewReaction";

type ReviewReactionBoundaryExpectation = Readonly<{
  rating: ReviewReactionRating;
  distribution: ReadonlyArray<ReviewReactionExpectedDistributionEntry>;
}>;

type ReviewReactionExpectedDistributionEntry = Readonly<{
  variant: ReviewReactionVariant;
  weight: number;
}>;

const boundaryExpectations: ReadonlyArray<ReviewReactionBoundaryExpectation> = [
  {
    rating: "again",
    distribution: [
      { variant: "againSnail", weight: 25 },
      { variant: "againHedgehog", weight: 25 },
      { variant: "againGhost", weight: 25 },
      { variant: "againSprout", weight: 25 },
    ],
  },
  {
    rating: "hard",
    distribution: [
      { variant: "hardDragon", weight: 25 },
      { variant: "hardCrab", weight: 25 },
      { variant: "hardMole", weight: 25 },
      { variant: "hardYeti", weight: 25 },
    ],
  },
  {
    rating: "good",
    distribution: [
      { variant: "goodCat", weight: 25 },
      { variant: "goodFrog", weight: 25 },
      { variant: "goodPenguin", weight: 25 },
      { variant: "goodFox", weight: 25 },
    ],
  },
  {
    rating: "easy",
    distribution: [
      { variant: "easyAxolotl", weight: 25 },
      { variant: "easyJackalope", weight: 25 },
      { variant: "easyMoth", weight: 25 },
      { variant: "easyPhoenix", weight: 25 },
    ],
  },
];

describe("selectReviewReactionVariant", () => {
  it("uses the exact review reaction boundary values for every rating", () => {
    for (const expectation of boundaryExpectations) {
      let startRoll = 0;
      for (const entry of expectation.distribution) {
        const endRoll = startRoll + entry.weight - 1;
        expect(selectReviewReactionVariant(expectation.rating, startRoll)).toBe(entry.variant);
        expect(selectReviewReactionVariant(expectation.rating, endRoll)).toBe(entry.variant);
        startRoll += entry.weight;
      }
    }
  });

  it("keeps review reaction weights and probability percentages in sync", () => {
    for (const expectation of boundaryExpectations) {
      const actualEntries = reviewReactionVariantDistributionEntries(expectation.rating);
      const totalWeight = expectation.distribution.reduce(
        (sum, entry) => sum + entry.weight,
        0,
      );

      expect(actualEntries.map((entry) => entry.variant)).toEqual(
        expectation.distribution.map((entry) => entry.variant),
      );
      expect(actualEntries.map((entry) => entry.weight)).toEqual(
        expectation.distribution.map((entry) => entry.weight),
      );
      expect(actualEntries.map((entry) => reviewReactionVariantProbabilityPercent(entry))).toEqual(
        expectation.distribution.map((entry) => entry.weight / totalWeight * 100),
      );
    }
  });
});
