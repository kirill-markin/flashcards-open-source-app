import { z } from "zod";
import { studyCardEditMarkerSchema, studyPullRequestSchema, studyPushOperationSchema } from "../studyActions/contract";
import { normalizeOnboardingDemo } from "../../cards/onboardingDemo";
import { cardStatusSchema } from "../../cards/status";
import { HttpError } from "../../shared/errors";
import type {
  HttpErrorDetails,
  ValidationIssueSummary,
} from "../../shared/errors";
import { normalizeIsoTimestamp } from "../conflicts/lww";
import { validateIanaTimeZone } from "../../progress/timeZone";
import { expectMediaAssetSourceUrl } from "../../mediaAssets/validators";
import {
  productAnalyticsDeviceTypes,
  productAnalyticsOsNames,
} from "../../productAnalytics/catalog";

type Platform = "ios" | "android" | "web";

const effortLevelSchema = z.enum(["fast", "medium", "long"]);
const fsrsCardStateSchema = z.enum(["new", "learning", "review", "relearning"]);
const reviewRatingSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
const platformSchema = z.enum(["ios", "android", "web"]);
const installationIdSchema = z.string().uuid();
const osNameSchema = z.enum(productAnalyticsOsNames).nullable().optional();
const deviceTypeSchema = z.enum(productAnalyticsDeviceTypes).nullable().optional();
// What a client says about itself: `true` claims that this installation runs under automation. An
// absent field is the negative case, which is what every already released client sends, and `false`
// is accepted and means exactly the same thing - a client holding a real boolean may send it on
// every request without a build that serializes `false` for its ordinary users failing every sync
// call it makes. Only `true` is ever one-way, and that is enforced where the marker is written
// rather than here: nothing clears it once stored
// (db/migrations/0141_sync_installation_automation_marker.sql).
const automationDeclarationSchema = z.boolean().optional();
// `true` claims the installation was not installed from the public store (TestFlight, App Review or a
// developer build); absent and `false` mean nothing, exactly as for the automation declaration above
// (db/migrations/0222_sync_installation_test_distribution_marker.sql).
const testDistributionDeclarationSchema = z.boolean().optional();
const isoTimestampStringSchema = z.string().datetime();
const cardTypeSchema = z.string();
const mediaAssetMimeTypePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const mediaAssetSha256Pattern = /^[0-9a-f]{64}$/;
const isoDatePrefixPattern = /^(\d{4})-(\d{2})-(\d{2})T/i;
const syncIncrementalPullLimit = 500;
const syncReviewHistoryPullLimit = 500;
const syncBootstrapPullLimit = 1000;
const commonDaysByMonth: ReadonlyArray<number> = [
  31,
  28,
  31,
  30,
  31,
  30,
  31,
  31,
  30,
  31,
  30,
  31,
];

function validateReviewedTimeZone(value: string, refinementContext: z.core.$RefinementCtx): void {
  const validation = validateIanaTimeZone(value);
  if (validation.ok) {
    return;
  }

  refinementContext.addIssue({
    code: "custom",
    message: validation.issue === "required"
      ? "reviewedTimeZone is required when provided"
      : "reviewedTimeZone must be a valid IANA timezone",
  });
}

function transformMediaAssetSourceUrl(value: string | null, context: z.core.$RefinementCtx): string | null {
  try {
    return expectMediaAssetSourceUrl(value, "sourceUrl");
  } catch (error) {
    if (error instanceof HttpError) {
      context.addIssue({
        code: "custom",
        message: error.message,
      });
      return z.NEVER;
    }

    throw error;
  }
}

type IsoDateParts = Readonly<{
  year: number;
  month: number;
  day: number;
}>;

function isLeapYear(year: number): boolean {
  if (year % 400 === 0) {
    return true;
  }

  if (year % 100 === 0) {
    return false;
  }

  return year % 4 === 0;
}

function getDaysInMonth(year: number, month: number): number | null {
  if (month < 1 || month > 12) {
    return null;
  }

  if (month === 2 && isLeapYear(year)) {
    return 29;
  }

  return commonDaysByMonth[month - 1] ?? null;
}

function parseIsoDateParts(value: string): IsoDateParts | null {
  const match = isoDatePrefixPattern.exec(value);
  if (match === null) {
    return null;
  }

  const yearText = match[1];
  const monthText = match[2];
  const dayText = match[3];
  if (
    yearText === undefined
    || monthText === undefined
    || dayText === undefined
  ) {
    return null;
  }

  return {
    year: Number.parseInt(yearText, 10),
    month: Number.parseInt(monthText, 10),
    day: Number.parseInt(dayText, 10),
  };
}

