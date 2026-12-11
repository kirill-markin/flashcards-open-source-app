type DollarRun = Readonly<{ index: number; length: number }>;

export type SourceSpan = Readonly<{ start: number; end: number }>;
export type ReviewMathLine = Readonly<{ text: string; start: number }>;

export const reviewGraphemes = new Intl.Segmenter("und", { granularity: "grapheme" });
export const blankMathLine = /^[ \t]*(?![\s\S])/;

export function readDollarRuns(line: string): ReadonlyArray<DollarRun> {
  const runs: Array<DollarRun> = [];
  for (const match of line.matchAll(/\\[\s\S]|\$+/g)) {
    if (match[0][0] === "$") {
      runs.push({ index: match.index, length: match[0].length });
    }
  }
  return runs;
}

export function readIosDollarRuns(line: string): ReadonlyArray<DollarRun> {
  const runs: Array<{ index: number; length: number }> = [];
  let escaped = false;
  for (const { segment, index } of reviewGraphemes.segment(line)) {
    if (!escaped && segment === "$") {
      const previous = runs.at(-1);
      if (previous !== undefined && previous.index + previous.length === index) {
        previous.length += 1;
      } else {
        runs.push({ index, length: 1 });
      }
    }
    escaped = !escaped && segment === "\\";
  }
  return runs;
}

export function readDisplayMathSpan(
  lines: ReadonlyArray<ReviewMathLine>,
  lineIndex: number,
  runs: ReadonlyArray<DollarRun>,
): SourceSpan | null {
  const line = lines[lineIndex];
  const opening = runs[0];
  if (opening === undefined || opening.length < 2 || !/^ {0,3}$/.test(line.text.slice(0, opening.index))
    || !blankMathLine.test(lines[lineIndex - 1]?.text ?? "")) {
    return null;
  }

  const start = line.start + opening.index;
  const closing = runs[1];
  if (closing !== undefined) {
    const end = closing.index + closing.length;
    return closing.length === opening.length && blankMathLine.test(line.text.slice(end))
      && blankMathLine.test(lines[lineIndex + 1]?.text ?? "") ? { start, end: line.start + end } : null;
  }
  if (!blankMathLine.test(line.text.slice(opening.index + opening.length))) {
    return null;
  }
  for (let index = lineIndex + 1; index < lines.length; index += 1) {
    const candidate = lines[index];
    const closingRun = /^( {0,3})(\$+)[ \t]*(?![\s\S])/.exec(candidate.text);
    if (closingRun !== null) {
      return closingRun[2].length === opening.length
        ? { start, end: candidate.start + closingRun[1].length + opening.length }
        : null;
    }
  }
  return null;
}

export function readInlineMathSpans(
  line: ReviewMathLine,
  runs: ReadonlyArray<DollarRun>,
  readAdjacentCharacter: (index: number) => string | undefined,
): ReadonlyArray<SourceSpan> {
  const spans: Array<SourceSpan> = [];
  for (let index = 0; index + 1 < runs.length; index += 1) {
    const opening = runs[index];
    if (opening.length !== 1 || blankMathLine.test(readAdjacentCharacter(opening.index + 1) ?? "")) {
      continue;
    }
    const closing = runs[index + 1];
    if (closing.length !== 1) {
      index += 1;
      continue;
    }
    if (blankMathLine.test(readAdjacentCharacter(closing.index - 1) ?? "")
      || /^[0-9]$/.test(readAdjacentCharacter(closing.index + 1) ?? "")) {
      continue;
    }
    spans.push({ start: line.start + opening.index, end: line.start + closing.index + 1 });
    index += 1;
  }
  return spans;
}
