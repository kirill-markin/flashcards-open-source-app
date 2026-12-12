import type { DatabaseExecutor } from "../../database";
import { listReadyImageAssetIdsInExecutor } from "../../mediaAssets/persistence/rows";
import { HttpError } from "../../shared/errors";
import type { HotChangeWriteLock } from "../../sync/replication/changes";
import {
  extractMarkdownImageDestinationUrls,
  parseManagedMediaLifecycleReference,
} from "../../workspacePackages/markdownMedia";
import { androidInlineMathMarker, extractAndroidImageOccurrences } from "./androidSqlImageMarkdown";
import { extractIosManagedImageUrls } from "./iosSqlImageMarkdown";
import { extractWebManagedImageUrls } from "./webSqlImageMarkdown";

type CardText = Readonly<{ frontText: string; backText: string }>;
const cardTextSides = ["frontText", "backText"] as const;
const canonicalAssetId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const maximumImageMarkdownLength = 100_000;
type ExtractImageUrls = (markdown: string) => Iterable<string>;

function assertImageMarkdownLength(markdown: string): void {
  if (markdown.length > maximumImageMarkdownLength) {
    throw new HttpError(
      400,
      `Managed image Markdown exceeds ${maximumImageMarkdownLength} characters on one card side. Split the content across cards and retry.`,
      "MARKDOWN_COMPLEXITY_LIMIT_EXCEEDED",
    );
  }
}

function canContainManagedImage(markdown: string): boolean {
  return markdown.includes("![") && /fcasset[:\\]|&/i.test(markdown);
}

function addImageCounts(
  counts: Map<string, number>,
  markdown: string,
  extractUrls: ExtractImageUrls,
  increment: number,
): void {
  if (canContainManagedImage(markdown)) {
    assertImageMarkdownLength(markdown);
    for (const url of extractUrls(markdown)) {
      counts.set(url, (counts.get(url) ?? 0) + increment);
    }
  }
}

function addAndroidImageCounts(
  counts: Map<string, Map<string | null, number>>,
  markdown: string,
  increment: number,
): void {
  const source = markdown.replaceAll(androidInlineMathMarker, "");
  if (!canContainManagedImage(source)) {
    return;
  }
  assertImageMarkdownLength(markdown);
  for (const { url, galleryContext } of extractAndroidImageOccurrences(source)) {
    const occurrences = counts.get(url) ?? new Map<string | null, number>();
    occurrences.set(galleryContext, (occurrences.get(galleryContext) ?? 0) + increment);
    counts.set(url, occurrences);
  }
}

function getAddedManagedImageDestinations(before: CardText | null, after: CardText): ReadonlySet<string> {
  const changedSides = cardTextSides.filter((side) => (before?.[side] ?? "") !== after[side]);
  const added = new Set<string>();
  // Credits stay within one renderer's visible occurrences.
  for (const extractUrls of [extractWebManagedImageUrls, extractIosManagedImageUrls]) {
    const increases = new Map<string, number>();
    for (const side of changedSides) {
      addImageCounts(increases, after[side], extractUrls, 1);
    }
    if (increases.size === 0) {
      continue;
    }
    for (const side of changedSides) {
      addImageCounts(increases, before?.[side] ?? "", extractUrls, -1);
    }
    for (const [url, increase] of increases) {
      if (increase > 0) {
        added.add(url);
      }
    }
  }

  const androidIncreases = new Map<string, Map<string | null, number>>();
  for (const side of changedSides) {
    addAndroidImageCounts(androidIncreases, after[side], 1);
  }
  if (androidIncreases.size === 0) {
    return added;
  }
  for (const side of changedSides) {
    addAndroidImageCounts(androidIncreases, before?.[side] ?? "", -1);
  }
  for (const [url, occurrences] of androidIncreases) {
    let increase = occurrences.get(null) ?? 0;
    for (const [galleryContext, count] of occurrences) {
      // A potentially suppressed match only offsets an occurrence with the same gallery conditions.
      if (galleryContext !== null && count > 0) {
        increase += count;
      }
    }
    if (increase > 0) {
      added.add(url);
    }
  }
  return added;
}

function countPendingImageMarkers(markdown: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const url of extractMarkdownImageDestinationUrls(markdown)) {
    const reference = parseManagedMediaLifecycleReference(url);
    if (reference?.state === "pending" && canonicalAssetId.test(reference.mediaAssetId)) {
      counts.set(url, (counts.get(url) ?? 0) + 1);
    }
  }
  return counts;
}

function assertPendingImageMarkersPreserved(before: CardText, after: CardText): void {
  for (const side of cardTextSides) {
    if (before[side] === after[side] || !before[side].includes("?state=pending")) {
      continue;
    }
    const beforeCounts = countPendingImageMarkers(before[side]);
    if (beforeCounts.size === 0) {
      continue;
    }
    const afterCounts = countPendingImageMarkers(after[side]);
    for (const [url, count] of beforeCounts) {
      if (count === 1 && afterCounts.get(url) !== 1) {
        throw new HttpError(
          409,
          `Generated image ${url} must keep exactly one inline marker in ${side === "frontText" ? "front_text" : "back_text"}. Wait for generation to settle, then re-read the card with sql_query and retry.`,
          "CARD_PENDING_IMAGE_CONFLICT",
        );
      }
    }
  }
}

export async function assertSqlCardImagesInExecutor(
  executor: DatabaseExecutor,
  { workspaceId }: HotChangeWriteLock,
  before: CardText | null,
  after: CardText,
  expectedVersion: string | null,
): Promise<void> {
  if (before !== null) {
    assertPendingImageMarkersPreserved(before, after);
  }
  const added = getAddedManagedImageDestinations(before, after);
  if (added.size === 0) {
    return;
  }
  if (before !== null && expectedVersion === null) {
    throw new HttpError(
      400,
      "Read the card with sql_query, then add managed images using WHERE card_id = '<card_id>' AND card_version = '<card_version>'.",
      "CARD_VERSION_REQUIRED",
    );
  }

  const mediaAssetIds = [...added].map((url) => {
    const reference = parseManagedMediaLifecycleReference(url);
    if (reference?.state !== "ready" || !canonicalAssetId.test(reference.mediaAssetId)) {
      throw new HttpError(
        400,
        `Managed image destination ${url} must use fcasset:<mediaAssetId> for a ready image in this workspace.`,
        "CARD_IMAGE_NOT_READY",
      );
    }
    return reference.mediaAssetId;
  });

  const readyIds = await listReadyImageAssetIdsInExecutor(executor, workspaceId, mediaAssetIds);
  const missingId = mediaAssetIds.find((id) => !readyIds.has(id));
  if (missingId !== undefined) {
    throw new HttpError(
      400,
      `Managed image fcasset:${missingId} is unavailable in this workspace. Use a ready image from the same workspace.`,
      "CARD_IMAGE_NOT_READY",
    );
  }
}
