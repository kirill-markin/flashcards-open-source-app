import type { Nodes as MarkdownNode } from "mdast";
import {
  blankMathLine,
  readDisplayMathSpan,
  readDollarRuns,
  readInlineMathSpans,
  type ReviewMathLine,
  type SourceSpan,
} from "./reviewImageMath";
import { gfmParser } from "./sqlImageMarkdownGfm";

export const androidInlineMathMarker = "\uFFFC";
// Android regex \s uses Unicode White_Space. Kotlin isBlank and trim use a different class.
const fenceMarker = /^\p{White_Space}{0,3}(`{3,}|~{3,})/u;
const invalidTildeFenceSuffix = /[\r\n\v\f\u0085\u2028\u2029]/u;
const invalidBacktickFenceSuffix = /[`\r\n\v\f\u0085\u2028\u2029]/u;
const fenceClosingSuffix = /^\p{White_Space}*$/u;
const indentedCode = /^(?: {4}| {0,3}\t)/;
const referenceDefinition = /^\p{White_Space}*(?:>\p{White_Space}*|(?:[-+*]|\p{Nd}+[.)])\p{White_Space}+)*\[(?:\\\]|[^\]])+\]:/u;
const containerPrefix = /^\p{White_Space}{0,3}(?:>|(?:[-+*]|\p{Nd}+[.)])\p{White_Space})/u;
const heading = /^\p{White_Space}{0,3}#{1,6}(?:\p{White_Space}+|$)/u;
const setextHeading = /^\p{White_Space}{0,3}(?:=+|-+)\p{White_Space}*$/u;
const thematicBreak = /^\p{White_Space}{0,3}(?:-{3,}|\*{3,}|_{3,})\p{White_Space}*$/u;
const tableMargin = /^\p{White_Space}*$/u;
const tableSeparatorCell = /^\p{White_Space}*:?-{3,}:?\p{White_Space}*$/u;
const androidBlank = /^[\p{Z}\t-\r\u001C-\u001F]*$/u;
const androidTrim = /^[\p{Z}\t-\r\u001C-\u001F]+|(?<![\p{Z}\t-\r\u001C-\u001F])[\p{Z}\t-\r\u001C-\u001F]+$/gu;
const displayFence = /^(\${2,})[ \t]*$/;
const protectedProse = /\\[\s\S]|[\[\]`|<>*_~]/g;
const bareLink = /https?:\/\/|www\./i;
const bareEmail = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2}/;

type AndroidMathLine = ReviewMathLine & Readonly<{
  end: number;
  indented: boolean;
  fence: string | null;
  displayLength: number;
  definition: boolean;
  literalBlock: boolean;
  boundary: boolean;
}>;
type AndroidMathSpan = SourceSpan & Readonly<{ mode: "inline" | "display" }>;

function readAndroidOpeningFence(line: string): string | null {
  const match = fenceMarker.exec(line);
  if (match === null) {
    return null;
  }
  const invalidSuffix = match[1][0] === "`" ? invalidBacktickFenceSuffix : invalidTildeFenceSuffix;
  return invalidSuffix.test(line.slice(match[0].length)) ? null : match[1];
}

function closesAndroidFence(line: string, marker: string): boolean {
  const match = fenceMarker.exec(line);
  return match !== null && match[1][0] === marker[0] && match[1].length >= marker.length
    && fenceClosingSuffix.test(line.slice(match[0].length));
}

function isAndroidTableSeparator(line: string): boolean {
  const cells = line.split("|");
  const start = tableMargin.test(cells[0]) ? 1 : 0;
  const end = tableMargin.test(cells[cells.length - 1]) ? cells.length - 1 : cells.length;
  return end - start >= 2 && cells.slice(start, end).every((cell) => tableSeparatorCell.test(cell));
}

function readAndroidMathLines(markdown: string): ReadonlyArray<AndroidMathLine> {
  let offset = 0;
  return markdown.split(/(\r\n|\r|\n)/).flatMap((text, index): Array<AndroidMathLine> => {
    const start = offset;
    offset += text.length;
    if (index % 2 !== 0) {
      return [];
    }
    const indented = indentedCode.test(text);
    const fence = readAndroidOpeningFence(text);
    const definition = referenceDefinition.test(text);
    const literalBlock = containerPrefix.test(text) || /^[\p{Z}\t-\r\u001C-\u001F]*</u.test(text);
    return [{
      text,
      start,
      end: offset,
      indented,
      fence,
      displayLength: displayFence.exec(text)?.[1].length ?? 0,
      definition,
      literalBlock,
      boundary: blankMathLine.test(text) || indented || fence !== null || literalBlock
        || heading.test(text) || setextHeading.test(text) || thematicBreak.test(text) || isAndroidTableSeparator(text),
    }];
  });
}

