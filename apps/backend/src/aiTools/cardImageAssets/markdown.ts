import {
  appendManagedImageToCardText,
  buildManagedImageMarkdownReference,
} from "../../cards/managedMedia";
import {
  hasValidGeneratedImageAltTextCharactersAndLength,
  maximumGeneratedImageAltTextCodePoints,
} from "../../chat/cardImages/contract";
import { expectUuidString } from "../../server/requestParsing";
import { HttpError } from "../../shared/errors";
import { iterateMarkdownActiveDestinations } from "../../shared/markdown";
import {
  extractMarkdownLinkDestinationUrls,
  parseManagedMediaLifecycleReference,
  type ManagedMediaLifecycleState,
} from "../../workspacePackages/markdownMedia";

/**
 * Card-side Markdown edits for managed images an agent attaches, lists and detaches.
 *
 * Everything here is a pure function of one card side's text. A reference is always the canonical
 * `![alt](fcasset:<mediaAssetId>)` node (docs/review-markdown-rendering.md#managed-media), built by
 * the same builder the generated-image path uses, and an edit only ever splices one node: every
 * other byte of the side, fenced and inline code and LaTeX included, is carried over untouched.
 * What counts as an image is decided by the shared Markdown scanner alone, so this module agrees
 * with sync, export and the snapshot merge about which references are live.
 */

/** One managed image reference on a card side, in the order a reader meets them. */
export type ManagedImageOccurrence = Readonly<{
  /** 1-based index among the managed image references of this side, in source order. */
  position: number;
  /** Lowercased, which is how every server-written reference spells it. */
  mediaAssetId: string;
  /** The lifecycle state the reference itself carries; see `?state=` in the rendering contract. */
  state: ManagedMediaLifecycleState;
  /** The label exactly as the side holds it, between `![` and `]`. */
  altText: string;
  destination: string;
  /** The whole `![alt](destination)` node exactly as the side holds it. */
  source: string;
  startIndex: number;
  endIndex: number;
  /** Inside another managed image's label, or holding one in its own: listed, never edited. */
  nested: boolean;
}>;

/**
 * Where an attached image goes.
 *
 * `append` is the canonical server placement: a trailing block, or the same line as an image that
 * already ends the side, which clients render as a gallery
 * (docs/review-markdown-rendering.md#image-galleries). `prepend` is always a leading block of its
 * own and never forms a gallery. `replace` swaps exactly one existing reference in place.
 */
export type ManagedImagePlacement =
  | Readonly<{ mode: "append" }>
  | Readonly<{ mode: "prepend" }>
  | Readonly<{ mode: "replace"; position: number; expectedMediaAssetId: string }>;

export type AttachManagedImageToCardTextInput = Readonly<{
  mediaAssetId: string;
  altText: string;
  placement: ManagedImagePlacement;
}>;

export type AttachManagedImageToCardTextResult = Readonly<{
  text: string;
  /** False when the side already showed exactly what was asked for, and `text` is the input. */
  applied: boolean;
  /** Where the image is on the side after the call. */
  position: number;
}>;

export type RemoveManagedImageFromCardTextInput = Readonly<{
  position: number;
  expectedMediaAssetId: string;
}>;

export type RemoveManagedImageFromCardTextResult = Readonly<{
  text: string;
  removed: ManagedImageOccurrence;
}>;

/** The existing generated-image alt text ceiling; one contract for every server-written label. */
export const cardImageAltTextMaximumCodePoints = maximumGeneratedImageAltTextCodePoints;

const managedMediaSchemePrefix = "fcasset:";
const probeMediaAssetId = "00000000-0000-4000-8000-000000000000";
const letterOrDigitPattern = /[\p{L}\p{N}]/u;
const bareImageFileNamePattern = /^[^\s/\\]+\.(?:png|jpe?g|gif|webp|heic|heif|bmp|tiff?|svg)$/iu;
// A label that names the medium instead of what it shows gives a screen reader nothing.
const placeholderAltTexts: ReadonlySet<string> = new Set([
  "image",
  "img",
  "picture",
  "photo",
  "pic",
  "screenshot",
  "untitled",
  "alt",
  "alt text",
]);

