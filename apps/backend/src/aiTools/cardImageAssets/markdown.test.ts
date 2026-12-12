import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../../shared/errors";
import {
  attachManagedImageToCardText,
  cardImageAltTextMaximumCodePoints,
  listManagedImageOccurrences,
  normalizeCardImageAltText,
  removeManagedImageFromCardText,
} from "./markdown";

const assetA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const assetB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const assetC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const assetNew = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function image(mediaAssetId: string, altText: string): string {
  return `![${altText}](fcasset:${mediaAssetId})`;
}

function expectHttpError(statusCode: number, code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.statusCode, statusCode);
    return true;
  };
}

// Raw Markdown the helpers must never touch: fenced code, inline code and LaTeX, each holding text
// that looks like a managed image so that a parser treating it as one would be caught.
const protectedMarkdown = [
  "Derive it with `![inline](fcasset:inline-code)` and $E = mc^2$ first.",
  "",
  "```markdown",
  `![fenced](fcasset:${assetC})`,
  "```",
  "",
  "$$",
  "\\int_0^1 x^2\\,dx = \\frac{1}{3}",
  "$$",
].join("\n");

test("listing returns managed images in source order with side-local positions", () => {
  const text = [
    `Intro ${image(assetA, "First diagram")} mid`,
    "",
    protectedMarkdown,
    "",
    `![Pending sketch](fcasset:${assetB}?state=pending) ![Broken render](fcasset:${assetC}?state=failed)`,
    "",
    `[Link, not image](fcasset:${assetNew}) ![External](https://example.test/a.png)`,
  ].join("\n");

  assert.deepEqual(
    listManagedImageOccurrences(text).map((occurrence) => ({
      position: occurrence.position,
      mediaAssetId: occurrence.mediaAssetId,
      state: occurrence.state,
      altText: occurrence.altText,
      source: occurrence.source,
    })),
    [
      { position: 1, mediaAssetId: assetA, state: "ready", altText: "First diagram", source: image(assetA, "First diagram") },
      {
        position: 2,
        mediaAssetId: assetB,
        state: "pending",
        altText: "Pending sketch",
        source: `![Pending sketch](fcasset:${assetB}?state=pending)`,
      },
      {
        position: 3,
        mediaAssetId: assetC,
        state: "failed",
        altText: "Broken render",
        source: `![Broken render](fcasset:${assetC}?state=failed)`,
      },
    ],
  );
  assert.deepEqual(listManagedImageOccurrences(""), []);
  assert.deepEqual(listManagedImageOccurrences(protectedMarkdown), []);
});

test("alt text is required to be meaningful and is written parser-safe", () => {
  assert.equal(
    normalizeCardImageAltText("  Krebs cycle:   inputs [acetyl-CoA] \\ outputs `ATP` | NADH  "),
    "Krebs cycle: inputs (acetyl-CoA) ＼ outputs 'ATP' ｜ NADH",
  );
  assert.equal(normalizeCardImageAltText("Цикл Кребса: входы и выходы"), "Цикл Кребса: входы и выходы");

  // Control characters, line breaks included, are refused by the existing generated-image alt text
  // contract rather than repaired, so a caller learns its label was not one line.
  for (const rejected of [
    "",
    "    ",
    "!!!",
    "image",
    " Photo ",
    "IMG_1234.jpg",
    "a\u0000b",
    "line one\nline two",
    "x".repeat(cardImageAltTextMaximumCodePoints + 1),
  ]) {
    assert.throws(
      () => normalizeCardImageAltText(rejected),
      expectHttpError(400, "CARD_IMAGE_ALT_TEXT_INVALID"),
      JSON.stringify(rejected.slice(0, 20)),
    );
  }
});

test("append is the default placement and leaves unrelated Markdown byte-identical", () => {
  const result = attachManagedImageToCardText(protectedMarkdown, {
    mediaAssetId: assetNew.toUpperCase(),
    altText: "Area under x squared",
    placement: { mode: "append" },
  });
  assert.deepEqual(result, {
    text: `${protectedMarkdown}\n\n${image(assetNew, "Area under x squared")}`,
    applied: true,
    position: 1,
  });

  // The canonical server append joins an image that ends the side, which clients already render as
  // a gallery; nothing else is ever joined.
  const gallery = attachManagedImageToCardText(`Answer\n\n${image(assetA, "One")}`, {
    mediaAssetId: assetB,
    altText: "Two of two",
    placement: { mode: "append" },
  });
  assert.deepEqual(gallery, {
    text: `Answer\n\n${image(assetA, "One")} ${image(assetB, "Two of two")}`,
    applied: true,
    position: 2,
  });
});

