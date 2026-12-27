import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { HttpError } from "../shared/errors";
import {
  addBackendBreadcrumb,
  type BackendObservationScope,
} from "../observability/sentry";
import {
  parseLevelOneDashboardSnapshotJson,
  parseLevelOneDashboardSnapshotV2Json,
  parseLevelOneDashboardSnapshotV3Json,
  type LevelOneDashboardSnapshot,
  type LevelOneDashboardSnapshotV2,
  type LevelOneDashboardSnapshotV3,
} from "./levelOneDashboardSnapshot";
import {
  v2ObjectKeySuffix as levelOneDashboardV2ObjectKeySuffix,
  v3ObjectKeySuffix as levelOneDashboardV3ObjectKeySuffix,
} from "./levelOneDashboardSnapshotStorage.json";
import {
  objectKey as adminFirstLaunchSnapshotObjectKey,
  progressObjectKey as adminFunnelProgressObjectKey,
} from "./adminFirstLaunchSnapshotStorage.json";
import {
  adminFunnelProgressSchemaVersion,
  parseAdminFunnelProgress,
  type AdminFunnelProgress,
} from "../levelOneReports/firstLaunchProgress";
import { parseGlobalMetricsSnapshotJson, type GlobalMetricsSnapshot } from "./snapshot";
import { parseGlobalMetricsSnapshotV3Json, type GlobalMetricsSnapshotV3 } from "./snapshotV3";
import {
  adminFirstLaunchSnapshotSchemaVersion,
  parseAdminFirstLaunchSnapshot,
  type AdminFirstLaunchSnapshot,
} from "../levelOneReports/firstLaunchSnapshot";

export type GlobalMetricsStorageConfig = Readonly<{
  bucketName: string;
  objectKey: string;
}>;

export type GlobalMetricsSnapshotWriteResult<Snapshot = GlobalMetricsSnapshot> = Readonly<{
  bucketName: string;
  objectKey: string;
  snapshot: Snapshot;
}>;

export type ConditionalSnapshotWriteResult<Snapshot> = GlobalMetricsSnapshotWriteResult<Snapshot> & Readonly<{
  eTag: string | null;
}>;

type LoadGlobalMetricsSnapshotDependencies<Snapshot> = Readonly<{
  s3Client: S3Client;
  getGlobalMetricsStorageConfigFn: typeof getGlobalMetricsStorageConfig;
  parseGlobalMetricsSnapshotJsonFn: (value: string) => Snapshot;
}>;

type WriteGlobalMetricsSnapshotDependencies = Readonly<{
  s3Client: S3Client;
  getGlobalMetricsStorageConfigFn: typeof getGlobalMetricsStorageConfig;
}>;

const maxS3AttemptCount = 3;

let globalMetricsS3Client: S3Client | undefined;

function getGlobalMetricsS3Client(): S3Client {
  if (globalMetricsS3Client !== undefined) {
    return globalMetricsS3Client;
  }

  globalMetricsS3Client = new S3Client({});
  return globalMetricsS3Client;
}

export function isGlobalMetricsVisible(): boolean {
  return process.env.GLOBAL_METRICS_VISIBLE === "true";
}

