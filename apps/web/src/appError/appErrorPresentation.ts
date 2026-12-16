import { isIndexedDbOpenRecoveryError } from "../localDb/core/indexedDbOpenRecovery";
import { normalizeCaughtError } from "../observability/webObservability";

type DismissAppErrorAction = Readonly<{
  kind: "dismiss";
  label: string;
}>;

type ReloadPageAppErrorAction = Readonly<{
  kind: "reload-page";
  label: string;
}>;

export type AppErrorAction = DismissAppErrorAction | ReloadPageAppErrorAction;

type TechnicalErrorPresentation = Readonly<{
  kind: "technical-error";
  title: string;
  message: string;
  technicalDetails: string;
  action: DismissAppErrorAction;
}>;

export type ReloadRecoveryCardDraft = Readonly<{
  frontText: string | null;
  backText: string | null;
}>;

type CardText = Readonly<{ frontText: string; backText: string }>;

export function buildReloadRecoveryCardDraft(draft: CardText, baseline: CardText | null): ReloadRecoveryCardDraft | null {
  const frontText = draft.frontText === (baseline?.frontText ?? "") ? null : draft.frontText;
  const backText = draft.backText === (baseline?.backText ?? "") ? null : draft.backText;
  return frontText === null && backText === null ? null : { frontText, backText };
}

type ReloadRecoveryPresentation = Readonly<{
  kind: "reload-recovery";
  title: string;
  message: string | null;
  guidance: string | null;
  cardDraft: ReloadRecoveryCardDraft | null;
  technicalDetails: string;
  action: ReloadPageAppErrorAction;
}>;

export type AppErrorPresentation = TechnicalErrorPresentation | ReloadRecoveryPresentation;

export type AppErrorPresentationLabels = Readonly<{
  name: string;
  message: string;
  endpoint: string;
  requestId: string;
  statusCode: string;
  code: string;
  bodyKind: string;
  attemptCount: string;
  originalErrorName: string;
  unavailable: string;
}>;

export type AppErrorPresentationMessages = Readonly<{
  technicalError: Readonly<{
    title: string;
    message: string;
    close: string;
  }>;
  indexedDbReloadRecovery: Readonly<{
    title: string;
    message: string;
    guidance: string;
    reload: string;
  }>;
  labels: AppErrorPresentationLabels;
}>;

type ErrorMetadataCarrier = Readonly<{
  endpoint?: unknown;
  requestId?: unknown;
  statusCode?: unknown;
  code?: unknown;
  responseBodyKind?: unknown;
  attemptCount?: unknown;
  originalErrorName?: unknown;
}>;

type TechnicalDetailEntry = Readonly<{
  label: string;
  value: string;
}>;

function readStringMetadata(error: Error, key: keyof ErrorMetadataCarrier): string | null {
  const metadataValue = (error as ErrorMetadataCarrier)[key];

  return typeof metadataValue === "string" && metadataValue.trim() !== "" ? metadataValue : null;
}

function readNumberMetadata(error: Error, key: keyof ErrorMetadataCarrier): number | null {
  const metadataValue = (error as ErrorMetadataCarrier)[key];

  return typeof metadataValue === "number" && Number.isFinite(metadataValue) ? metadataValue : null;
}

function buildRequiredDetailEntry(label: string, value: string, unavailable: string): TechnicalDetailEntry {
  const trimmedValue = value.trim();

  return {
    label,
    value: trimmedValue === "" ? unavailable : trimmedValue,
  };
}

function buildOptionalStringDetailEntry(
  label: string,
  value: string | null,
): TechnicalDetailEntry | null {
  return value === null ? null : { label, value };
}

function buildOptionalNumberDetailEntry(
  label: string,
  value: number | null,
): TechnicalDetailEntry | null {
  return value === null ? null : { label, value: String(value) };
}

function formatTechnicalDetailEntry(entry: TechnicalDetailEntry): string {
  return `${entry.label}: ${entry.value}`;
}

function buildTechnicalDetails(error: Error, labels: AppErrorPresentationLabels): string {
  const entries: ReadonlyArray<TechnicalDetailEntry | null> = [
    buildRequiredDetailEntry(labels.name, error.name, labels.unavailable),
    buildRequiredDetailEntry(labels.message, error.message, labels.unavailable),
    buildOptionalStringDetailEntry(labels.endpoint, readStringMetadata(error, "endpoint")),
    buildOptionalStringDetailEntry(labels.requestId, readStringMetadata(error, "requestId")),
    buildOptionalNumberDetailEntry(labels.statusCode, readNumberMetadata(error, "statusCode")),
    buildOptionalStringDetailEntry(labels.code, readStringMetadata(error, "code")),
    buildOptionalStringDetailEntry(labels.bodyKind, readStringMetadata(error, "responseBodyKind")),
    buildOptionalNumberDetailEntry(labels.attemptCount, readNumberMetadata(error, "attemptCount")),
    buildOptionalStringDetailEntry(labels.originalErrorName, readStringMetadata(error, "originalErrorName")),
  ];

  return entries
    .filter((entry): entry is TechnicalDetailEntry => entry !== null)
    .map(formatTechnicalDetailEntry)
    .join("\n");
}

export function buildReloadRecoveryPresentation(
  error: Error,
  messages: AppErrorPresentationMessages,
  cardDraft: ReloadRecoveryCardDraft | null,
): ReloadRecoveryPresentation {
  const isUnresponsiveStorage = isIndexedDbOpenRecoveryError(error) && error.indexedDbErrorName === "UnknownError";
  return {
    kind: "reload-recovery",
    title: messages.indexedDbReloadRecovery.title,
    message: isUnresponsiveStorage ? messages.indexedDbReloadRecovery.message : null,
    guidance: isUnresponsiveStorage || cardDraft !== null ? messages.indexedDbReloadRecovery.guidance : null,
    cardDraft,
    technicalDetails: buildTechnicalDetails(error, messages.labels),
    action: {
      kind: "reload-page",
      label: messages.indexedDbReloadRecovery.reload,
    },
  };
}

export function buildAppErrorPresentation(
  caughtError: unknown,
  messages: AppErrorPresentationMessages,
): AppErrorPresentation {
  const error = normalizeCaughtError(caughtError);
  if (isIndexedDbOpenRecoveryError(error)) {
    return buildReloadRecoveryPresentation(error, messages, null);
  }

  return {
    kind: "technical-error",
    title: messages.technicalError.title,
    message: messages.technicalError.message,
    technicalDetails: buildTechnicalDetails(error, messages.labels),
    action: {
      kind: "dismiss",
      label: messages.technicalError.close,
    },
  };
}