function hasValidCalendarDate(value: string): boolean {
  const parts = parseIsoDateParts(value);
  if (parts === null) {
    return false;
  }

  const daysInMonth = getDaysInMonth(parts.year, parts.month);
  return daysInMonth !== null && parts.day >= 1 && parts.day <= daysInMonth;
}

function validateDueAtTimestamp(value: string, refinementContext: z.core.$RefinementCtx): void {
  const parsedTimestamp = isoTimestampStringSchema.safeParse(value);
  if (!parsedTimestamp.success) {
    refinementContext.addIssue({
      code: "custom",
      message: `dueAt must be a valid ISO timestamp string; received ${JSON.stringify(value)}`,
    });
    return;
  }

  if (hasValidCalendarDate(value)) {
    return;
  }

  refinementContext.addIssue({
    code: "custom",
    message: `dueAt must be a valid calendar ISO timestamp; received ${JSON.stringify(value)}`,
  });
}

const dueAtTimestampSchema = z.string().superRefine(validateDueAtTimestamp);

const cardSourceMetadataSchema = z.object({
  label: z.string().nullable(),
  author: z.string().nullable(),
  comment: z.string().nullable(),
  createdAt: z.string().nullable(),
  importedAt: z.string().nullable(),
  importId: z.string().nullable(),
});

export const cardMetadataSchema = z.object({
  version: z.literal(1),
  source: cardSourceMetadataSchema.nullable(),
  creationKind: z.literal("user_added").optional().catch(undefined),
  onboardingDemo: z.unknown().transform(normalizeOnboardingDemo).optional(),
  maintenanceRevision: z.number().int().positive().optional(),
});

const deckFilterDefinitionSchema = z.object({
  version: z.literal(2),
  effortLevels: z.array(effortLevelSchema),
  tags: z.array(z.string()),
});

const deckFilterDefinitionInputSchema = deckFilterDefinitionSchema.extend({
  // TODO(old-mobile-cutoff): Remove legacy effortLevels input during final sync wire-drop cleanup.
  effortLevels: z.array(effortLevelSchema).optional(),
});

const cardSnapshotSchema = z.object({
  cardId: z.string().min(1),
  frontText: z.string().min(1),
  backText: z.string(),
  cardType: cardTypeSchema,
  status: cardStatusSchema,
  metadata: cardMetadataSchema,
  tags: z.array(z.string()),
  effortLevel: effortLevelSchema,
  dueAt: dueAtTimestampSchema.nullable(),
  createdAt: z.string().datetime(),
  reps: z.number().int().nonnegative(),
  lapses: z.number().int().nonnegative(),
  fsrsCardState: fsrsCardStateSchema,
  fsrsStepIndex: z.number().int().nonnegative().nullable(),
  fsrsStability: z.number().finite().nullable(),
  fsrsDifficulty: z.number().finite().nullable(),
  fsrsLastReviewedAt: z.string().datetime().nullable(),
  fsrsScheduledDays: z.number().int().nonnegative().nullable(),
  deletedAt: z.string().datetime().nullable(),
});

const cardSnapshotInputSchema = cardSnapshotSchema.extend({
  cardType: cardTypeSchema.optional(),
  status: cardStatusSchema.optional(),
  statusOnly: z.never().optional(),
  contentOnly: z.never().optional(),
  metadata: cardMetadataSchema.optional(),
  // TODO(old-mobile-cutoff): Remove legacy effort input during final sync wire-drop cleanup.
  effortLevel: effortLevelSchema.optional(),
});

