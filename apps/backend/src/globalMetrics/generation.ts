import { projectLevelOneDashboardSnapshot } from "./levelOneDashboardProjection";
import { projectLevelOneDashboardSnapshotV2 } from "./levelOneDashboardProjectionV2";
import { projectLevelOneDashboardSnapshotV3 } from "./levelOneDashboardProjectionV3";
import type { LevelOneDashboardSnapshot, LevelOneDashboardSnapshotV2, LevelOneDashboardSnapshotV3 } from "./levelOneDashboardSnapshot";
import { LevelOneDashboardSavepointError, loadLevelOneDashboardReportInputs } from "./levelOneReportInputs";
import { generateGlobalMetricsSnapshot } from "./reporting";
import { generateGlobalMetricsSnapshotV3 } from "./reportingV3";
import {
  confirmLevelOneDashboardWrites,
  writeGlobalMetricsSnapshotToS3,
  writeGlobalMetricsSnapshotV3ToS3,
  writeLevelOneDashboardSnapshotToS3,
  writeLevelOneDashboardSnapshotV2ToS3,
  writeLevelOneDashboardSnapshotV3ToS3,
  type ConditionalSnapshotWriteResult,
  type GlobalMetricsSnapshotWriteResult,
} from "./storage";
import type { GlobalMetricsSnapshot } from "./snapshot";
import { getDatabaseErrorFields } from "../database/transient";
import {
  addBackendBreadcrumb,
  normalizeCaughtError,
  type BackendObservationScope,
} from "../observability/sentry";

type GenerateAndWriteGlobalMetricsSnapshotDependencies = Readonly<{
  generateGlobalMetricsSnapshotFn: () => Promise<GlobalMetricsSnapshot>;
  writeGlobalMetricsSnapshotToS3Fn: (
    observationScope: BackendObservationScope,
    snapshot: GlobalMetricsSnapshot,
  ) => Promise<GlobalMetricsSnapshotWriteResult>;
}>;

function logGlobalMetricsSnapshotVersionFailure(
  observationScope: BackendObservationScope,
  snapshotVersion: "v2" | "v3",
  error: unknown,
): void {
  const { sqlState, errorCode } = getDatabaseErrorFields(error);
  addBackendBreadcrumb({
    action: "global_metrics_snapshot_version_failed",
    scope: observationScope,
    details: {
      snapshotVersion,
      sqlState: sqlState !== null && /^[A-Z0-9]{5}$/u.test(sqlState) ? sqlState : null,
      errorCode: errorCode !== null && /^[A-Za-z0-9_]{1,64}$/u.test(errorCode) ? errorCode : null,
    },
  });
}

export async function generateAndWriteGlobalMetricsSnapshotWithDependencies(
  observationScope: BackendObservationScope,
  dependencies: GenerateAndWriteGlobalMetricsSnapshotDependencies,
): Promise<GlobalMetricsSnapshotWriteResult> {
  const snapshot = await dependencies.generateGlobalMetricsSnapshotFn();
  return dependencies.writeGlobalMetricsSnapshotToS3Fn(observationScope, snapshot);
}

export async function generateAndWriteGlobalMetricsSnapshot(
  observationScope: BackendObservationScope,
): Promise<GlobalMetricsSnapshotWriteResult> {
  const [v2Result, v3Result] = await Promise.allSettled([
    generateAndWriteGlobalMetricsSnapshotWithDependencies(observationScope, {
      generateGlobalMetricsSnapshotFn: generateGlobalMetricsSnapshot,
      writeGlobalMetricsSnapshotToS3Fn: writeGlobalMetricsSnapshotToS3,
    }),
    generateGlobalMetricsSnapshotV3().then((snapshot) => (
      writeGlobalMetricsSnapshotV3ToS3(observationScope, snapshot)
    )),
  ]);

  if (v2Result.status === "rejected") {
    logGlobalMetricsSnapshotVersionFailure(observationScope, "v2", v2Result.reason);
  }
  if (v3Result.status === "rejected") {
    logGlobalMetricsSnapshotVersionFailure(observationScope, "v3", v3Result.reason);
  }

  if (v2Result.status === "rejected" && v3Result.status === "rejected") {
    throw new AggregateError(
      [v2Result.reason, v3Result.reason],
      "Failed to generate or write both v2 and v3 global metrics snapshots.",
    );
  }
  if (v2Result.status === "rejected") {
    throw v2Result.reason;
  }
  if (v3Result.status === "rejected") {
    throw v3Result.reason;
  }

  return v2Result.value;
}

function levelOneDashboardFailure(operation: string, error: unknown): Error {
  const { errorClass, sqlState, errorCode, errorMessage } = getDatabaseErrorFields(error);
  const diagnosticCode = sqlState ?? errorCode;
  const code = diagnosticCode === null ? "" : ` (${diagnosticCode})`;
  return new Error(`${operation}: ${errorClass}${code}: ${errorMessage}`, { cause: error });
}

