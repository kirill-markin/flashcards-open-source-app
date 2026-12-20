import { studyPullPageSchema, studyPushResultSchema, type StudyPullRequest } from "../types/studyActions";
import type {
  ReviewDeferralPayload,
  ReviewEvent,
  SyncBootstrapEntry,
  SyncBootstrapPullResult,
  SyncBootstrapPushResult,
  SyncChange,
  SyncEntityType,
  SyncPullResult,
  SyncPushResult,
  SyncPracticeHistoryAnswer,
  SyncReviewHistoryImportResult,
  SyncReviewHistoryPullResult,
} from "../types";
import {
  ApiContractError,
  joinPath,
  parseArray,
  parseBoolean,
  parseEnum,
  parseLiteral,
  parseNonNegativeInteger,
  parseNullableNumber,
  parseNullableString,
  parseNumber,
  parseObject,
  parseOptionalField,
  parseRequiredField,
  parseString,
} from "./core";
import {
  parseCard,
  parseDeck,
  parseReviewEvent,
  parseReviewRating,
  parseWorkspaceSchedulerSettings,
} from "./studyData";
import { parseOptionalEntitlement } from "./entitlement";
import { parseMediaAsset } from "./mediaAssets";
import { parseDueAtMillis } from "../appData/domain/dueAt";

function parseSyncBootstrapEntityType(
  value: unknown,
  endpoint: string,
  path: string,
): SyncBootstrapEntry["entityType"] {
  return parseEnum(value, endpoint, path, ["card", "deck", "workspace_scheduler_settings", "media_asset", "review_deferral"]);
}

function parseDeferralId(value: unknown, endpoint: string, path: string): string {
  const id = parseString(value, endpoint, path);
  if (id.trim() === "") throw new ApiContractError(endpoint, path, "a non-empty identifier");
  return id;
}

function parseDeferralInstant(value: unknown, endpoint: string, path: string): string {
  const instant = parseDueAtMillis(parseString(value, endpoint, path));
  if (instant === null) throw new ApiContractError(endpoint, path, "an ISO timestamp with a time zone");
  return new Date(instant).toISOString();
}

function parseNullableDeferralInstant(value: unknown, endpoint: string, path: string): string | null {
  return value === null ? null : parseDeferralInstant(value, endpoint, path);
}

function parseReviewDeferral(value: unknown, endpoint: string, path: string): ReviewDeferralPayload {
  const row = parseObject(value, endpoint, path);
  const deferredUntil = parseRequiredField(row, "deferredUntil", endpoint, path, parseNullableDeferralInstant);
  const deletedAt = parseRequiredField(row, "deletedAt", endpoint, path, parseNullableDeferralInstant);
  if ((deferredUntil === null) !== (deletedAt !== null)) {
    throw new ApiContractError(endpoint, joinPath(path, "deferredUntil"), "null exactly when the deferral is deleted");
  }
  const maintenanceRevision = parseRequiredField(row, "maintenanceRevision", endpoint, path, parseNonNegativeInteger);
  if (!Number.isSafeInteger(maintenanceRevision)) {
    throw new ApiContractError(endpoint, joinPath(path, "maintenanceRevision"), "a safe integer");
  }
  return {
    deferralId: parseRequiredField(row, "deferralId", endpoint, path, parseDeferralId),
    workspaceId: parseRequiredField(row, "workspaceId", endpoint, path, parseDeferralId),
    cardId: parseRequiredField(row, "cardId", endpoint, path, parseDeferralId),
    deferredUntil,
    fsrsLastReviewedAt: parseRequiredField(row, "fsrsLastReviewedAt", endpoint, path, parseNullableDeferralInstant),
    maintenanceRevision,
    clientUpdatedAt: parseRequiredField(row, "clientUpdatedAt", endpoint, path, parseDeferralInstant),
    lastModifiedByReplicaId: parseRequiredField(row, "lastModifiedByReplicaId", endpoint, path, parseDeferralId),
    lastOperationId: parseRequiredField(row, "lastOperationId", endpoint, path, parseDeferralId),
    updatedAt: parseRequiredField(row, "updatedAt", endpoint, path, parseDeferralInstant),
    deletedAt,
  };
}

