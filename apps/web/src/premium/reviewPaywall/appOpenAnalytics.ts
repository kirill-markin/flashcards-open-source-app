import { readAnalyticsSessionOwnerId, track } from "../../analytics/client";
import type { AppOpenFailureReason, AppOpenSkipReason } from "../../analytics/events";
import { paywallContentVersion } from "../stripeIntent";

export type AppOpenBlocker = AppOpenSkipReason | AppOpenFailureReason;

// One opportunity per document, across StrictMode effect replay and session-provider remounts.
let ownerId: string | null = null;
let presentationId: string | undefined;
let eligible = false;
let finished = false;

function ownsLaunch(): boolean {
  return ownerId === null || readAnalyticsSessionOwnerId() === ownerId;
}

export const appOpenAnalytics = {
  bind(userId: string): void {
    ownerId ??= userId;
  },
  requesting(id: string): void {
    presentationId = id;
  },
  granted(id: string): void {
    // A grant can arrive after the first interaction already cancelled this launch.
    if (eligible || !ownsLaunch()) return;
    eligible = true;
    track({ name: "paywall_eligible", contentVersion: paywallContentVersion, presentationId: id });
  },
  finish(reason: AppOpenBlocker): void {
    if (finished) return;
    finished = true;
    if (!ownsLaunch()) return;
    const context = { contentVersion: paywallContentVersion, presentationId };
    if (reason === "state" || reason === "claim" || reason === "price" || reason === "presentation") {
      track({ name: "paywall_failed", ...context, reason });
    } else {
      track({ name: "paywall_skipped", ...context, reason });
    }
  },
  shown(): void {
    finished = true;
  },
};
