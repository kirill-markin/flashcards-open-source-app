import type { RefCallback } from "react";

/**
 * Publishes every section's height plus the gap below it as `--progress-section-row-span`, the
 * number of 1px rows the section takes in the multi-column `.progress-layout`.
 */
export const packProgressSections: RefCallback<HTMLDivElement> = (layout) => {
  // ResizeObserver is absent in jsdom, which has no layout to measure either.
  if (layout === null || typeof ResizeObserver === "undefined") {
    return;
  }

  const publishRowSpan = (section: Element): void => {
    const gap = Number.parseFloat(getComputedStyle(layout).columnGap);
    const rowSpan = Math.ceil(section.getBoundingClientRect().height + gap);
    (section as HTMLElement).style.setProperty("--progress-section-row-span", String(rowSpan));
  };
  const resizeObserver = new ResizeObserver((entries) => {
    entries.forEach((entry) => publishRowSpan(entry.target));
  });
  const observeSection = (section: Element): void => {
    publishRowSpan(section);
    resizeObserver.observe(section, { box: "border-box" });
  };
  // Some sections mount only once their own data has loaded.
  const sectionListObserver = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => observeSection(node as Element));
      mutation.removedNodes.forEach((node) => resizeObserver.unobserve(node as Element));
    });
  });

  [...layout.children].forEach(observeSection);
  sectionListObserver.observe(layout, { childList: true });

  return () => {
    sectionListObserver.disconnect();
    resizeObserver.disconnect();
  };
};
