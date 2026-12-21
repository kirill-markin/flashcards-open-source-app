import type { AnalyticsEvent, AnalyticsWireEvent } from "./events";

type AnalyticsColdOpen = Readonly<{
  rememberCollectedEvent: (
    event: AnalyticsEvent,
    wireEvent: AnalyticsWireEvent | null,
    confirmedOwnerId: string | null,
  ) => void;
  bindToConfirmedOwner: (userId: string, onDiscardedCount: (count: number) => void) => boolean;
  preserveOnIdentityReset: () => number;
  countDiscardedEventsOnQueueReplacement: (
    userId: string,
    discardedEventCount: number,
    isEventInMemory: (eventId: string) => boolean,
  ) => number;
  takeForOwner: (userId: string) => ReadonlyArray<AnalyticsWireEvent>;
  forget: () => void;
}>;

/**
 * The session layer can confirm an owner after collection and discard the cold open with an earlier
 * account's events. Recovery gives the first confirmed owner the open and any decision made before verification.
 */
export function createAnalyticsColdOpen(): AnalyticsColdOpen {
  let events: Array<{ wire: AnalyticsWireEvent; discarded: boolean }> = [];
  let ownerId: string | null = null;

  function rememberCollectedEvent(
    event: AnalyticsEvent,
    wireEvent: AnalyticsWireEvent | null,
    confirmedOwnerId: string | null,
  ): void {
    if (confirmedOwnerId !== null || wireEvent === null) return;
    if ((event.name === "app_opened" && event.launchType === "cold")
      || ((event.name === "paywall_skipped" || event.name === "paywall_failed") && event.presentationId === undefined)) {
      events.push({ wire: wireEvent, discarded: false });
    }
  }

  function forget(): void {
    events = [];
    ownerId = null;
  }

  function bindToConfirmedOwner(userId: string, onDiscardedCount: (count: number) => void): boolean {
    if (events.length === 0) {
      return false;
    }

    if (ownerId === null) {
      ownerId = userId;
    } else if (ownerId !== userId) {
      const lost = events.filter((event) => event.discarded).length;
      if (lost > 0) onDiscardedCount(lost);

      forget();
      return false;
    }

    return true;
  }

  function preserveOnIdentityReset(): number {
    const kept = events.filter((event) => !event.discarded);
    for (const event of kept) event.discarded = true;
    return kept.length;
  }

  function countDiscardedEventsOnQueueReplacement(
    userId: string,
    discardedEventCount: number,
    isEventInMemory: (eventId: string) => boolean,
  ): number {
    if (ownerId !== userId) return discardedEventCount;
    const replaced = events.filter((event) => !event.discarded && !isEventInMemory(event.wire.eventId));
    for (const event of replaced) event.discarded = true;
    return discardedEventCount - replaced.length;
  }

  function takeForOwner(userId: string): ReadonlyArray<AnalyticsWireEvent> {
    if (ownerId !== userId) return [];
    const recovered = events.filter((event) => event.discarded).map((event) => event.wire);
    forget();
    return recovered;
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
