import { z } from "zod";
import type {
  AttachCardImageInput,
  AttachCardImageResult,
  ListCardImagesInput,
  ListCardImagesResult,
  RemoveCardImageInput,
  RemoveCardImageResult,
} from "../cardImageAssets/service";
import {
  cardImageJobItemStatuses,
  cardImageJobMaximumCards,
  cardImageJobMaximumConcurrency,
  cardImageJobStatusMaximumPageSize,
  type CardImageJobActor,
  type CardImageJobAdmissionRequest,
  type CardImageJobAdmissionResult,
  type CardImageJobCancelResult,
  type CardImageJobItemStatus,
  type CardImageJobRetryRequest,
  type CardImageJobRetryResult,
  type CardImageJobSelection,
  type CardImageJobStatusPage,
  type CardImageJobStatusQuery,
} from "../cardImageJobs/types";
import {
  countUnicodeCodePoints,
  hasValidGeneratedImageAltTextCharactersAndLength,
  maximumGeneratedImagePromptCodePoints,
} from "../../chat/cardImages/contract";
import { requireStrictObjectInputSchema } from "./specs";
import type { AgentToolResult, AgentToolSurface } from "./types";

/**
 * One card image tool for external surfaces (MCP first), the operation chosen by `action`. It stays
 * out of `AGENT_TOOL_SPECS` on purpose: a surface publishes it only once it injects a real
 * `AgentCardImageActions`, so merging this boundary before the services are bound lists nothing.
 *
 * One tool rather than one per operation because `tools/list` has a hard token budget
 * (`MAX_ALL_TOOLS_METADATA_TOKENS`); per-action fields and examples live in `action=guide`. The input
 * stays a flat strict object because hosts reject a top-level `anyOf`; the per-action rules are a
 * refinement, so the SDK refuses a misplaced field before any handler runs.
 *
 * Request and result shapes are the services' own (`cardImageAssets/service.ts`,
 * `cardImageJobs/types.ts`); this file only maps arguments onto them. Image bytes never travel in an
 * argument: `attach` places a managed image that already exists in the workspace.
 */
export const CARD_IMAGES_TOOL_NAME = "card_images";

export const CARD_IMAGE_ACTIONS = Object.freeze([
  "guide",
  "list",
  "attach",
  "remove",
  "generate",
  "status",
  "cancel",
  "retry",
] as const);
export type CardImageAction = (typeof CARD_IMAGE_ACTIONS)[number];

/** The services' actor, completed from trusted surface state only. */
export type CardImageActor = CardImageJobActor;

/**
 * The backend work behind `card_images`. Implementations own entitlement, consent, generation
 * budget, card, job and asset ownership checks for the given actor, and report a refusal as an
 * `HttpError` carrying a stable code. Asset writes resolve the surface's sync replica themselves.
 * `admitJob` only stores the job; provider calls run in the job worker.
 */
export type AgentCardImageActions = Readonly<{
  listImages: (actor: CardImageActor, input: ListCardImagesInput) => Promise<ListCardImagesResult>;
  attachImage: (actor: CardImageActor, input: AttachCardImageInput) => Promise<AttachCardImageResult>;
  removeImage: (actor: CardImageActor, input: RemoveCardImageInput) => Promise<RemoveCardImageResult>;
  admitJob: (actor: CardImageActor, request: CardImageJobAdmissionRequest) => Promise<CardImageJobAdmissionResult>;
  readJob: (actor: CardImageActor, query: CardImageJobStatusQuery) => Promise<CardImageJobStatusPage>;
  cancelJob: (actor: CardImageActor, jobId: string) => Promise<CardImageJobCancelResult>;
  retryJob: (actor: CardImageActor, request: CardImageJobRetryRequest) => Promise<CardImageJobRetryResult>;
}>;

/** Trusted inputs a surface hands the tool; the actor is completed per call once the workspace resolves. */
export type CardImageToolContext = Readonly<{
  userId: string;
  connectionId: string;
  accountKind: CardImageActor["accountKind"];
  surface: AgentToolSurface;
  resolveWorkspaceId: (explicitWorkspaceId: string | undefined) => Promise<string>;
  actions: AgentCardImageActions;
}>;