// The math scan skips indented closing fences. The media scan below accepts them.
function findAndroidMathFenceEnd(lines: ReadonlyArray<AndroidMathLine>, start: number, fence: string): number {
  let index = start + 1;
  while (index < lines.length) {
    if (!lines[index].indented && closesAndroidFence(lines[index].text, fence)) {
      return index + 1;
    }
    index += 1;
  }
  return index;
}

function findAndroidDisplayEnd(lines: ReadonlyArray<AndroidMathLine>, start: number): number {
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].displayLength > 0) {
      return lines[index].displayLength === lines[start].displayLength ? index : -1;
    }
  }
  return -1;
}

function isAndroidSingleLineDisplay(lines: ReadonlyArray<AndroidMathLine>, index: number): boolean {
  const line = lines[index];
  if (!line.text.startsWith("$$") || line.displayLength !== 0
    || !blankMathLine.test(lines[index + 1]?.text ?? "")) {
    return false;
  }
  const runs = readDollarRuns(line.text);
  const display = readDisplayMathSpan(lines, index, runs);
  return display !== null && !androidBlank.test(line.text.slice(runs[0].length, runs[1].index));
}

function readAndroidInlineParagraph(lines: ReadonlyArray<AndroidMathLine>): ReadonlyArray<AndroidMathSpan> {
  const formulas: Array<AndroidMathSpan> = [];
  for (const [index, line] of lines.entries()) {
    if (index + 1 < lines.length && (/ {2}$/.test(line.text) || /(?:^|[^\\])(?:\\\\)*\\$/.test(line.text))) {
      return [];
    }
    const spans = readInlineMathSpans(line, readDollarRuns(line.text), (offset) => line.text[offset]);
    const prose: Array<string> = [];
    let offset = line.start;
    for (const span of spans) {
      prose.push(line.text.slice(offset - line.start, span.start - line.start));
      formulas.push({ ...span, mode: "inline" });
      offset = span.end;
    }
    prose.push(line.text.slice(offset - line.start));
    const text = prose.join("");
    if (bareLink.test(text) || bareEmail.test(text)
      || [...text.matchAll(protectedProse)].some((match) => match[0].length === 1)) {
      return [];
    }
  }
  return formulas;
}

function readAndroidMathSpans(markdown: string, lines: ReadonlyArray<AndroidMathLine>): ReadonlyArray<AndroidMathSpan> {
  const spans: Array<AndroidMathSpan> = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    const startsBlock = blankMathLine.test(lines[index - 1]?.text ?? "");
    if (line.indented || blankMathLine.test(line.text)) {
      index += 1;
    } else if (line.fence !== null) {
      index = findAndroidMathFenceEnd(lines, index, line.fence);
    } else if (line.displayLength > 0 && startsBlock) {
      const close = findAndroidDisplayEnd(lines, index);
      if (close === -1) {
        break;
      }
      if (!androidBlank.test(markdown.slice(lines[index + 1].start, lines[close].start))) {
        spans.push({ start: line.start, end: lines[close].end, mode: "display" });
      }
      index = close + 1;
    } else if (startsBlock && isAndroidSingleLineDisplay(lines, index)) {
      spans.push({ start: line.start, end: line.end, mode: "display" });
      index += 1;
    } else if (line.definition || line.literalBlock) {
      do {
        index += 1;
      } while (index < lines.length && !blankMathLine.test(lines[index].text));
    } else if (line.boundary) {
      index += 1;
    } else {
      const first = index++;
      while (index < lines.length && !lines[index].boundary) {
        index += 1;
      }
      const next = lines[index];
      if (next === undefined || (!setextHeading.test(next.text) && !isAndroidTableSeparator(next.text))) {
        for (const span of readAndroidInlineParagraph(lines.slice(first, index))) {
          spans.push(span);
        }
      }
    }
  }
  return spans;
}