function createAltTextError(reason: string): HttpError {
  return new HttpError(
    400,
    `altText ${reason} Describe in one line what the image teaches.`,
    "CARD_IMAGE_ALT_TEXT_INVALID",
  );
}

/**
 * The label a reference is written with: one line, meaningful, and inert as Markdown.
 *
 * Inert by substitution rather than by backslash escapes, because the clients do not agree on
 * unescaping a label (the iOS and Android reference readers do not), so an escape would surface as
 * a literal backslash in an accessibility label. Brackets and backslashes are replaced by the
 * canonical builder itself; a backtick and a pipe are replaced here because a lone backtick can
 * pair with one elsewhere in the paragraph and swallow the reference into a code span, and a pipe
 * would split a table cell the reference sits in.
 */
export function normalizeCardImageAltText(altText: string): string {
  if (typeof altText !== "string") {
    throw createAltTextError("must be a string.");
  }
  if (!hasValidGeneratedImageAltTextCharactersAndLength(altText)) {
    throw createAltTextError(
      `must be at most ${cardImageAltTextMaximumCodePoints} characters on one line without control characters.`,
    );
  }

  const collapsed = altText.trim().replace(/\s+/gu, " ");
  if (collapsed === "") {
    throw createAltTextError("must not be empty.");
  }

  const canonicalReference = buildManagedImageMarkdownReference(
    probeMediaAssetId,
    collapsed.replace(/`/gu, "'").replace(/\|/gu, "｜"),
  );
  const label = canonicalReference.slice(
    "![".length,
    canonicalReference.length - `](${managedMediaSchemePrefix}${probeMediaAssetId})`.length,
  );
  if (!letterOrDigitPattern.test(label)) {
    throw createAltTextError("must contain words.");
  }
  if (placeholderAltTexts.has(label.toLowerCase()) || bareImageFileNamePattern.test(label)) {
    throw createAltTextError("must describe the image, not name a placeholder or a file.");
  }

  return label;
}

function textMayHoldManagedMedia(text: string): boolean {
  return text.toLowerCase().includes(managedMediaSchemePrefix);
}

type ActiveDestination = Readonly<{
  startIndex: number;
  endIndex: number;
  labelStartIndex: number;
  labelEndIndex: number;
  destination: string;
  isImage: boolean;
}>;

/**
 * Every active link and image destination of the side, in source order.
 *
 * The scanner yields a nested node before the node whose label holds it, so its own order is not
 * source order and is sorted here by where each node starts.
 */
function listActiveDestinations(text: string): ReadonlyArray<ActiveDestination> {
  // Raises the shared MARKDOWN_COMPLEXITY_LIMIT_EXCEEDED error for a side past the scanner's
  // nesting limit, which the unchecked iteration below would surface as an internal error.
  extractMarkdownLinkDestinationUrls(text);

  const destinations: Array<ActiveDestination> = [];
  for (const destination of iterateMarkdownActiveDestinations(text)) {
    if (!destination.hasDestination) {
      continue;
    }
    destinations.push({
      startIndex: destination.isImage && text[destination.labelStartIndex - 1] === "!"
        ? destination.labelStartIndex - 1
        : destination.labelStartIndex,
      endIndex: destination.linkEndIndex,
      labelStartIndex: destination.labelStartIndex,
      labelEndIndex: destination.labelEndIndex,
      destination: destination.destination,
      isImage: destination.isImage,
    });
  }

  return destinations.sort((left, right) => left.startIndex - right.startIndex);
}

function toDestinationSignature(destination: Pick<ActiveDestination, "destination" | "isImage">): string {
  return `${destination.isImage ? "image" : "link"} ${destination.destination}`;
}

export function listManagedImageOccurrences(text: string): ReadonlyArray<ManagedImageOccurrence> {
  if (!textMayHoldManagedMedia(text)) {
    return [];
  }

  const found: Array<Omit<ManagedImageOccurrence, "position" | "nested">> = [];
  for (const destination of listActiveDestinations(text)) {
    if (!destination.isImage) {
      continue;
    }
    const reference = parseManagedMediaLifecycleReference(destination.destination);
    if (reference === null) {
      continue;
    }
    found.push({
      mediaAssetId: reference.mediaAssetId.toLowerCase(),
      state: reference.state,
      altText: text.slice(destination.labelStartIndex + 1, destination.labelEndIndex - 1),
      destination: destination.destination,
      source: text.slice(destination.startIndex, destination.endIndex),
      startIndex: destination.startIndex,
      endIndex: destination.endIndex,
    });
  }

  const nestedIndexes = new Set<number>();
  for (let index = 1; index < found.length; index += 1) {
    for (let outerIndex = 0; outerIndex < index; outerIndex += 1) {
      if ((found[index]?.startIndex ?? 0) < (found[outerIndex]?.endIndex ?? 0)) {
        nestedIndexes.add(index);
        nestedIndexes.add(outerIndex);
      }
    }
  }

  return found.map((occurrence, index) => ({
    ...occurrence,
    position: index + 1,
    nested: nestedIndexes.has(index),
  }));
}

export function expectManagedImagePosition(position: unknown): number {
  if (typeof position !== "number" || !Number.isSafeInteger(position) || position < 1) {
    throw new HttpError(
      400,
      "position must be a positive integer: the 1-based position a card image listing reported for that side.",
      "CARD_IMAGE_POSITION_INVALID",
    );
  }

  return position;
}

/**
 * The occurrence a caller selected, verified against what the side holds now.
 *
 * A position alone names whatever happens to sit there after any edit since the caller looked, so
 * the asset expected at that position is required as well and a disagreement is a conflict.
 */
function selectEditableOccurrence(
  occurrences: ReadonlyArray<ManagedImageOccurrence>,
  rawPosition: number,
  rawExpectedMediaAssetId: string,
): ManagedImageOccurrence {
  const position = expectManagedImagePosition(rawPosition);
  const expectedMediaAssetId = expectUuidString(rawExpectedMediaAssetId, "expectedMediaAssetId");
  const occurrence = occurrences[position - 1];
  if (occurrence === undefined || occurrence.mediaAssetId !== expectedMediaAssetId) {
    throw new HttpError(
      409,
      `Position ${position} on this card side does not hold image ${expectedMediaAssetId}: the card changed or the position is wrong. List the card's images again and retry.`,
      "CARD_IMAGE_OCCURRENCE_MISMATCH",
    );
  }
  if (occurrence.nested) {
    throw new HttpError(
      409,
      `The image at position ${position} is nested inside another image's label, so it cannot be edited on its own. Edit the card text directly.`,
      "CARD_IMAGE_REFERENCE_NESTED",
    );
  }
  if (occurrence.state === "pending") {
    throw new HttpError(
      409,
      `The image at position ${position} is still being prepared and its marker is settled by the server. Retry after it is ready or failed.`,
      "CARD_IMAGE_PENDING",
    );
  }

  return occurrence;
}

