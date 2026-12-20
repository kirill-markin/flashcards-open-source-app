import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from "react";
import type { AdminAppConfig } from "../../config";
import { ExplanationTip } from "../../explanations/ExplanationTip";
import { AdminLink } from "../../navigation/AdminLink";
import { getUserChatPath } from "../../routing";
import { DataTable } from "../../table/DataTable";
import {
  clampDataTablePage,
  emptyDataTableState,
  type DataTableColumn,
  type DataTableEnumOptionsState,
  type DataTableLoadState,
  type DataTableState,
} from "../../table/dataTableModel";
import { ChatView } from "./ChatView";
import {
  loadChatSessionsEnumOptions,
  loadChatSessionsPage,
  type ChatSessionRow,
  type ChatSessionsPageResult,
} from "./chatsQuery";

// Every state change is a query, so a burst of keystrokes in a filter would be a burst of queries. The
// newest state waits this long before it is sent, and the ones it superseded never reach the network.
const tableReloadDebounceMs = 300;

// Each column's SQL is `chatColumnSqlById` in `chatsQuery.ts`.
function buildChatColumns(userId: string, onNavigate: (path: string) => void): ReadonlyArray<DataTableColumn<ChatSessionRow>> {
  return [
    {
      id: "session",
      label: "Chat",
      kind: "text",
      value: (session) => session.sessionId,
      renderCell: (session) => (
        <AdminLink className="data-table-link" path={getUserChatPath(userId, session.sessionId)} onNavigate={onNavigate}>{session.sessionId}</AdminLink>
      ),
    },
    { id: "created", label: "Created (UTC)", kind: "date", value: (session) => session.createdAt, renderCell: null },
    { id: "updated", label: "Updated (UTC)", kind: "date", value: (session) => session.updatedAt, renderCell: null },
    { id: "status", label: "Status", kind: "enum", value: (session) => session.status, renderCell: null },
    { id: "workspace", label: "Workspace", kind: "enum", value: (session) => session.workspaceName, renderCell: null },
    { id: "messages", label: "Messages", kind: "number", value: (session) => session.messageCount, renderCell: null },
    { id: "user-messages", label: "User messages", kind: "number", value: (session) => session.userMessageCount, renderCell: null },
    { id: "characters", label: "Characters", kind: "number", value: (session) => session.characterCount, renderCell: null },
    { id: "last-message", label: "Last message (UTC)", kind: "date", value: (session) => session.lastMessageAt, renderCell: null },
    { id: "runs", label: "Runs", kind: "number", value: (session) => session.runCount, renderCell: null },
    { id: "failed-runs", label: "Failed runs", kind: "number", value: (session) => session.failedRunCount, renderCell: null },
    { id: "models", label: "Models", kind: "text", value: (session) => session.models, renderCell: null },
    { id: "platforms", label: "Client platforms", kind: "text", value: (session) => session.clientPlatforms, renderCell: null },
  ];
}

function getChatRowKey(session: ChatSessionRow): string {
  return session.sessionId;
}

function getChatRowClassName(): string {
  return "";
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected user chats query error.";
}

