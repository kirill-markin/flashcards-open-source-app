import { useEffect, useRef, type CSSProperties, type ReactElement } from "react";
import type { AnimationItem } from "lottie-web";
import { useAppErrorDialog } from "../../../appError/AppErrorContext";
import {
  matchesReducedReviewReactionMotion,
  reviewReactionAnimationDurationMillis,
  type ReviewReactionEvent,
  type ReviewReactionRenderableVariant,
} from "./reviewReaction";
import {
  isReviewReactionLottieVariant,
  mountReservedReviewReactionLottieRender,
  reviewReactionLottieFallbackVariant,
  unmountReservedReviewReactionLottieRender,
  type ReviewReactionLottieVariant,
} from "./lottie/reviewReactionLottie";

type ReviewRatingReactionLayerProps = Readonly<{
  dismissedEvents: ReadonlyArray<ReviewReactionEvent>;
  events: ReadonlyArray<ReviewReactionEvent>;
  onReactionEventFallback: (eventId: string) => void;
}>;

type ReviewReactionStyle = CSSProperties & Readonly<{
  "--review-reaction-duration": string;
}>;

const reviewReactionLottieReducedMotionProgress: number = 0.55;

type ReviewReactionLottieFailurePhase = "render" | "playback";

function makeReviewReactionStyle(event: ReviewReactionEvent): ReviewReactionStyle {
  return {
    "--review-reaction-duration": `${reviewReactionAnimationDurationMillis(event.variant)}ms`,
  };
}

function makeScallopedSealPoints(
  centerX: number,
  centerY: number,
  radius: number,
  teeth: number,
  inset: number,
): string {
  const pointCount = Math.max(teeth * 2, 8);
  const points: Array<string> = [];

  for (let index = 0; index < pointCount; index += 1) {
    const pointRadius = index % 2 === 0 ? radius : radius * (1 - inset);
    const angle = (Math.PI * 2 * index) / pointCount;
    points.push(`${centerX + Math.cos(angle) * pointRadius},${centerY + Math.sin(angle) * pointRadius}`);
  }

  return points.join(" ");
}

function makeSparklePoints(
  centerX: number,
  centerY: number,
  radius: number,
  rotation: number,
): string {
  const points: Array<string> = [];

  for (let index = 0; index < 8; index += 1) {
    const pointRadius = index % 2 === 0 ? radius : radius * 0.34;
    const angle = rotation + (Math.PI * index) / 4;
    points.push(`${centerX + Math.cos(angle) * pointRadius},${centerY + Math.sin(angle) * pointRadius}`);
  }

  return points.join(" ");
}

function EasyCrownBounceReaction(): ReactElement {
  return (
    <g className="review-reaction-crown-mark">
      <path className="review-reaction-yellow-fill" d="M27 69 L31 34 L43 54 L50 29 L57 54 L69 34 L73 69 Z" />
      <path className="review-reaction-orange-stroke" d="M27 69 L31 34 L43 54 L50 29 L57 54 L69 34 L73 69 Z" strokeWidth="3" />
      <rect className="review-reaction-orange-fill" x="25" y="65" width="50" height="11" rx="4" />
      <circle className="review-reaction-pink-fill" cx="31" cy="34" r="4" />
      <circle className="review-reaction-blue-fill" cx="50" cy="29" r="4" />
      <circle className="review-reaction-green-fill" cx="69" cy="34" r="4" />
      <polygon className="review-reaction-sparkle-fill" points={makeSparklePoints(78, 33, 5, 0.2)} />
    </g>
  );
}

function reportReviewReactionLottieFailure(
  error: unknown,
  phase: ReviewReactionLottieFailurePhase,
  variant: ReviewReactionLottieVariant | null,
): void {
  console.warn("Review reaction Lottie render failed.", {
    error,
    phase,
    variant,
  });
}

type ReviewReactionLottieAnimationProps = Readonly<{
  eventId: string;
  onReactionEventFallback: (eventId: string) => void;
  variant: ReviewReactionLottieVariant;
}>;

