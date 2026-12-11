import {
  blankMathLine,
  readDisplayMathSpan,
  readInlineMathSpans,
  readIosDollarRuns,
  reviewGraphemes,
  type ReviewMathLine,
} from "./reviewImageMath";

type IosFence = Readonly<{ marker: string; length: number; suffix: ReadonlyArray<string> }>;
type IosMathLine = ReviewMathLine & Readonly<{ end: number; fence: IosFence | null }>;

const referenceDefinition = /^ {0,3}\[(?:\\.|[^\\\]])+\]:/u;
const containerPrefix = /^ {0,3}(?:>[ \t]?|(?:[-+*]|\p{Decimal_Number}{1,9}[.)])[ \t])/u;
const indentedCode = /^(?: {4}| {0,3}\t)/;
const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const thematicBreak = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const setextHeading = /^ {0,3}(?:=+[ \t]*|-+[ \t]*)$/;
const tableSeparator = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
const htmlBlock = /^ {0,3}</;

function readIosFence(line: string): IosFence | null {
  if (!/^ {0,3}[`~]/.test(line)) {
    return null;
  }
  // Swift treats a marker joined to a combining mark as one Character.
  const characters = Array.from(reviewGraphemes.segment(line), ({ segment }) => segment);
  const markerStart = characters.findIndex((character) => character !== " ");
  const marker = characters[markerStart];
  if (marker !== "`" && marker !== "~") {
    return null;
  }
  let end = markerStart;
  while (characters[end] === marker) {
    end += 1;
  }
  const length = end - markerStart;
  return length < 3 ? null : { marker, length, suffix: characters.slice(end) };
}

function openIosFence(fence: IosFence | null): IosFence | null {
  return fence !== null && (fence.marker === "~" || !fence.suffix.includes("`")) ? fence : null;
}

function closesIosFence(open: IosFence, line: IosFence | null): boolean {
  return line?.marker === open.marker && line.length >= open.length
    && line.suffix.every((character) => character === " " || character === "\t");
}

function readIosContainerContent(line: string): string {
  let start = 0;
  for (;;) {
    const prefix = containerPrefix.exec(line.slice(start))?.[0];
    if (prefix === undefined) {
      return line.slice(start);
    }
    start += prefix.length;
  }
}

function iosMathProseHasUnsupportedSyntax(prose: string): boolean {
  let escaped = false;
  for (const { segment } of reviewGraphemes.segment(prose)) {
    if (!escaped && segment.length === 1 && "[]`|<>*_~".includes(segment)) {
      return true;
    }
    escaped = !escaped && segment === "\\";
  }
  return /\b(?:https?:\/\/|www\.|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b)/i.test(prose);
}

function readIosInlineMathMarkdown(lines: ReadonlyArray<IosMathLine>, source: string): string {
  const original = source.slice(lines[0].start, lines.at(-1)!.end);
  if (!original.includes("$") || !original.includes("![") || lines.some(({ text }) => (
    setextHeading.test(text) || tableSeparator.test(text) || thematicBreak.test(text)
  )) || lines.slice(0, -1).some(({ text }) => /(?: {2,}|(?<!\\)(?:\\\\)*\\)$/.test(text))) {
    return original;
  }

  const chunks: Array<string> = [];
  for (const { text, start, end } of lines) {
    const adjacent = new Map<number, string>();
    for (const { segment, index } of reviewGraphemes.segment(text)) {
      adjacent.set(index, segment);
      adjacent.set(index + segment.length - 1, segment);
    }
    const spans = readInlineMathSpans({ text, start: 0 }, readIosDollarRuns(text), (index) => adjacent.get(index));
    let offset = 0;
    for (const span of [...spans, { start: text.length, end: text.length }]) {
      const prose = text.slice(offset, span.start);
      if (iosMathProseHasUnsupportedSyntax(prose)) {
        return original;
      }
      chunks.push(prose);
      if (span.start !== span.end) {
        const formula = text.slice(span.start + 1, span.end - 1)
          .replace(/[!-/:-@\[-`{-~]/g, "\\$&");
        chunks.push(`![${formula}](fcmath:formula)`);
      }
      offset = span.end;
    }
    chunks.push(source.slice(start + text.length, end));
  }
  return chunks.join("");
}

function readIosImageMarkdown(source: string): ReadonlyArray<string> {
  if (!source.includes("$")) {
    return [source];
  }
  let start = 0;
  const sourceLines = source.split("\n");
  const lines: Array<IosMathLine> = sourceLines.map((raw, index) => {
    const text = raw.replace(/\r$/, "");
    const end = start + raw.length + Number(index + 1 < sourceLines.length);
    const line = { text, start, end, fence: readIosFence(text) };
    start = end;
    return line;
  });
  const segments: Array<string> = [];
  let pending: Array<string> = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    const openingFence = openIosFence(line.fence);
    const container = containerPrefix.test(line.text);
    if (openingFence !== null) {
      index += 1;
      while (index < lines.length && !closesIosFence(openingFence, lines[index++].fence)) {
        // A code fence consumes whole source lines.
      }
    } else if (blankMathLine.test(line.text) || indentedCode.test(line.text) || heading.test(line.text)
      || thematicBreak.test(line.text) || setextHeading.test(line.text) || tableSeparator.test(line.text)) {
      index += 1;
    } else if (referenceDefinition.test(line.text)) {
      return [source];
    } else {
      const display = line.text.includes("$$") ? readDisplayMathSpan(lines, index, readIosDollarRuns(line.text)) : null;
      if (display !== null) {
        segments.push(pending.join(""));
        pending = [];
        do {
          index += 1;
        } while (index < lines.length && lines[index].start < display.end);
        continue;
      }
      if (container || htmlBlock.test(line.text)) {
        let containerFence: IosFence | null = null;
        do {
          while (index < lines.length && !blankMathLine.test(lines[index].text)) {
            if (container) {
              const content = readIosContainerContent(lines[index].text);
              const fence = readIosFence(content);
              if (containerFence !== null) {
                if (closesIosFence(containerFence, fence)) {
                  containerFence = null;
                }
              } else if (!indentedCode.test(content)) {
                containerFence = openIosFence(fence);
                if (containerFence === null && referenceDefinition.test(content)) {
                  return [source];
                }
              }
            }
            index += 1;
          }
          while (index < lines.length && blankMathLine.test(lines[index].text)) {
            index += 1;
          }
        } while (index < lines.length && (/^[ \t]/.test(lines[index].text) || containerPrefix.test(lines[index].text)));
      } else {
        const first = index++;
        while (index < lines.length) {
          const next = lines[index];
          if (blankMathLine.test(next.text)) {
            break;
          }
          if (setextHeading.test(next.text)) {
            index += 1;
            break;
          }
          if (indentedCode.test(next.text) || openIosFence(next.fence) !== null || referenceDefinition.test(next.text)
            || heading.test(next.text) || thematicBreak.test(next.text) || containerPrefix.test(next.text)
            || htmlBlock.test(next.text)) {
            break;
          }
          index += 1;
        }
        pending.push(readIosInlineMathMarkdown(lines.slice(first, index), source));
        continue;
      }
    }
    pending.push(source.slice(line.start, lines[index - 1].end));
  }
  return [...segments, pending.join("")];
}

function readIosImageLinkEnd(line: string, destinationEnd: number): number {
  if (line[destinationEnd] === ")") {
    return destinationEnd + 1;
  }
  const titleStart = /\p{White_Space}+"/uy;
  titleStart.lastIndex = destinationEnd;
  if (!titleStart.test(line)) {
    return -1;
  }
  const closingQuote = line.indexOf('"', titleStart.lastIndex);
  return closingQuote !== -1 && line[closingQuote + 1] === ")" ? closingQuote + 2 : -1;
}

function* extractIosManagedImageLineUrls(line: string): Iterable<string> {
  const endOfDestination = /[)\p{White_Space}]/gu;
  let destinationEnd = -1;
  let linkEnd = -1;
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
      endOfDestination.lastIndex = destinationStart;
      destinationEnd = endOfDestination.exec(line)?.index ?? line.length;
      linkEnd = readIosImageLinkEnd(line, destinationEnd);
    }
    if (destinationEnd === destinationStart || linkEnd === -1) {
      continue;
    }
    cursor = linkEnd;
    if (line[labelStart - 1] === "!") {
      const url = line.slice(destinationStart, destinationEnd);
      if (/^fcasset:\/*[^/?#]/i.test(url)) {
        yield url;
      }
    }
  }
}

export function* extractIosManagedImageUrls(markdown: string): Iterable<string> {
  for (const source of readIosImageMarkdown(markdown)) {
    let openFence: IosFence | null = null;
    for (const line of source.split(/\r\n|\r|\n/)) {
      const fence = readIosFence(line);
      if (openFence !== null) {
        if (closesIosFence(openFence, fence)) {
          openFence = null;
        }
        continue;
      }
      openFence = openIosFence(fence);
      if (openFence === null && line.includes("![") && /fcasset:/i.test(line)) {
        yield* extractIosManagedImageLineUrls(line);
      }
    }
  }
}
