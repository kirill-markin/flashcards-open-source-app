import type { DatabaseExecutor } from "../../database";
import { guestSessionSecretHash, type GuestSessionProof } from "../shared";
import type {
  GuestUpgradeDroppedEntities,
  GuestUpgradeHistoryWrite,
  GuestUpgradeSelectionType,
} from "../types";

type GuestUpgradeHistoryReplayRow = Readonly<{
  source_guest_user_id: string;
  source_guest_session_id: string;
  target_subject_user_id: string;
  target_user_id: string;
  canonical_target_user_id: string;
  target_workspace_id: string;
  selection_type: GuestUpgradeSelectionType;
  requested_existing_workspace_id: string | null;
  dropped_entities: GuestUpgradeDroppedEntities | null;
}>;

export type GuestUpgradeReplayRecord = Readonly<{
  sourceGuestUserId: string;
  sourceGuestSessionId: string;
  targetSubjectUserId: string;
  targetUserId: string;
  canonicalTargetUserId: string;
  targetWorkspaceId: string;
  selectionType: GuestUpgradeSelectionType;
  requestedExistingWorkspaceId: string | null;
  droppedEntities?: GuestUpgradeDroppedEntities;
}>;

function mapGuestUpgradeReplayRecord(row: GuestUpgradeHistoryReplayRow): GuestUpgradeReplayRecord {
  return {
    sourceGuestUserId: row.source_guest_user_id,
    sourceGuestSessionId: row.source_guest_session_id,
    targetSubjectUserId: row.target_subject_user_id,
    targetUserId: row.target_user_id,
    canonicalTargetUserId: row.canonical_target_user_id,
    targetWorkspaceId: row.target_workspace_id,
    selectionType: row.selection_type,
    requestedExistingWorkspaceId: row.selection_type === "existing"
      ? row.requested_existing_workspace_id ?? row.target_workspace_id : null,
    ...(row.dropped_entities === null
      ? {}
      : { droppedEntities: row.dropped_entities }),
  };
}

export async function loadGuestUpgradeReplayInExecutor(
  executor: DatabaseExecutor,
  guestSessionId: string,
): Promise<GuestUpgradeReplayRecord | null> {
  const result = await executor.query<GuestUpgradeHistoryReplayRow>(
    [
      "SELECT source_guest_user_id, source_guest_session_id, target_subject_user_id, target_user_id,",
      "auth.canonical_account_id(target_user_id) AS canonical_target_user_id, target_workspace_id,",
      "selection_type, requested_existing_workspace_id, dropped_entities",
      "FROM auth.guest_upgrade_history",
      "WHERE source_guest_session_id = $1",
      "LIMIT 1",
    ].join(" "),
    [guestSessionId],
  );

  const row = result.rows[0];
  return row === undefined ? null : mapGuestUpgradeReplayRecord(row);
}

export async function loadGuestUpgradeReplayByGuestTokenInExecutor(
  executor: DatabaseExecutor,
  proof: GuestSessionProof,
): Promise<GuestUpgradeReplayRecord | null> {
  const result = await executor.query<GuestUpgradeHistoryReplayRow>(
    [
      "SELECT source_guest_user_id, source_guest_session_id, target_subject_user_id, target_user_id,",
      "auth.canonical_account_id(target_user_id) AS canonical_target_user_id, target_workspace_id,",
      "selection_type, requested_existing_workspace_id, dropped_entities",
      "FROM auth.guest_upgrade_history",
      "WHERE source_guest_session_secret_hash = $1",
      "LIMIT 1",
    ].join(" "),
    [guestSessionSecretHash(proof)],
  );

  const row = result.rows[0];
  return row === undefined ? null : mapGuestUpgradeReplayRecord(row);
}

export async function recordGuestUpgradeHistoryInExecutor(
  executor: DatabaseExecutor,
  history: GuestUpgradeHistoryWrite,
): Promise<void> {
  await executor.query(
    [
      "INSERT INTO auth.guest_upgrade_history",
      "(",
      "upgrade_id, source_guest_user_id, source_guest_workspace_id, source_guest_session_id,",
      "source_guest_session_secret_hash, target_subject_user_id, target_user_id, target_workspace_id,",
      "selection_type, requested_existing_workspace_id, dropped_entities",
      ")",
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)",
    ].join(" "),
    [
      history.upgradeId,
      history.sourceGuestUserId,
      history.sourceGuestWorkspaceId,
      history.sourceGuestSessionId,
      history.sourceGuestSessionSecretHash,
      history.targetSubjectUserId,
      history.targetUserId,
      history.targetWorkspaceId,
      history.selectionType,
      history.requestedExistingWorkspaceId,
      history.droppedEntities === undefined
        ? null
        : JSON.stringify(history.droppedEntities),
    ],
  );

  for (const [sourceGuestReplicaId, targetReplicaId] of history.replicaIdMap) {
    // Replica aliases are the last durable routing bridge for stale shipped
    // clients that still reference pre-merge guest replica ids. They do not
    // alias card/deck/review ids. Remove them only together with the rest of
    // the guest-upgrade compatibility layer.
    await executor.query(
      [
        "INSERT INTO auth.guest_replica_aliases",
        "(",
        "source_guest_replica_id, upgrade_id, target_replica_id",
        ")",
        "VALUES ($1, $2, $3)",
      ].join(" "),
      [
        sourceGuestReplicaId,
        history.upgradeId,
        targetReplicaId,
      ],
    );
  }
}
