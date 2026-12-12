import { createBrowserUuidV4 } from "../../../browserUuid";
import type { DeferredProgressRefresh } from "../../progress/invalidation/deferredProgressRefresh";

/*
 * Every tab of this origin shares one IndexedDB, hot-sync cursor included, so a tab's own sync never sees what
 * another tab wrote or pulled. Each local write and each pull that applied remote changes is announced here, and
 * the other tabs re-read as for a sync that applied remote changes; a tab's views ignore its own announcements, so
 * its own ratings and their echoes still never rebuild them: docs/fsrs-scheduling-logic.md#non-blocking-review
 */

export type WorkspaceLocalDataChange = DeferredProgressRefresh & Readonly<{
  didChangeCardTags?: false;
}>;

type TabMessage = Readonly<{
  senderTabId: string;
}>;

type WorkspaceLocalDataChangedMessage = TabMessage & Readonly<{
  progressRefresh: WorkspaceLocalDataChange;
}>;

const thisTabId = createBrowserUuidV4();

function workspaceLocalDataChannelName(userId: string, workspaceId: string): string {
  return `flashcards-workspace-local-data:${JSON.stringify([userId, workspaceId])}`;
}

function recentTagBadgeChannelName(userId: string, workspaceId: string): string {
  return `flashcards-recent-tag-badges:${JSON.stringify([userId, workspaceId])}`;
}

function isBroadcastChannelAvailable(): boolean {
  return typeof BroadcastChannel !== "undefined";
}

function announceTabMessage(channelName: string, message: TabMessage): void {
  if (isBroadcastChannelAvailable() === false) {
    return;
  }

  const channel = new BroadcastChannel(channelName);
  channel.postMessage(message);
  channel.close();
}

function subscribeToTabMessages<Message extends TabMessage>(
  channelName: string,
  listener: (message: Message, fromThisTab: boolean) => void,
): () => void {
  if (isBroadcastChannelAvailable() === false) {
    return (): void => undefined;
  }

  const channel = new BroadcastChannel(channelName);
  channel.onmessage = (event: MessageEvent<Message>): void => {
    listener(event.data, event.data.senderTabId === thisTabId);
  };

  return (): void => {
    channel.close();
  };
}

export function announceWorkspaceLocalDataChangeToOtherTabs(
  userId: string,
  workspaceId: string,
  progressRefresh: WorkspaceLocalDataChange,
): void {
  const message: WorkspaceLocalDataChangedMessage = { senderTabId: thisTabId, progressRefresh };
  announceTabMessage(workspaceLocalDataChannelName(userId, workspaceId), message);
}

export function subscribeToWorkspaceLocalDataChanges(
  userId: string,
  workspaceId: string,
  listener: (change: WorkspaceLocalDataChange, fromThisTab: boolean) => void,
): () => void {
  return subscribeToTabMessages<WorkspaceLocalDataChangedMessage>(
    workspaceLocalDataChannelName(userId, workspaceId),
    (message, fromThisTab) => listener(message.progressRefresh, fromThisTab),
  );
}

export function subscribeToWorkspaceLocalDataChangesFromOtherTabs(
  userId: string,
  workspaceId: string,
  listener: (change: WorkspaceLocalDataChange) => void,
): () => void {
  return subscribeToWorkspaceLocalDataChanges(userId, workspaceId, (change, fromThisTab) => {
    if (!fromThisTab) listener(change);
  });
}

export function announceRecentTagBadgeChangeToOtherTabs(userId: string, workspaceId: string): void {
  announceTabMessage(recentTagBadgeChannelName(userId, workspaceId), { senderTabId: thisTabId });
}

export function subscribeToRecentTagBadgeChangesFromOtherTabs(
  userId: string,
  workspaceId: string,
  listener: () => void,
): () => void {
  return subscribeToTabMessages(recentTagBadgeChannelName(userId, workspaceId), (_message, fromThisTab) => {
    if (!fromThisTab) listener();
  });
}