function getRequiredGlobalMetricsEnv(envName: string): string {
  const value = process.env[envName];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${envName} is required for global metrics storage.`);
  }

  return value.trim();
}

export function getGlobalMetricsStorageConfig(): GlobalMetricsStorageConfig {
  return {
    bucketName: getRequiredGlobalMetricsEnv("GLOBAL_METRICS_S3_BUCKET_NAME"),
    objectKey: getRequiredGlobalMetricsEnv("GLOBAL_METRICS_S3_OBJECT_KEY"),
  };
}

function getS3ErrorStatusCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("$metadata" in error)) {
    return null;
  }

  const metadata = (error as Readonly<{
    $metadata?: Readonly<{
      httpStatusCode?: unknown;
    }>;
  }>).$metadata;

  return typeof metadata?.httpStatusCode === "number" ? metadata.httpStatusCode : null;
}

function getS3ErrorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

function getS3ErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatS3ErrorSummary(error: unknown): string {
  const errorName = getS3ErrorName(error);
  const errorMessage = getS3ErrorMessage(error);
  const statusCode = getS3ErrorStatusCode(error);
  const statusSuffix = statusCode === null ? "" : ` status=${statusCode}`;
  return `${errorName}${statusSuffix}: ${errorMessage}`;
}

async function runS3OperationWithRetries<Result>(params: Readonly<{
  operation: "get_object" | "head_object" | "list_objects" | "put_object";
  bucketName: string;
  objectKey: string;
  observationScope: BackendObservationScope;
  run: () => Promise<Result>;
}>): Promise<Result> {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxS3AttemptCount; attempt += 1) {
    try {
      return await params.run();
    } catch (error) {
      lastError = error;
      if (attempt === maxS3AttemptCount) {
        break;
      }

      addBackendBreadcrumb({
        action: "global_metrics_s3_retry",
        scope: params.observationScope,
        details: {
          operation: params.operation,
          attempt,
          maxAttempts: maxS3AttemptCount,
          bucketName: params.bucketName,
          objectKey: params.objectKey,
          statusCode: getS3ErrorStatusCode(error),
          errorClass: getS3ErrorName(error),
          errorMessage: params.objectKey === adminFunnelProgressObjectKey
            ? "Private funnel progress request failed."
            : getS3ErrorMessage(error),
        },
      });
    }
  }

  if (lastError === null) {
    throw new Error(
      `S3 ${params.operation} failed without an error for s3://${params.bucketName}/${params.objectKey}.`,
    );
  }

  if (params.objectKey === adminFunnelProgressObjectKey) {
    // Keep service messages and request bodies out of the publisher's failure logs.
    const status = getS3ErrorStatusCode(lastError);
    const statusSuffix = status === null ? "" : ` (S3 HTTP ${status})`;
    throw new Error(`Admin funnel progress S3 ${params.operation} failed: ${getS3ErrorName(lastError)}${statusSuffix}.`);
  }
  throw lastError;
}

function createGlobalMetricsSnapshotUnavailableError(
  config: GlobalMetricsStorageConfig | null,
  error: unknown,
): HttpError {
  const location = config === null
    ? "global metrics storage"
    : `s3://${config.bucketName}/${config.objectKey}`;
  return new HttpError(
    503,
    `Global metrics snapshot is unavailable from ${location}: ${formatS3ErrorSummary(error)}`,
    "GLOBAL_METRICS_SNAPSHOT_UNAVAILABLE",
  );
}

export async function loadGlobalMetricsSnapshotFromS3WithDependencies<Snapshot>(
  observationScope: BackendObservationScope,
  dependencies: LoadGlobalMetricsSnapshotDependencies<Snapshot>,
): Promise<Snapshot> {
  let config: GlobalMetricsStorageConfig | null = null;

  try {
    const resolvedConfig = dependencies.getGlobalMetricsStorageConfigFn();
    config = resolvedConfig;
    const response = await runS3OperationWithRetries({
      operation: "get_object",
      bucketName: resolvedConfig.bucketName,
      objectKey: resolvedConfig.objectKey,
      observationScope,
      run: async () => dependencies.s3Client.send(new GetObjectCommand({
        Bucket: resolvedConfig.bucketName,
        Key: resolvedConfig.objectKey,
      })),
    });

    if (response.Body === undefined) {
      throw new Error(`S3 returned an empty body for s3://${resolvedConfig.bucketName}/${resolvedConfig.objectKey}`);
    }

    const bodyText = await response.Body.transformToString();
    return dependencies.parseGlobalMetricsSnapshotJsonFn(bodyText);
  } catch (error) {
    throw createGlobalMetricsSnapshotUnavailableError(config, error);
  }
}

export async function loadGlobalMetricsSnapshotFromS3(
  observationScope: BackendObservationScope,
): Promise<GlobalMetricsSnapshot> {
  return loadGlobalMetricsSnapshotFromS3WithDependencies(observationScope, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getGlobalMetricsStorageConfig,
    parseGlobalMetricsSnapshotJsonFn: parseGlobalMetricsSnapshotJson,
  });
}

