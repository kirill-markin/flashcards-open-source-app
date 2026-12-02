import type { DatabaseExecutor } from "../../database";
import { cardImageJobMaximumCards, type CardImageJobRefusal } from "./types";

const microsPerUsd = 1_000_000;
const maximumCapUsd = 100_000;
const decimalPricePattern = /^(\d+)(?:\.(\d+))?$/u;

/**
 * The `ai.model_prices` unit a per-image price is entered under (db/migrations/0152_ai_usage_facts.sql
 * names `image_count` for exactly this). No such row ships: card images are billed by tokens today, so
 * until an operator enters a per-image price a dollar cap is refused rather than guessed.
 */
export const cardImagePerImagePriceUnitKind = "image_count";

/** Whole micro-dollars for a cap a caller wrote in dollars. */
export function usdToMicros(usd: number): number {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || usd > maximumCapUsd) {
    throw new RangeError(`must be a number above 0 and at most ${maximumCapUsd}`);
  }
  const micros = Math.round(usd * microsPerUsd);
  if (micros < 1) {
    throw new RangeError("must be at least one millionth of a dollar");
  }
  return micros;
}

/**
 * Micro-dollars for one image from a published price, rounded up so an estimate never understates.
 * The price is exact decimal text, so it is never parsed as a float. Null when it cannot be read.
 */
export function priceToPerImageUsdMicros(unitPriceUsd: string, unitAmount: number): number | null {
  const match = decimalPricePattern.exec(unitPriceUsd.trim());
  if (match === null || !Number.isSafeInteger(unitAmount) || unitAmount < 1) {
    return null;
  }
  const fraction = match[2] ?? "";
  // price = numerator / 10^fraction.length dollars for `unitAmount` images.
  const numerator = BigInt(`${match[1] ?? "0"}${fraction}`) * BigInt(microsPerUsd);
  const denominator = (10n ** BigInt(fraction.length)) * BigInt(unitAmount);
  const micros = (numerator + denominator - 1n) / denominator;
  return micros > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(micros);
}

type PriceRow = Readonly<{ unit_price_usd: string; unit_amount: number }>;

/**
 * The per-image price in effect now, or null when there is not exactly one: an absent price and an
 * overlapping pair are both "unknown", and unknown never admits a dollar cap.
 */
export async function loadCardImagePerImageUsdMicrosInExecutor(
  executor: DatabaseExecutor,
  provider: string,
  modelId: string,
): Promise<number | null> {
  const result = await executor.query<PriceRow>(
    `SELECT unit_price_usd::text AS unit_price_usd, unit_amount
     FROM ai.model_prices
     WHERE provider = $1 AND model_id = $2 AND unit_kind = $3
       AND effective_from <= statement_timestamp()
       AND (effective_to IS NULL OR effective_to > statement_timestamp())`,
    [provider, modelId, cardImagePerImagePriceUnitKind],
  );
  const row = result.rows[0];
  if (row === undefined || result.rows.length !== 1) {
    return null;
  }
  return priceToPerImageUsdMicros(row.unit_price_usd, row.unit_amount);
}

export type CardImageJobCapInput = Readonly<{
  selectedCards: number;
  plannedImages: number;
  maxImages: number | null;
  maxUsdMicros: number | null;
  perImageUsdMicros: number | null;
  /** Null when no local generation ceiling applies (a self-hosted `unlimited` policy). */
  remainingGenerations: number | null;
}>;

/** Null when the request fits every bound. Each refusal is whole: nothing is ever admitted truncated. */
export function decideCardImageJobCaps(input: CardImageJobCapInput): CardImageJobRefusal | null {
  if (input.selectedCards > cardImageJobMaximumCards) {
    return {
      code: "CARD_IMAGE_JOB_TOO_MANY_CARDS",
      message: `The selection matches more than ${cardImageJobMaximumCards} cards; narrow it and send several jobs.`,
    };
  }
  if (input.plannedImages < 1) {
    return {
      code: "CARD_IMAGE_JOB_NOTHING_TO_GENERATE",
      message: "No selected card needs an image: every one already shows an image on its target side.",
    };
  }
  if (input.maxImages !== null && input.plannedImages > input.maxImages) {
    return {
      code: "CARD_IMAGE_JOB_IMAGE_CAP_EXCEEDED",
      message: `The job would generate ${input.plannedImages} images, above its cap of ${input.maxImages}.`,
    };
  }
  if (input.maxUsdMicros !== null) {
    if (input.perImageUsdMicros === null) {
      return {
        code: "CARD_IMAGE_JOB_COST_UNKNOWN",
        message: "No per-image price is known on this server, so a dollar cap cannot be enforced; cap the job with maxImages instead.",
      };
    }
    if (input.plannedImages * input.perImageUsdMicros > input.maxUsdMicros) {
      return {
        code: "CARD_IMAGE_JOB_COST_CAP_EXCEEDED",
        message: `The job is estimated at ${formatUsdMicros(input.plannedImages * input.perImageUsdMicros)}, above its cap of ${formatUsdMicros(input.maxUsdMicros)}.`,
      };
    }
  }
  if (input.remainingGenerations !== null && input.plannedImages > input.remainingGenerations) {
    return {
      code: "CARD_IMAGE_JOB_GENERATION_BUDGET_EXCEEDED",
      message: `The job needs ${input.plannedImages} generations but only ${Math.max(0, input.remainingGenerations)} remain in the current generation limit.`,
    };
  }
  return null;
}

export function formatUsdMicros(micros: number): string {
  return `$${(micros / microsPerUsd).toFixed(6).replace(/0{1,4}$/u, "")}`;
}
