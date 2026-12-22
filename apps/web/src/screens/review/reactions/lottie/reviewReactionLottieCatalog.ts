import againSnailAnimationUrl from "./assets/review_again_snail.json?url";
import againHedgehogAnimationUrl from "./assets/review_again_hedgehog.json?url";
import againGhostAnimationUrl from "./assets/review_again_ghost.json?url";
import againSproutAnimationUrl from "./assets/review_again_sprout.json?url";
import hardDragonAnimationUrl from "./assets/review_hard_dragon.json?url";
import hardCrabAnimationUrl from "./assets/review_hard_crab.json?url";
import hardMoleAnimationUrl from "./assets/review_hard_mole.json?url";
import hardYetiAnimationUrl from "./assets/review_hard_yeti.json?url";
import goodCatAnimationUrl from "./assets/review_good_cat.json?url";
import goodFrogAnimationUrl from "./assets/review_good_frog.json?url";
import goodPenguinAnimationUrl from "./assets/review_good_penguin.json?url";
import goodFoxAnimationUrl from "./assets/review_good_fox.json?url";
import easyAxolotlAnimationUrl from "./assets/review_easy_axolotl.json?url";
import easyJackalopeAnimationUrl from "./assets/review_easy_jackalope.json?url";
import easyMothAnimationUrl from "./assets/review_easy_moth.json?url";
import easyPhoenixAnimationUrl from "./assets/review_easy_phoenix.json?url";
import type { ReviewReactionRenderableVariant } from "../reviewReaction";

export const reviewReactionLottieVariants = [
  "againSnail",
  "againHedgehog",
  "againGhost",
  "againSprout",
  "hardDragon",
  "hardCrab",
  "hardMole",
  "hardYeti",
  "goodCat",
  "goodFrog",
  "goodPenguin",
  "goodFox",
  "easyAxolotl",
  "easyJackalope",
  "easyMoth",
  "easyPhoenix",
] as const;

export type ReviewReactionLottieVariant = (typeof reviewReactionLottieVariants)[number];
export type ReviewReactionLottieAnimationUrlByVariant = Readonly<
  Record<ReviewReactionLottieVariant, string>
>;

const reviewReactionLottieVariantSet: ReadonlySet<ReviewReactionRenderableVariant> = new Set(
  reviewReactionLottieVariants,
);

const reviewReactionLottieAnimationUrlByVariant: ReviewReactionLottieAnimationUrlByVariant = {
  againSnail: againSnailAnimationUrl,
  againHedgehog: againHedgehogAnimationUrl,
  againGhost: againGhostAnimationUrl,
  againSprout: againSproutAnimationUrl,
  hardDragon: hardDragonAnimationUrl,
  hardCrab: hardCrabAnimationUrl,
  hardMole: hardMoleAnimationUrl,
  hardYeti: hardYetiAnimationUrl,
  goodCat: goodCatAnimationUrl,
  goodFrog: goodFrogAnimationUrl,
  goodPenguin: goodPenguinAnimationUrl,
  goodFox: goodFoxAnimationUrl,
  easyAxolotl: easyAxolotlAnimationUrl,
  easyJackalope: easyJackalopeAnimationUrl,
  easyMoth: easyMothAnimationUrl,
  easyPhoenix: easyPhoenixAnimationUrl,
};

export function isReviewReactionLottieVariant(
  variant: ReviewReactionRenderableVariant,
): variant is ReviewReactionLottieVariant {
  return reviewReactionLottieVariantSet.has(variant);
}

export function reviewReactionLottieAnimationUrl(variant: ReviewReactionLottieVariant): string {
  return reviewReactionLottieAnimationUrlByVariant[variant];
}
