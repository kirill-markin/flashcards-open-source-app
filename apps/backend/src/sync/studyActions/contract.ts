import { z } from "zod";
import { validateIanaTimeZone } from "../../progress/timeZone";

export const studyStackLimit = 20;
export const studyCancellationPageLimit = 500;

const id = z.uuid().lowercase();
const timestamp = z.iso.datetime({ precision: 3 }).refine((value) => !value.startsWith("0000-"), "Invalid year");
const counter = z.int32().nonnegative();
const cursor = z.int().nonnegative();
const text = z.string().regex(/\S/).refine((value) => !value.includes("\0"), "Unexpected NUL");
const timeZone = z.string().transform((value, context) => {
  const zone = validateIanaTimeZone(value);
  if (!zone.ok || /^[+-]/.test(zone.canonicalTimeZone)) {
    context.addIssue({ code: "custom", message: "Expected an IANA time zone" });
    return z.NEVER;
  }
  return zone.canonicalTimeZone;
});

export const studyFilterSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("allCards") }),
  z.object({ kind: z.literal("deck"), deckId: z.guid() }),
  z.object({ kind: z.literal("tags"), tags: z.array(text) }),
  z.object({ kind: z.literal("catalogImport"), importId: text, title: text }),
]);

const learnedSchedule = z.object({
  dueAt: timestamp.nullable(),
  reps: counter,
  lapses: counter,
  fsrsCardState: z.enum(["learning", "review", "relearning"]),
  fsrsStepIndex: counter.nullable(),
  fsrsStability: z.number().positive(),
  fsrsDifficulty: z.number().min(1).max(10),
  fsrsLastReviewedAt: timestamp,
  fsrsScheduledDays: counter,
}).refine((value) => (value.fsrsCardState === "review") === (value.fsrsStepIndex === null),
  "Only learning and relearning schedules require a step index");

export const studyScheduleSchema = z.discriminatedUnion("fsrsCardState", [
  z.object({
    dueAt: z.null(),
    reps: counter,
    lapses: counter,
    fsrsCardState: z.literal("new"),
    fsrsStepIndex: z.null(),
    fsrsStability: z.null(),
    fsrsDifficulty: z.null(),
    fsrsLastReviewedAt: z.null(),
    fsrsScheduledDays: z.null(),
  }),
  learnedSchedule,
]);

const action = z.object({
  version: z.literal(1),
  cardId: z.guid(),
  filter: studyFilterSchema,
});
const review = action.extend({ maintenanceRevision: cursor });
const practice = action.extend({ sessionId: id, delaySeconds: z.int32().positive() });
const rating = z.literal([0, 1, 2, 3]);

export const studyActionPayloadSchema = z.discriminatedUnion("kind", [
  review.extend({
    kind: z.literal("review_rating"),
    rating,
    timeZone,
    beforeSchedule: studyScheduleSchema,
    afterSchedule: learnedSchedule.safeExtend({ dueAt: timestamp }),
  }),
  review.extend({
    kind: z.literal("review_later"),
    fsrsLastReviewedAt: timestamp.nullable(),
    deferredUntil: timestamp,
  }),
  practice.extend({ kind: z.literal("practice_rating"), rating, timeZone, shownEarly: z.boolean() }),
  practice.extend({ kind: z.literal("practice_later") }),
]);

export type StudyActionPayload = Readonly<z.infer<typeof studyActionPayloadSchema>>;

function validateOccurrence(payload: StudyActionPayload, occurredAt: string, context: z.RefinementCtx): void {
  if (payload.kind === "review_rating" && payload.afterSchedule.fsrsLastReviewedAt !== occurredAt) {
    context.addIssue({ code: "custom", message: "afterSchedule.fsrsLastReviewedAt must match the rating time" });
  }
  if (payload.kind === "review_later" && payload.deferredUntil <= occurredAt) {
    context.addIssue({ code: "custom", message: "deferredUntil must follow the tap" });
  }
}

export const studyCardEditMarkerSchema = z.object({
  entityType: z.literal("card"),
  action: z.literal("upsert"),
  contentOnly: z.literal(true),
  statusOnly: z.never().optional(),
});

export function studyTapTimeSchema(serverNow: Date): typeof timestamp {
  const latest = serverNow.getTime() + 5 * 60 * 1000;
  return timestamp.refine(
    (value) => Date.parse(value) <= latest,
    "Study tap exceeds server time by more than five minutes",
  );
}

const operation = z.object({
  action: z.literal("append"),
  operationId: id,
  entityId: id,
  clientUpdatedAt: timestamp,
  dependsOnOperationId: id.nullable(),
  contentOnly: z.never().optional(),
  statusOnly: z.never().optional(),
});