function ReviewReactionLottieAnimation(props: ReviewReactionLottieAnimationProps): ReactElement {
  const { eventId, onReactionEventFallback, variant } = props;
  const { indexedDbOpenRecoveryState } = useAppErrorDialog();
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (indexedDbOpenRecoveryState.hasFailed()) {
      return;
    }

    const mountedContainer = containerRef.current;
    if (mountedContainer === null) {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }
      reportReviewReactionLottieFailure(
        new Error("Review reaction Lottie container was not mounted."),
        "render",
        variant,
      );
      onReactionEventFallback(eventId);
      return;
    }

    let animationItem: AnimationItem;
    try {
      animationItem = mountReservedReviewReactionLottieRender(eventId, variant, mountedContainer).animationItem;
    } catch (error: unknown) {
      if (indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }
      reportReviewReactionLottieFailure(error, "render", variant);
      onReactionEventFallback(eventId);
      return;
    }

    let hasReportedFailure = false;
    const handlePlaybackFailure = (error: unknown): void => {
      if (hasReportedFailure || indexedDbOpenRecoveryState.hasFailed()) {
        return;
      }

      hasReportedFailure = true;
      reportReviewReactionLottieFailure(error, "playback", variant);
      onReactionEventFallback(eventId);
    };
    const removeErrorListener = animationItem.addEventListener("error", () => {
      handlePlaybackFailure(new Error(`Review reaction Lottie playback emitted error for variant ${variant}.`));
    });
    const removeDataFailedListener = animationItem.addEventListener("data_failed", () => {
      handlePlaybackFailure(new Error(`Review reaction Lottie playback emitted data_failed for variant ${variant}.`));
    });

    try {
      if (matchesReducedReviewReactionMotion()) {
        animationItem.goToAndStop(
          animationItem.totalFrames * reviewReactionLottieReducedMotionProgress,
          true,
        );
      } else {
        animationItem.goToAndStop(0, true);
        if (!hasReportedFailure) {
          animationItem.play();
        }
      }
    } catch (error: unknown) {
      handlePlaybackFailure(error);
    }

    return () => {
      removeErrorListener();
      removeDataFailedListener();
      unmountReservedReviewReactionLottieRender(eventId);
    };
  }, [eventId, indexedDbOpenRecoveryState, onReactionEventFallback, variant]);

  return (
    <div ref={containerRef} className="review-reaction-lottie-mark" />
  );
}

function renderReviewReactionVariant(variant: ReviewReactionRenderableVariant): ReactElement {
  switch (variant) {
    case "againSnail":
    case "againHedgehog":
    case "againGhost":
    case "againSprout":
    case "hardDragon":
    case "hardCrab":
    case "hardMole":
    case "hardYeti":
    case "goodCat":
    case "goodFrog":
    case "goodPenguin":
    case "goodFox":
    case "easyAxolotl":
    case "easyJackalope":
    case "easyMoth":
    case "easyPhoenix":
      return renderReviewReactionVariant(reviewReactionLottieFallbackVariant);
    case "fallbackCrownBounce":
      return <EasyCrownBounceReaction />;
  }
}

function renderReviewReactionArt(
  event: ReviewReactionEvent,
  onReactionEventFallback: (eventId: string) => void,
): ReactElement {
  const { variant } = event;

  if (isReviewReactionLottieVariant(variant)) {
    return (
      <div className="review-rating-reaction-art review-rating-reaction-lottie-art">
        <ReviewReactionLottieAnimation
          eventId={event.id}
          onReactionEventFallback={onReactionEventFallback}
          variant={variant}
        />
      </div>
    );
  }

  const artClassName = variant === reviewReactionLottieFallbackVariant
    ? "review-rating-reaction-art review-rating-reaction-crown-fallback-art"
    : "review-rating-reaction-art";

  return (
    <svg className={artClassName} viewBox="0 0 100 100" focusable="false">
      {renderReviewReactionVariant(variant)}
    </svg>
  );
}

function renderReviewReactionEvent(
  event: ReviewReactionEvent,
  isDismissed: boolean,
  onReactionEventFallback: (eventId: string) => void,
): ReactElement {
  return (
    <div
      key={event.id}
      className={`review-rating-reaction-event review-rating-reaction-${event.variant}`}
      data-review-reaction-rating={event.rating}
      data-review-reaction-variant={event.variant}
      data-testid="review-rating-reaction-event"
      hidden={isDismissed}
      style={makeReviewReactionStyle(event)}
    >
      {renderReviewReactionArt(event, onReactionEventFallback)}
    </div>
  );
}

export function ReviewRatingReactionLayer(props: ReviewRatingReactionLayerProps): ReactElement {
  const { dismissedEvents, events, onReactionEventFallback } = props;

  // One keyed list, so a dismissed event stays mounted (hidden) until its teardown after the next paint.
  return (
    <div className="review-rating-reaction-layer" aria-hidden="true" data-testid="review-rating-reaction-layer">
      {[
        ...dismissedEvents.map((event) => renderReviewReactionEvent(event, true, onReactionEventFallback)),
        ...events.map((event) => renderReviewReactionEvent(event, false, onReactionEventFallback)),
      ]}
    </div>
  );
}
