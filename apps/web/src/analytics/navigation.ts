import type { MouseEvent } from "react";
import { readCurrentAnalyticsSurface, track } from "./client";
import type { AnalyticsNavigationDestination, AnalyticsNavigationEntryPoint } from "./events";

export function trackNavigationClick(
  event: MouseEvent<HTMLAnchorElement>,
  destination: AnalyticsNavigationDestination,
  entryPoint: AnalyticsNavigationEntryPoint,
): void {
  const link = event.currentTarget;
  if (
    !event.isTrusted
    || event.defaultPrevented
    || event.button !== 0
    || event.metaKey
    || event.ctrlKey
    || event.shiftKey
    || event.altKey
    || (link.target !== "" && link.target !== "_self")
    || link.hasAttribute("download")
    || link.getAttribute("aria-disabled") === "true"
    // NavLink marks the active section even on nested screens such as deck_detail.
    || link.getAttribute("aria-current") === "page"
  ) {
    return;
  }

  const screen = readCurrentAnalyticsSurface();
  if (screen !== null) {
    track({ name: "navigation_selected", screen, destination, entryPoint });
  }
}
