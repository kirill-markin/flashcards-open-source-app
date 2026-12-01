import {
  maximumGeneratedImageAltTextCodePoints,
} from "../../chat/cardImages/contract";
import { extractManagedMediaImageReferenceSources } from "../../workspacePackages/markdownMedia";

export type CardImagePromptPlaceholder = "front" | "back" | "tags";

export type CardImagePromptSource = Readonly<{
  frontText: string;
  backText: string;
  tags: ReadonlyArray<string>;
}>;

const placeholderPattern = /\{\{\s*([^{}]*?)\s*\}\}/gu;
const supportedPlaceholders: ReadonlyArray<string> = ["front", "back", "tags"];
// The alt text is written into the card as one Markdown image label, so it is kept to one line of
// printable characters, exactly what the promotion job's own check accepts.
const altTextBreakingCharacterPattern = /[\u0000-\u001f\u007f-\u009f]+/gu;

/** Placeholder names a template uses that are not `front`, `back` or `tags`. */
export function listUnsupportedPlaceholders(template: string): ReadonlyArray<string> {
  const unsupported: Array<string> = [];
  for (const match of template.matchAll(placeholderPattern)) {
    const name = match[1] ?? "";
    if (!supportedPlaceholders.includes(name) && !unsupported.includes(name)) {
      unsupported.push(name);
    }
  }
  return unsupported;
}

export function templateUsesPlaceholder(template: string, placeholder: CardImagePromptPlaceholder): boolean {
  for (const match of template.matchAll(placeholderPattern)) {
    if (match[1] === placeholder) {
      return true;
    }
  }
  return false;
}

/**
 * The card's text as a prompt should read it: an image the card already carries is a storage
 * reference, not content, so its Markdown node is removed. Text the parser refuses is used as written.
 */
function readCardTextForPrompt(text: string): string {
  let readable = text;
  try {
    for (const reference of extractManagedMediaImageReferenceSources(text)) {
      readable = readable.split(reference.source).join("");
    }
  } catch {
    return text.trim();
  }
  return readable.trim();
}

function renderTemplate(template: string, card: CardImagePromptSource): string {
  return template.replace(placeholderPattern, (_match, name: string) => {
    if (name === "front") {
      return readCardTextForPrompt(card.frontText);
    }
    if (name === "back") {
      return readCardTextForPrompt(card.backText);
    }
    return card.tags.join(", ");
  });
}

export function renderCardImagePromptTemplate(template: string, card: CardImagePromptSource): string {
  return renderTemplate(template, card).trim();
}

/** One trimmed line of at most the alt text limit; a longer rendering is cut, never refused. */
export function renderCardImageAltTextTemplate(template: string, card: CardImagePromptSource): string {
  const singleLine = renderTemplate(template, card)
    .replace(altTextBreakingCharacterPattern, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(singleLine).slice(0, maximumGeneratedImageAltTextCodePoints).join("").trim();
}
