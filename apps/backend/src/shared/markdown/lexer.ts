import {
  countRepeatedCharacter,
  MarkdownBlockKind,
  MarkdownLineField,
  markdownLineChunkCapacity,
  type MarkdownBlockScan,
} from "./blockScanner";

export type MarkdownInlineScan = readonly [startIndex: number, endIndex: number];
export type MarkdownInlineScanKind = "whitespace" | "bare" | "angled" | "\"" | "'" | "(";

export type MarkdownLogicalLineContext = Readonly<{
  markdown: string;
  blockScan: MarkdownBlockScan;
  rangeEndIndex: number;
  paragraphId: number;
  containerStackId: number;
}>;

export type MarkdownLogicalInspection = {
  cursorIndex: number;
  lineIndex: number;
  lineEndIndex: number;
};

export type MarkdownInlineState = MarkdownLogicalLineContext & MarkdownLogicalInspection & {
  scans: Partial<Record<MarkdownInlineScanKind, MarkdownInlineScan>>;
};

export type MarkdownCodeStop = Readonly<{ markerLength: number; closingEndIndex: number }>;

export type MarkdownLinkDestinationRange = Readonly<{
  labelStartIndex: number;
  labelEndIndex: number;
  startIndex: number;
  endIndex: number;
  linkEndIndex: number;
  hasDestination: boolean;
  isImage: boolean;
}>;

type MarkdownLinkInspection = MarkdownLogicalInspection & {
  precedingBackslashCount: number;
  reentryIndex: number | null;
  activeCodeStop: MarkdownCodeStop | null;
  skippedSource: boolean;
};

type MarkdownLinkToken = Readonly<{ character: string; isEscaped: boolean }>;

export type MarkdownLinkAttempt =
  | Readonly<{
    kind: "destination";
    destination: MarkdownLinkDestinationRange;
    activeCodeStop: MarkdownCodeStop | null;
  }>
  | Readonly<{ kind: "failed"; resumeIndex: number }>;

const markdownMaximumLinkDestinationParenthesisDepth = 32;

export function getMarkdownLineField(
  blockScan: MarkdownBlockScan,
  lineIndex: number,
  field: MarkdownLineField,
): number {
  if (lineIndex < 0 || lineIndex >= blockScan.lines.lineCount) {
    throw new Error(`Markdown line index is out of range: ${lineIndex}.`);
  }
  const lineChunk = blockScan.lines.chunks[
    Math.floor(lineIndex / markdownLineChunkCapacity)
  ];
  if (lineChunk === undefined) {
    throw new Error(`Markdown line chunk is missing for line index ${lineIndex}.`);
  }
  const fieldStartIndex = (
    lineIndex % markdownLineChunkCapacity
  ) * blockScan.lines.fieldCount;
  return lineChunk[fieldStartIndex + field] ?? -1;
}

export type MarkdownNextLogicalLine = Readonly<{
  lineIndex: number;
  contentStartIndex: number;
  lineEndIndex: number;
}>;

export function getMarkdownInlineLineEndIndex(
  markdown: string,
  startIndex: number,
  structuralLineEndIndex: number,
): number {
  let cursorIndex = startIndex;
  while (
    cursorIndex < structuralLineEndIndex
    && markdown[cursorIndex] !== "\r"
  ) {
    cursorIndex += 1;
  }
  return cursorIndex;
}