export async function writeGlobalMetricsSnapshotToS3WithDependencies<Snapshot extends GlobalMetricsSnapshot | GlobalMetricsSnapshotV3>(
  observationScope: BackendObservationScope,
  snapshot: Snapshot,
  dependencies: WriteGlobalMetricsSnapshotDependencies,
): Promise<GlobalMetricsSnapshotWriteResult<Snapshot>> {
  const config = dependencies.getGlobalMetricsStorageConfigFn();

  try {
    await runS3OperationWithRetries({
      operation: "put_object",
      bucketName: config.bucketName,
      objectKey: config.objectKey,
      observationScope,
      run: async () => dependencies.s3Client.send(new PutObjectCommand({
        Bucket: config.bucketName,
        Key: config.objectKey,
        Body: JSON.stringify(snapshot),
        ContentType: "application/json; charset=utf-8",
      })),
    });
  } catch (error) {
    throw new Error(
      `Failed to write global metrics snapshot to s3://${config.bucketName}/${config.objectKey}: ${formatS3ErrorSummary(error)}`,
    );
  }

  return {
    bucketName: config.bucketName,
    objectKey: config.objectKey,
    snapshot,
  };
}

export async function writeGlobalMetricsSnapshotToS3(
  observationScope: BackendObservationScope,
  snapshot: GlobalMetricsSnapshot,
): Promise<GlobalMetricsSnapshotWriteResult> {
  return writeGlobalMetricsSnapshotToS3WithDependencies(observationScope, snapshot, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getGlobalMetricsStorageConfig,
  });
}

function getGlobalMetricsV3StorageConfig(): GlobalMetricsStorageConfig {
  const config = getGlobalMetricsStorageConfig();
  return { ...config, objectKey: `${config.objectKey}.v3` };
}

export async function loadGlobalMetricsSnapshotV3FromS3(
  observationScope: BackendObservationScope,
): Promise<GlobalMetricsSnapshotV3> {
  return loadGlobalMetricsSnapshotFromS3WithDependencies(observationScope, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getGlobalMetricsV3StorageConfig,
    parseGlobalMetricsSnapshotJsonFn: parseGlobalMetricsSnapshotV3Json,
  });
}

export async function writeGlobalMetricsSnapshotV3ToS3(
  observationScope: BackendObservationScope,
  snapshot: GlobalMetricsSnapshotV3,
): Promise<GlobalMetricsSnapshotWriteResult<GlobalMetricsSnapshotV3>> {
  return writeGlobalMetricsSnapshotToS3WithDependencies(observationScope, snapshot, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getGlobalMetricsV3StorageConfig,
  });
}

function getLevelOneDashboardStorageConfig(): GlobalMetricsStorageConfig {
  return {
    bucketName: getRequiredGlobalMetricsEnv("GLOBAL_METRICS_S3_BUCKET_NAME"),
    objectKey: getRequiredGlobalMetricsEnv("LEVEL_ONE_DASHBOARD_S3_OBJECT_KEY"),
  };
}

export async function loadLevelOneDashboardSnapshotFromS3(
  observationScope: BackendObservationScope,
): Promise<LevelOneDashboardSnapshot> {
  return loadGlobalMetricsSnapshotFromS3WithDependencies(observationScope, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getLevelOneDashboardStorageConfig,
    parseGlobalMetricsSnapshotJsonFn: parseLevelOneDashboardSnapshotJson,
  });
}

export async function writeLevelOneDashboardSnapshotToS3(
  observationScope: BackendObservationScope,
  project: (previous: LevelOneDashboardSnapshot | null) => LevelOneDashboardSnapshot,
): Promise<ConditionalSnapshotWriteResult<LevelOneDashboardSnapshot>> {
  return writeConditionalSnapshotToS3(observationScope, getLevelOneDashboardStorageConfig(), {
    parse: parseLevelOneDashboardSnapshotJson,
    conflictAction: "level_one_dashboard_snapshot_write_conflict",
    project,
  });
}

function getLevelOneDashboardV2StorageConfig(): GlobalMetricsStorageConfig {
  const config = getLevelOneDashboardStorageConfig();
  return { ...config, objectKey: `${config.objectKey}${levelOneDashboardV2ObjectKeySuffix}` };
}

export async function loadLevelOneDashboardSnapshotV2FromS3(
  observationScope: BackendObservationScope,
): Promise<LevelOneDashboardSnapshotV2> {
  return loadGlobalMetricsSnapshotFromS3WithDependencies(observationScope, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getLevelOneDashboardV2StorageConfig,
    parseGlobalMetricsSnapshotJsonFn: parseLevelOneDashboardSnapshotV2Json,
  });
}