function hasAndroidMathDefinition(
  lines: ReadonlyArray<AndroidMathLine>,
  displays: ReadonlyArray<AndroidMathSpan>,
): boolean {
  let display = 0;
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    while (display < displays.length && line.start > displays[display].end) {
      display += 1;
    }
    const span = displays[display];
    if (line.indented || (span !== undefined && line.start >= span.start && line.end <= span.end)) {
      index += 1;
    } else if (line.fence !== null) {
      index = findAndroidMathFenceEnd(lines, index, line.fence);
    } else if (line.displayLength > 0 && blankMathLine.test(lines[index - 1]?.text ?? "")) {
      const close = findAndroidDisplayEnd(lines, index);
      if (close === -1) {
        return false;
      }
      index = close + 1;
    } else if (line.definition) {
      return true;
    } else {
      index += 1;
    }
  }
  return false;
}

function* readAndroidMarkdownSegments(markdown: string): Iterable<string> {
  if (markdown.includes("$")) {
    const lines = readAndroidMathLines(markdown);
    const spans = readAndroidMathSpans(markdown, lines);
    if (spans.length > 0 && !hasAndroidMathDefinition(lines, spans.filter((span) => span.mode === "display"))) {
      let offset = 0;
      let pending: Array<string> = [];
      for (const span of spans) {
        pending.push(markdown.slice(offset, span.start));
        if (span.mode === "display") {
          yield pending.join("");
          pending = [];
        } else {
          pending.push(androidInlineMathMarker);
        }
        offset = span.end;
      }
      yield pending.join("") + markdown.slice(offset);
      return;
    }
  }
  yield markdown;
}

type AndroidMediaMatch = SourceSpan & Readonly<{ url: string; mediaId: string }>;
export type AndroidImageOccurrence = Readonly<{ url: string; galleryContext: string | null }>;
type AndroidGallery = SourceSpan & Readonly<{
  context: string;
  exactStarts: ReadonlySet<number>;
}>;

