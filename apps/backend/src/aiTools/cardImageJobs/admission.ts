import { randomUUID } from "node:crypto";
import { ensureAgentSyncReplica } from "../../agent/syncIdentity";
import type { CardTextSide } from "../../cards";
import {
  countUnicodeCodePoints,
  maximumGeneratedImagePromptCodePoints,
} from "../../chat/cardImages/contract";
import { loadGeneratedCardImageGenerationBudgetRemainingInExecutor } from "../../chat/cardImages/generationBudget";
import { generatedCardImageModel } from "../../chat/cardImages/provider/openaiAdapter";
import { transactionWithWorkspaceScopeDeadline, type DatabaseExecutor } from "../../database";
import { loadActiveDeckInExecutor } from "../../decks";
import { HttpError } from "../../shared/errors";
import { normalizeTagKey, storedTagKeyExpression } from "../../shared/tagKey";
import { decideCardImageJobCaps, loadCardImagePerImageUsdMicrosInExecutor } from "./cost";
import {
  assertCardImageJobFundingAdmissible,
  resolveCardImageJobEntitlement,
  type CardImageJobEntitlement,
} from "./entitlement";
import { renderCardImageAltTextTemplate, renderCardImagePromptTemplate } from "./prompts";
import { cardSideShowsImage, loadCardImageJobSummaryInExecutor } from "./repository";
import {
  buildCardImageJobActorScope,
  hashCardImageJobRequest,
  normalizeCardImageJobAdmissionRequest,
  type NormalizedCardImageJobRequest,
} from "./request";
import {
  cardImageJobMaximumAttempts,
  cardImageJobMaximumCards,
  cardImageJobProvider,
  type CardImageJobActor,
  type CardImageJobAdmissionRequest,
  type CardImageJobAdmissionResult,
  type CardImageJobBudget,
  type CardImageJobFunding,
  type CardImageJobPlan,
  type CardImageJobSkippedCard,
} from "./types";

const admissionDeadlineMs = 25_000;
const reportedCardIdLimit = 20;

export type CardImageJobAdmissionDependencies = Readonly<{
  /** The surface's own sync replica in the workspace; a generated image is attributed to it. */
  ensureReplicaFn: (actor: CardImageJobActor) => Promise<string>;
  /** Throws when this deployment cannot pay for the requested funding. */
  assertFundingAdmissibleFn: (funding: CardImageJobFunding) => void;
  resolveEntitlementFn: (
    params: Readonly<{ userId: string; userSuppliedKey: boolean; deadlineAtMs: number }>,
  ) => Promise<CardImageJobEntitlement>;
  loadPerImageUsdMicrosInExecutorFn: typeof loadCardImagePerImageUsdMicrosInExecutor;
  loadBudgetRemainingInExecutorFn: typeof loadGeneratedCardImageGenerationBudgetRemainingInExecutor;
  nowFn: () => number;
}>;

export const defaultCardImageJobAdmissionDependencies: CardImageJobAdmissionDependencies = {
  ensureReplicaFn: async (actor) => ensureAgentSyncReplica(actor.workspaceId, actor.userId, actor.connectionId),
  assertFundingAdmissibleFn: (funding) => assertCardImageJobFundingAdmissible(funding, process.env),
  resolveEntitlementFn: resolveCardImageJobEntitlement,
  loadPerImageUsdMicrosInExecutorFn: loadCardImagePerImageUsdMicrosInExecutor,
  loadBudgetRemainingInExecutorFn: loadGeneratedCardImageGenerationBudgetRemainingInExecutor,
  nowFn: Date.now,
};

type SelectedCardRow = Readonly<{
  card_id: string;
  front_text: string;
  back_text: string;
  tags: ReadonlyArray<string>;
}>;

type PlannedItem = Readonly<{
  cardId: string;
  targetSide: CardTextSide;
  imagePrompt: string;
  altText: string;
}>;

const selectedCardColumns = "card_id, front_text, back_text, tags";

function listCardIds(cardIds: ReadonlyArray<string>): string {
  const listed = cardIds.slice(0, reportedCardIdLimit).join(", ");
  return cardIds.length > reportedCardIdLimit ? `${listed} and ${cardIds.length - reportedCardIdLimit} more` : listed;
}

/**
 * The cards a selection names, in the order their items will run. One row past the maximum is read so
 * an oversized deck or tag selection is refused whole instead of being cut at an arbitrary card.
 */
