import { z } from "zod";
import { rebuildCardScheduleState, type RebuiltCardScheduleState } from "./index";
import type { WorkspaceSchedulerConfig } from "./workspaceConfig";

export const maximumAnkiReviewsPerCard = 10_000;
export const ankiReviewTimestampSchema = z.number().int().positive().max(253_402_300_799_999);
export const ankiRatingSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const nibomoRatingByAnkiRating = { 1: 0, 2: 1, 3: 2, 4: 3 } as const;
const cardCounterSchema = z.number().int().nonnegative().max(2_147_483_646);
export const ankiMemoryStateSchema = z.object({
  stability: z.number().min(0.001),
  difficulty: z.number().min(1).max(10),
});

export const ankiSourceScheduleSchema = z.object({
  dueAt: z.iso.datetime(),
  reps: cardCounterSchema,
  lapses: cardCounterSchema,
  scheduledDays: cardCounterSchema,
  state: z.enum(["learning", "review", "relearning"]),
  remainingSteps: z.number().int().min(0).max(999),
  evidence: z.union([
    ankiMemoryStateSchema.extend({ reviewedAtMs: ankiReviewTimestampSchema }).strict(),
    z.object({ reviews: z.array(z.tuple([ankiReviewTimestampSchema, ankiRatingSchema]))
      .min(1).max(maximumAnkiReviewsPerCard)
      .refine((rows) => rows.every(([at], i) => i === 0 || at > rows[i - 1][0]), "Reviews must be in timestamp order") }).strict(),
  ]),
}).strict();

export type AnkiSourceSchedule = z.infer<typeof ankiSourceScheduleSchema>;

export function buildAnkiCardSchedule(
  cardId: string,
  settings: WorkspaceSchedulerConfig,
  source: AnkiSourceSchedule | null,
): RebuiltCardScheduleState {
  if (source === null) {
    return rebuildCardScheduleState(cardId, settings, []);
  }

  const evidence = source.evidence;
  const memory = "reviews" in evidence
    ? rebuildCardScheduleState(cardId, settings, evidence.reviews.map(([at, ease]) => ({
      reviewedAt: new Date(at),
      rating: nibomoRatingByAnkiRating[ease],
    })))
    : {
      fsrsStability: evidence.stability,
      fsrsDifficulty: evidence.difficulty,
      fsrsLastReviewedAt: new Date(evidence.reviewedAtMs),
    };

  const steps = source.state === "learning" ? settings.learningStepsMinutes : settings.relearningStepsMinutes;
  // Continue from the closest remaining step in the destination workspace's step list.
  const stepIndex = Math.max(0, steps.length - Math.max(1, source.remainingSteps));
  return {
    dueAt: new Date(source.dueAt),
    reps: source.reps,
    lapses: source.lapses,
    fsrsCardState: source.state,
    fsrsStepIndex: source.state === "review" ? null : stepIndex,
    fsrsStability: memory.fsrsStability,
    fsrsDifficulty: memory.fsrsDifficulty,
    fsrsLastReviewedAt: memory.fsrsLastReviewedAt,
    fsrsScheduledDays: source.scheduledDays,
  };
}
