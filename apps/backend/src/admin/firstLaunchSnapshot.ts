import { getDatabaseErrorFields } from "../database/transient";
import { writeAdminFirstLaunchSnapshotToS3, writeAdminFunnelProgressToS3 } from "../globalMetrics/storage";
import { buildAdminFirstLaunchSnapshotsSql, parseFirstLaunchFunnelReport } from "../levelOneReports/firstLaunch";
import {
  adminFunnelProgressSchemaVersion,
  parseAdminFunnelProgress,
  type AdminFunnelProgress,
} from "../levelOneReports/firstLaunchProgress";
import {
  adminFirstLaunchSnapshotSchemaVersion,
  buildAdminFirstLaunchSnapshotRange,
  type AdminFirstLaunchSnapshot,
} from "../levelOneReports/firstLaunchSnapshot";
import type { BackendObservationScope } from "../observability/sentry";
import type { AdminQueryRow } from "./queryContract";
import { prepareAdminQueryPrefix } from "./queryCancellation";
import { readReportingTransactionTimestamp, withReportingReadOnlyTransaction } from "./reportingDb";

type AdminFirstLaunchSnapshotPublication = Readonly<{
  objectKey: string;
  generatedAtUtc: string;
  from: string;
  to: string;
  outcome: "published" | "kept-current";
}>;

export async function generateAdminFirstLaunchSnapshots(
  queryTag?: string,
  signal?: AbortSignal,
): Promise<Readonly<{
  snapshot: AdminFirstLaunchSnapshot;
  progress: AdminFunnelProgress;
}>> {
  try {
    return await withReportingReadOnlyTransaction(async (client) => {
      const generatedAtUtc = await readReportingTransactionTimestamp(client);
      const range = buildAdminFirstLaunchSnapshotRange(generatedAtUtc);
      const prefix = await prepareAdminQueryPrefix(client, queryTag);
      signal?.throwIfAborted();
      const { rows } = await client.query<AdminQueryRow>(prefix + buildAdminFirstLaunchSnapshotsSql(range));
      if (rows.length !== 1) throw new Error("Expected one Admin First launch snapshot row.");
      const { actors, ...totals } = rows[0];
      const progress = parseAdminFunnelProgress({ schemaVersion: adminFunnelProgressSchemaVersion, generatedAtUtc, actors });
      const report = parseFirstLaunchFunnelReport({
        executedAtUtc: generatedAtUtc,
        resultSets: [{ rows: totals.first_launch_count === 0 ? [] : [totals] }],
      });

      return { snapshot: { schemaVersion: adminFirstLaunchSnapshotSchemaVersion, ...range, report }, progress };
    }, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const { sqlState, errorCode, errorClass } = getDatabaseErrorFields(error);
    // Database errors can carry row data in their messages or details.
    const code = [sqlState, errorCode, errorClass].find((value) => value !== null && /^[A-Za-z0-9_]{1,64}$/u.test(value));
    throw new Error(`Could not generate the Admin First launch snapshot using the reporting transaction (${code ?? "unknown error"}).`);
  }
}

export async function publishAdminFirstLaunchSnapshot(
  observationScope: BackendObservationScope,
): Promise<AdminFirstLaunchSnapshotPublication> {
  const { snapshot: generated, progress } = await generateAdminFirstLaunchSnapshots();
  await writeAdminFunnelProgressToS3(observationScope, progress);
  const { objectKey, snapshot } = await writeAdminFirstLaunchSnapshotToS3(observationScope, generated);

  return {
    objectKey,
    generatedAtUtc: snapshot.report.generatedAtUtc,
    from: snapshot.from,
    to: snapshot.to,
    outcome: snapshot === generated ? "published" : "kept-current",
  };
}