export function getMarkdownNextLogicalLine(
  blockScan: MarkdownBlockScan,
  lineIndex: number,
  rangeEndIndex: number,
  paragraphId: number,
  containerStackId: number,
): MarkdownNextLogicalLine | null {
  const nextLineStartIndex = getMarkdownLineField(
    blockScan,
    lineIndex,
    MarkdownLineField.NextStartIndex,
  );
  if (nextLineStartIndex >= rangeEndIndex) {
    return null;
  }

  const nextLineIndex = lineIndex + 1;
  if (
    nextLineIndex >= blockScan.lines.lineCount
    || getMarkdownLineField(
      blockScan,
      nextLineIndex,
      MarkdownLineField.StartIndex,
    ) !== nextLineStartIndex
    || getMarkdownLineField(
      blockScan,
      nextLineIndex,
      MarkdownLineField.ParagraphId,
    ) !== paragraphId
    || getMarkdownLineField(
      blockScan,
      nextLineIndex,
      MarkdownLineField.ContainerStackId,
    ) !== containerStackId
    || getMarkdownLineField(
      blockScan,
      nextLineIndex,
      MarkdownLineField.BlockKind,
    ) !== MarkdownBlockKind.Prose
  ) {
    return null;
  }

  const contentStartIndex = getMarkdownLineField(
    blockScan,
    nextLineIndex,
    MarkdownLineField.ContentStartIndex,
  );
  const lineEndIndex = getMarkdownLineField(
    blockScan,
    nextLineIndex,
    MarkdownLineField.EndIndex,
  );
  if (contentStartIndex >= lineEndIndex) {
    return null;
  }
  return { lineIndex: nextLineIndex, contentStartIndex, lineEndIndex };
}

export function advanceMarkdownLogicalInspectionToNextLine(
  context: MarkdownLogicalLineContext,
  inspection: MarkdownLogicalInspection,
): boolean {
  if (
    inspection.lineEndIndex !== getMarkdownLineField(
      context.blockScan,
      inspection.lineIndex,
      MarkdownLineField.EndIndex,
    )
  ) {
    return false;
  }
  const nextLine = getMarkdownNextLogicalLine(
    context.blockScan,
    inspection.lineIndex,
    context.rangeEndIndex,
    context.paragraphId,
    context.containerStackId,
  );
  if (nextLine === null) return false;

  inspection.cursorIndex = nextLine.contentStartIndex;
  inspection.lineIndex = nextLine.lineIndex;
  inspection.lineEndIndex = getMarkdownInlineLineEndIndex(
    context.markdown,
    nextLine.contentStartIndex,
    nextLine.lineEndIndex,
  );
  return true;
}

function advanceMarkdownLinkInspectionToNextLine(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
): boolean {
  if (!advanceMarkdownLogicalInspectionToNextLine(state, inspection)) {
    return false;
  }
  inspection.precedingBackslashCount = 0;
  inspection.skippedSource = true;
  return true;
}

function getCachedScanEndIndex(
  state: MarkdownInlineState,
  scanKind: MarkdownInlineScanKind,
  index: number,
): number | null {
  const scan = state.scans[scanKind];
  if (scan === undefined || index < scan[0] || index > scan[1]) {
    return null;
  }
  return scan[1];
}

function consumeMarkdownLinkToken(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): MarkdownLinkToken {
  const character = state.markdown[inspection.cursorIndex] ?? "";
  if (
    inspection.reentryIndex === null
    && (
      character === "\\"
      || character === "`"
      || character === "["
      || character === "]"
      || character === "!"
      || character === "<"
    )
  ) {
    inspection.reentryIndex = inspection.cursorIndex;
  }

  if (character === "\\") {
    inspection.precedingBackslashCount += 1;
    inspection.cursorIndex += 1;
    return { character, isEscaped: false };
  }

  const isEscaped = inspection.precedingBackslashCount % 2 === 1;
  inspection.precedingBackslashCount = 0;
  if (character === "`") {
    const markerLength = countRepeatedCharacter(state.markdown, inspection.cursorIndex, "`");
    const closingEndIndex = inspection.cursorIndex + markerLength;
    if (
      !isEscaped
      && closingEndIndex <= endIndex
      && inspection.activeCodeStop === null
      && codeFrameIndexByMarkerLength.has(markerLength)
    ) {
      inspection.activeCodeStop = { markerLength, closingEndIndex };
    }
    inspection.cursorIndex = closingEndIndex;
  } else {
    inspection.cursorIndex += 1;
  }

  return { character, isEscaped };
}

function advanceMarkdownLinkInspectionToCachedEnd(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
  cachedEndIndex: number,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): void {
  while (
    inspection.cursorIndex < cachedEndIndex
    && inspection.reentryIndex === null
  ) {
    consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  }
  if (inspection.cursorIndex < cachedEndIndex) {
    inspection.cursorIndex = cachedEndIndex;
    inspection.precedingBackslashCount = 0;
    inspection.skippedSource = true;
  }
}

