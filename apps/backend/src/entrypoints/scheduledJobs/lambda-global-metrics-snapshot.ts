import type { Handler } from "aws-lambda";
import { objectKey as adminFirstLaunchSnapshotObjectKey } from "../../globalMetrics/adminFirstLaunchSnapshotStorage.json";
import {
  addBackendBreadcrumb,
  captureBackendException,
  createBackendObservationScope,
  initializeBackendSentry,
  normalizeCaughtError,
  type GlobalMetricsSnapshotFailureDetails,
  wrapBackendHandler,
} from "../../observability/sentry";

initializeBackendSentry("global-metrics-snapshot");

type LevelOneDashboardPublication = Readonly<{ objectKey: string; generatedAtUtc: string; from: string; to: string }>;

type GlobalMetricsSnapshotResponse = Readonly<{
  ok: true;
  bucketName: string;
  objectKey: string;
  generatedAtUtc: string;
  asOfUtc: string;
  from: string;
  to: string;
  levelOneDashboard: LevelOneDashboardPublication;
  levelOneDashboardV2: LevelOneDashboardPublication;
  levelOneDashboardV3: LevelOneDashboardPublication;
}>;

type AdminFirstLaunchSnapshotResponse = Readonly<{ ok: true }> &
  Awaited<ReturnType<typeof import("../../admin/firstLaunchSnapshot").publishAdminFirstLaunchSnapshot>>;

type GlobalMetricsSnapshotRuntime = Readonly<{
  generateAndWriteGlobalMetricsSnapshot: typeof import("../../globalMetrics/generation").generateAndWriteGlobalMetricsSnapshot;
  generateAndWriteLevelOneDashboardSnapshots: typeof import("../../globalMetrics/generation").generateAndWriteLevelOneDashboardSnapshots;
}>;

let globalMetricsSnapshotRuntimePromise: Promise<GlobalMetricsSnapshotRuntime> | null = null;

async function createGlobalMetricsSnapshotRuntime(): Promise<GlobalMetricsSnapshotRuntime> {
  return import("../../globalMetrics/generation");
}

function getGlobalMetricsSnapshotRuntime(): Promise<GlobalMetricsSnapshotRuntime> {
  if (globalMetricsSnapshotRuntimePromise === null) {
    globalMetricsSnapshotRuntimePromise = createGlobalMetricsSnapshotRuntime();
  }

  return globalMetricsSnapshotRuntimePromise;
}

function readOptionalTrimmedEnv(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name];
  if (value === undefined || value.trim() === "") {
    return null;
  }

  return value.trim();
}

function createGlobalMetricsSnapshotFailureDetails(
  error: Error,
  objectKey: string | null,
): GlobalMetricsSnapshotFailureDetails {
  return {
    bucketName: readOptionalTrimmedEnv(process.env, "GLOBAL_METRICS_S3_BUCKET_NAME"),
    objectKey,
    message: error.message,
  };
}

const globalMetricsSnapshotHandler: Handler<
  unknown,
  GlobalMetricsSnapshotResponse | AdminFirstLaunchSnapshotResponse
> = async (event, context) => {
  const isAdminFirstLaunch = typeof event === "object" && event !== null
    && "kind" in event && event.kind === "admin-first-launch-snapshot";
  const observationScope = createBackendObservationScope(
    "global-metrics-snapshot",
    context.awsRequestId ?? null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  );
  let failureObjectKey = isAdminFirstLaunch
    ? adminFirstLaunchSnapshotObjectKey
    : readOptionalTrimmedEnv(process.env, "GLOBAL_METRICS_S3_OBJECT_KEY");
  try {
    if (isAdminFirstLaunch) {
      const { publishAdminFirstLaunchSnapshot } = await import("../../admin/firstLaunchSnapshot");
      const result = await publishAdminFirstLaunchSnapshot(observationScope);
      console.log({ domain: "backend", action: "admin_first_launch_snapshot_generated", ...result });
      return { ok: true, ...result };
    }

    const runtime = await getGlobalMetricsSnapshotRuntime();
    const result = await runtime.generateAndWriteGlobalMetricsSnapshot(observationScope);

    addBackendBreadcrumb({
      action: "global_metrics_snapshot_generated",
      scope: observationScope,
      details: {
        bucketName: result.bucketName,
        objectKey: result.objectKey,
        generatedAtUtc: result.snapshot.generatedAtUtc,
        asOfUtc: result.snapshot.asOfUtc,
        from: result.snapshot.from,
        to: result.snapshot.to,
        uniqueReviewingUsers: result.snapshot.totals.uniqueReviewingUsers,
        reviewEvents: result.snapshot.totals.reviewEvents.total,
      },
    });

    failureObjectKey = null;
    const { v1, v2, v3 } = await runtime.generateAndWriteLevelOneDashboardSnapshots(observationScope);
    const [levelOneDashboard, levelOneDashboardV2, levelOneDashboardV3] = ([v1, v2, v3] as const).map(({ objectKey, snapshot }) => ({
      objectKey, generatedAtUtc: snapshot.generatedAtUtc, from: snapshot.from, to: snapshot.to,
    }));

    return {
      ok: true,
      bucketName: result.bucketName,
      objectKey: result.objectKey,
      generatedAtUtc: result.snapshot.generatedAtUtc,
      asOfUtc: result.snapshot.asOfUtc,
      from: result.snapshot.from,
      to: result.snapshot.to,
      levelOneDashboard,
      levelOneDashboardV2,
      levelOneDashboardV3,
    };
  } catch (error) {
    const normalizedError = normalizeCaughtError(error);
    captureBackendException({
      action: "global_metrics_snapshot_failed",
      error: normalizedError,
      scope: observationScope,
      details: createGlobalMetricsSnapshotFailureDetails(normalizedError, failureObjectKey),
    });
    throw error;
  }
};

export const handler = wrapBackendHandler(globalMetricsSnapshotHandler);
