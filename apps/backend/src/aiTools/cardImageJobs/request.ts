import { createHash } from "node:crypto";
import type { CardTextSide } from "../../cards";
import {
  countUnicodeCodePoints,
  hasValidGeneratedImageAltTextCharactersAndLength,
  maximumGeneratedImageAltTextCodePoints,
  maximumGeneratedImagePromptCodePoints,
} from "../../chat/cardImages/contract";
import { HttpError } from "../../shared/errors";
import { usdToMicros } from "./cost";
import { listUnsupportedPlaceholders, templateUsesPlaceholder } from "./prompts";
import {
  cardImageJobDefaultConcurrency,
  cardImageJobDefaultTargetSide,
  cardImageJobMaximumCards,
  cardImageJobMaximumConcurrency,
  type CardImageJobActor,
  type CardImageJobAdmissionRequest,
  type CardImageJobCardPrompt,
  type CardImageJobFunding,
  type CardImageJobPromptTemplate,
  type CardImageJobSelection,
} from "./types";

export const cardImageJobRequestInvalidCode = "CARD_IMAGE_JOB_REQUEST_INVALID";
const maximumSelectionTags = 50;
const maximumImagesCap = 100_000;
const maximumIdentifierLength = 200;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const controlCharacterPattern = /[\u0000-\u001f\u007f-\u009f]/u;
const requestHashNamespace = "flashcards-open-source-app:card-image-job-request:v1";

export type NormalizedCardImageJobRequest = Readonly<{
  idempotencyKey: string;
  selection: CardImageJobSelection;
  targetSide: CardTextSide;
  template: CardImageJobPromptTemplate | null;
  cardPrompts: ReadonlyArray<CardImageJobCardPrompt>;
  onlyMissingImages: boolean;
  dryRun: boolean;
  maxImages: number | null;
  maxUsdMicros: number | null;
  concurrency: number;
  funding: CardImageJobFunding;
}>;

function invalid(message: string): HttpError {
  return new HttpError(400, message, cardImageJobRequestInvalidCode);
}

function normalizeIdentifier(value: string, fieldName: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed === "" || trimmed.length > maximumIdentifierLength || controlCharacterPattern.test(trimmed)) {
    throw invalid(`${fieldName} must be 1 to ${maximumIdentifierLength} printable characters`);
  }
  return trimmed;
}

function normalizeUuid(value: string, fieldName: string): string {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!uuidPattern.test(normalized)) {
    throw invalid(`${fieldName} must be a UUID`);
  }
  return normalized;
}

function normalizeSide(value: CardTextSide | null, fieldName: string): CardTextSide | null {
  if (value !== null && value !== "front" && value !== "back") {
    throw invalid(`${fieldName} must be front or back`);
  }
  return value;
}

function normalizeImagePrompt(value: string, fieldName: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed === "" || countUnicodeCodePoints(trimmed) > maximumGeneratedImagePromptCodePoints) {
    throw invalid(`${fieldName} must be 1 to ${maximumGeneratedImagePromptCodePoints} characters`);
  }
  return trimmed;
}

function normalizeAltText(value: string, fieldName: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed === "" || !hasValidGeneratedImageAltTextCharactersAndLength(trimmed)) {
    throw invalid(
      `${fieldName} must be one line of 1 to ${maximumGeneratedImageAltTextCodePoints} characters without control characters`,
    );
  }
  return trimmed;
}

function normalizeSelection(selection: CardImageJobSelection): CardImageJobSelection {
  if (selection.kind === "cards") {
    if (selection.cardIds.length < 1 || selection.cardIds.length > cardImageJobMaximumCards) {
      throw invalid(`selection.cardIds must name at least 1 and at most ${cardImageJobMaximumCards} cards`);
    }
    const cardIds = selection.cardIds.map((cardId, index) => normalizeUuid(cardId, `selection.cardIds[${index}]`));
    if (new Set(cardIds).size !== cardIds.length) {
      throw invalid("selection.cardIds names a card more than once");
    }
    return { kind: "cards", cardIds };
  }
  if (selection.kind === "deck") {
    return { kind: "deck", deckId: normalizeUuid(selection.deckId, "selection.deckId") };
  }
  if (selection.kind === "tags") {
    const tags = [...new Set(selection.tags.map((tag) => (typeof tag === "string" ? tag.trim() : "")))];
    if (tags.length < 1 || tags.length > maximumSelectionTags || tags.includes("")) {
      throw invalid(`selection.tags must name 1 to ${maximumSelectionTags} non-empty tags`);
    }
    return { kind: "tags", tags };
  }
  throw invalid("selection.kind must be cards, deck or tags");
}