function parseSyncBootstrapEntry(value: unknown, endpoint: string, path: string): SyncBootstrapEntry {
  const objectValue = parseObject(value, endpoint, path);
  const entityType = parseRequiredField(objectValue, "entityType", endpoint, path, parseSyncBootstrapEntityType);
  const action = parseLiteral(
    parseRequiredField(objectValue, "action", endpoint, path, parseString),
    endpoint,
    joinPath(path, "action"),
    "upsert",
  );

  if (entityType === "review_deferral") {
    const payload = parseRequiredField(objectValue, "payload", endpoint, path, parseReviewDeferral);
    const entityId = parseLiteral(objectValue.entityId, endpoint, joinPath(path, "entityId"), payload.deferralId);
    return { entityType, entityId, action, payload };
  }

  if (entityType === "card") {
    return {
      entityType,
      entityId: parseRequiredField(objectValue, "entityId", endpoint, path, parseString),
      action,
      payload: parseRequiredField(objectValue, "payload", endpoint, path, parseCard),
    };
  }

  if (entityType === "deck") {
    return {
      entityType,
      entityId: parseRequiredField(objectValue, "entityId", endpoint, path, parseString),
      action,
      payload: parseRequiredField(objectValue, "payload", endpoint, path, parseDeck),
    };
  }

  if (entityType === "media_asset") {
    return {
      entityType,
      entityId: parseRequiredField(objectValue, "entityId", endpoint, path, parseString),
      action,
      payload: parseRequiredField(objectValue, "payload", endpoint, path, parseMediaAsset),
    };
  }

  return {
    entityType,
    entityId: parseRequiredField(objectValue, "entityId", endpoint, path, parseString),
    action,
    payload: parseRequiredField(objectValue, "payload", endpoint, path, parseWorkspaceSchedulerSettings),
  };
}

function parseSyncChange(value: unknown, endpoint: string, path: string): SyncChange {
  const objectValue = parseObject(value, endpoint, path);
  return {
    ...parseSyncBootstrapEntry(objectValue, endpoint, path),
    changeId: parseRequiredField(objectValue, "changeId", endpoint, path, parseNumber),
  };
}

function parseSyncPushOperationResults(
  value: unknown,
  endpoint: string,
  path: string,
): SyncPushResult["operations"] {
  return parseArray(value, endpoint, path, parseSyncPushOperationResult);
}

function parseSyncPushOperationResult(
  value: unknown,
  endpoint: string,
  path: string,
): SyncPushResult["operations"][number] {
  const objectValue = parseObject(value, endpoint, path);
  if (objectValue.entityType === "study_action" || objectValue.entityType === "study_undo") {
    return studyPushResultSchema.parse(value);
  }
  return {
    operationId: parseRequiredField(objectValue, "operationId", endpoint, path, parseString),
    entityType: parseRequiredField(objectValue, "entityType", endpoint, path, parseSyncPushResultEntityType),
    entityId: parseRequiredField(objectValue, "entityId", endpoint, path, parseString),
    status: parseRequiredField(objectValue, "status", endpoint, path, parseSyncPushStatus),
    resultingHotChangeId: parseRequiredField(objectValue, "resultingHotChangeId", endpoint, path, parseNullableNumber),
    error: parseRequiredField(objectValue, "error", endpoint, path, parseNullableString),
  };
}

function parseSyncPushResultEntityType(
  value: unknown,
  endpoint: string,
  path: string,
): SyncEntityType {
  return parseEnum(value, endpoint, path, [
    "card", "deck", "workspace_scheduler_settings", "review_event", "media_asset", "review_deferral", "practice_answer",
  ]);
}

function parseSyncPushStatus(
  value: unknown,
  endpoint: string,
  path: string,
): "applied" | "ignored" | "duplicate" | "rejected" {
  return parseEnum(value, endpoint, path, ["applied", "ignored", "duplicate", "rejected"]);
}

function parseSyncChangeArray(value: unknown, endpoint: string, path: string): ReadonlyArray<SyncChange> {
  return parseArray(value, endpoint, path, parseSyncChange);
}