async function loadSelectedCardsInExecutor(
  executor: DatabaseExecutor,
  workspaceId: string,
  request: NormalizedCardImageJobRequest,
): Promise<ReadonlyArray<SelectedCardRow>> {
  const { selection } = request;
  if (selection.kind === "cards") {
    const result = await executor.query<SelectedCardRow>(
      `SELECT ${selectedCardColumns} FROM content.cards
       WHERE workspace_id = $1 AND card_id = ANY($2::uuid[]) AND deleted_at IS NULL`,
      [workspaceId, selection.cardIds],
    );
    const rowsById = new Map(result.rows.map((row) => [row.card_id, row]));
    const missing = selection.cardIds.filter((cardId) => !rowsById.has(cardId));
    if (missing.length > 0) {
      throw new HttpError(
        404,
        `These cards do not exist in the workspace: ${listCardIds(missing)}. Look them up again before retrying.`,
        "CARD_IMAGE_JOB_CARD_NOT_FOUND",
      );
    }
    return selection.cardIds.map((cardId) => rowsById.get(cardId) as SelectedCardRow);
  }
  let tags: ReadonlyArray<string>;
  if (selection.kind === "deck") {
    const deck = await loadActiveDeckInExecutor(executor, workspaceId, selection.deckId);
    if (deck === null) {
      throw new HttpError(404, "The deck does not exist in the workspace.", "CARD_IMAGE_JOB_DECK_NOT_FOUND");
    }
    tags = deck.filterDefinition.tags;
  } else {
    tags = selection.tags;
  }
  // A deck without tags is every card of the workspace, exactly as the deck itself lists them.
  const tagClause = tags.length === 0
    ? ""
    : `AND (tags && $2::text[] OR EXISTS (SELECT 1 FROM unnest(tags) AS tag WHERE ${storedTagKeyExpression} = ANY($3::text[])))`;
  const result = await executor.query<SelectedCardRow>(
    `SELECT ${selectedCardColumns} FROM content.cards
     WHERE workspace_id = $1 AND deleted_at IS NULL ${tagClause}
     ORDER BY created_at, card_id
     LIMIT ${cardImageJobMaximumCards + 1}`,
    tags.length === 0 ? [workspaceId] : [workspaceId, tags, tags.map(normalizeTagKey)],
  );
  return result.rows;
}

function planItems(
  cards: ReadonlyArray<SelectedCardRow>,
  request: NormalizedCardImageJobRequest,
): Readonly<{ items: ReadonlyArray<PlannedItem>; skipped: ReadonlyArray<CardImageJobSkippedCard> }> {
  const promptsByCardId = new Map(request.cardPrompts.map((prompt) => [prompt.cardId, prompt]));
  const selectedCardIds = new Set(cards.map((card) => card.card_id));
  const strayPrompts = request.cardPrompts.filter((prompt) => !selectedCardIds.has(prompt.cardId));
  if (strayPrompts.length > 0) {
    throw new HttpError(
      400,
      `cardPrompts names cards outside the selection: ${listCardIds(strayPrompts.map((prompt) => prompt.cardId))}.`,
      "CARD_IMAGE_JOB_REQUEST_INVALID",
    );
  }
  const items: Array<PlannedItem> = [];
  const skipped: Array<CardImageJobSkippedCard> = [];
  const unprompted: Array<string> = [];
  const oversized: Array<string> = [];
  for (const card of cards) {
    const cardPrompt = promptsByCardId.get(card.card_id);
    const targetSide = cardPrompt?.targetSide ?? request.targetSide;
    if (cardPrompt === undefined && request.template === null) {
      unprompted.push(card.card_id);
      continue;
    }
    if (request.onlyMissingImages
      && cardSideShowsImage(targetSide === "front" ? card.front_text : card.back_text, null)) {
      skipped.push({ cardId: card.card_id, targetSide, reason: "IMAGE_ALREADY_PRESENT" });
      continue;
    }
    const source = { frontText: card.front_text, backText: card.back_text, tags: card.tags };
    const imagePrompt = cardPrompt?.imagePrompt
      ?? renderCardImagePromptTemplate(request.template?.imagePrompt ?? "", source);
    const altText = cardPrompt?.altText
      ?? renderCardImageAltTextTemplate(request.template?.altText ?? "", source);
    if (imagePrompt === "" || altText === ""
      || countUnicodeCodePoints(imagePrompt) > maximumGeneratedImagePromptCodePoints) {
      oversized.push(card.card_id);
      continue;
    }
    items.push({ cardId: card.card_id, targetSide, imagePrompt, altText });
  }
  if (unprompted.length > 0) {
    throw new HttpError(
      400,
      `No image prompt covers these cards: ${listCardIds(unprompted)}. Add a template or a cardPrompts entry for each.`,
      "CARD_IMAGE_JOB_PROMPT_MISSING",
    );
  }
  if (oversized.length > 0) {
    throw new HttpError(
      400,
      `The template renders an empty or over-long prompt or alt text for these cards: ${listCardIds(oversized)}. Give each its own cardPrompts entry.`,
      "CARD_IMAGE_JOB_PROMPT_UNRENDERABLE",
    );
  }
  return { items, skipped };
}