export const cardPayloadSchema = cardSnapshotSchema.extend({
  clientUpdatedAt: z.string().datetime(),
  lastModifiedByReplicaId: z.string().min(1),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const deckSnapshotSchema = z.object({
  contentOnly: z.never().optional(),
  deckId: z.string().min(1),
  name: z.string().min(1),
  filterDefinition: deckFilterDefinitionSchema,
  createdAt: z.string().datetime(),
  deletedAt: z.string().datetime().nullable(),
});

const deckSnapshotInputSchema = deckSnapshotSchema.extend({
  filterDefinition: deckFilterDefinitionInputSchema,
});

export const deckPayloadSchema = deckSnapshotSchema.extend({
  workspaceId: z.string().min(1),
  clientUpdatedAt: z.string().datetime(),
  lastModifiedByReplicaId: z.string().min(1),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const mediaAssetSnapshotSchema = z.object({
  contentOnly: z.never().optional(),
  mediaAssetId: z.string().min(1),
  workspaceId: z.string().min(1),
  mimeType: z.string().regex(mediaAssetMimeTypePattern),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(mediaAssetSha256Pattern),
  sourceUrl: z.union([z.string(), z.null()]).transform(transformMediaAssetSourceUrl),
  createdAt: z.string().datetime(),
  deletedAt: z.string().datetime().nullable(),
});

export const mediaAssetPayloadSchema = mediaAssetSnapshotSchema.extend({
  clientUpdatedAt: z.string().datetime(),
  lastModifiedByReplicaId: z.string().min(1),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const reviewDeferralSnapshotSchema = z.object({
  deferralId: z.guid(),
  workspaceId: z.guid(),
  cardId: z.guid(),
  fsrsLastReviewedAt: isoTimestampStringSchema.nullable(),
  maintenanceRevision: z.number().int().nonnegative(),
  clientUpdatedAt: isoTimestampStringSchema,
  lastModifiedByReplicaId: z.guid(),
  lastOperationId: z.string().min(1),
  updatedAt: isoTimestampStringSchema,
});

export const reviewDeferralPayloadSchema = z.union([
  reviewDeferralSnapshotSchema.extend({ deferredUntil: isoTimestampStringSchema, deletedAt: z.null() }),
  reviewDeferralSnapshotSchema.extend({ deferredUntil: z.null(), deletedAt: isoTimestampStringSchema }),
]);

export type ReviewDeferralPayload = Readonly<z.infer<typeof reviewDeferralPayloadSchema>>;

const workspaceSchedulerSettingsSnapshotSchema = z.object({
  contentOnly: z.never().optional(),
  algorithm: z.literal("fsrs-6"),
  desiredRetention: z.number().gt(0).lt(1),
  learningStepsMinutes: z.array(z.number().int().positive()).min(1),
  relearningStepsMinutes: z.array(z.number().int().positive()).min(1),
  maximumIntervalDays: z.number().int().positive(),
  enableFuzz: z.boolean(),
});

export const workspaceSchedulerSettingsPayloadSchema = workspaceSchedulerSettingsSnapshotSchema.extend({
  clientUpdatedAt: z.string().datetime(),
  lastModifiedByReplicaId: z.string().min(1),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const reviewEventPushPayloadSchema = z.object({
  contentOnly: z.never().optional(),
  reviewEventId: z.string().min(1),
  cardId: z.string().min(1),
  clientEventId: z.string().min(1),
  rating: reviewRatingSchema,
  reviewedAtClient: z.string().datetime(),
  reviewedTimeZone: z.preprocess((value) => value ?? undefined, z.string().superRefine(validateReviewedTimeZone).optional()),
});

const reviewEventImportPayloadSchema = reviewEventPushPayloadSchema.extend({
  workspaceId: z.string().min(1),
  reviewedAtServer: z.string().datetime(),
});

const cardBootstrapPushPayloadSchema = cardSnapshotInputSchema.extend({
  clientUpdatedAt: z.string().datetime(),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const deckBootstrapPushPayloadSchema = deckSnapshotInputSchema.extend({
  workspaceId: z.string().min(1),
  clientUpdatedAt: z.string().datetime(),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const workspaceSchedulerSettingsBootstrapPushPayloadSchema = workspaceSchedulerSettingsSnapshotSchema.extend({
  clientUpdatedAt: z.string().datetime(),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const mediaAssetBootstrapPushPayloadSchema = mediaAssetSnapshotSchema.extend({
  clientUpdatedAt: z.string().datetime(),
  lastOperationId: z.string().min(1),
  updatedAt: z.string().datetime(),
});

const syncWriteEntitySchema = z.object({
  entityId: z.string().min(1),
  statusOnly: z.never().optional(),
  contentOnly: z.never().optional(),
});

const baseOperationSchema = syncWriteEntitySchema.extend({
  operationId: z.string().min(1),
  clientUpdatedAt: z.string().datetime(),
});

const cardSnapshotOperationSchema = baseOperationSchema.extend({
  entityType: z.literal("card"),
  action: z.literal("upsert"),
  statusOnly: z.undefined().optional(),
  contentOnly: z.undefined().optional(),
  payload: cardSnapshotInputSchema,
});

const cardOperationSchema = z.discriminatedUnion("contentOnly", [
  z.discriminatedUnion("statusOnly", [
    cardSnapshotOperationSchema,
    cardSnapshotOperationSchema.extend({
      entityId: z.guid(),
      statusOnly: z.literal(true),
      payload: cardSnapshotInputSchema.extend({ cardId: z.guid(), status: cardStatusSchema, deletedAt: z.null() }),
    }),
  ]),
  cardSnapshotOperationSchema.extend({
    ...studyCardEditMarkerSchema.shape,
    entityId: z.guid(),
    payload: cardSnapshotInputSchema.extend({ cardId: z.guid() }),
  }),
]);

const guestDemoCleanupOperationSchema = baseOperationSchema.extend({
  entityType: z.literal("card"),
  action: z.literal("delete_guest_demo"),
  payload: z.object({
    contentOnly: z.never().optional(),
    expectedLastOperationId: z.string().min(1),
    expectedClientUpdatedAt: z.string().datetime(),
  }),
});

const deckOperationSchema = baseOperationSchema.extend({
  entityType: z.literal("deck"),
  action: z.literal("upsert"),
  payload: deckSnapshotInputSchema,
});

const workspaceSchedulerSettingsOperationSchema = baseOperationSchema.extend({
  entityType: z.literal("workspace_scheduler_settings"),
  action: z.literal("upsert"),
  payload: workspaceSchedulerSettingsSnapshotSchema,
});

const mediaAssetOperationSchema = baseOperationSchema.extend({
  entityType: z.literal("media_asset"),
  action: z.literal("upsert"),
  payload: mediaAssetSnapshotSchema,
});

const reviewEventOperationSchema = baseOperationSchema.extend({
  entityType: z.literal("review_event"),
  action: z.literal("append"),
  payload: reviewEventPushPayloadSchema,
});

const reviewModeTimestampSchema = z.iso.datetime().refine((value) => !value.startsWith("0000-"), "Invalid year");

export const practiceAnswerPayloadSchema = z.object({
  attemptId: z.uuid(),
  cardId: z.guid(),
  sessionId: z.uuid(),
  rating: reviewRatingSchema,
  answeredAtClient: reviewModeTimestampSchema,
  timeZone: z.string().transform((value, context) => {
    const zone = validateIanaTimeZone(value);
    if (!zone.ok || /^[+-]/.test(zone.canonicalTimeZone)) {
      context.addIssue({ code: "custom", message: "timeZone must be a valid IANA timezone" });
      return z.NEVER;
    }
    return zone.canonicalTimeZone;
  }),
  delaySeconds: z.int32().positive(),
  shownEarly: z.boolean(),
});

export type PracticeAnswerInput = Readonly<z.infer<typeof practiceAnswerPayloadSchema>>;

const reviewModeOperationSchema = baseOperationSchema.extend({
  operationId: z.uuid(),
  clientUpdatedAt: reviewModeTimestampSchema,
});

const reviewDeferralOperationSchema = reviewModeOperationSchema.extend({
  entityType: z.literal("review_deferral"),
  entityId: z.guid(),
  action: z.literal("upsert"),
  payload: reviewDeferralSnapshotSchema.pick({ cardId: true, maintenanceRevision: true }).extend({
    deferredUntil: reviewModeTimestampSchema,
    fsrsLastReviewedAt: reviewModeTimestampSchema.nullable(),
  }),
});

const practiceAnswerOperationSchema = reviewModeOperationSchema.extend({
  entityType: z.literal("practice_answer"),
  entityId: z.uuid(),
  action: z.literal("append"),
  payload: practiceAnswerPayloadSchema,
});

// Only a row with an addressable outbox identity can receive its own terminal rejection.
const reviewModePushOperationSchema = z.looseObject({
  entityType: z.enum(["review_deferral", "practice_answer", "study_action", "study_undo"]),
  operationId: z.string().regex(/\S/),
  entityId: z.string().regex(/\S/),
}).transform((operation) => {
  const { operationId, entityType, entityId } = operation;
  const schema = entityType === "practice_answer" ? practiceAnswerOperationSchema
    : entityType === "review_deferral" ? reviewDeferralOperationSchema : studyPushOperationSchema;
  if (typeof operation.payload === "object" && operation.payload !== null && "contentOnly" in operation.payload) {
    return { operationId, entityType, entityId, validationError: "contentOnly cannot appear inside payload" };
  }
  const parsed = schema.safeParse(operation);
  if (parsed.success) return parsed.data;

  const issue = parsed.error.issues[0];
  return { operationId, entityType, entityId, validationError: `${entityType} ${issue.path.join(".")}: ${issue.message}` };
});

const syncPushOperationSchema = z.discriminatedUnion("entityType", [
  z.discriminatedUnion("action", [cardOperationSchema, guestDemoCleanupOperationSchema]),
  deckOperationSchema,
  workspaceSchedulerSettingsOperationSchema,
  mediaAssetOperationSchema,
  reviewEventOperationSchema,
  reviewModePushOperationSchema,
]);

const syncPushInputBaseSchema = z.object({
  installationId: installationIdSchema,
  platform: platformSchema,
  statusOnly: z.never().optional(),
  contentOnly: z.never().optional(),
  appVersion: z.string().min(1).nullable().optional(),
  osName: osNameSchema,
  deviceType: deviceTypeSchema,
  isAutomation: automationDeclarationSchema,
  isTestDistribution: testDistributionDeclarationSchema,
  operations: z.array(syncPushOperationSchema),
});

type SyncPushInputBase = z.infer<typeof syncPushInputBaseSchema>;

function validateSyncPushReviewEventTimestamps(
  input: SyncPushInputBase,
  refinementContext: z.core.$RefinementCtx,
): void {
  for (const [operationIndex, operation] of input.operations.entries()) {
    if (operation.entityType !== "review_event") {
      continue;
    }

    const normalizedClientUpdatedAt = normalizeIsoTimestamp(operation.clientUpdatedAt, "clientUpdatedAt");
    const normalizedReviewedAtClient = normalizeIsoTimestamp(operation.payload.reviewedAtClient, "reviewedAtClient");
    if (normalizedClientUpdatedAt === normalizedReviewedAtClient) {
      continue;
    }

    refinementContext.addIssue({
      code: "custom",
      path: ["operations", operationIndex, "clientUpdatedAt"],
      message: "review_event clientUpdatedAt must match payload.reviewedAtClient",
    });
  }
}

const syncPushInputSchema = syncPushInputBaseSchema.superRefine(validateSyncPushReviewEventTimestamps);

const syncPullInputSchema = z.object({
  installationId: installationIdSchema,
  platform: platformSchema,
  appVersion: z.string().min(1).nullable().optional(),
  osName: osNameSchema,
  deviceType: deviceTypeSchema,
  isAutomation: automationDeclarationSchema,
  isTestDistribution: testDistributionDeclarationSchema,
  study: studyPullRequestSchema.optional(),
  afterHotChangeId: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(syncIncrementalPullLimit),
  includeMediaAssets: z.boolean().optional(),
  includeReviewDeferrals: z.boolean().optional(),
});

const syncBootstrapPullInputSchema = z.object({
  mode: z.literal("pull"),
  installationId: installationIdSchema,
  platform: platformSchema,
  appVersion: z.string().min(1).nullable().optional(),
  osName: osNameSchema,
  deviceType: deviceTypeSchema,
  isAutomation: automationDeclarationSchema,
  isTestDistribution: testDistributionDeclarationSchema,
  cursor: z.string().min(1).nullable(),
  limit: z.number().int().positive().max(syncBootstrapPullLimit),
  includeMediaAssets: z.boolean().optional(),
  includeReviewDeferrals: z.boolean().optional(),
  reviewDeferralsOnly: z.boolean().optional(),
}).refine((input) => input.reviewDeferralsOnly !== true || input.includeReviewDeferrals === true, {
  path: ["reviewDeferralsOnly"],
  message: "reviewDeferralsOnly requires includeReviewDeferrals",
});

const syncBootstrapPushInputSchema = z.object({
  mode: z.literal("push"),
  installationId: installationIdSchema,
  platform: platformSchema,
  statusOnly: z.never().optional(),
  contentOnly: z.never().optional(),
  appVersion: z.string().min(1).nullable().optional(),
  osName: osNameSchema,
  deviceType: deviceTypeSchema,
  isAutomation: automationDeclarationSchema,
  isTestDistribution: testDistributionDeclarationSchema,
  includeMediaAssets: z.boolean().optional(),
  entries: z.array(
    z.discriminatedUnion("entityType", [
      syncWriteEntitySchema.extend({
        entityType: z.literal("card"),
        action: z.literal("upsert"),
        // A bootstrap snapshot can also be a copied card. Only the local creation outbox proves intent.
        pendingUserAddition: z.literal(true).optional(),
        payload: cardBootstrapPushPayloadSchema,
      }),
      syncWriteEntitySchema.extend({
        entityType: z.literal("deck"),
        action: z.literal("upsert"),
        payload: deckBootstrapPushPayloadSchema,
      }),
      syncWriteEntitySchema.extend({
        entityType: z.literal("workspace_scheduler_settings"),
        action: z.literal("upsert"),
        payload: workspaceSchedulerSettingsBootstrapPushPayloadSchema,
      }),
      syncWriteEntitySchema.extend({
        entityType: z.literal("media_asset"),
        action: z.literal("upsert"),
        payload: mediaAssetBootstrapPushPayloadSchema,
      }),
    ]),
  ),
});

const syncReviewHistoryPullInputSchema = z.object({
  installationId: installationIdSchema,
  platform: platformSchema,
  appVersion: z.string().min(1).nullable().optional(),
  osName: osNameSchema,
  deviceType: deviceTypeSchema,
  isAutomation: automationDeclarationSchema,
  isTestDistribution: testDistributionDeclarationSchema,
  afterReviewSequenceId: z.number().int().nonnegative(),
  afterPracticeSequenceId: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(syncReviewHistoryPullLimit),
});

const syncReviewHistoryImportInputSchema = z.object({
  installationId: installationIdSchema,
  platform: platformSchema,
  appVersion: z.string().min(1).nullable().optional(),
  osName: osNameSchema,
  deviceType: deviceTypeSchema,
  isAutomation: automationDeclarationSchema,
  isTestDistribution: testDistributionDeclarationSchema,
  reviewEvents: z.array(reviewEventImportPayloadSchema),
});

export type SyncPushInput = z.infer<typeof syncPushInputSchema>;
export type SyncPullInput = z.infer<typeof syncPullInputSchema>;
export type SyncBootstrapInput =
  | z.infer<typeof syncBootstrapPullInputSchema>
  | z.infer<typeof syncBootstrapPushInputSchema>;
export type SyncReviewHistoryPullInput = z.infer<typeof syncReviewHistoryPullInputSchema>;
export type SyncReviewHistoryImportInput = z.infer<typeof syncReviewHistoryImportInputSchema>;
export type SyncPushOperation = Exclude<SyncPushInput["operations"][number], { validationError: string }>;
export type SyncBootstrapPushEntry = z.infer<typeof syncBootstrapPushInputSchema>["entries"][number];
export type SyncReviewHistoryImportEvent = SyncReviewHistoryImportInput["reviewEvents"][number];

function summarizeValidationIssue(issue: z.core.$ZodIssue): ValidationIssueSummary {
  const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";

  return {
    path,
    code: issue.code,
    message: issue.message,
  };
}

function summarizeValidationDetails(error: z.ZodError): HttpErrorDetails {
  return {
    validationIssues: error.issues.map(summarizeValidationIssue),
  };
}

function parseOrThrow<ParsedType>(schema: z.ZodSchema<ParsedType>, value: unknown): ParsedType {
  const parsedInput = schema.safeParse(value);
  if (parsedInput.success) {
    return parsedInput.data;
  }

  throw new HttpError(
    400,
    "Cloud sync failed. Try again.",
    "SYNC_INVALID_INPUT",
    summarizeValidationDetails(parsedInput.error),
  );
}

export function parseSyncPushInput(value: unknown): SyncPushInput {
  return parseOrThrow(syncPushInputSchema, value);
}

export function parseSyncPullInput(value: unknown): SyncPullInput {
  return parseOrThrow(syncPullInputSchema, value);
}

export function parseSyncBootstrapInput(value: unknown): SyncBootstrapInput {
  const record = typeof value === "object" && value !== null && Array.isArray(value) === false
    ? value as Record<string, unknown>
    : null;
  if (record === null || typeof record.mode !== "string") {
    throw new HttpError(400, "Cloud sync failed. Try again.", "SYNC_INVALID_INPUT");
  }

  if (record.mode === "pull") {
    return parseOrThrow(syncBootstrapPullInputSchema, value);
  }

  if (record.mode === "push") {
    return parseOrThrow(syncBootstrapPushInputSchema, value);
  }

  throw new HttpError(400, "Cloud sync failed. Try again.", "SYNC_INVALID_INPUT");
}

export function parseSyncReviewHistoryPullInput(value: unknown): SyncReviewHistoryPullInput {
  return parseOrThrow(syncReviewHistoryPullInputSchema, value);
}

export function parseSyncReviewHistoryImportInput(value: unknown): SyncReviewHistoryImportInput {
  return parseOrThrow(syncReviewHistoryImportInputSchema, value);
}

export type { Platform };
