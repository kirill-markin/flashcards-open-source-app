import { createContext, createRef, useLayoutEffect, useMemo, useState, type ReactElement, type RefObject } from "react";
import { useLocation } from "react-router";
import { useAppData } from "../../appData";
import { buildWorkspaceRoute, reviewRoute } from "../../routes";
import { serializeReviewFilterKey } from "../../screens/shared/loadingSnapshots";
import type { Card, ReviewFilter } from "../../types";

type ScheduledPresentation = Readonly<{
  resolvedFilter: ReviewFilter;
  cards: ReadonlyArray<Card>;
  revealed: boolean;
}>;

type ChatReviewHandoff = Readonly<{
  scheduled: RefObject<ScheduledPresentation | null>;
  request: ScheduledPresentation | null;
  start: () => void;
  promoteFilter: (filterKey: string) => void;
  finish: () => void;
}>;

export const ChatReviewContext = createContext<ChatReviewHandoff | null>(null);

// Fullscreen chat and other tabs unmount Review. Only an explicit chat return reuses its pins.
export function ChatReviewHandoffProvider({ children }: Readonly<{ children: ReactElement }>): ReactElement {
  const { activeWorkspace, session, cloudSettings, selectedReviewFilter } = useAppData();
  const location = useLocation();
  const filterKey = serializeReviewFilterKey(selectedReviewFilter);
  const owner = useMemo(() => Symbol(), [
    activeWorkspace?.workspaceId, session?.userId, session?.canonicalAccountId,
    cloudSettings?.linkedUserId, cloudSettings?.installationId, cloudSettings?.cloudState === "guest",
  ]);
  const scheduled = useMemo(() => createRef<ScheduledPresentation>(), [owner, filterKey]);
  const [pending, setPending] = useState<Readonly<{
    owner: symbol;
    filterKey: string;
    presentation: ScheduledPresentation;
    origin: string;
  }> | null>(null);
  const inReview = activeWorkspace !== null && location.pathname === buildWorkspaceRoute(activeWorkspace.workspaceId, reviewRoute);
  const current = pending?.owner === owner && pending.filterKey === filterKey;
  const request = current && inReview ? pending.presentation : null;
  useLayoutEffect(() => {
    if (pending !== null && (!current || (!inReview && pending.origin !== location.key))) {
      setPending(null);
    }
  }, [current, inReview, location.key, pending]);

  function start(): void {
    setPending({
      owner, filterKey, origin: location.key,
      presentation: scheduled.current ?? { resolvedFilter: selectedReviewFilter, cards: [], revealed: false },
    });
  }

  function promoteFilter(filterKey: string): void {
    setPending((active) => active !== null && active === pending
      ? { ...active, filterKey }
      : active);
  }

  return (
    <ChatReviewContext.Provider value={{ scheduled, request, start, promoteFilter, finish: () => setPending(null) }}>
      {children}
    </ChatReviewContext.Provider>
  );
}