type ExistingJobRow = Readonly<{ job_id: string; request_hash: string }>;

async function findExistingJobInExecutor(
  executor: DatabaseExecutor,
  actor: CardImageJobActor,
  actorScope: string,
  idempotencyKey: string,
): Promise<ExistingJobRow | null> {
  const result = await executor.query<ExistingJobRow>(
    `SELECT job_id, request_hash FROM ai.card_image_jobs
     WHERE workspace_id = $1 AND user_id = $2 AND actor_scope = $3 AND idempotency_key = $4`,
    [actor.workspaceId, actor.userId, actorScope, idempotencyKey],
  );
  return result.rows[0] ?? null;
}

async function replayExistingJobInExecutor(
  executor: DatabaseExecutor,
  actor: CardImageJobActor,
  existing: ExistingJobRow,
  requestHash: string,
): Promise<CardImageJobAdmissionResult> {
  if (existing.request_hash !== requestHash) {
    throw new HttpError(
      409,
      "This idempotency key was already used for a different card image request. Send the original request again, or use a new key for a new request.",
      "CARD_IMAGE_JOB_IDEMPOTENCY_KEY_REUSED",
    );
  }
  const job = await loadCardImageJobSummaryInExecutor(executor, actor.workspaceId, existing.job_id);
  if (job === null) {
    throw new Error(`Card image job vanished inside its own admission transaction. jobId=${existing.job_id}`);
  }
  return { outcome: "existing", job };
}

type ActiveItemsRow = Readonly<{ active_items: number }>;

/**
 * Admits one request, a single card or a batch of up to a thousand, in one transaction under the
 * actor's own scope: the selection, the plan, every cap and the stored job agree with one snapshot of
 * the workspace. Nothing is generated here and no provider is contacted.
 *
 * Every refusal is whole. A request that exceeds a cap, has no known price for a dollar cap, or
 * outruns the generation budget stores nothing, and a dry run reports the same refusal in its plan.
 */