function normalizeTemplate(
  template: CardImageJobPromptTemplate | null,
  sides: ReadonlyArray<CardTextSide>,
): CardImageJobPromptTemplate | null {
  if (template === null) {
    return null;
  }
  const imagePrompt = normalizeImagePrompt(template.imagePrompt, "template.imagePrompt");
  const altText = typeof template.altText === "string" ? template.altText.trim() : "";
  if (altText === "" || countUnicodeCodePoints(altText) > maximumGeneratedImageAltTextCodePoints) {
    throw invalid(`template.altText must be 1 to ${maximumGeneratedImageAltTextCodePoints} characters`);
  }
  const unsupported = [...listUnsupportedPlaceholders(imagePrompt), ...listUnsupportedPlaceholders(altText)];
  if (unsupported.length > 0) {
    throw invalid(
      `template uses {{${unsupported[0] ?? ""}}}; only {{front}}, {{back}} and {{tags}} are replaced`,
    );
  }
  // The alt text is written onto the card side it describes, and a front side must never show the answer.
  if (sides.includes("front") && templateUsesPlaceholder(altText, "back")) {
    throw invalid("template.altText for a front image must not use {{back}}: the front must not reveal the answer");
  }
  return { imagePrompt, altText };
}

export function normalizeCardImageJobAdmissionRequest(
  request: CardImageJobAdmissionRequest,
): NormalizedCardImageJobRequest {
  const targetSide = normalizeSide(request.targetSide, "targetSide") ?? cardImageJobDefaultTargetSide;
  const cardPrompts = request.cardPrompts.map((prompt, index) => ({
    cardId: normalizeUuid(prompt.cardId, `cardPrompts[${index}].cardId`),
    imagePrompt: normalizeImagePrompt(prompt.imagePrompt, `cardPrompts[${index}].imagePrompt`),
    altText: normalizeAltText(prompt.altText, `cardPrompts[${index}].altText`),
    targetSide: normalizeSide(prompt.targetSide, `cardPrompts[${index}].targetSide`),
  }));
  if (cardPrompts.length > cardImageJobMaximumCards) {
    throw invalid(`cardPrompts must name at most ${cardImageJobMaximumCards} cards`);
  }
  if (new Set(cardPrompts.map((prompt) => prompt.cardId)).size !== cardPrompts.length) {
    throw invalid("cardPrompts names a card more than once");
  }
  if (request.template === null && cardPrompts.length === 0) {
    throw invalid("template or cardPrompts is required: every selected card needs an image prompt");
  }
  const { maxImages, maxUsd } = request.costCap;
  if (maxImages !== null && (!Number.isSafeInteger(maxImages) || maxImages < 1 || maxImages > maximumImagesCap)) {
    throw invalid(`costCap.maxImages must be an integer from 1 to ${maximumImagesCap}`);
  }
  let maxUsdMicros: number | null = null;
  if (maxUsd !== null) {
    try {
      maxUsdMicros = usdToMicros(maxUsd);
    } catch (error) {
      throw invalid(`costCap.maxUsd ${error instanceof Error ? error.message : "is invalid"}`);
    }
  }
  const concurrency = request.concurrency ?? cardImageJobDefaultConcurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > cardImageJobMaximumConcurrency) {
    throw invalid(`concurrency must be an integer from 1 to ${cardImageJobMaximumConcurrency}`);
  }
  if (request.funding !== "platform" && request.funding !== "user_key") {
    throw invalid("funding must be platform or user_key");
  }
  if (typeof request.onlyMissingImages !== "boolean" || typeof request.dryRun !== "boolean") {
    throw invalid("onlyMissingImages and dryRun must be booleans");
  }
  return {
    idempotencyKey: normalizeIdentifier(request.idempotencyKey, "idempotencyKey"),
    selection: normalizeSelection(request.selection),
    targetSide,
    // Only the request's own side decides the template rule: a card prompt carries its own alt text.
    template: normalizeTemplate(request.template, [targetSide]),
    cardPrompts,
    onlyMissingImages: request.onlyMissingImages,
    dryRun: request.dryRun,
    maxImages,
    maxUsdMicros,
    concurrency,
    funding: request.funding,
  };
}

/**
 * What a replayed idempotency key must repeat exactly. The key itself and `dryRun` are left out: the
 * key is what the hash is compared under, and a dry run stores nothing to compare with.
 */
export function hashCardImageJobRequest(request: NormalizedCardImageJobRequest): string {
  return createHash("sha256").update(JSON.stringify([
    requestHashNamespace,
    request.selection.kind,
    request.selection.kind === "cards"
      ? request.selection.cardIds
      : request.selection.kind === "deck" ? [request.selection.deckId] : request.selection.tags,
    request.targetSide,
    request.template === null ? null : [request.template.imagePrompt, request.template.altText],
    request.cardPrompts.map((prompt) => [prompt.cardId, prompt.imagePrompt, prompt.altText, prompt.targetSide]),
    request.onlyMissingImages,
    request.maxImages,
    request.maxUsdMicros,
    request.concurrency,
    request.funding,
  ])).digest("hex");
}

/** The stored idempotency scope beside the user and the workspace. */
export function buildCardImageJobActorScope(actor: CardImageJobActor): string {
  return `${normalizeIdentifier(actor.surface, "surface")}:${normalizeIdentifier(actor.connectionId, "connectionId")}`
    .slice(0, maximumIdentifierLength);
}