test("prepend adds a leading block and keeps every existing occurrence in order", () => {
  const original = `${image(assetA, "Existing first")}\n\n${protectedMarkdown}\n\n${image(assetB, "Existing last")}`;
  const result = attachManagedImageToCardText(original, {
    mediaAssetId: assetNew,
    altText: "Overview map",
    placement: { mode: "prepend" },
  });
  assert.deepEqual(result, {
    text: `${image(assetNew, "Overview map")}\n\n${original}`,
    applied: true,
    position: 1,
  });
  assert.deepEqual(
    listManagedImageOccurrences(result.text).map((occurrence) => occurrence.mediaAssetId),
    [assetNew, assetA, assetB],
  );

  assert.deepEqual(
    attachManagedImageToCardText("", { mediaAssetId: assetNew, altText: "Overview map", placement: { mode: "prepend" } }),
    { text: image(assetNew, "Overview map"), applied: true, position: 1 },
  );
});

test("append and prepend are idempotent for an asset the side already shows", () => {
  const original = `Answer\n\n${image(assetA, "Existing")}`;
  for (const mode of ["append", "prepend"] as const) {
    assert.deepEqual(
      attachManagedImageToCardText(original, {
        mediaAssetId: assetA,
        altText: "Different alt text",
        placement: { mode },
      }),
      { text: original, applied: false, position: 1 },
    );
  }
});

test("replacement rewrites exactly the selected occurrence in place", () => {
  const original = [
    `Before ${image(assetA, "Same asset, first")} between ${image(assetB, "Middle")} after`,
    "",
    protectedMarkdown,
    "",
    image(assetA, "Same asset, second"),
  ].join("\n");

  const result = attachManagedImageToCardText(original, {
    mediaAssetId: assetNew,
    altText: "Replacement diagram",
    placement: { mode: "replace", position: 3, expectedMediaAssetId: assetA.toUpperCase() },
  });
  assert.deepEqual(result, {
    text: original.slice(0, original.lastIndexOf("![")) + image(assetNew, "Replacement diagram"),
    applied: true,
    position: 3,
  });
  assert.deepEqual(
    listManagedImageOccurrences(result.text).map((occurrence) => occurrence.mediaAssetId),
    [assetA, assetB, assetNew],
  );

  // Same asset at the selected position is an alt-text correction, and an identical node is a no-op.
  const altOnly = attachManagedImageToCardText(original, {
    mediaAssetId: assetB,
    altText: "Middle, corrected",
    placement: { mode: "replace", position: 2, expectedMediaAssetId: assetB },
  });
  assert.equal(altOnly.applied, true);
  assert.equal(altOnly.text, original.replace(image(assetB, "Middle"), image(assetB, "Middle, corrected")));
  assert.deepEqual(
    attachManagedImageToCardText(original, {
      mediaAssetId: assetB,
      altText: "Middle",
      placement: { mode: "replace", position: 2, expectedMediaAssetId: assetB },
    }),
    { text: original, applied: false, position: 2 },
  );
});

test("replacement refuses a stale selection, a duplicate result and a pending image", () => {
  const original = `${image(assetA, "First")}\n\n${image(assetB, "Second")}\n\n![Preparing](fcasset:${assetC}?state=pending)`;
  const attach = (position: number, expectedMediaAssetId: string, mediaAssetId: string): unknown =>
    attachManagedImageToCardText(original, {
      mediaAssetId,
      altText: "Replacement diagram",
      placement: { mode: "replace", position, expectedMediaAssetId },
    });

  assert.throws(() => attach(2, assetA, assetNew), expectHttpError(409, "CARD_IMAGE_OCCURRENCE_MISMATCH"));
  assert.throws(() => attach(4, assetA, assetNew), expectHttpError(409, "CARD_IMAGE_OCCURRENCE_MISMATCH"));
  assert.throws(() => attach(0, assetA, assetNew), expectHttpError(400, "CARD_IMAGE_POSITION_INVALID"));
  assert.throws(() => attach(1.5, assetA, assetNew), expectHttpError(400, "CARD_IMAGE_POSITION_INVALID"));
  assert.throws(() => attach(1, assetA, assetB), expectHttpError(409, "CARD_IMAGE_ALREADY_ATTACHED"));
  assert.throws(() => attach(3, assetC, assetNew), expectHttpError(409, "CARD_IMAGE_PENDING"));
});

test("removal detaches only the selected occurrence and tidies only its own whitespace", () => {
  const a = image(assetA, "A");
  const b = image(assetB, "B");
  const c = image(assetC, "C");
  const cases: ReadonlyArray<readonly [label: string, text: string, position: number, assetId: string, expected: string]> = [
    ["trailing block", `Answer\n\n${a}`, 1, assetA, "Answer"],
    ["leading block", `${a}\n\nAnswer`, 1, assetA, "Answer"],
    ["middle block", `One\n\n${a}\n\nTwo`, 1, assetA, "One\n\nTwo"],
    ["soft-break line", `One\n${a}\nTwo`, 1, assetA, "One\nTwo"],
    ["gallery first", `${a} ${b} ${c}`, 1, assetA, `${b} ${c}`],
    ["gallery middle", `${a} ${b} ${c}`, 2, assetB, `${a} ${c}`],
    ["gallery last", `${a} ${b} ${c}`, 3, assetC, `${a} ${b}`],
    ["inline", `See ${a} here`, 1, assetA, "See here"],
    ["inline tight", `See(${a})here`, 1, assetA, "See()here"],
    ["line end keeps a hard break", `See ${a}  \nnext`, 1, assetA, "See  \nnext"],
    ["only content", a, 1, assetA, ""],
    ["duplicate asset, second copy", `${a}\n\ntext\n\n${a}`, 2, assetA, `${a}\n\ntext`],
    ["windows newlines", `One\r\n\r\n${a}\r\n\r\nTwo`, 1, assetA, "One\r\n\r\nTwo"],
    ["blockquote keeps its marker", `> ${a}\n\nAfter`, 1, assetA, ">\n\nAfter"],
  ];

  for (const [label, text, position, assetId, expected] of cases) {
    const result = removeManagedImageFromCardText(text, { position, expectedMediaAssetId: assetId });
    assert.equal(result.text, expected, label);
    assert.equal(result.removed.position, position, label);
    assert.equal(result.removed.mediaAssetId, assetId, label);
  }
});