/**
 * Whether an active image destination other than `ignoredOccurrence` names this asset, in any shape
 * the canonical append treats as a duplicate: the bare reference, or one carrying a query or a
 * fragment, matched case-insensitively.
 */
function findOtherImageNamingMediaAsset(
  text: string,
  mediaAssetId: string,
  ignoredOccurrence: ManagedImageOccurrence | null,
): ActiveDestination | null {
  const prefix = `${managedMediaSchemePrefix}${mediaAssetId}`;
  for (const destination of listActiveDestinations(text)) {
    if (!destination.isImage || destination.startIndex === ignoredOccurrence?.startIndex) {
      continue;
    }
    const candidate = destination.destination.toLowerCase();
    if (candidate === prefix || candidate.startsWith(`${prefix}?`) || candidate.startsWith(`${prefix}#`)) {
      return destination;
    }
  }

  return null;
}

/**
 * Refuses an edit whose result the scanner reads differently from what was intended.
 *
 * `expected` is the full ordered list of active link and image destinations the side must hold
 * afterwards. Comparing all of them, not only the managed images, is what catches an edit that
 * leaves the image where it should be but changes a neighbour: an insertion swallowed by an
 * unterminated fence or code span, or a removal that lets the text around it close into a new link.
 */
function assertActiveDestinations(text: string, expected: ReadonlyArray<string>): void {
  const actual = listActiveDestinations(text).map(toDestinationSignature);
  if (actual.length === expected.length && actual.every((signature, index) => signature === expected[index])) {
    return;
  }

  throw new HttpError(
    409,
    "This image edit would change how the rest of the card side's Markdown is read, for example because of an unterminated code fence, HTML block or code span next to the image. Nothing was written. Edit the card text directly instead.",
    "CARD_IMAGE_MARKDOWN_UNSAFE",
  );
}