export async function writeLevelOneDashboardSnapshotV2ToS3(
  observationScope: BackendObservationScope,
  snapshot: LevelOneDashboardSnapshotV2,
): Promise<ConditionalSnapshotWriteResult<LevelOneDashboardSnapshotV2>> {
  return writeConditionalSnapshotToS3(observationScope, getLevelOneDashboardV2StorageConfig(), {
    parse: parseLevelOneDashboardSnapshotV2Json,
    conflictAction: "level_one_dashboard_snapshot_write_conflict",
    project: (previous) => previous !== null && Date.parse(previous.generatedAtUtc) >= Date.parse(snapshot.generatedAtUtc)
      ? previous
      : snapshot,
  });
}

function getLevelOneDashboardV3StorageConfig(): GlobalMetricsStorageConfig {
  const config = getLevelOneDashboardStorageConfig();
  return { ...config, objectKey: `${config.objectKey}${levelOneDashboardV3ObjectKeySuffix}` };
}

export async function loadLevelOneDashboardSnapshotV3FromS3(
  observationScope: BackendObservationScope,
): Promise<LevelOneDashboardSnapshotV3> {
  return loadGlobalMetricsSnapshotFromS3WithDependencies(observationScope, {
    s3Client: getGlobalMetricsS3Client(),
    getGlobalMetricsStorageConfigFn: getLevelOneDashboardV3StorageConfig,
    parseGlobalMetricsSnapshotJsonFn: parseLevelOneDashboardSnapshotV3Json,
  });
}

export async function writeLevelOneDashboardSnapshotV3ToS3(
  observationScope: BackendObservationScope,
  snapshot: LevelOneDashboardSnapshotV3,
): Promise<ConditionalSnapshotWriteResult<LevelOneDashboardSnapshotV3>> {
  return writeConditionalSnapshotToS3(observationScope, getLevelOneDashboardV3StorageConfig(), {
    parse: parseLevelOneDashboardSnapshotV3Json,
    conflictAction: "level_one_dashboard_snapshot_write_conflict",
    project: (previous) => previous !== null && Date.parse(previous.generatedAtUtc) >= Date.parse(snapshot.generatedAtUtc)
      ? previous
      : snapshot,
  });
}

export async function confirmLevelOneDashboardWrites(
  observationScope: BackendObservationScope,
  v1: ConditionalSnapshotWriteResult<LevelOneDashboardSnapshot>,
  v2: ConditionalSnapshotWriteResult<LevelOneDashboardSnapshotV2>,
): Promise<void> {
  const client = getGlobalMetricsS3Client();
  // Bracket the v2 check so both versions are verified at a point in time, even during overlapping writes.
  for (const { bucketName, objectKey, eTag } of [v1, v2, v1]) {
    if (eTag === null) throw new Error(`The stored Level 1 snapshot ${objectKey} has no ETag.`);
    const matches = await runS3OperationWithRetries({
      bucketName,
      objectKey,
      operation: "head_object",
      observationScope,
      run: async () => {
        try {
          await client.send(new HeadObjectCommand({ Bucket: bucketName, Key: objectKey, IfMatch: eTag }));
          return true;
        } catch (error) {
          if (getS3ErrorStatusCode(error) === 412) return false;
          throw error;
        }
      },
    });
    if (!matches) throw new Error(`Level 1 snapshot ${objectKey} changed during publication. Retry the refresh.`);
  }
}