function skipMarkdownLinkWhitespace(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): boolean {
  const startIndex = inspection.cursorIndex;
  const cachedEndIndex = getCachedScanEndIndex(state, "whitespace", inspection.cursorIndex);
  if (cachedEndIndex !== null) {
    inspection.cursorIndex = cachedEndIndex;
    inspection.precedingBackslashCount = 0;
    return inspection.cursorIndex > startIndex;
  }

  const startLineIndex = inspection.lineIndex;
  while (
    inspection.cursorIndex < inspection.lineEndIndex
    && (
      state.markdown[inspection.cursorIndex] === " "
      || state.markdown[inspection.cursorIndex] === "\t"
    )
  ) {
    consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  }
  if (inspection.cursorIndex === inspection.lineEndIndex) {
    advanceMarkdownLinkInspectionToNextLine(state, inspection);
    while (
      inspection.cursorIndex < inspection.lineEndIndex
      && (
        state.markdown[inspection.cursorIndex] === " "
        || state.markdown[inspection.cursorIndex] === "\t"
      )
    ) {
      consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
    }
  }
  if (inspection.lineIndex === startLineIndex) {
    state.scans.whitespace = [startIndex, inspection.cursorIndex];
  }
  return inspection.cursorIndex > startIndex || inspection.lineIndex !== startLineIndex;
}

function findActiveCodeStopInRange(
  markdown: string,
  startIndex: number,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): MarkdownCodeStop | null {
  let cursorIndex = startIndex;
  let precedingBackslashCount = 0;
  while (cursorIndex < endIndex) {
    const character = markdown[cursorIndex];
    if (character === "\\") {
      precedingBackslashCount += 1;
      cursorIndex += 1;
      continue;
    }

    const isEscaped = precedingBackslashCount % 2 === 1;
    precedingBackslashCount = 0;
    if (character !== "`") {
      cursorIndex += 1;
      continue;
    }

    const markerLength = countRepeatedCharacter(markdown, cursorIndex, "`");
    const closingEndIndex = cursorIndex + markerLength;
    if (
      !isEscaped
      && closingEndIndex <= endIndex
      && codeFrameIndexByMarkerLength.has(markerLength)
    ) {
      return { markerLength, closingEndIndex };
    }
    cursorIndex = closingEndIndex;
  }
  return null;
}

function createFailedMarkdownLinkAttempt(
  inspection: MarkdownLinkInspection,
): MarkdownLinkAttempt {
  return {
    kind: "failed",
    resumeIndex: inspection.reentryIndex ?? inspection.cursorIndex,
  };
}

function isMarkdownLinkDestinationControl(character: string | undefined): boolean {
  if (character === undefined) return false;
  const characterCode = character.charCodeAt(0);
  return characterCode <= 0x1f || characterCode === 0x7f;
}

