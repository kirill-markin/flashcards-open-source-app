import {
  advanceMarkdownLogicalInspectionToNextLine,
  type MarkdownLogicalInspection,
  type MarkdownLogicalLineContext,
} from "./lexer";

type MarkdownOpaqueSpanStart = MarkdownLogicalLineContext & Readonly<MarkdownLogicalInspection>;

const enum MarkdownOpaqueDelimiter {
  Comment = 0,
  ProcessingInstruction = 1,
  Declaration = 2,
  Cdata = 3,
  SingleQuote = 4,
  DoubleQuote = 5,
  Count = 6,
}

function isAsciiLetter(character: string | undefined): boolean {
  return character !== undefined
    && (
      (character >= "A" && character <= "Z")
      || (character >= "a" && character <= "z")
    );
}

function isAsciiDigit(character: string | undefined): boolean {
  return character !== undefined && character >= "0" && character <= "9";
}

function isAsciiAlphanumeric(character: string | undefined): boolean {
  return isAsciiLetter(character) || isAsciiDigit(character);
}

function isMarkdownAutolinkSchemeCharacter(character: string | undefined): boolean {
  return isAsciiAlphanumeric(character)
    || character === "."
    || character === "+"
    || character === "-";
}

function isMarkdownEmailLocalCharacter(character: string | undefined): boolean {
  return isAsciiAlphanumeric(character)
    || character === "."
    || character === "!"
    || character === "#"
    || character === "$"
    || character === "%"
    || character === "&"
    || character === "'"
    || character === "*"
    || character === "+"
    || character === "/"
    || character === "="
    || character === "?"
    || character === "^"
    || character === "_"
    || character === "`"
    || character === "{"
    || character === "|"
    || character === "}"
    || character === "~"
    || character === "-";
}

function matchMarkdownEmailAutolinkEnd(
  markdown: string,
  startIndex: number,
  lineEndIndex: number,
): number | null {
  let cursorIndex = startIndex + 1;
  const localStartIndex = cursorIndex;
  while (
    cursorIndex < lineEndIndex
    && isMarkdownEmailLocalCharacter(markdown[cursorIndex])
  ) {
    cursorIndex += 1;
  }
  if (cursorIndex === localStartIndex || markdown[cursorIndex] !== "@") {
    return null;
  }

  cursorIndex += 1;
  let domainLabelLength = 0;
  let domainLabelEndsWithAlphanumeric = false;
  while (cursorIndex < lineEndIndex) {
    const character = markdown[cursorIndex];
    if (isAsciiAlphanumeric(character)) {
      domainLabelLength += 1;
      if (domainLabelLength > 63) return null;
      domainLabelEndsWithAlphanumeric = true;
      cursorIndex += 1;
      continue;
    }
    if (character === "-") {
      if (domainLabelLength === 0) return null;
      domainLabelLength += 1;
      if (domainLabelLength > 63) return null;
      domainLabelEndsWithAlphanumeric = false;
      cursorIndex += 1;
      continue;
    }
    if (character === ".") {
      if (!domainLabelEndsWithAlphanumeric) return null;
      domainLabelLength = 0;
      domainLabelEndsWithAlphanumeric = false;
      cursorIndex += 1;
      continue;
    }
    if (character === ">" && domainLabelEndsWithAlphanumeric) {
      return cursorIndex + 1;
    }
    return null;
  }
  return null;
}

function matchMarkdownUriAutolinkEnd(
  markdown: string,
  startIndex: number,
  lineEndIndex: number,
): number | null {
  let cursorIndex = startIndex + 1;
  if (!isAsciiLetter(markdown[cursorIndex])) return null;

  cursorIndex += 1;
  let schemeLength = 1;
  while (
    cursorIndex < lineEndIndex
    && schemeLength < 32
    && isMarkdownAutolinkSchemeCharacter(markdown[cursorIndex])
  ) {
    schemeLength += 1;
    cursorIndex += 1;
  }
  if (schemeLength < 2 || markdown[cursorIndex] !== ":") {
    return null;
  }

  cursorIndex += 1;
  while (cursorIndex < lineEndIndex) {
    const character = markdown[cursorIndex];
    if (character === ">") return cursorIndex + 1;
    const characterCode = markdown.charCodeAt(cursorIndex);
    if (
      character === "<"
      || characterCode <= 0x20
      || characterCode === 0x7f
    ) {
      return null;
    }
    cursorIndex += 1;
  }
  return null;
}

