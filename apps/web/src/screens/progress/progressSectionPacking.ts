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

  const publishRowSpans = (measurements: ReadonlyArray<{ section: Element; height: number }>): void => {
    const gap = Number.parseFloat(getComputedStyle(layout).columnGap);
    for (const { section, height } of measurements) {
      const rowSpan = Math.ceil(height + gap);
      (section as HTMLElement).style.setProperty("--progress-section-row-span", String(rowSpan));
    }
  };
  const resizeObserver = new ResizeObserver((entries) => {
    publishRowSpans(entries.map((entry) => ({
      section: entry.target,
      height: entry.borderBoxSize[0].blockSize,
    })));
  });
  const observeSections = (sections: ReadonlyArray<Element>): void => {
    publishRowSpans(sections.map((section) => ({ section, height: section.getBoundingClientRect().height })));
    sections.forEach((section) => resizeObserver.observe(section, { box: "border-box" }));
  };
  // Some sections mount only once their own data has loaded.
  const sectionListObserver = new MutationObserver((mutations) => {
    const addedSections: Element[] = [];
    mutations.forEach((mutation) => {
      mutation.removedNodes.forEach((node) => {
        if (node instanceof Element) resizeObserver.unobserve(node);
      });
      mutation.addedNodes.forEach((node) => {
        if (node instanceof Element && node.parentElement === layout) addedSections.push(node);
      });
    });
    if (addedSections.length > 0) observeSections(addedSections);
  });

  observeSections([...layout.children]);
  sectionListObserver.observe(layout, { childList: true });

  return () => {
    sectionListObserver.disconnect();
    resizeObserver.disconnect();
  };
};