export async function admitCardImageJobWithDependencies(
  actor: CardImageJobActor,
  rawRequest: CardImageJobAdmissionRequest,
  dependencies: CardImageJobAdmissionDependencies,
): Promise<CardImageJobAdmissionResult> {
  const request = normalizeCardImageJobAdmissionRequest(rawRequest);
  const requestHash = hashCardImageJobRequest(request);
  const actorScope = buildCardImageJobActorScope(actor);
  const userSuppliedKey = request.funding === "user_key";
  const deadlineAtMs = dependencies.nowFn() + admissionDeadlineMs;

  dependencies.assertFundingAdmissibleFn(request.funding);
  const entitlement = await dependencies.resolveEntitlementFn({
    userId: actor.userId, userSuppliedKey, deadlineAtMs,
  });
  if (!entitlement.allowed) {
    throw new HttpError(403, entitlement.message, entitlement.code);
  }
  const replicaId = await dependencies.ensureReplicaFn(actor);

  return transactionWithWorkspaceScopeDeadline(
    { userId: actor.userId, workspaceId: actor.workspaceId },
    deadlineAtMs,
    async (executor) => {
      if (!request.dryRun) {
        const existing = await findExistingJobInExecutor(executor, actor, actorScope, request.idempotencyKey);
        if (existing !== null) {
          return replayExistingJobInExecutor(executor, actor, existing, requestHash);
        }
      }

      const cards = await loadSelectedCardsInExecutor(executor, actor.workspaceId, request);
      const withinMaximum = cards.length <= cardImageJobMaximumCards;
      const { items, skipped } = withinMaximum ? planItems(cards, request) : { items: [], skipped: [] };
      const perImageUsdMicros = await dependencies.loadPerImageUsdMicrosInExecutorFn(
        executor, cardImageJobProvider, generatedCardImageModel,
      );
      const remaining = await dependencies.loadBudgetRemainingInExecutorFn(
        executor, actor.workspaceId, replicaId, userSuppliedKey,
      );
      // Items already queued in the workspace will draw on the same ceilings before this job does.
      const active = await executor.query<ActiveItemsRow>(
        `SELECT count(*)::int AS active_items FROM ai.card_image_job_items
         WHERE workspace_id = $1 AND state IN ('pending', 'leased')`,
        [actor.workspaceId],
      );
      const budget: CardImageJobBudget = remaining.kind === "unlimited"
        ? { kind: "unlimited", remainingGenerations: null, ceiling: null, resetsAt: null, upstreamLimit: "unknown" }
        : {
          kind: "limited",
          remainingGenerations: Math.max(0, remaining.remaining - (active.rows[0]?.active_items ?? 0)),
          ceiling: remaining.ceiling,
          resetsAt: remaining.resetsAt,
        };
      const refusal = decideCardImageJobCaps({
        selectedCards: cards.length,
        plannedImages: items.length,
        maxImages: request.maxImages,
        maxUsdMicros: request.maxUsdMicros,
        perImageUsdMicros,
        remainingGenerations: budget.remainingGenerations,
      });
      const plan: CardImageJobPlan = {
        selectedCards: Math.min(cards.length, cardImageJobMaximumCards),
        plannedImages: items.length,
        skipped,
        concurrency: request.concurrency,
        funding: request.funding,
        cost: {
          perImageUsdMicros,
          totalUsdMicros: perImageUsdMicros === null ? null : perImageUsdMicros * items.length,
          maxImages: request.maxImages,
          maxUsdMicros: request.maxUsdMicros,
        },
        budget,
        refusal,
      };
      if (request.dryRun) {
        return { outcome: "dry_run", plan };
      }
      if (refusal !== null) {
        throw new HttpError(422, refusal.message, refusal.code);
      }

      const jobId = randomUUID();
      const inserted = await executor.query<Readonly<{ job_id: string }>>(
        `INSERT INTO ai.card_image_jobs (
           job_id, workspace_id, user_id, actor_scope, idempotency_key, request_hash, replica_id, provider,
           user_supplied_key, only_missing_images, concurrency, max_attempts, item_count, max_images,
           max_cost_usd_micros, per_image_cost_usd_micros
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT ON CONSTRAINT card_image_jobs_idempotency_unique DO NOTHING
         RETURNING job_id`,
        [
          jobId, actor.workspaceId, actor.userId, actorScope, request.idempotencyKey, requestHash, replicaId,
          cardImageJobProvider, userSuppliedKey, request.onlyMissingImages, request.concurrency,
          cardImageJobMaximumAttempts, items.length, request.maxImages, request.maxUsdMicros,
          // The price is stored only with a dollar cap, where the paid-call fence multiplies by it.
          request.maxUsdMicros === null ? null : perImageUsdMicros,
        ],
      );
      if (inserted.rows[0]?.job_id !== jobId) {
        // The same key committed between the lookup above and this insert.
        const existing = await findExistingJobInExecutor(executor, actor, actorScope, request.idempotencyKey);
        if (existing === null) {
          throw new Error("Card image job insert was skipped without a conflicting job.");
        }
        return replayExistingJobInExecutor(executor, actor, existing, requestHash);
      }
      await executor.query(
        `INSERT INTO ai.card_image_job_items (
           item_id, job_id, workspace_id, ordinal, card_id, target_side, image_prompt, alt_text
         )
         SELECT gen_random_uuid(), $1, $2, planned.ordinal - 1, planned.card_id, planned.target_side,
           planned.image_prompt, planned.alt_text
         FROM unnest($3::uuid[], $4::text[], $5::text[], $6::text[])
           WITH ORDINALITY AS planned(card_id, target_side, image_prompt, alt_text, ordinal)`,
        [
          jobId, actor.workspaceId,
          items.map((item) => item.cardId), items.map((item) => item.targetSide),
          items.map((item) => item.imagePrompt), items.map((item) => item.altText),
        ],
      );
      const job = await loadCardImageJobSummaryInExecutor(executor, actor.workspaceId, jobId);
      if (job === null) {
        throw new Error(`Admitted card image job is not readable by its own requester. jobId=${jobId}`);
      }
      return { outcome: "created", plan, job };
    },
  );
}

export async function admitCardImageJob(
  actor: CardImageJobActor,
  request: CardImageJobAdmissionRequest,
): Promise<CardImageJobAdmissionResult> {
  return admitCardImageJobWithDependencies(actor, request, defaultCardImageJobAdmissionDependencies);
}
