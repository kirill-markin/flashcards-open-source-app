// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { act, useEffect, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJsonResponse, createSessionResponse } from "../api/ApiTestSupport";
import { getSession, resetApiClientStateForTests } from "../api/transport/transport";
import { buildCardUpsertOperation } from "../appData/domain";
import { clearAllLocalBrowserData } from "../appData/session/browserSessionRecovery";
import { useSyncEngine } from "../appData/sync/engine/useSyncEngine";
import { I18nProvider } from "../i18n";
import { loadCardById } from "../localDb/cards/cards";
import { clearWebSyncCache } from "../localDb/core/cache";
import { getFromStore } from "../localDb/core/database";
import { databaseName, databaseVersion } from "../localDb/core/databaseSchema";
import type { IndexedDbOpenRecoveryError } from "../localDb/core/indexedDbOpenRecovery";
import { makeCard, workspaceId } from "../localDb/core/testSupport";
import { putCloudSettings, SyncCacheOwnerChangedError } from "../localDb/sync/cloudSettings";
import { putOutboxRecord, type PersistedOutboxRecord } from "../localDb/sync/outbox";
import {
  buildWebExceptionFingerprint,
  type WebExceptionEvent,
} from "../observability/webObservability";
import {
  AppErrorDialogProvider,
  useAppErrorDialog,
  type IndexedDbOpenRecoveryMarkResult,
  type IndexedDbOpenRecoveryState,
} from "./AppErrorContext";

const observabilityMocks = vi.hoisted(() => ({
  captureWebExceptionMock: vi.fn<(event: WebExceptionEvent) => void>(),
}));

vi.mock("../observability/webObservability", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability/webObservability")>();
  return {
    ...actual,
    captureWebException: observabilityMocks.captureWebExceptionMock,
  };
});

type RecoveryError = IndexedDbOpenRecoveryError & Readonly<{
  databaseName: string;
  databaseVersion: number;
}>;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function buildRecoveryError(message: string, databaseName: string): RecoveryError {
  return Object.assign(new Error(message), {
    indexedDbOperation: "open" as const,
    indexedDbErrorName: "UnknownError" as const,
    databaseName,
    databaseVersion: 7,
  });
}

