import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadAiUsage } from "../../../api";
import { useAppData } from "../../../appData";
import {
  markIndexedDbOpenRecoveryFailureAndCheckActive,
  type IndexedDbOpenRecoveryState,
} from "../../../appError/AppErrorContext";
import { captureAppOperationError } from "../../../observability/appOperationObservation";
import type { AiUsageStatus } from "../../../types";

type UseChatAiUsageParams = Readonly<{
  indexedDbOpenRecoveryState: IndexedDbOpenRecoveryState;
  workspaceId: string | null;
  isRemoteReady: boolean;
}>;

export type ChatAiUsage = Readonly<{
  aiUsage: AiUsageStatus | null;
  aiUsageLoadStatus: "idle" | "loading" | "ready" | "error";
  readHeldAiUsage: () => AiUsageStatus | null;
  refreshAiUsageInBackground: () => void;
}>;

export function useChatAiUsage(params: UseChatAiUsageParams): ChatAiUsage {
  const { indexedDbOpenRecoveryState, workspaceId, isRemoteReady } = params;
  const { session } = useAppData();
  const userId = session?.userId ?? null;
  const accountId = session?.canonicalAccountId ?? userId;
  const isGuest = session?.browserGuestCapabilities?.isGuest === true;
  const owner = useMemo(() => ({ userId, accountId, isGuest, workspaceId, isRemoteReady }),
    [userId, accountId, isGuest, workspaceId, isRemoteReady]);
  const [aiUsage, setAiUsage] = useState<AiUsageStatus | null>(null);
  const [usageRead, setUsageRead] = useState<Readonly<{
    requestId: number;
    status: ChatAiUsage["aiUsageLoadStatus"];
  }>>({ requestId: 0, status: "idle" });
  const aiUsageRef = useRef<AiUsageStatus | null>(null);
  const latestRequestIdRef = useRef<number>(0);
  const ownerRef = useRef(owner);
  if (ownerRef.current !== owner) {
    latestRequestIdRef.current += 1;
    aiUsageRef.current = null;
    ownerRef.current = owner;
  }

  useEffect(() => () => { latestRequestIdRef.current += 1; }, []);

  const readHeldAiUsage = useCallback((): AiUsageStatus | null =>
    ownerRef.current === owner ? aiUsageRef.current : null, [owner]);

  const refreshAiUsageInBackground = useCallback((): void => {
    if (indexedDbOpenRecoveryState.hasFailed() || !owner.isRemoteReady || ownerRef.current !== owner) {
      return;
    }

    const requestId = latestRequestIdRef.current + 1;
    latestRequestIdRef.current = requestId;
    setUsageRead({ requestId, status: "loading" });
    void (async (): Promise<void> => {
      try {
        const nextAiUsage = await loadAiUsage();
        indexedDbOpenRecoveryState.throwIfFailed();
        if (latestRequestIdRef.current === requestId) {
          if ((nextAiUsage.accountKind === "guest") !== owner.isGuest) {
            throw new Error("Chat usage does not match the verified session.");
          }
          aiUsageRef.current = nextAiUsage;
          setAiUsage(nextAiUsage);
          setUsageRead({ requestId, status: "ready" });
        }
      } catch (error) {
        if (markIndexedDbOpenRecoveryFailureAndCheckActive(indexedDbOpenRecoveryState, error) === false) {
          if (latestRequestIdRef.current === requestId) {
            setUsageRead({ requestId, status: "error" });
          }
          captureAppOperationError(error, {
            feature: "chat",
            operation: "ai_usage_load",
            userId: owner.userId,
            workspaceId: owner.workspaceId,
            installationId: null,
            entityId: null,
          });
        }
      }
    })();
  }, [indexedDbOpenRecoveryState, owner]);

  return {
    aiUsage: isRemoteReady && aiUsageRef.current === aiUsage ? aiUsage : null,
    aiUsageLoadStatus: isRemoteReady && usageRead.requestId === latestRequestIdRef.current ? usageRead.status : "idle",
    readHeldAiUsage,
    refreshAiUsageInBackground,
  };
}
