import { createBrowserUuidV4 } from "../../../browserUuid";
import type { DeferredProgressRefresh } from "../../progress/invalidation/deferredProgressRefresh";

// All tabs share IndexedDB and its hot cursor, so a later pull cannot repeat a change another tab consumed.

export type WorkspaceLocalDataChange = DeferredProgressRefresh & Readonly<{
  didChangeCardTags?: false;
  mayChangeCardMedia?: true;
  progressOnly?: boolean;
  reviewDeferralCardIds?: ReadonlyArray<string>;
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

type ReviewDeferralListener = (userId: string, workspaceId: string, cardIds: ReadonlyArray<string>) => void;
const reviewDeferralListeners = new Set<ReviewDeferralListener>();

export function subscribeToReviewDeferralChanges(
  userId: string,
  workspaceId: string,
  listener: (cardIds: ReadonlyArray<string>) => void,
): () => void {
  const receive: ReviewDeferralListener = (ownerId, changedWorkspaceId, cardIds) => {
    if (ownerId === userId && changedWorkspaceId === workspaceId) listener(cardIds);
  };
  reviewDeferralListeners.add(receive);
  return () => { reviewDeferralListeners.delete(receive); };
}

export function notifyReviewDeferralChanges(
  userId: string,
  workspaceId: string,
  cardIds: ReadonlyArray<string>,
): void {
  for (const listener of reviewDeferralListeners) listener(userId, workspaceId, cardIds);
}

export function announceReviewDeferralsToOtherTabs(
  userId: string,
  workspaceId: string,
  reviewDeferralCardIds: ReadonlyArray<string>,
): void {
  announceWorkspaceLocalDataChangeToOtherTabs(userId, workspaceId, {
    reviewDeferralCardIds,
    didChangeCardTags: false,
    didChangeReviewSchedule: true,
    didChangeLocalProgress: false,
    didChangeServerProgress: false,
  });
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
