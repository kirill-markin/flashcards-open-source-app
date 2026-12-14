import type { AnalyticsEvent, AnalyticsWireEvent } from "./events";

type AnalyticsColdOpen = Readonly<{
  rememberCollectedEvent: (
    event: AnalyticsEvent,
    wireEvent: AnalyticsWireEvent | null,
    confirmedOwnerId: string | null,
  ) => void;
  bindToConfirmedOwner: (userId: string, onDiscardedCount: (count: number) => void) => boolean;
  preserveOnIdentityReset: () => 0 | 1;
  countDiscardedEventsOnQueueReplacement: (
    userId: string,
    discardedEventCount: number,
    isEventInMemory: (eventId: string) => boolean,
  ) => number;
  takeForOwner: (userId: string) => AnalyticsWireEvent | null;
  forget: () => void;
}>;

/**
 * The session layer can confirm an owner after collection and discard the cold open with an earlier
 * account's events. Recovery gives the first confirmed owner an `app_opened` for this load.
 */
export function createAnalyticsColdOpen(): AnalyticsColdOpen {
  let unadoptedEvent: AnalyticsWireEvent | null = null;
  let isDiscarded = false;
  let ownerId: string | null = null;

  function rememberCollectedEvent(
    event: AnalyticsEvent,
    wireEvent: AnalyticsWireEvent | null,
    confirmedOwnerId: string | null,
  ): void {
    if (event.name === "app_opened" && event.launchType === "cold" && confirmedOwnerId === null) {
      unadoptedEvent = wireEvent;
    }
  }

  function forget(): void {
    unadoptedEvent = null;
    isDiscarded = false;
    ownerId = null;
  }

  function bindToConfirmedOwner(userId: string, onDiscardedCount: (count: number) => void): boolean {
    if (unadoptedEvent === null) {
      return false;
    }

    if (ownerId === null) {
      ownerId = userId;
    } else if (ownerId !== userId) {
      // Earlier discards excluded the open from their loss counts while it could still be recovered.
      if (isDiscarded) {
        onDiscardedCount(1);
      }

      forget();
      return false;
    }

    return true;
  }

  function preserveOnIdentityReset(): 0 | 1 {
    const excludedDiscardCount = unadoptedEvent !== null && isDiscarded === false ? 1 : 0;
    isDiscarded = unadoptedEvent !== null;
    return excludedDiscardCount;
  }

  function countDiscardedEventsOnQueueReplacement(
    userId: string,
    discardedEventCount: number,
    isEventInMemory: (eventId: string) => boolean,
  ): number {
    // An open that left memory is treated as part of the queue that was replaced.
    if (
      ownerId === userId
      && unadoptedEvent !== null
      && isDiscarded === false
      && isEventInMemory(unadoptedEvent.eventId) === false
    ) {
      isDiscarded = true;
      return discardedEventCount - 1;
    }

    return discardedEventCount;
  }

  function takeForOwner(userId: string): AnalyticsWireEvent | null {
    if (ownerId !== userId) {
      return null;
    }

    const eventToRecover = isDiscarded ? unadoptedEvent : null;
    forget();
    return eventToRecover;
  }

  return {
    rememberCollectedEvent,
    bindToConfirmedOwner,
    preserveOnIdentityReset,
    countDiscardedEventsOnQueueReplacement,
    takeForOwner,
    forget,
  };
}