function renderRecoveryHarness(events: Array<string>, children: ReactNode): Readonly<{
  getRecoveryState: () => IndexedDbOpenRecoveryState;
}> {
  let recoveryState: IndexedDbOpenRecoveryState | null = null;

  function RecoveryHarness(): ReactElement {
    const { indexedDbOpenRecoveryState } = useAppErrorDialog();
    recoveryState = indexedDbOpenRecoveryState;

    useEffect(() => {
      const handleAbort = (): void => {
        events.push("abort");
      };
      indexedDbOpenRecoveryState.signal.addEventListener("abort", handleAbort, { once: true });

      return (): void => {
        indexedDbOpenRecoveryState.signal.removeEventListener("abort", handleAbort);
        events.push("unmount");
      };
    }, [indexedDbOpenRecoveryState]);

    return <main data-testid="recovery-child" />;
  }

  if (root === null) {
    throw new Error("App error context test root is not ready");
  }

  act(() => {
    root?.render(
      <I18nProvider>
        <AppErrorDialogProvider>
          <RecoveryHarness />
          {children}
        </AppErrorDialogProvider>
      </I18nProvider>,
    );
  });

  return {
    getRecoveryState(): IndexedDbOpenRecoveryState {
      if (recoveryState === null) {
        throw new Error("Expected IndexedDB recovery state to be available");
      }

      return recoveryState;
    },
  };
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  observabilityMocks.captureWebExceptionMock.mockReset();
  window.history.replaceState(null, "", "/review?mode=due#current-card");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
  window.history.replaceState(null, "", "/");
  resetApiClientStateForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AppErrorDialogProvider IndexedDB open recovery", () => {
  it("captures only the first canonical failure before aborting and unmounting the active tree", () => {
    const events: Array<string> = [];
    const harness = renderRecoveryHarness(events, null);
    const recoveryState = harness.getRecoveryState();
    const firstError = buildRecoveryError("First IndexedDB open failure", "flashcards");
    const laterError = buildRecoveryError("Later IndexedDB open failure", "flashcards-later");
    const markResults: Array<IndexedDbOpenRecoveryMarkResult> = [];

    observabilityMocks.captureWebExceptionMock.mockImplementation((event: WebExceptionEvent): void => {
      expect(event.error).toBe(firstError);
      expect(event.error).toMatchObject({
        databaseName: "flashcards",
        databaseVersion: 7,
        indexedDbOperation: "open",
        indexedDbErrorName: "UnknownError",
      });
      expect(recoveryState.signal.aborted).toBe(false);
      expect(container?.querySelector("[data-testid='recovery-child']")).not.toBeNull();
      events.push("capture");
    });

    act(() => {
      markResults.push(recoveryState.markFailed(firstError));
      markResults.push(recoveryState.markFailed(firstError));
      markResults.push(recoveryState.markFailed(laterError));
    });

    expect(markResults).toEqual(["first_failure", "first_failure_repeat", "later_failure"]);
    expect(observabilityMocks.captureWebExceptionMock).toHaveBeenCalledTimes(1);
    const capturedEvent = observabilityMocks.captureWebExceptionMock.mock.calls[0]?.[0];
    expect(capturedEvent).toEqual({
      action: "indexed_db_open_recovery_failed",
      error: firstError,
      scope: {
        app: "web",
        feature: "app",
        userId: null,
        workspaceId: null,
        installationId: null,
        route: "/review?mode=due#current-card",
        requestId: null,
        statusCode: null,
        code: null,
      },
      details: {
        recoveryOwner: "app_error_dialog_provider",
      },
    });
    if (capturedEvent === undefined) {
      throw new Error("Expected the canonical IndexedDB recovery exception event");
    }
    expect(buildWebExceptionFingerprint(capturedEvent)).toEqual(["web.indexeddb.open.unknown_error"]);
    expect(recoveryState.signal.reason).toBe(firstError);
    expect(events).toEqual(["capture", "abort", "unmount"]);
    expect(container?.querySelector("[data-testid='recovery-child']")).toBeNull();
  });

  it("requires a reload and preserves pending writes after another tab upgrades IndexedDB", async () => {
    const factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
    const deleteDatabaseSpy = vi.spyOn(factory, "deleteDatabase");
    const createdAt = "2026-03-10T09:00:00.000Z";
    const card = makeCard({ cardId: "pending-card", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    const pendingWrite: PersistedOutboxRecord = {
      operationId: card.lastOperationId,
      workspaceId,
      createdAt,
      attemptCount: 0,
      lastError: "",
      operation: buildCardUpsertOperation(card, undefined),
    };
    const events: Array<string> = [];
    const recoveryState = renderRecoveryHarness(events, null).getRecoveryState();
    await putOutboxRecord(pendingWrite);

    function openUpgradedDatabase(): Promise<IDBDatabase> {
      return new Promise((resolve, reject) => {
        const request = factory.open(databaseName, databaseVersion + 1);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }

    (await openUpgradedDatabase()).close();
    const cleanup = clearAllLocalBrowserData("logout_marker", recoveryState.throwIfFailed);
    await expect(cleanup).rejects.toMatchObject({
      indexedDbOperation: "open",
      indexedDbErrorName: "VersionError",
      cause: expect.objectContaining({ name: "VersionError" }),
    });
    const failure: unknown = await cleanup.catch((error: unknown) => error);
    act(() => {
      expect(recoveryState.markFailed(failure)).toBe("first_failure");
    });

    expect(events).toEqual(["abort", "unmount"]);
    expect(recoveryState.signal.reason).toBe(failure);
    expect(observabilityMocks.captureWebExceptionMock).toHaveBeenCalledTimes(1);
    expect(buildWebExceptionFingerprint(observabilityMocks.captureWebExceptionMock.mock.calls[0][0]))
      .toEqual(["web.indexeddb.open.version_error"]);
    expect(document.querySelector("[data-testid='app-error-dialog-reload']")).not.toBeNull();
    expect(document.getElementById("app-error-dialog-message")).toBeNull();
    expect(document.getElementById("app-error-dialog-guidance")).toBeNull();
    expect(document.querySelector("[data-testid='app-error-dialog'] textarea")).toBeNull();

    expect(deleteDatabaseSpy).not.toHaveBeenCalled();
    const database = await openUpgradedDatabase();
    try {
      await expect(getFromStore(database, "outbox", [workspaceId, pendingWrite.operationId])).resolves.toEqual(pendingWrite);
    } finally {
      database.close();
    }
  });
});

describe("AppErrorDialogProvider workspace sync recovery", () => {
  it.each([false, true])("handles a replaced cache during bootstrap (sync discarded: %s)", async (discardSync) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(createSessionResponse(null));
    const session = await getSession();
    const createdAt = "2026-03-10T09:00:00.000Z";
    const installationId = "original-installation";
    const workspace = { workspaceId, name: "Workspace", createdAt, isSelected: true };
    const settings = {
      installationId, cloudState: "linked" as const, linkedUserId: session.userId, linkedWorkspaceId: workspaceId,
      linkedEmail: null, onboardingCompleted: true, updatedAt: createdAt,
    };
    const oldCard = makeCard({ cardId: "old-owner-card", frontText: "Question", backText: "Answer", tags: [], dueAt: null, createdAt });
    await clearWebSyncCache();
    await putCloudSettings(settings);

    let syncEngine: ReturnType<typeof useSyncEngine> | null = null;
    const ignoreUpdate = (): void => {};
    const onCardAdditionSyncSettled = vi.fn();
    function WorkspaceSyncHarness(): null {
      const { indexedDbOpenRecoveryState, requireSyncCacheOwnerReload } = useAppErrorDialog();
      syncEngine = useSyncEngine({
        onReviewSaved: async () => {},
        onCardAdditionSyncSettled,
        maintenanceSyncFailureMessage: "Retry sync.",
        maintenanceOutcomeUnknownMessage: "Maintenance outcome unknown.",
        sessionLoadState: "ready",
        sessionVerificationState: "verified",
        session,
        activeWorkspace: workspace,
        availableWorkspaces: [workspace],
        setWorkspaceSettings: ignoreUpdate,
        setCloudSettings: ignoreUpdate,
        setLocalReadVersion: ignoreUpdate,
        setSyncAppliedRemoteChangesVersion: ignoreUpdate,
        setLocalReviewSchedule: ignoreUpdate,
        setIsSyncing: ignoreUpdate,
        setErrorMessage: ignoreUpdate,
        setTechnicalError: ignoreUpdate,
        indexedDbOpenRecoveryState,
        requireSyncCacheOwnerReload,
      });
      return null;
    }

    fetchMock.mockImplementation(async (url) => {
      expect(new URL(String(url)).pathname).toMatch(/\/sync\/bootstrap$/);
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(databaseName);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("External cache replacement was blocked"));
      });
      await putCloudSettings({ ...settings, installationId: "replacement-installation" });
      if (discardSync) syncEngine?.discardWorkspaceSync(workspaceId);
      return createJsonResponse({
        mode: "pull", entries: [{ entityType: "card", entityId: oldCard.cardId, action: "upsert", payload: oldCard }],
        bootstrapHotChangeId: 50, observedHotChangeId: 50, remoteIsEmpty: false, nextCursor: null, hasMore: false,
      });
    });

    const harness = renderRecoveryHarness([], <WorkspaceSyncHarness />);
    const recoveryState = harness.getRecoveryState();
    const presentSyncFailure = vi.fn(() => true);
    await act(async () => {
      if (syncEngine === null) throw new Error("Expected workspace sync engine");
      const sync = syncEngine.requireActiveWorkspaceSync(workspaceId, presentSyncFailure);
      if (discardSync) {
        await expect(sync).rejects.toMatchObject({ name: "WorkspaceSyncDiscardedError" });
      } else {
        await expect(sync).rejects.toBeInstanceOf(SyncCacheOwnerChangedError);
        await expect(sync).rejects.toBe(recoveryState.signal.reason);
      }
    });

    expect(await loadCardById(workspaceId, oldCard.cardId)).toBeNull();
    expect(onCardAdditionSyncSettled).not.toHaveBeenCalled();
    expect(presentSyncFailure).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    if (discardSync) {
      expect(recoveryState.hasFailed()).toBe(false);
      expect(observabilityMocks.captureWebExceptionMock).not.toHaveBeenCalled();
      expect(document.querySelector("[data-testid='app-error-dialog']")).toBeNull();
      return;
    }

    act(() => {
      recoveryState.markFailed(buildRecoveryError("Later IndexedDB open failure", "flashcards"));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });
    expect(observabilityMocks.captureWebExceptionMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "sync_failed",
      error: recoveryState.signal.reason,
      scope: expect.objectContaining({ feature: "sync", userId: session.userId, workspaceId, installationId }),
    }));
    expect(container?.querySelector("[data-testid='recovery-child']")).toBeNull();
    expect(document.querySelector("[data-testid='app-error-dialog-reload']")).not.toBeNull();
    expect(document.querySelector("[data-testid='app-error-dialog-close']")).toBeNull();
    expect(document.getElementById("app-error-dialog-message")).toBeNull();
    expect(document.getElementById("app-error-dialog-guidance")).toBeNull();
  });
});
