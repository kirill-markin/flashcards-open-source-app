import { matchesDatabaseDeadlineExpiry } from "../../database";
import { unsafeTransaction, unsafeTransactionWithDeadline } from "../../database/unsafe";
import { HttpError } from "../../shared/errors";
import { isWorkspaceId, normalizeWorkspaceId } from "../../workspaces/identity";
import { runGuestUpgradeCompletion } from "../index";
import { hashGuestToken } from "../shared";
import type { GuestUpgradeCompleteCapabilities, GuestUpgradeCompletion, GuestUpgradeSelection } from "../types";
import { completeGuestUpgradeWithAdmissionInExecutor, type GuestUpgradeAdmission } from "../upgrade";
import { dispatchGuestTransfer } from "./dispatch";
import { startOrPollGuestTransfer } from "./jobs";

export const guestTransferPending = { status: "pending", retryAfterMs: 2000 } as const;

function normalizeSelection(selection: GuestUpgradeSelection): GuestUpgradeSelection {
  if (selection.type === "existing") {
    const workspaceId = normalizeWorkspaceId(selection.workspaceId).toLowerCase();
    if (!isWorkspaceId(workspaceId)) {
      throw new HttpError(400, "Invalid destination workspace ID.", "GUEST_UPGRADE_SELECTION_INVALID");
    }
    return { ...selection, workspaceId };
  }
  const name = selection.name;
  if (name !== undefined && (name.trim() === "" || name.includes("\0") || Buffer.byteLength(name) > 1024)) {
    throw new HttpError(400, "Choose a workspace name of 1–1024 bytes.", "GUEST_UPGRADE_SELECTION_INVALID");
  }
  return selection;
}

export async function completeGuestUpgradeInBackground(
  guestToken: string,
  subject: string,
  requestedSelection: GuestUpgradeSelection,
  capabilities: GuestUpgradeCompleteCapabilities,
  admission: GuestUpgradeAdmission,
): Promise<GuestUpgradeCompletion | typeof guestTransferPending> {
  const selection = normalizeSelection(requestedSelection);
  const proof = { sessionSecretHash: hashGuestToken(guestToken) };
  const result = await startOrPollGuestTransfer({ ...proof, subject, selection, capabilities, admission });
  if (result.kind === "failed") throw result.error;
  if (result.kind === "replay") {
    try {
      return await unsafeTransactionWithDeadline(Date.now() + 1_000, (executor) =>
        completeGuestUpgradeWithAdmissionInExecutor(executor, proof, subject, selection, capabilities, admission),
      );
    } catch (error) {
      if (!(error instanceof HttpError) && matchesDatabaseDeadlineExpiry(error)) return guestTransferPending;
      throw error;
    }
  }
  if (result.kind === "inline") {
    return runGuestUpgradeCompletion(subject, selection, unsafeTransaction, (executor) =>
      completeGuestUpgradeWithAdmissionInExecutor(executor, proof, subject, selection, capabilities, admission),
    );
  }
  if (result.kind === "dispatch") await dispatchGuestTransfer(result.jobId);
  return guestTransferPending;
}