/** Every action's result with the action echoed beside it, so one output schema covers all. */
export type CardImageToolData = Readonly<{ action: CardImageAction }> & Readonly<Record<string, unknown>>;

export type CardImageToolSpec = Readonly<{
  name: string;
  surfaces: ReadonlyArray<AgentToolSurface>;
  description: string;
  inputSchema: z.ZodType;
  execute: (context: CardImageToolContext, rawInput: unknown) => Promise<AgentToolResult<CardImageToolData>>;
}>;

export const CARD_IMAGES_GUIDE = [
  "card_images takes one action per call; any field the action does not list is refused.",
  "workspaceId (from list_workspaces) is accepted on every action except guide; omit it for the selected workspace.",
  "side is front or back and defaults to back. Results carry a revision; pass it back as expectedRevision to refuse a card changed since.",
  "",
  "- guide: this text.",
  "- list {cardId, side?}: managed images with side, position (1-based per side), mediaAssetId, altText, status.",
  "- attach {cardId, mediaAssetId, altText, side?, placement?, position?, expectedMediaAssetId?, expectedRevision?}: places a managed image already in the workspace. placement is append (default), prepend or replace; replace needs position and expectedMediaAssetId from list. applied=false means it was already shown.",
  "- remove {cardId, position, expectedMediaAssetId, side?, expectedRevision?}: detaches that occurrence; the asset is kept.",
  `- generate {idempotencyKey, one of cardIds|deckId|tags, imagePrompt+altText and/or cardPrompts, side?, onlyMissingImages?, dryRun?, maxImages?, maxUsd?, concurrency?, funding?}: queues one image per selected card (at most ${cardImageJobMaximumCards}). imagePrompt and altText are templates: {{front}}, {{back}} and {{tags}} become each card's text. cardPrompts [{cardId, imagePrompt, altText, side?}] override per card. onlyMissingImages defaults to true. dryRun=true returns the plan, price and remaining budget without storing anything; run it first and show the user the cost. maxImages and maxUsd are hard caps. funding is platform (default) or user_key. Reuse idempotencyKey (a UUID you persist) when retrying the same request.`,
  `- status {jobId, cursor?, limit?, statuses?}: the job summary and up to ${cardImageJobStatusMaximumPageSize} items per page; pass nextCursor to continue.`,
  "- cancel {jobId}: stops items not yet paid for.",
  "- retry {jobId, includeOutcomeUnknown?}: requeues failed items. outcome_unknown items may already be billed; include them only when the user agrees.",
  "",
  "Read the card with sql_query first. Prefer the back; a front image and its alt text are only a recall cue and must never reveal the answer. Alt text is one line stating what the image teaches. Generated images are unreliable at text, numbers and exact geometry.",
  "",
  "Example: {\"action\":\"generate\",\"idempotencyKey\":\"<uuid>\",\"deckId\":\"<uuid>\",\"imagePrompt\":\"Flat illustration teaching: {{back}}\",\"altText\":\"Illustration of {{front}}\",\"dryRun\":true}",
].join("\n");

const nonWhitespacePattern = /\S/u;

function isGuid(value: string): boolean {
  return z.guid().safeParse(value).success;
}

function isIntegerBetween(minimum: number, maximum: number): (value: number) => boolean {
  return (value) => Number.isInteger(value) && value >= minimum && value <= maximum;
}

// Refinements rather than format, integer and length checks: the rules are enforced the same, and
// the listing does not repeat a UUID pattern or MAX_SAFE_INTEGER per field inside the
// `tools/list` budget. `action=guide` states the bounds a caller needs.
const uuidField = z.string().trim().toLowerCase().refine(isGuid, "must be a UUID");
const sideField = z.enum(["front", "back"]);
const altTextField = z.string()
  .refine((value) => hasValidGeneratedImageAltTextCharactersAndLength(value) && nonWhitespacePattern.test(value), "must be one non-empty line")
  .transform((value) => value.trim());