test("removal preserves code, LaTeX and every other reference byte for byte", () => {
  const original = [
    `Lead ${image(assetA, "Keep me")}`,
    "",
    protectedMarkdown,
    "",
    image(assetB, "Remove me"),
    "",
    `Tail with [a link](fcasset:${assetB}) and ![External](https://example.test/a.png).`,
  ].join("\n");

  const result = removeManagedImageFromCardText(original, { position: 2, expectedMediaAssetId: assetB });
  assert.equal(result.text, original.replace(`${image(assetB, "Remove me")}\n\n`, ""));
  assert.equal(result.text.includes(protectedMarkdown), true);
  assert.equal(result.removed.altText, "Remove me");
  assert.deepEqual(
    listManagedImageOccurrences(result.text).map((occurrence) => occurrence.mediaAssetId),
    [assetA],
  );
});

test("removal refuses a stale selection, a pending image and a nested reference", () => {
  const text = `${image(assetA, "First")}\n\n![Preparing](fcasset:${assetB}?state=pending)\n\n![Failed](fcasset:${assetC}?state=failed)`;
  assert.throws(
    () => removeManagedImageFromCardText(text, { position: 1, expectedMediaAssetId: assetB }),
    expectHttpError(409, "CARD_IMAGE_OCCURRENCE_MISMATCH"),
  );
  assert.throws(
    () => removeManagedImageFromCardText(text, { position: 9, expectedMediaAssetId: assetA }),
    expectHttpError(409, "CARD_IMAGE_OCCURRENCE_MISMATCH"),
  );
  assert.throws(
    () => removeManagedImageFromCardText(text, { position: -1, expectedMediaAssetId: assetA }),
    expectHttpError(400, "CARD_IMAGE_POSITION_INVALID"),
  );
  assert.throws(
    () => removeManagedImageFromCardText(text, { position: 2, expectedMediaAssetId: assetB }),
    expectHttpError(409, "CARD_IMAGE_PENDING"),
  );
  // A failed marker is server-settled and safe to clean up.
  assert.equal(
    removeManagedImageFromCardText(text, { position: 3, expectedMediaAssetId: assetC }).text,
    `${image(assetA, "First")}\n\n![Preparing](fcasset:${assetB}?state=pending)`,
  );

  const nested = `![outer ![inner](fcasset:${assetA}) label](fcasset:${assetB})`;
  assert.deepEqual(
    listManagedImageOccurrences(nested).map((occurrence) => [occurrence.position, occurrence.mediaAssetId, occurrence.nested]),
    [[1, assetB, true], [2, assetA, true]],
  );
  assert.throws(
    () => removeManagedImageFromCardText(nested, { position: 1, expectedMediaAssetId: assetB }),
    expectHttpError(409, "CARD_IMAGE_REFERENCE_NESTED"),
  );
});

test("an image that would land inside an unterminated block is refused instead of written", () => {
  const unterminatedFence = "Answer\n\n```python\nprint('never closed')";
  assert.throws(
    () => attachManagedImageToCardText(unterminatedFence, {
      mediaAssetId: assetNew,
      altText: "Call graph",
      placement: { mode: "append" },
    }),
    (error: unknown) => error instanceof HttpError && error.statusCode === 409,
  );
});

test("a removal that would turn the text around the image into a new link is refused", () => {
  // Reserved documentation host; the text only has to parse. Taking the image out would leave
  // `[b](https://example.test/page)`, a link the side never had.
  const text = `[b]${image(assetA, "Between")}(https://example.test/page)`;
  assert.deepEqual(listManagedImageOccurrences(text).map((occurrence) => occurrence.mediaAssetId), [assetA]);
  assert.throws(
    () => removeManagedImageFromCardText(text, { position: 1, expectedMediaAssetId: assetA }),
    expectHttpError(409, "CARD_IMAGE_MARKDOWN_UNSAFE"),
  );

  // The same image where taking it out changes nothing else is removed normally.
  assert.equal(
    removeManagedImageFromCardText(`[b] ${image(assetA, "Between")} (plain text)`, {
      position: 1,
      expectedMediaAssetId: assetA,
    }).text,
    "[b] (plain text)",
  );
});