function parseSyncBootstrapEntryArray(
  value: unknown,
  endpoint: string,
  path: string,
): ReadonlyArray<SyncBootstrapEntry> {
  return parseArray(value, endpoint, path, parseSyncBootstrapEntry);
}

function parseReviewEventArray(value: unknown, endpoint: string, path: string): ReadonlyArray<ReviewEvent> {
  return parseArray(value, endpoint, path, parseReviewEvent);
}

export function parseSyncPushResultResponse(value: unknown, endpoint: string): SyncPushResult {
  const objectValue = parseObject(value, endpoint, "");
  return {
    operations: parseRequiredField(objectValue, "operations", endpoint, "", parseSyncPushOperationResults),
  };
}

export function parseSyncPullResultResponse(
  value: unknown,
  endpoint: string,
  request?: Readonly<{ study: StudyPullRequest; limit: number }>,
): SyncPullResult {
  const objectValue = parseObject(value, endpoint, "");
  return {
    ...(request === undefined || !Object.hasOwn(objectValue, "study") ? {}
      : { study: studyPullPageSchema(request).parse(objectValue.study) }),
    changes: parseRequiredField(objectValue, "changes", endpoint, "", parseSyncChangeArray),
    nextHotChangeId: parseRequiredField(objectValue, "nextHotChangeId", endpoint, "", parseNumber),
    reviewDeferralsIncluded: parseOptionalField(objectValue, "reviewDeferralsIncluded", endpoint, "", parseBoolean),
    observedHotChangeId: parseOptionalField(objectValue, "observedHotChangeId", endpoint, "", parseNumber),
    entitlement: parseOptionalEntitlement(objectValue, endpoint),
    hasMore: parseRequiredField(objectValue, "hasMore", endpoint, "", parseBoolean),
  };
}

export function parseSyncBootstrapPullResultResponse(
  value: unknown,
  endpoint: string,
): SyncBootstrapPullResult {
  const objectValue = parseObject(value, endpoint, "");
  return {
    mode: parseLiteral(parseRequiredField(objectValue, "mode", endpoint, "", parseString), endpoint, "mode", "pull"),
    entries: parseRequiredField(objectValue, "entries", endpoint, "", parseSyncBootstrapEntryArray),
    nextCursor: parseRequiredField(objectValue, "nextCursor", endpoint, "", parseNullableString),
    hasMore: parseRequiredField(objectValue, "hasMore", endpoint, "", parseBoolean),
    bootstrapHotChangeId: parseRequiredField(objectValue, "bootstrapHotChangeId", endpoint, "", parseNumber),
    reviewDeferralsIncluded: parseOptionalField(objectValue, "reviewDeferralsIncluded", endpoint, "", parseBoolean),
    observedHotChangeId: parseOptionalField(objectValue, "observedHotChangeId", endpoint, "", parseNumber),
    remoteIsEmpty: parseRequiredField(objectValue, "remoteIsEmpty", endpoint, "", parseBoolean),
  };
}

export function parseSyncBootstrapPushResultResponse(
  value: unknown,
  endpoint: string,
): SyncBootstrapPushResult {
  const objectValue = parseObject(value, endpoint, "");
  return {
    mode: parseLiteral(parseRequiredField(objectValue, "mode", endpoint, "", parseString), endpoint, "mode", "push"),
    appliedEntriesCount: parseRequiredField(objectValue, "appliedEntriesCount", endpoint, "", parseNumber),
    bootstrapHotChangeId: parseRequiredField(objectValue, "bootstrapHotChangeId", endpoint, "", parseNumber),
  };
}

function parseHistorySequence(value: unknown, endpoint: string, path: string): number {
  const sequence = parseNonNegativeInteger(value, endpoint, path);
  if (!Number.isSafeInteger(sequence)) {
    throw new ApiContractError(endpoint, path, "a non-negative safe integer");
  }
  return sequence;
}

function parsePracticePositiveInteger(value: unknown, endpoint: string, path: string): number {
  const number = parseNumber(value, endpoint, path);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new ApiContractError(endpoint, path, "a positive safe integer");
  }
  return number;
}