function matchesMarkdownDelimiterAt(
  markdown: string,
  startIndex: number,
  delimiter: string,
  lineEndIndex: number,
): boolean {
  if (startIndex + delimiter.length > lineEndIndex) return false;
  for (let offset = 0; offset < delimiter.length; offset += 1) {
    if (markdown[startIndex + offset] !== delimiter[offset]) return false;
  }
  return true;
}

function scanMarkdownOpaqueDelimiterEnd(
  state: MarkdownOpaqueSpanStart,
  inspection: MarkdownLogicalInspection,
  delimiter: string,
  delimiterKind: MarkdownOpaqueDelimiter,
  delimiterFailures: Uint8Array,
): number | null {
  if (delimiterFailures[delimiterKind] !== 0) return null;

  while (true) {
    while (inspection.cursorIndex < inspection.lineEndIndex) {
      if (
        matchesMarkdownDelimiterAt(
          state.markdown,
          inspection.cursorIndex,
          delimiter,
          inspection.lineEndIndex,
        )
      ) {
        return inspection.cursorIndex + delimiter.length;
      }
      inspection.cursorIndex += 1;
    }
    if (!advanceMarkdownLogicalInspectionToNextLine(state, inspection)) {
      delimiterFailures[delimiterKind] = 1;
      return null;
    }
  }
}

function matchMarkdownInlineHtmlCommentEnd(
  state: MarkdownOpaqueSpanStart,
  startIndex: number,
  delimiterFailures: Uint8Array,
): number | null {
  if (state.markdown[startIndex + 4] === ">") {
    return startIndex + 5;
  }
  if (
    state.markdown[startIndex + 4] === "-"
    && state.markdown[startIndex + 5] === ">"
  ) {
    return startIndex + 6;
  }
  return scanMarkdownOpaqueDelimiterEnd(
    state,
    {
      cursorIndex: startIndex + 4,
      lineIndex: state.lineIndex,
      lineEndIndex: state.lineEndIndex,
    },
    "-->",
    MarkdownOpaqueDelimiter.Comment,
    delimiterFailures,
  );
}

function matchMarkdownInlineHtmlDeclarationEnd(
  state: MarkdownOpaqueSpanStart,
  startIndex: number,
  delimiterFailures: Uint8Array,
): number | null {
  let cursorIndex = startIndex + 2;
  if (!isAsciiLetter(state.markdown[cursorIndex])) return null;
  while (isAsciiLetter(state.markdown[cursorIndex])) {
    cursorIndex += 1;
  }
  return scanMarkdownOpaqueDelimiterEnd(
    state,
    {
      cursorIndex,
      lineIndex: state.lineIndex,
      lineEndIndex: state.lineEndIndex,
    },
    ">",
    MarkdownOpaqueDelimiter.Declaration,
    delimiterFailures,
  );
}

function isMarkdownInlineHtmlWhitespace(character: string | undefined): boolean {
  return character === " " || character === "\t";
}

function skipMarkdownInlineHtmlWhitespace(
  state: MarkdownOpaqueSpanStart,
  inspection: MarkdownLogicalInspection,
): boolean {
  let consumedWhitespace = false;
  while (true) {
    while (
      inspection.cursorIndex < inspection.lineEndIndex
      && isMarkdownInlineHtmlWhitespace(state.markdown[inspection.cursorIndex])
    ) {
      inspection.cursorIndex += 1;
      consumedWhitespace = true;
    }
    if (inspection.cursorIndex < inspection.lineEndIndex) {
      return consumedWhitespace;
    }
    if (!advanceMarkdownLogicalInspectionToNextLine(state, inspection)) {
      return consumedWhitespace;
    }
    consumedWhitespace = true;
  }
}

function isMarkdownInlineHtmlAttributeNameStart(character: string | undefined): boolean {
  return isAsciiLetter(character) || character === "_" || character === ":";
}