export function ChatsTab(props: Readonly<{
  config: AdminAppConfig;
  userId: string;
  openSessionId: string | null;
  onNavigate: (path: string) => void;
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean;
}>): JSX.Element {
  const { config, userId, onNavigate, onTerminalAdminError } = props;
  const [loadState, setLoadState] = useState<DataTableLoadState<ChatSessionsPageResult>>({ status: "loading" });
  const [revision, setRevision] = useState<number>(0);
  const [tableState, setTableState] = useState<DataTableState>(emptyDataTableState);
  const [enumOptionsState, setEnumOptionsState] = useState<DataTableEnumOptionsState>({ status: "loading" });
  const [enumOptionsRevision, setEnumOptionsRevision] = useState<number>(0);
  const initialTableState = useRef(tableState);
  const columns = useMemo(() => buildChatColumns(userId, onNavigate), [userId, onNavigate]);

  // Blind to the table state, so neither a table change nor the clamp re-request asks for them again.
  useEffect(() => {
    let isSuperseded = false;
    const abortController = new AbortController();
    setEnumOptionsState({ status: "loading" });

    async function loadEnumOptions(): Promise<void> {
      try {
        const options = await loadChatSessionsEnumOptions(config, userId, abortController.signal);
        if (isSuperseded) return;
        setEnumOptionsState({ status: "ready", options });
      } catch (error: unknown) {
        if (isSuperseded || onTerminalAdminError(error, config)) return;
        setEnumOptionsState({ status: "error", message: getErrorMessage(error) });
      }
    }

    void loadEnumOptions();
    return () => {
      isSuperseded = true;
      abortController.abort();
    };
  }, [config, enumOptionsRevision, onTerminalAdminError, userId]);

  useLayoutEffect(() => {
    const requestedState = tableState;
    let isSuperseded = false;
    const abortController = new AbortController();
    setLoadState((current) => {
      if (current.status === "ready" && !current.isLoading) return { ...current, isLoading: true };
      return current.status === "error" ? { status: "loading" } : current;
    });

    async function loadPage(): Promise<void> {
      try {
        const result = await loadChatSessionsPage(config, userId, requestedState, columns, abortController.signal);
        if (isSuperseded) return;
        // A page past the end, from a shrunken total, is asked for again as the last page the table
        // shows instead.
        const clampedPage = clampDataTablePage(requestedState.page, result.totalCount);
        if (clampedPage !== requestedState.page) {
          setTableState({ ...requestedState, page: clampedPage });
          return;
        }
        setLoadState({ status: "ready", result, resultState: requestedState, isLoading: false, reloadError: null });
      } catch (error: unknown) {
        if (isSuperseded || onTerminalAdminError(error, config)) return;
        const message = getErrorMessage(error);
        setLoadState((current) => current.status === "ready"
          ? { ...current, isLoading: false, reloadError: message }
          : { status: "error", message });
      }
    }

    const reloadTimeoutId = window.setTimeout(
      () => { void loadPage(); },
      requestedState === initialTableState.current ? 0 : tableReloadDebounceMs,
    );
    return () => {
      isSuperseded = true;
      abortController.abort();
      window.clearTimeout(reloadTimeoutId);
    };
  }, [columns, config, onTerminalAdminError, revision, tableState, userId]);

  if (props.openSessionId !== null) {
    return (
      <ChatView
        key={props.openSessionId}
        config={config}
        userId={userId}
        sessionId={props.openSessionId}
        onNavigate={onNavigate}
        onTerminalAdminError={onTerminalAdminError}
      />
    );
  }

  return (
    <div className="user-tab" data-testid="user-chats">
      <div className="explained-heading-row">
        <ExplanationTip label="What the Chats tab shows" explanationId="user-chats-explanation">
          <ul>
            <li>
              <strong>What it shows:</strong> every AI chat this person owns, most recently updated first
              <ul>
                <li>Open a chat to read it</li>
                <li>A guest&rsquo;s chats are deleted with the guest when it merges into an account, so none carry over</li>
              </ul>
            </li>
            <li><strong>Characters:</strong> the text of every message, the person&rsquo;s and the model&rsquo;s</li>
            <li>Sorting, filters and pages apply to every chat of this person</li>
          </ul>
        </ExplanationTip>
      </div>
      {loadState.status === "error" ? <div className="report-state report-state-error">
        <strong>User chats query failed.</strong><span>{loadState.message}</span>
        <button className="filter-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button>
      </div> : null}
      {loadState.status === "ready" && loadState.reloadError !== null ? <div className="report-state report-state-error" role="alert" data-testid="user-chats-reload-error">
        <strong>User chats query failed; the rows below are from the previous query.</strong><span>{loadState.reloadError}</span>
        <button className="filter-button" type="button" onClick={() => setRevision((value) => value + 1)}>Retry</button>
      </div> : null}
      {enumOptionsState.status === "error" ? <div className="report-state report-state-error" role="alert" data-testid="user-chats-enum-options-error">
        <strong>Filter options query failed.</strong><span>{enumOptionsState.message}</span>
        <button className="filter-button" type="button" onClick={() => setEnumOptionsRevision((value) => value + 1)}>Retry</button>
      </div> : null}
      <DataTable
        testId="user-chats-table"
        columns={columns}
        rows={loadState.status === "ready" ? loadState.result.rows : []}
        rowKey={getChatRowKey}
        rowClassName={getChatRowClassName}
        state={tableState}
        onStateChange={setTableState}
        server={{
          loadState,
          enumOptions: enumOptionsState,
          retryEnumOptions: () => setEnumOptionsRevision((value) => value + 1),
        }}
      />
    </div>
  );
}