function createAlreadyAttachedError(mediaAssetId: string): HttpError {
  return new HttpError(
    409,
    `Image ${mediaAssetId} is already on this card side in a form this tool does not edit. List the card's images, or edit the card text directly.`,
    "CARD_IMAGE_ALREADY_ATTACHED",
  );
}

export function attachManagedImageToCardText(
  text: string,
  input: AttachManagedImageToCardTextInput,
): AttachManagedImageToCardTextResult {
  const mediaAssetId = expectUuidString(input.mediaAssetId, "mediaAssetId");
  const altText = normalizeCardImageAltText(input.altText);
  const reference = buildManagedImageMarkdownReference(mediaAssetId, altText);
  const referenceSignature = toDestinationSignature({
    destination: `${managedMediaSchemePrefix}${mediaAssetId}`,
    isImage: true,
  });
  const occurrences = listManagedImageOccurrences(text);
  const before = listActiveDestinations(text);
  const beforeSignatures = before.map(toDestinationSignature);
  const placement = input.placement;

  if (placement.mode === "replace") {
    const selected = selectEditableOccurrence(occurrences, placement.position, placement.expectedMediaAssetId);
    if (findOtherImageNamingMediaAsset(text, mediaAssetId, selected) !== null) {
      throw new HttpError(
        409,
        `Image ${mediaAssetId} is already on this card side, so replacing position ${selected.position} with it would show it twice. Remove one of them instead.`,
        "CARD_IMAGE_ALREADY_ATTACHED",
      );
    }
    if (selected.source === reference) {
      return { text, applied: false, position: selected.position };
    }

    const replacedText = `${text.slice(0, selected.startIndex)}${reference}${text.slice(selected.endIndex)}`;
    assertActiveDestinations(
      replacedText,
      before.map((destination) => (
        destination.startIndex === selected.startIndex ? referenceSignature : toDestinationSignature(destination)
      )),
    );
    return { text: replacedText, applied: true, position: selected.position };
  }

  // The same asset once per side is the rule the canonical append already keeps, and it is what
  // makes a retried call harmless: the second attempt finds its image and changes nothing.
  const existing = occurrences.find((occurrence) => occurrence.mediaAssetId === mediaAssetId);
  if (existing !== undefined) {
    return { text, applied: false, position: existing.position };
  }
  if (findOtherImageNamingMediaAsset(text, mediaAssetId, null) !== null) {
    throw createAlreadyAttachedError(mediaAssetId);
  }

  if (placement.mode === "prepend") {
    const prependedText = text.trim() === "" ? reference : `${reference}\n\n${text}`;
    assertActiveDestinations(prependedText, [referenceSignature, ...beforeSignatures]);
    return { text: prependedText, applied: true, position: 1 };
  }

  const appended = appendManagedImageToCardText(text, mediaAssetId, altText);
  if (!appended.applied) {
    throw createAlreadyAttachedError(mediaAssetId);
  }
  assertActiveDestinations(appended.text, [...beforeSignatures, referenceSignature]);
  return { text: appended.text, applied: true, position: occurrences.length + 1 };
}

function isSpaceOrTab(character: string | undefined): boolean {
  return character === " " || character === "\t";
}

function isOnlySpacesAndTabs(text: string): boolean {
  for (const character of text) {
    if (!isSpaceOrTab(character)) {
      return false;
    }
  }
  return true;
}

/** The line terminators, `\n` or `\r\n`, that end `text`, each as its own entry. */
function splitTrailingLineTerminators(text: string): Readonly<{ head: string; terminators: ReadonlyArray<string> }> {
  const terminators: Array<string> = [];
  let endIndex = text.length;
  while (endIndex > 0 && text[endIndex - 1] === "\n") {
    const terminatorStartIndex = text[endIndex - 2] === "\r" ? endIndex - 2 : endIndex - 1;
    terminators.unshift(text.slice(terminatorStartIndex, endIndex));
    endIndex = terminatorStartIndex;
  }
  return { head: text.slice(0, endIndex), terminators };
}