export const studyPushOperationSchema = z.discriminatedUnion("entityType", [
  operation.extend({ entityType: z.literal("study_action"), payload: studyActionPayloadSchema }),
  operation.extend({
    entityType: z.literal("study_undo"),
    payload: z.object({ version: z.literal(1), targetActionId: id }),
  }),
]).superRefine((value, context) => {
  if (value.dependsOnOperationId === value.operationId) {
    context.addIssue({ code: "custom", message: "An operation cannot depend on itself" });
  }
  if (value.entityType === "study_action") {
    if (value.entityId !== value.operationId) {
      context.addIssue({ code: "custom", message: "study_action entityId must equal operationId" });
    }
    validateOccurrence(value.payload, value.clientUpdatedAt, context);
  } else if (value.entityId !== value.payload.targetActionId || value.entityId === value.operationId) {
    context.addIssue({ code: "custom", message: "study_undo needs the target entityId and a fresh operationId" });
  }
});

const result = z.object({
  operationId: text,
  entityType: z.enum(["study_action", "study_undo"]),
  entityId: text,
});

export const studyPushResultSchema = z.discriminatedUnion("status", [
  result.extend({
    status: z.enum(["applied", "duplicate"]),
    resultingHotChangeId: z.int().positive().nullable(),
    error: z.null(),
  }),
  result.extend({ status: z.literal("rejected"), resultingHotChangeId: z.null(), error: text }),
]);

export const studyPullRequestSchema = z.object({
  version: z.literal(1),
  afterCancellationSequenceId: cursor,
});

export const studyStackEntrySchema = z.object({
  position: z.int().positive().max(studyStackLimit),
  actionId: id,
  occurredAt: timestamp,
  payload: studyActionPayloadSchema,
  previousDeferredUntil: timestamp.nullable(),
}).superRefine((entry, context) => {
  validateOccurrence(entry.payload, entry.occurredAt, context);
  if (entry.payload.kind.startsWith("practice_") && entry.previousDeferredUntil !== null) {
    context.addIssue({ code: "custom", message: "Practice cannot restore a Review hold" });
  }
});

export const studyCancellationSchema = z.object({
  sequenceId: z.int().positive(),
  actionId: id,
  kind: z.enum(["review_rating", "review_later", "practice_rating", "practice_later"]),
});

const studyPullPage = z.object({
  version: z.literal(1),
  stack: z.array(studyStackEntrySchema).max(studyStackLimit),
  cancellations: z.array(studyCancellationSchema).max(studyCancellationPageLimit),
  nextCancellationSequenceId: cursor,
  cancellationsHaveMore: z.boolean(),
});

export function studyPullPageSchema(
  { study, limit }: Readonly<{ study: StudyPullRequest; limit: number }>,
): typeof studyPullPage {
  return studyPullPage.superRefine((page, context) => {
    if (page.cancellations.length > limit) {
      context.addIssue({ code: "custom", message: "Cancellation page exceeds the requested limit" });
    }
    const seen = new Set<string>();
    let lastPosition = 0;
    let lastSequence = study.afterCancellationSequenceId;
    for (const entry of page.stack) {
      if (entry.position <= lastPosition || seen.has(entry.actionId)) {
        context.addIssue({ code: "custom", message: "Expected unique actions in increasing stack position" });
      }
      seen.add(entry.actionId);
      lastPosition = entry.position;
    }
    for (const entry of page.cancellations) {
      if (entry.sequenceId <= lastSequence || seen.has(entry.actionId)) {
        context.addIssue({ code: "custom", message: "Expected distinct cancelled actions in sequence order" });
      }
      seen.add(entry.actionId);
      lastSequence = entry.sequenceId;
    }
    if (page.cancellations.length === 0 && page.cancellationsHaveMore) {
      context.addIssue({ code: "custom", message: "An empty cancellation page must be final" });
    }
    if (lastSequence !== page.nextCancellationSequenceId) {
      context.addIssue({ code: "custom", message: "Expected the last cancellation sequence or the input cursor for an empty page" });
    }
  });
}

export type StudyPushResult = Readonly<z.infer<typeof studyPushResultSchema>>;
export type StudySchedule = Readonly<z.infer<typeof studyScheduleSchema>>;
export type StudyFilter = Readonly<z.infer<typeof studyFilterSchema>>;
export type StudyPushOperation = Readonly<z.infer<typeof studyPushOperationSchema>>;
export type StudyPullRequest = Readonly<z.infer<typeof studyPullRequestSchema>>;
export type StudyStackEntry = Readonly<z.infer<typeof studyStackEntrySchema>>;
export type StudyCancellation = Readonly<z.infer<typeof studyCancellationSchema>>;
export type StudyPullPage = Readonly<z.infer<typeof studyPullPage>>;