const imagePromptField = z.string()
  .refine((value) => countUnicodeCodePoints(value) <= maximumGeneratedImagePromptCodePoints
    && nonWhitespacePattern.test(value), "must be non-empty and within the prompt limit")
  .transform((value) => value.trim());
const positiveIntegerField = z.number().refine(isIntegerBetween(1, Number.MAX_SAFE_INTEGER), "must be a positive integer");
const cardPromptSchema = z.strictObject({
  cardId: uuidField,
  imagePrompt: imagePromptField,
  altText: altTextField,
  side: sideField.optional(),
});
const itemStatusSet: ReadonlySet<string> = new Set(cardImageJobItemStatuses);

const cardImagesInputShape = {
  action: z.enum(CARD_IMAGE_ACTIONS),
  // `action=guide` says how an omitted workspaceId resolves, so the field carries no listed text.
  workspaceId: uuidField.optional(),
  cardId: uuidField.optional(),
  side: sideField.optional(),
  mediaAssetId: uuidField.optional(),
  altText: altTextField.optional(),
  placement: z.enum(["append", "prepend", "replace"]).optional(),
  position: positiveIntegerField.optional(),
  expectedMediaAssetId: uuidField.optional(),
  expectedRevision: z.string().optional(),
  idempotencyKey: uuidField.optional(),
  cardIds: z.array(uuidField)
    .refine((ids) => ids.length >= 1 && ids.length <= cardImageJobMaximumCards, "must name 1 to the maximum cards")
    .optional(),
  deckId: uuidField.optional(),
  tags: z.array(z.string().refine((tag) => nonWhitespacePattern.test(tag), "must be non-empty"))
    .refine((tags) => tags.length >= 1, "must name a tag")
    .optional(),
  imagePrompt: imagePromptField.optional(),
  // Items are checked against `cardPromptSchema` by the refinement below; the listing stays an array.
  cardPrompts: z.array(z.unknown())
    .refine((prompts) => prompts.length >= 1 && prompts.length <= cardImageJobMaximumCards, "must hold 1 to the maximum prompts")
    .optional(),
  onlyMissingImages: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  maxImages: positiveIntegerField.optional(),
  maxUsd: z.number().refine((value) => Number.isFinite(value) && value > 0, "must be a positive amount").optional(),
  concurrency: z.number().refine(isIntegerBetween(1, cardImageJobMaximumConcurrency), "is out of range").optional(),
  funding: z.enum(["platform", "user_key"]).optional(),
  jobId: uuidField.optional(),
  cursor: z.string().optional(),
  limit: z.number().refine(isIntegerBetween(1, cardImageJobStatusMaximumPageSize), "is out of range").optional(),
  statuses: z.array(z.string().refine((status) => itemStatusSet.has(status), "is not an item status")).optional(),
  includeOutcomeUnknown: z.boolean().optional(),
} as const;

type CardImageField = Exclude<keyof typeof cardImagesInputShape, "action">;

/** Per action: the fields it requires and the extra fields it accepts. `workspaceId` is added below. */
const ACTION_FIELDS: Readonly<Record<CardImageAction, Readonly<{
  required: ReadonlyArray<CardImageField>;
  optional: ReadonlyArray<CardImageField>;
}>>> = {
  guide: { required: [], optional: [] },
  list: { required: ["cardId"], optional: ["side"] },
  attach: {
    required: ["cardId", "mediaAssetId", "altText"],
    optional: ["side", "placement", "position", "expectedMediaAssetId", "expectedRevision"],
  },
  remove: { required: ["cardId", "position", "expectedMediaAssetId"], optional: ["side", "expectedRevision"] },
  generate: {
    required: ["idempotencyKey"],
    optional: [
      "cardIds", "deckId", "tags", "imagePrompt", "altText", "cardPrompts", "side", "onlyMissingImages", "dryRun",
      "maxImages", "maxUsd", "concurrency", "funding",
    ],
  },
  status: { required: ["jobId"], optional: ["cursor", "limit", "statuses"] },
  cancel: { required: ["jobId"], optional: [] },
  retry: { required: ["jobId"], optional: ["includeOutcomeUnknown"] },
};

