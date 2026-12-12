import { toHast } from "mdast-util-to-hast";
import type { Root as MarkdownRoot } from "mdast";
import remarkMath from "remark-math";
import { HttpError } from "../../shared/errors";
import {
  readDisplayMathSpan,
  readDollarRuns,
  readInlineMathSpans,
  type ReviewMathLine,
  type SourceSpan,
} from "./reviewImageMath";
import { assertConvertibleTree, gfmParser } from "./sqlImageMarkdownGfm";

const maximumMathPasses = 8;
type MarkdownParagraph = Extract<MarkdownRoot["children"][number], { type: "paragraph" }>;

const mathParser = gfmParser().use(remarkMath);

function normalizeWebListSymbols(source: string): string {
  let fence: string | null = null;
  let displayMath = false;
  return source.split("\n").map((line) => {
    const lineFence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1][0];
    if (fence !== null) {
      if (lineFence === fence) {
        fence = null;
      }
    } else if (/^[ \t]*\$\$[ \t]*$/.test(line)) {
      displayMath = !displayMath;
    } else if (!displayMath) {
      if (lineFence !== undefined) {
        fence = lineFence;
      } else {
        return line.replace(/^(\s{0,3}[-*+]\s+)([+*\-#>])(\s*)$/, "$1\\$2$3");
      }
    }
    return line;
  }).join("\n");
}

function codeSpanRanges(region: string, start: number): ReadonlyArray<SourceSpan> {
  const tickRunsByLength = new Map<number, Array<number>>();
  for (const match of region.matchAll(/`+/g)) {
    const offsets = tickRunsByLength.get(match[0].length) ?? [];
    offsets.push(match.index);
    tickRunsByLength.set(match[0].length, offsets);
  }
  const nextCloserByLength = new Map<number, number>();
  const spans: Array<SourceSpan> = [];
  let end = 0;
  for (const match of region.matchAll(/\\[\s\S]|`+/g)) {
    if (match.index < end || match[0][0] !== "`") {
      continue;
    }
    const length = match[0].length;
    const closers = tickRunsByLength.get(length) ?? [];
    let next = nextCloserByLength.get(length) ?? 0;
    while (next < closers.length && closers[next] < match.index + length) {
      next += 1;
    }
    nextCloserByLength.set(length, next);
    if (next < closers.length) {
      end = closers[next] + length;
      spans.push({ start: start + match.index, end: start + end });
    }
  }
  return spans;
}

function readParagraphRejectedDollars(
  node: MarkdownParagraph,
  lines: ReadonlyArray<ReviewMathLine>,
  source: string,
): ReadonlyArray<number> {
  const firstLine = node.position!.start.line - 1;
  const lastLine = node.position!.end.line - 1;
  const paragraphLines = lines.slice(firstLine, lastLine + 1);
  const firstOffset = lines[firstLine].start;
  const lastOffset = lines[lastLine].start + lines[lastLine].text.length;
  const display = readDisplayMathSpan(lines, firstLine, readDollarRuns(lines[firstLine].text));
  if (display?.start === node.position!.start.offset && display?.end === node.position!.end.offset) {
    return [];
  }

  const codeSpans = codeSpanRanges(source.slice(firstOffset, lastOffset).replace(/\r/g, "\n"), firstOffset);
  let nextCodeSpan = 0;
  const lineRuns = paragraphLines.map((line) => readDollarRuns(line.text).filter((run) => {
    const start = line.start + run.index;
    while (nextCodeSpan < codeSpans.length && start >= codeSpans[nextCodeSpan].end) {
      nextCodeSpan += 1;
    }
    return nextCodeSpan === codeSpans.length || start < codeSpans[nextCodeSpan].start;
  }));
  const mathSpans = paragraphLines.flatMap((line, index) => (
    readInlineMathSpans(line, lineRuns[index], (offset) => line.text[offset])
  ));
  let nextMathSpan = 0;
  const eligible = node.children.every((child) => {
    if (child.type === "text" || child.type === "inlineMath") {
      return true;
    }
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    if (start === undefined || end === undefined) {
      return false;
    }
    while (nextMathSpan < mathSpans.length && start >= mathSpans[nextMathSpan].end) {
      nextMathSpan += 1;
    }
    const span = mathSpans[nextMathSpan];
    return span !== undefined && start >= span.start && end <= span.end;
  });
  if (!eligible) {
    return [];
  }

  const rejected: Array<number> = [];
  nextMathSpan = 0;
  for (const [index, line] of paragraphLines.entries()) {
    for (const run of lineRuns[index]) {
      const start = line.start + run.index;
      while (nextMathSpan < mathSpans.length && start >= mathSpans[nextMathSpan].end) {
        nextMathSpan += 1;
      }
      if (nextMathSpan === mathSpans.length || start < mathSpans[nextMathSpan].start) {
        for (let offset = 0; offset < run.length; offset += 1) {
          rejected.push(start + offset);
        }
      }
    }
  }
  return rejected;
}

function escapeRejectedWebDollars(tree: MarkdownRoot, source: string): string {
  let start = 0;
  const lines = source.split(/(\r\n|\r|\n)/).flatMap((text, index): Array<ReviewMathLine> => {
    const line = { text, start };
    start += text.length;
    return index % 2 === 0 ? [line] : [];
  });
  const rejected: Array<number> = [];
  for (const child of tree.children) {
    if (child.type === "paragraph") {
      for (const offset of readParagraphRejectedDollars(child, lines, source)) {
        rejected.push(offset);
      }
    } else if (child.type === "math") {
      const lineIndex = child.position!.start.line - 1;
      const line = lines[lineIndex];
      const runs = readDollarRuns(line.text);
      const opening = runs.find((run) => line.start + run.index >= child.position!.start.offset!);
      const display = readDisplayMathSpan(lines, lineIndex, runs);
      if (opening !== undefined && display?.start !== child.position!.start.offset) {
        for (let offset = 0; offset < opening.length; offset += 1) {
          rejected.push(line.start + opening.index + offset);
        }
      }
    }
  }
  const parts: Array<string> = [];
  start = 0;
  for (const offset of [...new Set(rejected)].sort((left, right) => left - right)) {
    parts.push(source.slice(start, offset), "\\");
    start = offset;
  }
  parts.push(source.slice(start));
  return parts.join("");
}

function parseWebImageMarkdown(markdown: string): MarkdownRoot {
  let source = normalizeWebListSymbols(markdown);
  if (!source.includes("$")) {
    const tree = gfmParser.parse(source);
    assertConvertibleTree(tree);
    return tree;
  }
  // The Web math transform turns every math node into a formula or literal text.
  // Both are image-free. The escape pass is what can return swallowed source to Markdown.
  for (let pass = 0; pass <= maximumMathPasses; pass += 1) {
    const tree = mathParser.parse(source);
    if (assertConvertibleTree(tree)) {
      return tree;
    }
    const escaped = escapeRejectedWebDollars(tree, source);
    if (escaped === source) {
      return tree;
    }
    source = escaped;
  }
  throw new HttpError(
    400,
    "Managed image Markdown has too many interacting math delimiters. Simplify the math or escape literal dollars and retry.",
    "MARKDOWN_COMPLEXITY_LIMIT_EXCEEDED",
  );
}

function isWebManagedMediaLink(href: string): boolean {
  // ReviewMarkdownAnchor accepts any nonempty asset ID before the query or fragment.
  const reference = /^fcasset:\/*([^/?#][^?#]*)/i.exec(href.trim());
  return reference !== null && reference[1].trim() !== "";
}

export function* extractWebManagedImageUrls(markdown: string): Iterable<string> {
  // Conversion resolves image definitions and emits children of referenced GFM footnotes.
  const tree = toHast(parseWebImageMarkdown(markdown));
  if (tree.type !== "root") {
    throw new Error("Card Markdown conversion returned a non-root node");
  }
  const pending = [...tree.children];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type !== "element") {
      continue;
    }
    const href = node.properties.href;
    if (node.tagName === "a" && typeof href === "string" && isWebManagedMediaLink(href)) {
      continue;
    }
    const url = node.properties.src;
    if (node.tagName === "img" && typeof url === "string" && /^fcasset:/i.test(url)) {
      yield url;
    }
    for (const child of node.children) {
      pending.push(child);
    }
  }
}