function isMarkdownInlineHtmlAttributeNameCharacter(character: string | undefined): boolean {
  return isMarkdownInlineHtmlAttributeNameStart(character)
    || isAsciiDigit(character)
    || character === "."
    || character === "-";
}

function isMarkdownInlineHtmlUnquotedValueCharacter(character: string | undefined): boolean {
  return character !== undefined
    && character !== " "
    && character !== "\t"
    && character !== "\r"
    && character !== "\n"
    && character !== "\""
    && character !== "'"
    && character !== "="
    && character !== "<"
    && character !== ">"
    && character !== "`";
}

function scanMarkdownInlineHtmlQuotedValueEnd(
  state: MarkdownOpaqueSpanStart,
  inspection: MarkdownLogicalInspection,
  quote: "\"" | "'",
  delimiterFailures: Uint8Array,
): number | null {
  const delimiterKind = quote === "\""
    ? MarkdownOpaqueDelimiter.DoubleQuote
    : MarkdownOpaqueDelimiter.SingleQuote;
  if (delimiterFailures[delimiterKind] !== 0) return null;

  while (true) {
    while (
      inspection.cursorIndex < inspection.lineEndIndex
      && state.markdown[inspection.cursorIndex] !== quote
    ) {
      inspection.cursorIndex += 1;
    }
    if (inspection.cursorIndex < inspection.lineEndIndex) {
      inspection.cursorIndex += 1;
      return inspection.cursorIndex;
    }
    if (!advanceMarkdownLogicalInspectionToNextLine(state, inspection)) {
      delimiterFailures[delimiterKind] = 1;
      return null;
    }
  }
}

function matchMarkdownInlineHtmlOpeningTagEnd(
  state: MarkdownOpaqueSpanStart,
  startIndex: number,
  delimiterFailures: Uint8Array,
): number | null {
  const markdown = state.markdown;
  const inspection: MarkdownLogicalInspection = {
    cursorIndex: startIndex + 1,
    lineIndex: state.lineIndex,
    lineEndIndex: state.lineEndIndex,
  };
  if (!isAsciiLetter(markdown[inspection.cursorIndex])) return null;

  inspection.cursorIndex += 1;
  while (
    inspection.cursorIndex < inspection.lineEndIndex
    && (
      isAsciiAlphanumeric(markdown[inspection.cursorIndex])
      || markdown[inspection.cursorIndex] === "-"
    )
  ) {
    inspection.cursorIndex += 1;
  }

  while (true) {
    if (markdown[inspection.cursorIndex] === ">") {
      return inspection.cursorIndex + 1;
    }
    if (
      markdown[inspection.cursorIndex] === "/"
      && markdown[inspection.cursorIndex + 1] === ">"
    ) {
      return inspection.cursorIndex + 2;
    }

    if (!skipMarkdownInlineHtmlWhitespace(state, inspection)) return null;
    if (markdown[inspection.cursorIndex] === ">") {
      return inspection.cursorIndex + 1;
    }
    if (
      markdown[inspection.cursorIndex] === "/"
      && markdown[inspection.cursorIndex + 1] === ">"
    ) {
      return inspection.cursorIndex + 2;
    }
    if (!isMarkdownInlineHtmlAttributeNameStart(markdown[inspection.cursorIndex])) {
      return null;
    }

    inspection.cursorIndex += 1;
    while (
      inspection.cursorIndex < inspection.lineEndIndex
      && isMarkdownInlineHtmlAttributeNameCharacter(markdown[inspection.cursorIndex])
    ) {
      inspection.cursorIndex += 1;
    }

    const equalsInspection: MarkdownLogicalInspection = { ...inspection };
    skipMarkdownInlineHtmlWhitespace(state, equalsInspection);
    if (markdown[equalsInspection.cursorIndex] !== "=") {
      continue;
    }

    inspection.cursorIndex = equalsInspection.cursorIndex + 1;
    inspection.lineIndex = equalsInspection.lineIndex;
    inspection.lineEndIndex = equalsInspection.lineEndIndex;
    skipMarkdownInlineHtmlWhitespace(state, inspection);
    const quote = markdown[inspection.cursorIndex];
    if (quote === "\"" || quote === "'") {
      inspection.cursorIndex += 1;
      const quotedValueEndIndex = scanMarkdownInlineHtmlQuotedValueEnd(
        state,
        inspection,
        quote,
        delimiterFailures,
      );
      if (quotedValueEndIndex === null) return null;
      continue;
    }

    const valueStartIndex = inspection.cursorIndex;
    while (
      inspection.cursorIndex < inspection.lineEndIndex
      && isMarkdownInlineHtmlUnquotedValueCharacter(markdown[inspection.cursorIndex])
    ) {
      inspection.cursorIndex += 1;
    }
    if (inspection.cursorIndex === valueStartIndex) return null;
  }
}

