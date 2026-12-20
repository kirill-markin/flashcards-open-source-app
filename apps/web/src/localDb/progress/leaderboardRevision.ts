import { createBrowserUuidV4 } from "../../browserUuid";

type LeaderboardRevision = Readonly<{ key: string; revision: string }>;

function revisionKey(workspaceId: string): string {
  return `leaderboard_revision:${workspaceId}`;
}

export function requestLeaderboardRevision(
  transaction: IDBTransaction,
  workspaceId: string,
): IDBRequest<LeaderboardRevision | undefined> {
  return transaction.objectStore("meta").get(revisionKey(workspaceId));
}

const invalidated = new WeakMap<IDBTransaction, Set<string>>();

// A batch may write many grades. Publish one token atomically with the changes, even across tabs.
export function invalidateLeaderboardEvidence(transaction: IDBTransaction, workspaceId: string): void {
  const workspaces = invalidated.get(transaction) ?? new Set<string>();
  if (workspaces.has(workspaceId)) return;
  transaction.objectStore("meta").put({
    key: revisionKey(workspaceId), revision: createBrowserUuidV4(),
  } satisfies LeaderboardRevision);
  workspaces.add(workspaceId);
  invalidated.set(transaction, workspaces);
}