function* readAndroidImageLineMatches(line: string, offset: number): Iterable<AndroidMediaMatch> {
  const destinationDelimiter = /[)\p{White_Space}]/gu;
  const titleStart = /\p{White_Space}+"/uy;
  let destinationEnd = -1;
  let matchEnd = -1;
  let cursor = 0;
  for (;;) {
    const labelStart = line.indexOf("[", cursor);
    if (labelStart === -1) {
      return;
    }
    const labelEnd = line.indexOf("]", labelStart + 1);
    if (labelEnd === -1) {
      return;
    }
    cursor = labelEnd + 1;
    if (line[cursor] !== "(") {
      continue;
    }
    const destinationStart = cursor + 1;
    // Failed labels can share the same destination suffix.
    if (destinationStart > destinationEnd) {
      destinationDelimiter.lastIndex = destinationStart;
      destinationEnd = destinationDelimiter.exec(line)?.index ?? line.length;
      matchEnd = -1;
      if (line[destinationEnd] === ")") {
        matchEnd = destinationEnd + 1;
      } else {
        titleStart.lastIndex = destinationEnd;
        if (titleStart.test(line)) {
          const closingQuote = line.indexOf('"', titleStart.lastIndex);
          if (closingQuote !== -1 && line[closingQuote + 1] === ")") {
            matchEnd = closingQuote + 2;
          }
        }
      }
    }
    if (destinationStart === destinationEnd || matchEnd === -1) {
      continue;
    }
    cursor = matchEnd;
    // The shipped regex consumes links as well as images, including an image-shaped link label.
    if (line[labelStart - 1] === "!") {
      const url = line.slice(destinationStart, destinationEnd);
      const mediaId = /^fcasset:\/*([^?#]*)/i.exec(url.replace(androidTrim, ""))?.[1].replace(androidTrim, "");
      if (mediaId !== undefined && mediaId !== "") {
        yield { start: offset + labelStart - 1, end: offset + matchEnd, url, mediaId };
      }
    }
  }
}

function readAndroidImageMatches(segment: string): ReadonlyArray<AndroidMediaMatch> {
  const matches: Array<AndroidMediaMatch> = [];
  let fence: string | null = null;
  let offset = 0;
  for (const [index, line] of segment.split(/(\r\n|\r|\n)/).entries()) {
    if (index % 2 === 0) {
      if (fence !== null) {
        if (closesAndroidFence(line, fence)) {
          fence = null;
        }
      } else {
        fence = readAndroidOpeningFence(line);
        if (fence === null && line.includes("![") && /fcasset:/i.test(line)) {
          for (const match of readAndroidImageLineMatches(line, offset)) {
            matches.push(match);
          }
        }
      }
    }
    offset += line.length;
  }
  return matches;
}

function readAndroidGalleryRanges(
  segment: string,
  matchesByStart: ReadonlyMap<number, AndroidMediaMatch>,
): ReadonlyArray<AndroidGallery> {
  // Android uses a same-length newline rewrite for its gallery AST offsets.
  const parserText = segment.replaceAll("\r\n", " \n").replaceAll("\r", "\n");
  const tree = gfmParser.parse(parserText);
  const ranges: Array<AndroidGallery> = [];
  const pending: Array<{ node: MarkdownNode; atRoot: boolean }> = tree.children
    .map((node) => ({ node, atRoot: true })).reverse();
  while (pending.length > 0) {
    const { node, atRoot } = pending.pop()!;
    if (node.type !== "paragraph") {
      if ("children" in node) {
        for (let index = node.children.length - 1; index >= 0; index -= 1) {
          pending.push({ node: node.children[index], atRoot: false });
        }
      }
      continue;
    }

    const images = node.children.filter((child) => child.type === "image" || child.type === "imageReference");
    const exactMatches = images.flatMap((image) => {
      const match = matchesByStart.get(image.position!.start.offset!);
      return match !== undefined && match.end === image.position!.end.offset ? [match] : [];
    });
    const textSpans = node.children.flatMap((child) => {
      if (child.type !== "text" || child.position === undefined) {
        return [];
      }
      return [parserText.slice(child.position.start.offset, child.position.end.offset)];
    });
    const onlyImages = (atRoot || exactMatches.length > 0) && images.length > 1
      && images.length + textSpans.length === node.children.length
      && textSpans.every((raw) => androidBlank.test(atRoot ? raw : raw.replace(/\n[ \t]*(?:>[ \t]*)+/g, "\n")));
    if (onlyImages) {
      // Exact managed items can disable grouping when the client has their audio metadata.
      // Keep that dependency with partial matches so they only receive credit within the same conditions.
      ranges.push({
        start: images[0].position!.start.offset!,
        end: images[images.length - 1].position!.end.offset!,
        context: JSON.stringify([...new Set(exactMatches.map((match) => match.mediaId))].sort()),
        exactStarts: new Set(exactMatches.map((match) => match.start)),
      });
    } else {
      // Android can recognize an image across GFM's child boundaries. Use the source paragraph
      // when multiple image openers leave gallery grouping uncertain.
      const start = node.position!.start.offset!;
      const end = node.position!.end.offset!;
      const paragraph = parserText.slice(start, end);
      const firstImage = paragraph.indexOf("![");
      if (firstImage !== -1 && paragraph.includes("![", firstImage + 2)) {
        ranges.push({
          start,
          end,
          context: JSON.stringify({ atRoot, paragraph }),
          exactStarts: new Set(exactMatches.map((match) => match.start)),
        });
      }
    }
  }
  return ranges;
}

export function* extractAndroidImageOccurrences(markdown: string): Iterable<AndroidImageOccurrence> {
  for (const segment of readAndroidMarkdownSegments(markdown)) {
    const matches = readAndroidImageMatches(segment);
    const firstImage = segment.indexOf("![");
    const canHaveGallery = firstImage !== -1 && segment.indexOf("![", firstImage + 2) !== -1;
    const matchesByStart = new Map(matches.map((match) => [match.start, match]));
    const galleries = matches.length > 0 && canHaveGallery ? readAndroidGalleryRanges(segment, matchesByStart) : [];
    let galleryIndex = 0;
    for (const match of matches) {
      while (galleryIndex < galleries.length && galleries[galleryIndex].end <= match.start) {
        galleryIndex += 1;
      }
      const gallery = galleries[galleryIndex];
      const context = gallery !== undefined && gallery.start <= match.start
        && !gallery.exactStarts.has(match.start) ? gallery.context : null;
      yield { url: match.url, galleryContext: context };
    }
  }
}