function parsePracticeText(value: unknown, endpoint: string, path: string): string {
  const text = parseString(value, endpoint, path);
  if (text.trim() === "") throw new ApiContractError(endpoint, path, "a non-empty string");
  return text;
}

function parsePracticeTimestamp(value: unknown, endpoint: string, path: string): string {
  const timestamp = parseString(value, endpoint, path);
  if (parseDueAtMillis(timestamp) === null) throw new ApiContractError(endpoint, path, "an ISO timestamp");
  return timestamp;
}

function parsePracticeLocalDate(value: unknown, endpoint: string, path: string): string {
  const date = parseString(value, endpoint, path);
  if (parseDueAtMillis(`${date}T00:00:00Z`) === null) throw new ApiContractError(endpoint, path, "a YYYY-MM-DD date");
  return date;
}

function parsePracticeHistoryAnswer(value: unknown, endpoint: string, path: string): SyncPracticeHistoryAnswer {
  const objectValue = parseObject(value, endpoint, path);
  return {
    attemptId: parseRequiredField(objectValue, "attemptId", endpoint, path, parsePracticeText),
    workspaceId: parseRequiredField(objectValue, "workspaceId", endpoint, path, parsePracticeText),
    cardId: parseRequiredField(objectValue, "cardId", endpoint, path, parsePracticeText),
    sessionId: parseRequiredField(objectValue, "sessionId", endpoint, path, parsePracticeText),
    rating: parseRequiredField(objectValue, "rating", endpoint, path, parseReviewRating),
    answeredAtClient: parseRequiredField(objectValue, "answeredAtClient", endpoint, path, parsePracticeTimestamp),
    timeZone: parseRequiredField(objectValue, "timeZone", endpoint, path, parsePracticeText),
    localDate: parseRequiredField(objectValue, "localDate", endpoint, path, parsePracticeLocalDate),
    delaySeconds: parseRequiredField(objectValue, "delaySeconds", endpoint, path, parsePracticePositiveInteger),
    shownEarly: parseRequiredField(objectValue, "shownEarly", endpoint, path, parseBoolean),
    answeredAtServer: parseRequiredField(objectValue, "answeredAtServer", endpoint, path, parsePracticeTimestamp),
    practiceSequenceId: parseRequiredField(objectValue, "practiceSequenceId", endpoint, path, parsePracticePositiveInteger),
  };
}

export function parseSyncReviewHistoryPullResultResponse(
  value: unknown,
  endpoint: string,
): SyncReviewHistoryPullResult {
  const objectValue = parseObject(value, endpoint, "");
  const reviews = {
    reviewEvents: parseRequiredField(objectValue, "reviewEvents", endpoint, "", parseReviewEventArray),
    nextReviewSequenceId: parseRequiredField(objectValue, "nextReviewSequenceId", endpoint, "", parseHistorySequence),
    hasMore: parseRequiredField(objectValue, "hasMore", endpoint, "", parseBoolean),
  };
  if (!Object.hasOwn(objectValue, "practiceAnswers") && !Object.hasOwn(objectValue, "nextPracticeSequenceId")
    && !Object.hasOwn(objectValue, "practiceHasMore")) {
    return reviews;
  }
  return {
    ...reviews,
    practiceAnswers: parseRequiredField(objectValue, "practiceAnswers", endpoint, "", (items, source, path) =>
      parseArray(items, source, path, parsePracticeHistoryAnswer)),
    nextPracticeSequenceId: parseRequiredField(objectValue, "nextPracticeSequenceId", endpoint, "", parseHistorySequence),
    practiceHasMore: parseRequiredField(objectValue, "practiceHasMore", endpoint, "", parseBoolean),
  };
}

export function parseSyncReviewHistoryImportResultResponse(
  value: unknown,
  endpoint: string,
): SyncReviewHistoryImportResult {
  const objectValue = parseObject(value, endpoint, "");
  return {
    importedCount: parseRequiredField(objectValue, "importedCount", endpoint, "", parseNumber),
    duplicateCount: parseRequiredField(objectValue, "duplicateCount", endpoint, "", parseNumber),
    nextReviewSequenceId: parseRequiredField(objectValue, "nextReviewSequenceId", endpoint, "", parseNumber),
  };
}