function matchMarkdownInlineHtmlClosingTagEnd(
  state: MarkdownOpaqueSpanStart,
  startIndex: number,
): number | null {
  const markdown = state.markdown;
  const inspection: MarkdownLogicalInspection = {
    cursorIndex: startIndex + 2,
    lineIndex: state.lineIndex,
    lineEndIndex: state.lineEndIndex,
  };
  if (!isAsciiLetter(markdown[inspection.cursorIndex])) return null;
  inspection.cursorIndex += 1;
  while (
    inspection.cursorIndex < inspection.lineEndIndex
    && (
      isAsciiAlphanumeric(markdown[inspection.cursorIndex])
      || markdown[inspection.cursorIndex] === "-"
    )
  ) {
    inspection.cursorIndex += 1;
  }
  skipMarkdownInlineHtmlWhitespace(state, inspection);
  return markdown[inspection.cursorIndex] === ">" ? inspection.cursorIndex + 1 : null;
}

function matchMarkdownInlineHtmlEnd(
  state: MarkdownOpaqueSpanStart,
  startIndex: number,
  delimiterFailures: Uint8Array,
): number | null {
  const markdown = state.markdown;
  if (markdown[startIndex + 1] === "/") {
    return matchMarkdownInlineHtmlClosingTagEnd(state, startIndex);
  }
  if (matchesMarkdownDelimiterAt(markdown, startIndex, "<!--", state.lineEndIndex)) {
    return matchMarkdownInlineHtmlCommentEnd(state, startIndex, delimiterFailures);
  }
  if (matchesMarkdownDelimiterAt(markdown, startIndex, "<?", state.lineEndIndex)) {
    return scanMarkdownOpaqueDelimiterEnd(
      state,
      {
        cursorIndex: startIndex + 2,
        lineIndex: state.lineIndex,
        lineEndIndex: state.lineEndIndex,
      },
      "?>",
      MarkdownOpaqueDelimiter.ProcessingInstruction,
      delimiterFailures,
    );
  }
  if (matchesMarkdownDelimiterAt(markdown, startIndex, "<![CDATA[", state.lineEndIndex)) {
    return scanMarkdownOpaqueDelimiterEnd(
      state,
      {
        cursorIndex: startIndex + 9,
        lineIndex: state.lineIndex,
        lineEndIndex: state.lineEndIndex,
      },
      "]]>",
      MarkdownOpaqueDelimiter.Cdata,
      delimiterFailures,
    );
  }
  if (matchesMarkdownDelimiterAt(markdown, startIndex, "<!", state.lineEndIndex)) {
    return matchMarkdownInlineHtmlDeclarationEnd(state, startIndex, delimiterFailures);
  }
  return matchMarkdownInlineHtmlOpeningTagEnd(state, startIndex, delimiterFailures);
}

export function createMarkdownOpaqueSpanMatcher(): Readonly<{
  matchEnd: (state: MarkdownOpaqueSpanStart) => number | null;
  reset: () => void;
}> {
  const delimiterFailures = new Uint8Array(MarkdownOpaqueDelimiter.Count);

  return {
    matchEnd(state) {
      const startIndex = state.cursorIndex;
      return matchMarkdownEmailAutolinkEnd(
        state.markdown,
        startIndex,
        state.lineEndIndex,
      ) ?? matchMarkdownUriAutolinkEnd(
        state.markdown,
        startIndex,
        state.lineEndIndex,
      ) ?? matchMarkdownInlineHtmlEnd(state, startIndex, delimiterFailures);
    },
    reset() {
      delimiterFailures.fill(0);
    },
  };
}