/** The line terminators that start `text`, each as its own entry. */
function splitLeadingLineTerminators(text: string): Readonly<{ tail: string; terminators: ReadonlyArray<string> }> {
  const terminators: Array<string> = [];
  let startIndex = 0;
  for (;;) {
    if (text[startIndex] === "\n") {
      terminators.push("\n");
      startIndex += 1;
    } else if (text[startIndex] === "\r" && text[startIndex + 1] === "\n") {
      terminators.push("\r\n");
      startIndex += 2;
    } else {
      return { tail: text.slice(startIndex), terminators };
    }
  }
}

/**
 * Joins what stood before and after a removed line: the line's own terminator goes with it, and
 * the blank lines it leaves behind collapse to the single blank line that separates two blocks.
 */
function joinAroundRemovedLine(textBeforeLine: string, textAfterLine: string): string {
  const { head, terminators: terminatorsBefore } = splitTrailingLineTerminators(textBeforeLine);
  const { tail, terminators: terminatorsAfter } = splitLeadingLineTerminators(textAfterLine);
  if (head === "") {
    return tail;
  }
  if (tail === "") {
    return head;
  }

  return `${head}${[...terminatorsBefore, ...terminatorsAfter.slice(1)].slice(0, 2).join("")}${tail}`;
}

/**
 * Removes one node and only the whitespace that existed for it.
 *
 * A node alone on its line takes the line with it. A node sharing its line takes one side of its
 * spacing, so a gallery keeps single spaces and a sentence does not gain a double one, and it never
 * takes what ends the line, so a hard line break after it survives.
 */
function removeNodeWithItsOwnWhitespace(text: string, startIndex: number, endIndex: number): string {
  const lineStartIndex = text.lastIndexOf("\n", startIndex - 1) + 1;
  const newlineIndex = text.indexOf("\n", endIndex);
  let lineEndIndex = newlineIndex === -1 ? text.length : newlineIndex;
  if (newlineIndex !== -1 && lineEndIndex > endIndex && text[lineEndIndex - 1] === "\r") {
    lineEndIndex -= 1;
  }

  const lineBeforeNode = text.slice(lineStartIndex, startIndex);
  const lineAfterNode = text.slice(endIndex, lineEndIndex);
  if (isOnlySpacesAndTabs(lineBeforeNode) && isOnlySpacesAndTabs(lineAfterNode)) {
    return joinAroundRemovedLine(text.slice(0, lineStartIndex), text.slice(lineEndIndex));
  }

  if (isOnlySpacesAndTabs(lineAfterNode)) {
    let precedingEndIndex = startIndex;
    while (precedingEndIndex > lineStartIndex && isSpaceOrTab(text[precedingEndIndex - 1])) {
      precedingEndIndex -= 1;
    }
    return `${text.slice(0, precedingEndIndex)}${text.slice(endIndex)}`;
  }

  let followingStartIndex = endIndex;
  if (isOnlySpacesAndTabs(lineBeforeNode) || isSpaceOrTab(text[startIndex - 1])) {
    while (followingStartIndex < lineEndIndex && isSpaceOrTab(text[followingStartIndex])) {
      followingStartIndex += 1;
    }
  }
  return `${text.slice(0, startIndex)}${text.slice(followingStartIndex)}`;
}

/**
 * Detaches one image reference from a card side.
 *
 * Only the reference goes: the media asset it named is workspace content that other cards, the
 * other side, or a device that has not synced yet may still reference, so nothing here deletes it.
 */
export function removeManagedImageFromCardText(
  text: string,
  input: RemoveManagedImageFromCardTextInput,
): RemoveManagedImageFromCardTextResult {
  const occurrences = listManagedImageOccurrences(text);
  const selected = selectEditableOccurrence(occurrences, input.position, input.expectedMediaAssetId);
  const expectedSignatures = listActiveDestinations(text)
    .filter((destination) => destination.startIndex !== selected.startIndex)
    .map(toDestinationSignature);

  const removedText = removeNodeWithItsOwnWhitespace(text, selected.startIndex, selected.endIndex);
  assertActiveDestinations(removedText, expectedSignatures);
  return { text: removedText, removed: selected };
}