type IssueContext = Readonly<{ addIssue: (issue: { code: "custom"; path: Array<string | number>; message: string }) => void }>;

function refineGenerate(input: Readonly<Record<string, unknown>>, context: IssueContext): void {
  const selections = (["cardIds", "deckId", "tags"] as const).filter((field) => input[field] !== undefined);
  if (selections.length !== 1) {
    context.addIssue({ code: "custom", path: ["cardIds"], message: "generate needs exactly one of cardIds, deckId or tags" });
  }
  if ((input.imagePrompt === undefined) !== (input.altText === undefined)) {
    context.addIssue({ code: "custom", path: ["imagePrompt"], message: "imagePrompt and altText go together" });
  }
  if (input.imagePrompt === undefined && input.cardPrompts === undefined) {
    context.addIssue({ code: "custom", path: ["imagePrompt"], message: "generate needs imagePrompt and altText, or cardPrompts" });
  }
  if (Array.isArray(input.cardPrompts)) {
    input.cardPrompts.forEach((prompt: unknown, index: number) => {
      if (!cardPromptSchema.safeParse(prompt).success) {
        context.addIssue({ code: "custom", path: ["cardPrompts", index], message: "must be {cardId, imagePrompt, altText, side?}" });
      }
    });
  }
}

const cardImagesInputSchema = z.strictObject(cardImagesInputShape).superRefine((input, context) => {
  const rule = ACTION_FIELDS[input.action];
  const allowed = new Set<string>([...rule.required, ...rule.optional]);
  if (input.action !== "guide") {
    allowed.add("workspaceId");
  }
  for (const [field, value] of Object.entries(input)) {
    if (field !== "action" && value !== undefined && !allowed.has(field)) {
      context.addIssue({ code: "custom", path: [field], message: `is not accepted by action ${input.action}` });
    }
  }
  for (const field of rule.required) {
    if (input[field] === undefined) {
      context.addIssue({ code: "custom", path: [field], message: `is required by action ${input.action}` });
    }
  }
  if (input.action === "attach") {
    const replacing = input.placement === "replace";
    for (const field of ["position", "expectedMediaAssetId"] as const) {
      if (replacing !== (input[field] !== undefined)) {
        context.addIssue({
          code: "custom",
          path: [field],
          message: replacing ? "is required by placement replace" : "is accepted only with placement replace",
        });
      }
    }
  }
  if (input.action === "generate") {
    refineGenerate(input, context);
  }
});

type CardImagesInput = z.output<typeof cardImagesInputSchema>;

/** Reads a field the refinement already proved present for this action. */
function present<Value>(value: Value | undefined, field: CardImageField): Value {
  if (value === undefined) {
    throw new Error(`card_images: ${field} passed validation without a value.`);
  }
  return value;
}

/** Copies only the optional fields the caller set, so a service default is never overridden by `undefined`. */
function definedOnly<Shape extends Record<string, unknown>>(shape: Shape): Partial<Shape> {
  return Object.fromEntries(Object.entries(shape).filter(([, value]) => value !== undefined)) as Partial<Shape>;
}

function readSelection(input: CardImagesInput): CardImageJobSelection {
  if (input.cardIds !== undefined) {
    return { kind: "cards", cardIds: input.cardIds };
  }
  if (input.deckId !== undefined) {
    return { kind: "deck", deckId: input.deckId };
  }
  return { kind: "tags", tags: present(input.tags, "tags").map((tag) => tag.trim()) };
}