function scanMarkdownAngleDestinationEnd(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): number | null {
  const markdown = state.markdown;
  consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  const destinationStartIndex = inspection.cursorIndex;
  const cachedEndIndex = getCachedScanEndIndex(state, "angled", destinationStartIndex);
  if (cachedEndIndex !== null) {
    advanceMarkdownLinkInspectionToCachedEnd(
      state,
      inspection,
      cachedEndIndex,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (
      inspection.cursorIndex >= inspection.lineEndIndex
      || markdown[inspection.cursorIndex] !== ">"
    ) {
      return null;
    }
    const destinationEndIndex = inspection.cursorIndex;
    consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
    return destinationEndIndex;
  }

  let canCacheScan = true;
  while (inspection.cursorIndex < inspection.lineEndIndex) {
    const tokenStartIndex = inspection.cursorIndex;
    const token = consumeMarkdownLinkToken(
      state,
      inspection,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (token.character === "\\") {
      canCacheScan = false;
      continue;
    }
    if (token.character === ">" && !token.isEscaped) {
      if (canCacheScan) {
        state.scans.angled = [destinationStartIndex, tokenStartIndex];
      }
      return tokenStartIndex;
    }
    if (token.character === "<" && !token.isEscaped) {
      return null;
    }
  }

  if (canCacheScan) {
    state.scans.angled = [destinationStartIndex, inspection.cursorIndex];
  }
  return null;
}

function scanMarkdownBareDestinationEnd(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): number | null {
  const destinationStartIndex = inspection.cursorIndex;
  const cachedEndIndex = getCachedScanEndIndex(state, "bare", destinationStartIndex);
  if (cachedEndIndex !== null) {
    advanceMarkdownLinkInspectionToCachedEnd(
      state,
      inspection,
      cachedEndIndex,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    return inspection.cursorIndex > destinationStartIndex
      ? inspection.cursorIndex
      : null;
  }

  let parenthesisDepth = 0;
  let canCacheScan = true;
  while (inspection.cursorIndex < inspection.lineEndIndex) {
    const character = state.markdown[inspection.cursorIndex];
    if (character === " " || character === "\t") {
      break;
    }
    if (isMarkdownLinkDestinationControl(character)) {
      return null;
    }

    const tokenStartIndex = inspection.cursorIndex;
    const token = consumeMarkdownLinkToken(
      state,
      inspection,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (token.character === "\\") {
      canCacheScan = false;
      continue;
    }
    if (token.isEscaped) {
      continue;
    }
    if (token.character === "(") {
      canCacheScan = false;
      parenthesisDepth += 1;
      if (parenthesisDepth > markdownMaximumLinkDestinationParenthesisDepth) {
        return null;
      }
      continue;
    }
    if (token.character !== ")") {
      continue;
    }
    if (parenthesisDepth === 0) {
      inspection.cursorIndex = tokenStartIndex;
      inspection.precedingBackslashCount = 0;
      break;
    }
    canCacheScan = false;
    parenthesisDepth -= 1;
  }

  if (
    inspection.cursorIndex === destinationStartIndex
    || parenthesisDepth !== 0
  ) {
    return null;
  }
  if (canCacheScan) {
    state.scans.bare = [destinationStartIndex, inspection.cursorIndex];
  }
  return inspection.cursorIndex;
}

function scanMarkdownLinkTitle(
  state: MarkdownInlineState,
  inspection: MarkdownLinkInspection,
  endIndex: number,
  titleDelimiter: "\"" | "'" | "(",
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): boolean {
  consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  const titleStartIndex = inspection.cursorIndex;
  const titleClosingDelimiter = titleDelimiter === "(" ? ")" : titleDelimiter;
  const cachedEndIndex = getCachedScanEndIndex(state, titleDelimiter, titleStartIndex);
  if (cachedEndIndex !== null) {
    advanceMarkdownLinkInspectionToCachedEnd(
      state,
      inspection,
      cachedEndIndex,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (
      inspection.cursorIndex >= inspection.lineEndIndex
      || state.markdown[inspection.cursorIndex] !== titleClosingDelimiter
    ) {
      return false;
    }
    consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
    return true;
  }

  let canCacheScan = true;
  while (true) {
    if (inspection.cursorIndex >= inspection.lineEndIndex) {
      if (!advanceMarkdownLinkInspectionToNextLine(state, inspection)) {
        if (canCacheScan) {
          state.scans[titleDelimiter] = [titleStartIndex, inspection.cursorIndex];
        }
        return false;
      }
      canCacheScan = false;
      continue;
    }
    const tokenStartIndex = inspection.cursorIndex;
    const token = consumeMarkdownLinkToken(
      state,
      inspection,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (token.character === "\\") {
      canCacheScan = false;
      continue;
    }
    if (
      titleDelimiter === "("
      && token.character === "("
      && !token.isEscaped
    ) {
      return false;
    }
    if (
      token.character === titleClosingDelimiter
      && !token.isEscaped
    ) {
      if (canCacheScan) {
        state.scans[titleDelimiter] = [titleStartIndex, tokenStartIndex];
      }
      return true;
    }
  }
}

export function parseMarkdownLinkDestinationAfterLabel(
  state: MarkdownInlineState,
  labelStartIndex: number,
  labelCloseIndex: number,
  isImage: boolean,
  endIndex: number,
  codeFrameIndexByMarkerLength: ReadonlyMap<number, number>,
): MarkdownLinkAttempt {
  const markdown = state.markdown;
  if (markdown[labelCloseIndex + 1] !== "(") {
    return { kind: "failed", resumeIndex: labelCloseIndex + 1 };
  }

  const inspection: MarkdownLinkInspection = {
    cursorIndex: labelCloseIndex + 1,
    lineIndex: state.lineIndex,
    lineEndIndex: state.lineEndIndex,
    precedingBackslashCount: 0,
    reentryIndex: null,
    activeCodeStop: null,
    skippedSource: false,
  };
  consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  skipMarkdownLinkWhitespace(state, inspection, endIndex, codeFrameIndexByMarkerLength);

  let destinationStartIndex = inspection.cursorIndex;
  let destinationEndIndex: number;
  let hasDestination = true;
  if (markdown[inspection.cursorIndex] === ")") {
    hasDestination = false;
    destinationEndIndex = destinationStartIndex;
  } else if (markdown[inspection.cursorIndex] === "<") {
    destinationStartIndex += 1;
    const scannedEndIndex = scanMarkdownAngleDestinationEnd(
      state,
      inspection,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (scannedEndIndex === null) {
      return createFailedMarkdownLinkAttempt(inspection);
    }
    destinationEndIndex = scannedEndIndex;
    hasDestination = destinationStartIndex < destinationEndIndex;
  } else {
    const scannedEndIndex = scanMarkdownBareDestinationEnd(
      state,
      inspection,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (scannedEndIndex === null) {
      return createFailedMarkdownLinkAttempt(inspection);
    }
    destinationEndIndex = scannedEndIndex;
  }

  if (!hasDestination && markdown[inspection.cursorIndex] === ")") {
    consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  } else {
    const hasTitleSeparator = skipMarkdownLinkWhitespace(
      state,
      inspection,
      endIndex,
      codeFrameIndexByMarkerLength,
    );
    if (markdown[inspection.cursorIndex] !== ")") {
      const titleDelimiter = markdown[inspection.cursorIndex];
      if (
        !hasTitleSeparator
        || (titleDelimiter !== "\"" && titleDelimiter !== "'" && titleDelimiter !== "(")
      ) {
        if (inspection.cursorIndex < inspection.lineEndIndex) {
          consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
        }
        return createFailedMarkdownLinkAttempt(inspection);
      }
      if (!scanMarkdownLinkTitle(
        state,
        inspection,
        endIndex,
        titleDelimiter,
        codeFrameIndexByMarkerLength,
      )) {
        return createFailedMarkdownLinkAttempt(inspection);
      }
      skipMarkdownLinkWhitespace(state, inspection, endIndex, codeFrameIndexByMarkerLength);
    }

    if (
      inspection.cursorIndex >= inspection.lineEndIndex
      || markdown[inspection.cursorIndex] !== ")"
    ) {
      if (inspection.cursorIndex < inspection.lineEndIndex) {
        consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
      }
      return createFailedMarkdownLinkAttempt(inspection);
    }
    consumeMarkdownLinkToken(state, inspection, endIndex, codeFrameIndexByMarkerLength);
  }

  const activeCodeStop = inspection.skippedSource
    ? findActiveCodeStopInRange(
      markdown,
      labelCloseIndex + 1,
      inspection.cursorIndex,
      codeFrameIndexByMarkerLength,
    )
    : inspection.activeCodeStop;
  return {
    kind: "destination",
    destination: {
      labelStartIndex,
      labelEndIndex: labelCloseIndex + 1,
      startIndex: destinationStartIndex,
      endIndex: destinationEndIndex,
      linkEndIndex: inspection.cursorIndex,
      hasDestination,
      isImage,
    },
    activeCodeStop,
  };
}