async function publishLevelOneDashboardVersion<Snapshot extends LevelOneDashboardSnapshot | LevelOneDashboardSnapshotV2 | LevelOneDashboardSnapshotV3>(
  observationScope: BackendObservationScope,
  version: `v${Snapshot["schemaVersion"]}`,
  write: () => Promise<ConditionalSnapshotWriteResult<Snapshot>>,
): Promise<ConditionalSnapshotWriteResult<Snapshot>> {
  let publication: ConditionalSnapshotWriteResult<Snapshot>;
  try {
    publication = await write();
  } catch (error) {
    throw levelOneDashboardFailure(`Failed to publish Level 1 dashboard ${version}`, error);
  }
  const { objectKey, snapshot: { generatedAtUtc, from, to } } = publication;
  addBackendBreadcrumb({
    action: "level_one_dashboard_snapshot_generated",
    scope: observationScope,
    details: { objectKey, generatedAtUtc, from, to },
  });
  return publication;
}

async function publishAndVerifyLevelOneDashboardV1AndV2(
  observationScope: BackendObservationScope,
  { v1: v1Inputs, v2: v2Inputs }: Pick<Awaited<ReturnType<typeof loadLevelOneDashboardReportInputs>>, "v1" | "v2">,
): Promise<Readonly<{
  v1: GlobalMetricsSnapshotWriteResult<LevelOneDashboardSnapshot>;
  v2: GlobalMetricsSnapshotWriteResult<LevelOneDashboardSnapshotV2>;
}>> {
  const [v1, v2] = await Promise.allSettled([
    v1Inputs.status === "failed"
      ? Promise.reject(levelOneDashboardFailure("Failed to load legacy reports for Level 1 dashboard v1", v1Inputs.error))
      : publishLevelOneDashboardVersion(observationScope, "v1", () => writeLevelOneDashboardSnapshotToS3(
        observationScope,
        (previous) => projectLevelOneDashboardSnapshot(v1Inputs.report, previous),
      )),
    v2Inputs.status === "failed"
      ? Promise.reject(levelOneDashboardFailure("Failed to load paying accounts for Level 1 dashboard v2", v2Inputs.error))
      : publishLevelOneDashboardVersion(observationScope, "v2", () => writeLevelOneDashboardSnapshotV2ToS3(
        observationScope,
        projectLevelOneDashboardSnapshotV2(v2Inputs.report),
      )),
  ]);
  if (v1.status === "rejected" && v2.status === "rejected") {
    const v1Error = normalizeCaughtError(v1.reason);
    const v2Error = normalizeCaughtError(v2.reason);
    throw new AggregateError([v1Error, v2Error], `${v1Error.message}\n${v2Error.message}`);
  }
  if (v1.status === "rejected") throw v1.reason;
  if (v2.status === "rejected") throw v2.reason;
  const rounded = v1.value.snapshot;
  const exact = v2.value.snapshot;
  if (rounded.generatedAtUtc !== exact.generatedAtUtc || rounded.from !== exact.from || rounded.to !== exact.to) {
    throw new Error(
      `Level 1 snapshots differ after concurrent publication. Retry the refresh. `
        + `v1 ${rounded.from} to ${rounded.to} at ${rounded.generatedAtUtc}; `
        + `v2 ${exact.from} to ${exact.to} at ${exact.generatedAtUtc}.`,
    );
  }
  await confirmLevelOneDashboardWrites(observationScope, v1.value, v2.value);
  return { v1: v1.value, v2: v2.value };
}

export async function generateAndWriteLevelOneDashboardSnapshots(
  observationScope: BackendObservationScope,
): Promise<Readonly<{
  v1: GlobalMetricsSnapshotWriteResult<LevelOneDashboardSnapshot>;
  v2: GlobalMetricsSnapshotWriteResult<LevelOneDashboardSnapshotV2>;
  v3: GlobalMetricsSnapshotWriteResult<LevelOneDashboardSnapshotV3>;
}>> {
  const reports = await loadLevelOneDashboardReportInputs(null, "week").catch((error: unknown) => {
    if (!(error instanceof LevelOneDashboardSavepointError)) throw error;
    const report = {
      v1: "Level 1 dashboard v1 legacy report",
      v2: "Level 1 dashboard v2 payer",
      "subscription-events": "Level 1 dashboard subscription events",
    }[error.report];
    const [queryError, cleanupError] = error.errors;
    const queryFailure = levelOneDashboardFailure(`${report} query failed`, queryError);
    const cleanupFailure = levelOneDashboardFailure(`${report} savepoint ${error.command} failed`, cleanupError);
    throw new AggregateError([queryError, cleanupError], `${queryFailure.message}\n${cleanupFailure.message}`);
  });
  const v3Inputs = reports.v3;
  const [legacy, v3] = await Promise.allSettled([
    publishAndVerifyLevelOneDashboardV1AndV2(observationScope, reports),
    v3Inputs.status === "failed"
      ? Promise.reject(levelOneDashboardFailure("Failed to load subscription events for Level 1 dashboard v3", v3Inputs.error))
      : publishLevelOneDashboardVersion(observationScope, "v3", () => writeLevelOneDashboardSnapshotV3ToS3(
        observationScope,
        projectLevelOneDashboardSnapshotV3(v3Inputs.report),
      )),
  ]);
  if (legacy.status === "rejected") throw legacy.reason;
  if (v3.status === "rejected") throw v3.reason;
  return { ...legacy.value, v3: v3.value };
}