function readAdmissionRequest(input: CardImagesInput): CardImageJobAdmissionRequest {
  return {
    idempotencyKey: present(input.idempotencyKey, "idempotencyKey"),
    selection: readSelection(input),
    targetSide: input.side ?? null,
    template: input.imagePrompt === undefined
      ? null
      : { imagePrompt: input.imagePrompt, altText: present(input.altText, "altText") },
    cardPrompts: (input.cardPrompts ?? []).map((raw) => {
      const prompt = cardPromptSchema.parse(raw);
      return { cardId: prompt.cardId, imagePrompt: prompt.imagePrompt, altText: prompt.altText, targetSide: prompt.side ?? null };
    }),
    // Skipping cards that already show an image is the default so a repeated batch never pays twice.
    onlyMissingImages: input.onlyMissingImages ?? true,
    dryRun: input.dryRun ?? false,
    costCap: { maxImages: input.maxImages ?? null, maxUsd: input.maxUsd ?? null },
    concurrency: input.concurrency ?? null,
    funding: input.funding ?? "platform",
  };
}

async function resolveActor(context: CardImageToolContext, workspaceId: string | undefined): Promise<CardImageActor> {
  return {
    userId: context.userId,
    connectionId: context.connectionId,
    workspaceId: await context.resolveWorkspaceId(workspaceId),
    accountKind: context.accountKind,
    surface: context.surface,
  };
}

async function runCardImageAction(
  context: CardImageToolContext,
  input: CardImagesInput,
): Promise<Readonly<Record<string, unknown>>> {
  if (input.action === "guide") {
    return { guide: CARD_IMAGES_GUIDE };
  }

  const actor = await resolveActor(context, input.workspaceId);
  const actions = context.actions;
  switch (input.action) {
    case "list":
      return actions.listImages(actor, { cardId: present(input.cardId, "cardId"), ...definedOnly({ side: input.side }) });
    case "attach":
      return actions.attachImage(actor, {
        cardId: present(input.cardId, "cardId"),
        mediaAssetId: present(input.mediaAssetId, "mediaAssetId"),
        altText: present(input.altText, "altText"),
        ...definedOnly({
          side: input.side,
          expectedRevision: input.expectedRevision,
          placement: input.placement === "replace"
            ? {
              mode: "replace" as const,
              position: present(input.position, "position"),
              expectedMediaAssetId: present(input.expectedMediaAssetId, "expectedMediaAssetId"),
            }
            : input.placement === undefined ? undefined : { mode: input.placement },
        }),
      });
    case "remove":
      return actions.removeImage(actor, {
        cardId: present(input.cardId, "cardId"),
        position: present(input.position, "position"),
        expectedMediaAssetId: present(input.expectedMediaAssetId, "expectedMediaAssetId"),
        ...definedOnly({ side: input.side, expectedRevision: input.expectedRevision }),
      });
    case "generate":
      return actions.admitJob(actor, readAdmissionRequest(input));
    case "status":
      return actions.readJob(actor, {
        jobId: present(input.jobId, "jobId"),
        cursor: input.cursor ?? null,
        limit: input.limit ?? cardImageJobStatusMaximumPageSize,
        statuses: input.statuses === undefined ? null : input.statuses as ReadonlyArray<CardImageJobItemStatus>,
      });
    case "cancel":
      return actions.cancelJob(actor, present(input.jobId, "jobId"));
    case "retry":
      return actions.retryJob(actor, {
        jobId: present(input.jobId, "jobId"),
        includeOutcomeUnknown: input.includeOutcomeUnknown ?? false,
      });
  }
}

requireStrictObjectInputSchema(CARD_IMAGES_TOOL_NAME, cardImagesInputSchema);

export const CARD_IMAGES_TOOL_SPEC: CardImageToolSpec = {
  name: CARD_IMAGES_TOOL_NAME,
  surfaces: ["mcp"],
  description:
    "Card images: list, attach, remove, and priced batch generation jobs. Call action=guide first for fields and rules. Prefer the back; a front image or its alt text must never reveal the answer.",
  inputSchema: cardImagesInputSchema,
  execute: async (context, rawInput) => {
    const input = cardImagesInputSchema.parse(rawInput);
    return { data: { action: input.action, ...(await runCardImageAction(context, input)) } };
  },
};

export function listCardImageToolSpecsForSurface(surface: AgentToolSurface): ReadonlyArray<CardImageToolSpec> {
  return CARD_IMAGES_TOOL_SPEC.surfaces.includes(surface) ? [CARD_IMAGES_TOOL_SPEC] : [];
}