async function writeConditionalSnapshotToS3<Snapshot>(
  observationScope: BackendObservationScope,
  config: GlobalMetricsStorageConfig,
  options: Readonly<{
    parse: (body: string) => Snapshot;
    parsePrevious?: (body: string) => Snapshot | null;
    conflictAction: "level_one_dashboard_snapshot_write_conflict" | "admin_first_launch_snapshot_write_conflict";
    project: (previous: Snapshot | null) => Snapshot;
  }>,
): Promise<ConditionalSnapshotWriteResult<Snapshot>> {
  const client = getGlobalMetricsS3Client();
  const object = { Bucket: config.bucketName, Key: config.objectKey };
  const maxConditionalWrites = 3;

  for (let attempt = 1; attempt <= maxConditionalWrites; attempt += 1) {
    const current = await runS3OperationWithRetries({
      ...config,
      operation: "get_object",
      observationScope,
      run: async () => {
        try {
          return await client.send(new GetObjectCommand(object));
        } catch (error) {
          if (error instanceof NoSuchKey) return null;
          throw error;
        }
      },
    });

    let previous: Snapshot | null = null;
    if (current !== null) {
      if (current.Body === undefined || !current.ETag) {
        throw new Error(`S3 returned s3://${config.bucketName}/${config.objectKey} without a body or ETag.`);
      }
      previous = (options.parsePrevious ?? options.parse)(await current.Body.transformToString());
    }

    const snapshot = options.project(previous);
    if (snapshot === previous) return { ...config, snapshot, eTag: current?.ETag ?? null };
    const body = JSON.stringify(snapshot);
    options.parse(body);

    const written = await runS3OperationWithRetries({
      ...config,
      operation: "put_object",
      observationScope,
      run: async () => {
        try {
          return await client.send(new PutObjectCommand({
            ...object,
            Body: body,
            ContentType: "application/json; charset=utf-8",
            ...(current === null ? { IfNoneMatch: "*" } : { IfMatch: current.ETag }),
          }));
        } catch (error) {
          const status = getS3ErrorStatusCode(error);
          if (status === 409 || status === 412) return null;
          throw error;
        }
      },
    });
    if (written !== null) return { ...config, snapshot, eTag: written.ETag ?? null };

    addBackendBreadcrumb({
      action: options.conflictAction,
      scope: observationScope,
      details: { ...config, attempt },
    });
  }

  throw new Error(`Concurrent writes prevented publishing s3://${config.bucketName}/${config.objectKey}.`);
}

type AdminSnapshotStorage<Snapshot> = Readonly<{
  objectKey: string;
  label: string;
  unavailableCode: string;
  schemaVersion: number;
  parse: (value: unknown) => Snapshot;
  generatedAtUtc: (snapshot: Snapshot) => string;
}>;

const firstLaunchStorage: AdminSnapshotStorage<AdminFirstLaunchSnapshot> = {
  objectKey: adminFirstLaunchSnapshotObjectKey,
  label: "Admin First launch snapshot",
  unavailableCode: "ADMIN_FIRST_LAUNCH_SNAPSHOT_UNAVAILABLE",
  schemaVersion: adminFirstLaunchSnapshotSchemaVersion,
  parse: parseAdminFirstLaunchSnapshot,
  generatedAtUtc: (snapshot) => snapshot.report.generatedAtUtc,
};

const funnelProgressStorage: AdminSnapshotStorage<AdminFunnelProgress> = {
  objectKey: adminFunnelProgressObjectKey,
  label: "Admin funnel progress",
  unavailableCode: "ADMIN_FUNNEL_PROGRESS_UNAVAILABLE",
  schemaVersion: adminFunnelProgressSchemaVersion,
  parse: parseAdminFunnelProgress,
  generatedAtUtc: (progress) => progress.generatedAtUtc,
};

function getAdminFirstLaunchStorageConfig(objectKey: string): GlobalMetricsStorageConfig {
  return {
    bucketName: getRequiredGlobalMetricsEnv("GLOBAL_METRICS_S3_BUCKET_NAME"),
    objectKey,
  };
}

function parseAdminSnapshotJson<Snapshot>(storage: AdminSnapshotStorage<Snapshot>, body: string): Snapshot {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error(`${storage.label} is not valid JSON.`);
  }
  return storage.parse(value);
}

function parsePreviousAdminSnapshot<Snapshot>(
  storage: AdminSnapshotStorage<Snapshot>,
  body: string,
): Snapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (
    typeof value === "object" && value !== null && "schemaVersion" in value
    && typeof value.schemaVersion === "number" && value.schemaVersion > storage.schemaVersion
  ) {
    throw new Error(`The stored ${storage.label} uses a newer schema version.`);
  }
  try {
    return storage.parse(value);
  } catch {
    // The writer still requires the ETag of this malformed object to replace it.
    return null;
  }
}

async function isAdminFirstLaunchObjectAbsent(
  observationScope: BackendObservationScope,
  config: GlobalMetricsStorageConfig,
  client: S3Client,
): Promise<boolean> {
  // S3 can return AccessDenied for a missing object when ListBucket is prefix-scoped.
  const listed = await runS3OperationWithRetries({
    ...config,
    operation: "list_objects",
    observationScope,
    run: () => client.send(new ListObjectsV2Command({
      Bucket: config.bucketName,
      Prefix: config.objectKey,
      MaxKeys: 1,
    })),
  });
  if (listed.KeyCount === 0 && listed.IsTruncated === false) return true;
  const firstKey = listed.Contents?.[0]?.Key;
  // In this general-purpose bucket the exact key sorts before any longer prefix match.
  if (listed.KeyCount === 1 && firstKey?.startsWith(config.objectKey)) return firstKey !== config.objectKey;
  throw new Error("S3 did not confirm whether the Admin First launch snapshot exists.");
}

async function loadAdminSnapshotFromS3<Snapshot>(
  observationScope: BackendObservationScope,
  storage: AdminSnapshotStorage<Snapshot>,
): Promise<Snapshot | null> {
  let operation = "configure snapshot storage";
  try {
    const config = getAdminFirstLaunchStorageConfig(storage.objectKey);
    const client = getGlobalMetricsS3Client();
    operation = "read the S3 object";
    const readObject = () => runS3OperationWithRetries({
      ...config,
      operation: "get_object",
      observationScope,
      run: async () => {
        try {
          return await client.send(new GetObjectCommand({
            Bucket: config.bucketName,
            Key: config.objectKey,
          }));
        } catch (error) {
          if (error instanceof NoSuchKey) return null;
          if (getS3ErrorName(error) === "AccessDenied" && getS3ErrorStatusCode(error) === 403) {
            return { accessDenied: error };
          }
          throw error;
        }
      },
    });
    let response = await readObject();
    if (response !== null && "accessDenied" in response) {
      operation = "check the S3 key";
      if (await isAdminFirstLaunchObjectAbsent(observationScope, config, client)) return null;
      operation = "read the S3 object";
      response = await readObject();
    }
    if (response === null) return null;
    if ("accessDenied" in response) throw response.accessDenied;
    if (response.Body === undefined) throw new Error(`S3 returned an empty ${storage.label} body.`);
    const body = await response.Body.transformToString();
    operation = "validate the stored snapshot";
    return parseAdminSnapshotJson(storage, body);
  } catch (error) {
    const s3Status = getS3ErrorStatusCode(error);
    const status = s3Status === null ? "" : ` (S3 HTTP ${s3Status})`;
    throw new HttpError(
      503,
      `${storage.label} could not ${operation}${status}. Retry shortly and use requestId if the failure persists.`,
      storage.unavailableCode,
      undefined,
      storage.objectKey === adminFunnelProgressObjectKey ? undefined : error,
    );
  }
}

export async function loadAdminFirstLaunchSnapshotFromS3(
  observationScope: BackendObservationScope,
): Promise<AdminFirstLaunchSnapshot | null> {
  return loadAdminSnapshotFromS3(observationScope, firstLaunchStorage);
}

export async function loadAdminFunnelProgressFromS3(
  observationScope: BackendObservationScope,
): Promise<AdminFunnelProgress> {
  const progress = await loadAdminSnapshotFromS3(observationScope, funnelProgressStorage);
  if (progress === null) {
    throw new HttpError(
      503,
      "Admin funnel progress has not been generated yet. Retry after the next ten-minute refresh.",
      "ADMIN_FUNNEL_PROGRESS_NOT_READY",
    );
  }
  return progress;
}

async function writeAdminSnapshotToS3<Snapshot>(
  observationScope: BackendObservationScope,
  storage: AdminSnapshotStorage<Snapshot>,
  snapshot: Snapshot,
): Promise<GlobalMetricsSnapshotWriteResult<Snapshot>> {
  return writeConditionalSnapshotToS3(observationScope, getAdminFirstLaunchStorageConfig(storage.objectKey), {
    parse: (body) => parseAdminSnapshotJson(storage, body),
    parsePrevious: (body) => parsePreviousAdminSnapshot(storage, body),
    conflictAction: "admin_first_launch_snapshot_write_conflict",
    project: (previous) => previous !== null && storage.generatedAtUtc(previous) >= storage.generatedAtUtc(snapshot)
      ? previous
      : snapshot,
  });
}

export async function writeAdminFirstLaunchSnapshotToS3(
  observationScope: BackendObservationScope,
  snapshot: AdminFirstLaunchSnapshot,
): Promise<GlobalMetricsSnapshotWriteResult<AdminFirstLaunchSnapshot>> {
  return writeAdminSnapshotToS3(observationScope, firstLaunchStorage, snapshot);
}

export async function writeAdminFunnelProgressToS3(
  observationScope: BackendObservationScope,
  progress: AdminFunnelProgress,
): Promise<void> {
  await writeAdminSnapshotToS3(observationScope, funnelProgressStorage, progress);
}
